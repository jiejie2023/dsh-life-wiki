import { readdir, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { clearSampleData, initializeVault, inspectDirectory } from '../core/scaffold.ts'
import { createLifeWikiEngine, sanitizeSegment, type LifeWikiEngine, type LineGuard } from '../core/vault.ts'
import { normalizePriority } from '../shared/taskFormat.ts'
import type { DirectoryBrowseResult, ProjectStatus, ReviewStatus, TaskFileStatus } from '../shared/types.ts'
import type { SettingsStore } from './settings.ts'
import { createPluginUpdater, type PluginUpdater } from './updater.ts'

const CLIENT_MARKER_HEADER = 'x-life-wiki'
const MAX_BODY_BYTES = 2 * 1024 * 1024
const ROW_ROUTES = new Set([
  '/tasks/toggle', '/tasks/minutes', '/tasks/priority', '/tasks/text', '/tasks/delete',
  '/project/plan/toggle', '/inbox/toggle', '/inbox/delete', '/inbox/to-idea', '/inbox/to-task',
])

export interface HttpHandlerDeps {
  settings: SettingsStore
  updater?: PluginUpdater
  getTrustedHosts?: () => string[]
  now?: () => Date
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  if (res.writableEnded || res.destroyed) return
  const body = JSON.stringify(payload)
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

function normalizeRootKey(p: string): string {
  const r = resolve(p)
  return process.platform === 'win32' ? r.toLowerCase() : r
}

function isLoopbackHost(hostname: string): boolean {
  if (hostname === 'localhost' || hostname === '[::1]' || hostname === '::1') return true
  const parts = hostname.split('.')
  return parts.length === 4 && parts[0] === '127' && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)
}

function validateOrigin(req: IncomingMessage, trustedHosts: string[]): string | null {
  const host = typeof req.headers.host === 'string' ? req.headers.host : ''
  if (!host) return 'missing host header'
  let hostUrl: URL
  try { hostUrl = new URL(`http://${host}`) } catch { return 'invalid host header' }
  const trusted =
    isLoopbackHost(hostUrl.hostname) ||
    trustedHosts.some((entry) => { try { return new URL(`http://${entry}`).hostname === hostUrl.hostname } catch { return false } })
  if (!trusted) return 'forbidden host'
  if (req.headers['sec-fetch-site'] === 'cross-site') return 'cross-site request forbidden'
  const origin = req.headers.origin
  if (typeof origin === 'string') {
    try {
      const u = new URL(origin)
      if (u.protocol !== 'dsh-app:' && u.host !== hostUrl.host) return 'origin mismatch'
    } catch { return 'invalid origin' }
  }
  return null
}

function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > maxBytes) { reject(new Error('Request body too large')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        const parsed = text ? (JSON.parse(text) as unknown) : {}
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new Error('JSON body must be an object')); return
        }
        resolvePromise(parsed as Record<string, unknown>)
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err instanceof Error ? err.message : String(err)}`))
      }
    })
    req.on('error', reject)
  })
}

async function browseDirectories(rawPath?: string): Promise<DirectoryBrowseResult> {
  const target = rawPath?.trim() ? resolve(rawPath.trim()) : homedir()
  const st = await stat(target).catch(() => null)
  const currentPath = st?.isDirectory() ? target : homedir()
  const parent = dirname(currentPath)
  const dirents = await readdir(currentPath, { withFileTypes: true }).catch(() => [])
  return {
    currentPath,
    parentPath: parent !== currentPath ? parent : null,
    entries: dirents
      .filter((d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules')
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
      .slice(0, 120)
      .map((d) => ({ name: d.name, path: join(currentPath, d.name) })),
  }
}

const optStr = (v: unknown) => (typeof v === 'string' ? v : undefined)
const str = (v: unknown) => String(v ?? '')

export function createHttpHandler(
  deps: HttpHandlerDeps,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const updater = deps.updater ?? createPluginUpdater({ now: deps.now })
  let mutationQueue: Promise<unknown> = Promise.resolve()
  const enqueueMutation = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = mutationQueue.then(fn, fn)
    mutationQueue = next.catch(() => undefined)
    return next
  }

  // Persistent engine pool per normalized vault root so stat/file/git caches survive across HTTP requests!
  const enginePool = new Map<string, LifeWikiEngine>()
  const requireEngine = (lineGuard?: LineGuard): LifeWikiEngine => {
    const dir = deps.settings.get().dataDir
    if (!dir) throw Object.assign(new Error('尚未选择本地知识库目录'), { statusCode: 409 })
    const key = normalizeRootKey(dir)
    let eng = enginePool.get(key)
    if (!eng) {
      eng = createLifeWikiEngine(dir, { now: deps.now })
      enginePool.set(key, eng)
    }
    return lineGuard ? eng.withLineGuard(lineGuard) : eng
  }

  return async (req, res) => {
    try {
      const originErr = validateOrigin(req, deps.getTrustedHosts?.() ?? [])
      if (originErr) { sendJson(res, 403, { ok: false, error: originErr }); return }

      const url = new URL(req.url ?? '/', 'http://localhost')
      const path = url.pathname.replace(/\/+$/, '')
      const sub = path.startsWith('/api/life-wiki') ? path.slice('/api/life-wiki'.length) : ''

      const encodedRoot = req.headers['x-life-wiki-vault']
      let expectedRoot: string | null = url.searchParams.get('vault')
      if (typeof encodedRoot === 'string') {
        try { expectedRoot = decodeURIComponent(encodedRoot) } catch { sendJson(res, 400, { ok: false, error: 'Invalid vault header' }); return }
      }
      const assertVault = () => {
        const activeDir = deps.settings.get().dataDir
        if (!expectedRoot || !activeDir || normalizeRootKey(expectedRoot) !== normalizeRootKey(activeDir)) {
          throw Object.assign(new Error('知识库已切换，请重新打开目标库再保存'), { statusCode: 409 })
        }
      }

      if (req.method === 'GET') {
        if (expectedRoot && sub !== '/settings' && !sub.startsWith('/fs/') && !sub.startsWith('/update/')) assertVault()
        if (sub === '/settings') return sendJson(res, 200, { ok: true, data: deps.settings.get() })
        if (sub === '/update/check') {
          const force = url.searchParams.get('force') === '1'
          const preRaw = url.searchParams.get('prerelease')
          const includePrerelease = preRaw === '1' ? true : preRaw === '0' ? false : undefined
          return sendJson(res, 200, { ok: true, data: await updater.checkUpdate({ force, includePrerelease }) })
        }
        if (sub === '/fs/inspect') {
          const target = url.searchParams.get('path') ?? ''
          if (!target.trim()) return sendJson(res, 400, { ok: false, error: '路径不能为空' })
          return sendJson(res, 200, { ok: true, data: await inspectDirectory(target) })
        }
        if (sub === '/fs/browse') {
          return sendJson(res, 200, { ok: true, data: await browseDirectories(url.searchParams.get('path') ?? undefined) })
        }
        if (sub === '/snapshot') {
          const data = await requireEngine().getSnapshot(
            url.searchParams.get('date') || undefined,
            url.searchParams.get('week') || undefined,
            url.searchParams.get('knowledge') !== 'omit',
          )
          return sendJson(res, 200, { ok: true, data })
        }
        if (sub === '/file/read') {
          return sendJson(res, 200, { ok: true, data: await requireEngine().readFile(url.searchParams.get('path') ?? '') })
        }
        if (sub === '/file/raw') {
          const { buffer, mime } = await requireEngine().readBinaryFile(url.searchParams.get('path') ?? '')
          res.writeHead(200, { 'content-type': mime, 'content-length': buffer.byteLength, 'cache-control': 'private, max-age=60' })
          res.end(buffer)
          return
        }
        return sendJson(res, 404, { ok: false, error: `Unknown GET route: ${path}` })
      }

      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: `Method not allowed: ${req.method}` })
      if (req.headers[CLIENT_MARKER_HEADER] !== '1') return sendJson(res, 403, { ok: false, error: 'Missing required x-life-wiki header' })
      if (String(req.headers['content-type'] ?? '').split(';', 1)[0]!.trim().toLowerCase() !== 'application/json') {
        return sendJson(res, 415, { ok: false, error: 'content-type must be application/json' })
      }

      const body = await readJsonBody(req, sub === '/file/write' ? MAX_BODY_BYTES * 2 : MAX_BODY_BYTES)

      const data = await enqueueMutation(async (): Promise<unknown> => {
        if (sub === '/vault/init') {
          const parentDir = optStr(body.parentDir)?.trim() ?? ''
          const vaultNameRaw = optStr(body.vaultName)?.trim() ?? ''
          let dir = optStr(body.dir)?.trim() ?? ''
          if (!dir && parentDir && vaultNameRaw) dir = join(resolve(parentDir), sanitizeSegment(vaultNameRaw))
          if (!dir) throw new Error('请先输入知识库名称并选择存放位置')
          const resInit = await initializeVault(dir, { withSample: body.withSample !== false, initGit: body.initGit === true, now: deps.now?.() })
          return { ...resInit, settings: await deps.settings.setDataDir(resInit.rootDir) }
        }
        if (sub === '/vault/open') {
          const dir = str(body.dir).trim()
          if (!dir) throw new Error('请先选择文件夹')
          return { settings: await deps.settings.setDataDir(dir) }
        }
        if (sub === '/vault/disconnect') return { settings: await deps.settings.setDataDir(null) }
        if (sub === '/update/apply') {
          const tagName = optStr(body.tagName)?.trim() || undefined
          const includePrerelease = typeof body.includePrerelease === 'boolean' ? body.includePrerelease : undefined
          return updater.applyUpdate({ tagName, includePrerelease })
        }

        assertVault()
        let lineGuard: LineGuard | undefined
        if (ROW_ROUTES.has(sub)) {
          if (!Number.isSafeInteger(body.lineIndex) || Number(body.lineIndex) < 0) throw new Error('条目位置无效，请刷新')
          if (typeof body.expectedLine !== 'string') throw new Error('请刷新后重新选择条目')
          const relPath = sub.startsWith('/inbox/')
            ? 'inbox.md'
            : sub.includes('/plan/')
              ? (() => { const s = sanitizeSegment(str(body.projectName)); return `projects/${s}/${s}.md` })()
              : str(body.relPath)
          lineGuard = { index: Number(body.lineIndex), rawLine: body.expectedLine, relPath }
        }

        const eng = requireEngine(lineGuard)
        switch (sub) {
          case '/vault/clear-sample': return clearSampleData(eng.rootDir)
          case '/file/write':
            if (typeof body.expectedContent !== 'string') throw new Error('请重新打开原文再保存')
            await eng.writeFile(str(body.path), str(body.content), body.expectedContent)
            return { saved: true }
          case '/tasks/create': return { relPath: await eng.createTaskFile(str(body.projectName), optStr(body.date)) }
          case '/tasks/toggle': await eng.toggleTask(str(body.relPath), Number(body.lineIndex), typeof body.minutes === 'number' ? body.minutes : undefined); return { updated: true }
          case '/tasks/minutes': await eng.setTaskMinutes(str(body.relPath), Number(body.lineIndex), typeof body.minutes === 'number' ? body.minutes : null); return { updated: true }
          case '/tasks/priority': await eng.setTaskPriority(str(body.relPath), Number(body.lineIndex), normalizePriority(body.priority)); return { updated: true }
          case '/tasks/text': await eng.updateTaskText(str(body.relPath), Number(body.lineIndex), str(body.text)); return { updated: true }
          case '/tasks/delete': await eng.deleteTask(str(body.relPath), Number(body.lineIndex)); return { updated: true }
          case '/tasks/recurring': await eng.setRecurringTask(str(body.projectName), str(body.text), normalizePriority(body.priority), body.enabled !== false); return { updated: true }
          case '/tasks/materialize-recurring':
            return {
              relPath: await eng.materializeRecurringTask(str(body.projectName), str(body.text), normalizePriority(body.priority), optStr(body.date), {
                originalText: optStr(body.originalText),
                checked: typeof body.checked === 'boolean' ? body.checked : undefined,
                minutes: typeof body.minutes === 'number' || body.minutes === null ? (body.minutes as number | null) : undefined,
              }),
            }
          case '/tasks/carry-over': {
            const items = (Array.isArray(body.items) ? body.items : []).map((it) => {
              const o = (it && typeof it === 'object' ? it : {}) as Record<string, unknown>
              return { text: str(o.text), priority: normalizePriority(o.priority), fromLabel: str(o.fromLabel), sourceDate: str(o.sourceDate), sourceLineIndex: Number(o.sourceLineIndex) }
            })
            return { relPath: await eng.carryOverTasks(str(body.projectName), str(body.date), items) }
          }
          case '/tasks/add': return { relPath: await eng.addTask(str(body.projectName), str(body.text), optStr(body.date), normalizePriority(body.priority)) }
          case '/tasks/status': await eng.updateTaskFileStatus(str(body.relPath), str(body.status) as TaskFileStatus); return { updated: true }
          case '/tasks/append': await eng.appendTaskEntry(str(body.relPath), body.section === 'reflection' ? 'reflection' : 'log', str(body.text)); return { updated: true }
          case '/ideas/create': return { relPath: await eng.createIdea(str(body.title), str(body.ideaText)) }
          case '/ideas/promote': return { relPath: await eng.promoteIdeaToProject(str(body.ideaName), { area: str(body.area), created: optStr(body.created), deadline: optStr(body.deadline), timeframe: optStr(body.timeframe), goal: optStr(body.goal) }) }
          case '/ideas/cancel': return { relPath: await eng.cancelIdea(str(body.ideaName), optStr(body.reason)) }
          case '/project/create': return { relPath: await eng.createProject({ name: str(body.name), area: str(body.area), created: optStr(body.created), deadline: optStr(body.deadline), timeframe: optStr(body.timeframe), idea: optStr(body.idea), goal: optStr(body.goal) }) }
          case '/project/archive': return { relPath: await eng.archiveProject(str(body.projectName), body.finalStatus === 'cancel' ? 'cancel' : 'done') }
          case '/project/restore': return { relPath: await eng.restoreProject(str(body.projectName)) }
          case '/project/rename': return eng.renameProject(str(body.projectName), str(body.newName))
          case '/project/meta':
            if (typeof body.goal === 'string' && typeof body.expectedGoal !== 'string') {
              throw Object.assign(new Error('缺少项目目标原值，请刷新后再保存'), { statusCode: 409 })
            }
            await eng.updateProjectMeta(str(body.projectName), {
              status: optStr(body.status) as ProjectStatus | undefined,
              area: optStr(body.area), created: optStr(body.created), deadline: optStr(body.deadline),
              timeframe: optStr(body.timeframe), goal: optStr(body.goal),
            }, optStr(body.expectedGoal))
            return { updated: true }
          case '/project/plan/toggle': await eng.togglePlanItem(str(body.projectName), Number(body.lineIndex)); return { updated: true }
          case '/project/plan/add': await eng.addPlanItem(str(body.projectName), str(body.text)); return { updated: true }
          case '/inbox/add': await eng.addInboxItem(str(body.text), optStr(body.date)); return { updated: true }
          case '/inbox/toggle': await eng.toggleInboxItem(Number(body.lineIndex)); return { updated: true }
          case '/inbox/delete': await eng.deleteInboxItem(Number(body.lineIndex)); return { updated: true }
          case '/inbox/to-idea': return { relPath: await eng.inboxToIdea(Number(body.lineIndex), optStr(body.title)) }
          case '/inbox/to-task': return { relPath: await eng.inboxToTask(Number(body.lineIndex), str(body.projectName), optStr(body.date)) }
          case '/reviews/generate': return { relPath: await eng.generateWeeklyReviewDraft(str(body.projectName), optStr(body.week)) }
          case '/reviews/update':
            await eng.updateReview(str(body.relPath), {
              status: optStr(body.status) as ReviewStatus | undefined,
              nextWeek: Array.isArray(body.nextWeek) ? body.nextWeek.map(String) : undefined,
            })
            return { updated: true }
          case '/diary/append': return { relPath: await eng.appendDiary(str(body.text), optStr(body.date), optStr(body.time)) }
          case '/wiki/create': return { relPath: await eng.createWikiPage(str(body.title), str(body.body), Array.isArray(body.sources) ? body.sources.map(String) : []) }
          case '/areas/update': return { areas: await eng.updateAreas(Array.isArray(body.areas) ? body.areas.map(String) : []) }
          case '/git/commit': return eng.commitSnapshot(optStr(body.message))
          default: throw Object.assign(new Error(`Unknown POST route: ${path}`), { statusCode: 404 })
        }
      })

      sendJson(res, 200, { ok: true, data })
    } catch (caught) {
      const err = caught as Error & { statusCode?: number }
      sendJson(res, typeof err.statusCode === 'number' ? err.statusCode : 400, {
        ok: false, error: err instanceof Error ? err.message : String(err),
      })
    }
  }
}
