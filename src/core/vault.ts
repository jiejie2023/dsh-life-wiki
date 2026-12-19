import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { access, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type {
  BoardSnapshot, CarryOverTaskItem, CommitResult, DiaryEntrySummary, FormatWarning, IdeaSummary,
  ProjectCard, ProjectStatus, ProjectTaskGroup, RawEntryFile, RawEntrySummary, RecurringTaskItem,
  ReviewStatus, ReviewSummary, TaskFileStatus, TaskFileSummary, TaskItem, TaskPriority,
  WeekProjectMetrics, WikiPageSummary,
} from '../shared/types.ts'
import { stripTaskFromDate, stripTrailingDuration, taskMatchKey } from '../shared/taskFormat.ts'
import {
  appendLineToSection, diffDays, diffDaysSigned, findAnySection, findSection, formatIsoWeek,
  formatLocalDate, formatLocalTime, getSectionText, isoWeekDateRange, joinLines, parseFrontmatter,
  parseFrontmatterList, parseInbox, parsePlanItems, parseProjectStatus, parseRecurringTasks,
  parseReviewStatus, parseTaskFile, priorityToLabel, replaceSectionBody, resolveVaultPath,
  setCheckboxMinutes, setCheckboxPriority, setCheckboxText, splitLines, stripTaskPriority,
  toggleCheckboxLine, updateFrontmatterFields, updateRecurringTasksSection,
} from './markdown.ts'
import { DEFAULT_AREAS, hasSampleDataMarker } from './scaffold.ts'

const execFileAsync = promisify(execFile)
const RESERVED_DIRS = new Set(['00_ideas', '99_archives'])
const WIN_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i
const DATE_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.md$/
const DATE_DIR_RE = /^(\d{4}-\d{2}-\d{2})$/
const WEEK_FILE_RE = /^(\d{4}-W\d{2})\.md$/
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'])
const IGNORED_RAW = new Set(['.git', 'node_modules', 'assets', 'images', 'img', '__pycache__'])
const READABLE_RAW = new Set(['.md', '.txt', '.pdf'])
const MD_RAW = new Set(['.md', '.txt'])
const STATUS_ORDER: Record<ProjectStatus, number> = { doing: 0, todo: 1, pause: 2, idea: 3, done: 4, cancel: 5 }
const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.pdf': 'application/pdf',
}
const EMPTY_REVIEW = '---\nstatus: draft\n---\n\n## 本周进展\n\n本周投入：0 小时\n\n## 问题与反思\n\n## 下周重点\n'
const isEmptyReview = (text: string) => text.replace(/\r\n/g, '\n') === EMPTY_REVIEW
const GIT_TTL_MS = 8_000
const RACY_GUARD_NS = 30_000_000n // 30ms racy-mtime window (same invariant as git's racy-git)
const RAW_HEAD_BYTES = 12 * 1024

export interface LineGuard { index: number; rawLine: string; relPath: string }
export interface LifeWikiEngineOptions { lineGuard?: LineGuard; now?: () => Date }
export interface LifeWikiEngine {
  readonly rootDir: string
  withLineGuard(lineGuard?: LineGuard): LifeWikiEngine
  getSnapshot(dateStr?: string, weekStr?: string, includeKnowledge?: boolean): Promise<BoardSnapshot>
  readFile(relPath: string): Promise<{ relPath: string; content: string }>
  writeFile(relPath: string, content: string, expectedContent?: string): Promise<void>
  readBinaryFile(relPath: string): Promise<{ buffer: Buffer; mime: string }>
  createTaskFile(projectName: string, dateStr?: string): Promise<string>
  toggleTask(relPath: string, lineIndex: number, minutes?: number): Promise<void>
  setTaskMinutes(relPath: string, lineIndex: number, minutes: number | null): Promise<void>
  setTaskPriority(relPath: string, lineIndex: number, priority: TaskPriority): Promise<void>
  updateTaskText(relPath: string, lineIndex: number, text: string): Promise<void>
  deleteTask(relPath: string, lineIndex: number): Promise<void>
  setRecurringTask(projectName: string, text: string, priority: TaskPriority, enabled: boolean): Promise<void>
  materializeRecurringTask(
    projectName: string, text: string, priority: TaskPriority, dateStr?: string,
    opts?: { checked?: boolean; minutes?: number | null; originalText?: string },
  ): Promise<string>
  carryOverTasks(
    projectName: string, dateStr: string,
    items: Array<{ text: string; priority: TaskPriority; fromLabel: string; sourceDate: string; sourceLineIndex: number }>,
  ): Promise<string>
  addTask(projectName: string, text: string, dateStr?: string, priority?: TaskPriority): Promise<string>
  updateTaskFileStatus(relPath: string, status: TaskFileStatus): Promise<void>
  appendTaskEntry(relPath: string, section: 'log' | 'reflection', text: string): Promise<void>
  createIdea(title: string, ideaText: string): Promise<string>
  promoteIdeaToProject(ideaName: string, opts: { area: string; created?: string; deadline?: string; timeframe?: string; goal?: string }): Promise<string>
  cancelIdea(ideaName: string, reason?: string): Promise<string>
  createProject(opts: { name: string; area: string; created?: string; deadline?: string; timeframe?: string; idea?: string; goal?: string }): Promise<string>
  archiveProject(projectName: string, finalStatus: 'done' | 'cancel'): Promise<string>
  restoreProject(projectName: string): Promise<string>
  renameProject(projectName: string, newName: string): Promise<{ name: string; relPath: string }>
  updateProjectMeta(projectName: string, patch: { status?: ProjectStatus; area?: string; created?: string; deadline?: string; timeframe?: string; goal?: string }, expectedGoal?: string): Promise<void>
  togglePlanItem(projectName: string, lineIndex: number): Promise<void>
  addPlanItem(projectName: string, text: string): Promise<void>
  addInboxItem(text: string, dateStr?: string): Promise<void>
  toggleInboxItem(lineIndex: number): Promise<void>
  deleteInboxItem(lineIndex: number): Promise<void>
  inboxToIdea(lineIndex: number, titleOverride?: string): Promise<string>
  inboxToTask(lineIndex: number, projectName: string, dateStr?: string): Promise<string>
  generateWeeklyReviewDraft(projectName: string, weekStr?: string): Promise<string>
  updateReview(relPath: string, patch: { nextWeek?: string[]; status?: ReviewStatus }): Promise<void>
  appendDiary(text: string, dateStr?: string, timeStr?: string): Promise<string>
  createWikiPage(title: string, body: string, sources?: string[]): Promise<string>
  updateAreas(areas: string[]): Promise<string[]>
  commitSnapshot(message?: string): Promise<CommitResult>
}

interface StatEntry<T> { mtimeNs: bigint; ctimeNs: bigint; size: bigint; ino: bigint; value: T }
interface VaultCache {
  parsed: Map<string, StatEntry<unknown>>
  git: { isRepo: boolean; dirtyCount: number; fetchedAt: number; stale: boolean; inFlight: Promise<void> | null }
}
const createVaultCache = (): VaultCache => ({
  parsed: new Map(),
  git: { isRepo: false, dirtyCount: 0, fetchedAt: 0, stale: true, inFlight: null },
})

const exists = (p: string) => access(p).then(() => true, () => false)
const readUtf8IfExists = (p: string) => readFile(p, 'utf8').catch(() => null)
async function readHeadUtf8(p: string, maxBytes = RAW_HEAD_BYTES): Promise<string> {
  const fh = await open(p, 'r')
  try {
    const buf = Buffer.allocUnsafe(maxBytes)
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0)
    return buf.subarray(0, bytesRead).toString('utf8')
  } finally { await fh.close() }
}

/** Stat-validated cache with Git-style racy-mtime guard: 0 disk reads when unchanged, 100% coherent even on same-tick same-size writes. */
async function readCached<T>(
  cache: VaultCache, key: string, absPath: string, loader: () => Promise<T>,
): Promise<{ value: T; mtimeMs: number } | null> {
  const st = await stat(absPath, { bigint: true }).catch(() => null)
  if (!st || !st.isFile()) { cache.parsed.delete(key); return null }
  const mtimeMs = Number(st.mtimeNs / 1_000_000n)
  const nowNs = BigInt(Date.now()) * 1_000_000n
  const racy = nowNs - st.mtimeNs < RACY_GUARD_NS || nowNs - st.ctimeNs < RACY_GUARD_NS
  const hit = cache.parsed.get(key) as StatEntry<T> | undefined
  if (!racy && hit && hit.mtimeNs === st.mtimeNs && hit.ctimeNs === st.ctimeNs && hit.size === st.size && hit.ino === st.ino) {
    return { value: hit.value, mtimeMs }
  }
  const value = await loader()
  if (!racy) cache.parsed.set(key, { mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs, size: st.size, ino: st.ino, value })
  else cache.parsed.delete(key)
  return { value, mtimeMs }
}

export function sanitizeSegment(name: string): string {
  const cleaned = name.trim().replace(/[<>:"/\\|?*\x00-\x1F]/g, '').replace(/[. ]+$/, '').trim()
  if (!cleaned || cleaned === '.' || cleaned === '..' || WIN_RESERVED_RE.test(cleaned)) throw new Error(`非法名称：${name}`)
  return cleaned
}

const buildProjectDoc = (o: { status: ProjectStatus; area: string; created: string; deadline: string; idea: string; judgment: string; goal?: string }) =>
  `---\nstatus: ${o.status}\narea: ${o.area}\ncreated: ${o.created}\ndeadline: ${o.deadline}\n---\n\n## 想法\n\n${o.idea}\n\n## 动机\n\n**为什么想做：** \n**不做会怎样：** \n**要付出什么：** \n**做完能带来什么真实变化：** \n\n## 认知\n\n\n## 判断\n\n${o.judgment}\n\n## 目标\n\n${o.goal ?? ''}\n\n## 计划\n\n## 总结\n\n**结果：** \n**动机回看：** \n**经验：** \n`

async function readGitStatusNow(rootDir: string): Promise<{ isRepo: boolean; dirtyCount: number }> {
  if (!(await exists(join(rootDir, '.git')))) return { isRepo: false, dirtyCount: 0 }
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain', '--', '.', ':(exclude,icase,glob)[.]agent/**'], { cwd: rootDir, windowsHide: true })
    return { isRepo: true, dirtyCount: stdout.split(/\r?\n/).filter((l) => l.trim().length > 0).length }
  } catch { return { isRepo: true, dirtyCount: 0 } }
}

async function readGitStatusFast(rootDir: string, cache: VaultCache): Promise<{ isRepo: boolean; dirtyCount: number }> {
  if (!(await exists(join(rootDir, '.git')))) {
    Object.assign(cache.git, { isRepo: false, dirtyCount: 0, fetchedAt: Date.now(), stale: false })
    return { isRepo: false, dirtyCount: 0 }
  }
  cache.git.isRepo = true
  if ((cache.git.stale || Date.now() - cache.git.fetchedAt > GIT_TTL_MS) && !cache.git.inFlight) {
    cache.git.inFlight = readGitStatusNow(rootDir)
      .then((r) => { Object.assign(cache.git, { ...r, fetchedAt: Date.now(), stale: false }) })
      .finally(() => { cache.git.inFlight = null })
  }
  return { isRepo: true, dirtyCount: cache.git.dirtyCount }
}

const isoDateToken = (raw?: string) => /(\d{4}-\d{2}-\d{2})/.exec(raw ?? '')?.[1] ?? ''
const stripInlineMd = (s: string) => s.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[*`#_~]/g, '').replace(/\s+/g, ' ').trim()

function extractRawTitle(content: string, fallbackFile: string): string {
  const fm = parseFrontmatter(content)
  if (fm.fields.title?.trim()) return fm.fields.title.trim()
  const body = fm.lines.slice(fm.bodyStartLine)
  for (let i = 0; i < Math.min(body.length, 25); i += 1) {
    const m = /^Title\s*[:：]\s*(.+)$/i.exec((body[i] ?? '').trim())
    if (m?.[1]?.trim()) return m[1].trim()
  }
  for (let i = 0; i < Math.min(body.length, 40); i += 1) {
    const m = /^#\s+(.+)$/.exec((body[i] ?? '').trim())
    const c = m?.[1]?.trim().replace(/^来源记录\s*[｜|：:]\s*/, '').trim()
    if (c) return c
  }
  const base = fallbackFile.replace(/\.[^.]+$/i, '')
  return base.replace(/^\d{4}-\d{2}-\d{2}[-_\s]+/, '').trim() || base
}

function extractRawExcerpt(content: string): string {
  const fm = parseFrontmatter(content)
  let inFence = false
  for (const rawLine of fm.lines.slice(fm.bodyStartLine)) {
    const t = rawLine.trim()
    if (t.startsWith('```')) { inFence = !inFence; continue }
    if (inFence || !t || t.startsWith('#') || t.startsWith('![') || t.startsWith('|') || /^---+$/.test(t) ||
      /^(?:Title|URL Source|Published Time|Author|Posted|Markdown Content)\s*:/i.test(t) ||
      /^(?:作者|发布|原文|原始地址|获取日期|版本)[：:]/.test(t)) continue
    const cleaned = stripInlineMd(t.replace(/^[-*>]\s+/, ''))
    if (cleaned.length >= 6) return cleaned.slice(0, 150)
  }
  return ''
}

function extractSourceMdMeta(src: string, hasZip: boolean) {
  const rawUrl = /-\s*原始地址[：:]\s*(\S+)/.exec(src)?.[1]?.trim() ?? ''
  const sourceUrl = rawUrl && rawUrl !== '—' && rawUrl !== '-' ? rawUrl : ''
  const fetched = isoDateToken(/-\s*获取日期[：:]\s*([^\r\n]+)/.exec(src)?.[1])
  let desc = /-\s*说明[：:]\s*([^\r\n]+)/.exec(src)?.[1] ?? ''
  if (!desc.trim()) desc = getSectionText(splitLines(src).lines, '说明').split(/\r?\n/).find((l) => l.trim().length > 0) ?? ''
  const excerpt = stripInlineMd(desc.replace(/^\*{0,2}简介\*{0,2}[—–\-：:\s]*/, '').trim()).slice(0, 150)
  const exp = /档位[：:]\s*\*{0,2}(L[123])\b/i.exec(src)
  const tier: 'L1' | 'L2' | 'L3' = exp ? (exp[1]!.toUpperCase() as 'L1' | 'L2' | 'L3')
    : /D:\\Software|本地代码路径|本地路径[：:]|个人\s*Fork|实战二开|\bL3\b/i.test(src) ? 'L3'
    : hasZip ? 'L2' : 'L1'
  return { sourceUrl, fetched, excerpt, tier }
}

async function collectRawDirFiles(rootDir: string, dirRel: string, maxDepth = 4, initialDirents?: Dirent[]): Promise<RawEntryFile[]> {
  const out: RawEntryFile[] = []
  async function walk(curRel: string, sub: string, depth: number, pre?: Dirent[]): Promise<void> {
    if (depth > maxDepth) return
    const dirents = pre ?? await readdir(join(rootDir, curRel), { withFileTypes: true }).catch(() => [])
    const subs: Promise<void>[] = []
    for (const d of dirents) {
      if (d.name.startsWith('.')) continue
      if (d.isDirectory()) {
        if (!IGNORED_RAW.has(d.name.toLowerCase())) subs.push(walk(`${curRel}/${d.name}`, sub ? `${sub}/${d.name}` : d.name, depth + 1))
      } else if (d.isFile() && !/^license(\.[^.]+)?$/i.test(d.name)) {
        const ext = extname(d.name).toLowerCase()
        if (READABLE_RAW.has(ext)) out.push({ name: sub ? `${sub}/${d.name}` : d.name, relPath: `${curRel}/${d.name}`, group: sub, ext, isMarkdown: MD_RAW.has(ext) })
      }
    }
    if (subs.length) await Promise.all(subs)
  }
  await walk(dirRel, '', 0, initialDirents)
  return out
}

const rankRepoDoc = (f: RawEntryFile) => {
  const l = f.name.toLowerCase()
  if (!f.group) return /^readme[._-](zh|cn)/i.test(l) ? 0 : l === 'readme.md' ? 1 : l === 'source.md' ? 2 : /^readme/i.test(l) ? 3 : f.isMarkdown ? 4 : 6
  return f.isMarkdown ? 5 : 7
}
const sortRepoFiles = (files: RawEntryFile[]) => [...files].sort((a, b) => rankRepoDoc(a) - rankRepoDoc(b) || a.name.localeCompare(b.name, 'zh-CN'))
const sortFolderFiles = (files: RawEntryFile[]) => [...files].sort((a, b) =>
  ((!a.group && a.name.toLowerCase() === 'source.md') ? 0 : 1) - ((!b.group && b.name.toLowerCase() === 'source.md') ? 0 : 1) ||
  a.group.localeCompare(b.group, 'zh-CN') || a.name.localeCompare(b.name, 'zh-CN'))

function summarizeDiary(date: string, relPath: string, isFolder: boolean, content: string, images: string[]): DiaryEntrySummary {
  const fm = parseFrontmatter(content)
  const body = fm.lines.slice(fm.bodyStartLine)
  const times = body.filter((l) => /^##\s+\d{1,2}:\d{2}/.test(l.trim()))
  const plain = body.map((l) => l.trim()).filter((l) => l.length > 0 && !l.startsWith('## ') && !l.startsWith('!['))
  return {
    date, month: date.slice(0, 7), exists: true, relPath, isFolder,
    preview: plain.slice(-2).join(' ').slice(0, 160), content,
    entryCount: times.length || (plain.length > 0 ? 1 : 0), images,
  }
}

async function readAreas(rootDir: string, cache: VaultCache): Promise<string[]> {
  const abs = join(rootDir, 'system', 'schema.md')
  const hit = await readCached(cache, `areas:${abs}`, abs, async () => {
    const { lines } = splitLines(await readFile(abs, 'utf8'))
    const idx = lines.findIndex((l) => l.trim().startsWith('领域清单'))
    if (idx === -1) return [...DEFAULT_AREAS]
    const areas: string[] = []
    for (let i = idx + 1; i < lines.length; i += 1) {
      const line = (lines[i] ?? '').trim()
      if (!line) { if (areas.length) break; continue }
      const m = /^-\s+(.+)$/.exec(line)
      if (!m) break
      areas.push(m[1]!.trim())
    }
    return areas.length ? areas : [...DEFAULT_AREAS]
  })
  return hit ? [...hit.value] : [...DEFAULT_AREAS]
}

async function scanAllDiaries(rootDir: string, cache: VaultCache): Promise<DiaryEntrySummary[]> {
  const diaryDir = join(rootDir, 'raw', 'me', 'diary')
  const entries = await readdir(diaryDir, { withFileTypes: true }).catch(() => null)
  if (!entries) return []
  const results = await Promise.all(entries.map(async (e): Promise<DiaryEntrySummary | null> => {
    if (e.isDirectory()) {
      const m = DATE_DIR_RE.exec(e.name)
      if (!m) return null
      const date = m[1]!
      const files = await readdir(join(diaryDir, e.name)).catch(() => [] as string[])
      const images = files.filter((f) => IMAGE_EXTS.has(extname(f).toLowerCase())).sort().map((f) => `raw/me/diary/${date}/${f}`)
      const md = files.includes('日记.md') ? '日记.md' : files.find((f) => f.endsWith('.md'))
      const relPath = `raw/me/diary/${date}/${md ?? '日记.md'}`
      const abs = join(rootDir, relPath)
      const hit = await readCached(cache, `diary:${abs}:${images.join('|')}`, abs, async () =>
        summarizeDiary(date, relPath, true, await readFile(abs, 'utf8'), images))
      return hit?.value ?? summarizeDiary(date, relPath, true, '', images)
    }
    const m = DATE_FILE_RE.exec(e.name)
    if (!m) return null
    const relPath = `raw/me/diary/${e.name}`, abs = join(rootDir, relPath)
    return (await readCached(cache, `diary:${abs}`, abs, async () =>
      summarizeDiary(m[1]!, relPath, false, await readFile(abs, 'utf8'), [])))?.value ?? null
  }))
  const byDate = new Map<string, DiaryEntrySummary>()
  for (const item of results) {
    if (!item) continue
    const other = byDate.get(item.date)
    if (!other) {
      byDate.set(item.date, item)
      continue
    }
    // Old standalone diaries and later photo folders can coexist. Never rewrite the originals.
    const [single, folder] = item.isFolder ? [other, item] : [item, other]
    const fm = parseFrontmatter(folder.content)
    const folderBody = fm.lines.slice(fm.bodyStartLine).join('\n').trim()
    if (!folderBody) {
      byDate.set(item.date, { ...single, images: folder.images })
      continue
    }
    const content = single.content.trimEnd() + '\n\n' + folderBody
    const merged = summarizeDiary(item.date, folder.relPath, true, content, folder.images)
    merged.entryCount = single.entryCount + folder.entryCount
    merged.parts = [single, folder].map(({ relPath, content }) => ({ relPath, content }))
    byDate.set(item.date, merged)
  }
  return [...byDate.values()].sort((a, b) => b.date.localeCompare(a.date))
}

async function readReviewFile(rootDir: string, cache: VaultCache, projectName: string, week: string, relPath: string) {
  const abs = join(rootDir, relPath)
  const hit = await readCached(cache, `review:${abs}`, abs, async () => {
    const content = await readFile(abs, 'utf8')
    const fm = parseFrontmatter(content)
    const summaryLines: string[] = []
    let totalHoursText = ''
    const tw = findAnySection(fm.lines, ['本周进展', '本周'])
    if (tw) for (let i = tw.startLine; i < tw.endLine; i += 1) {
      const t = (fm.lines[i] ?? '').trim()
      if (!t) continue
      if (t.startsWith('本周投入')) totalHoursText = t; else summaryLines.push(t)
    }
    const nextSec = findAnySection(fm.lines, ['下周重点', '下周'])
    const nextWeekItems: string[] = []
    if (nextSec) for (let i = nextSec.startLine; i < nextSec.endLine; i += 1) {
      const s = (fm.lines[i] ?? '').trim().replace(/^\d+\.\s*/, '').replace(/^-\s*/, '').trim()
      if (s) nextWeekItems.push(s)
    }
    return { isPlaceholder: isEmptyReview(content), status: parseReviewStatus(fm.fields.status), summaryLines: summaryLines.slice(0, 10), totalHoursText, nextWeekItems }
  })
  const v = hit?.value ?? { isPlaceholder: false, status: null, summaryLines: [], totalHoursText: '', nextWeekItems: [] }
  return { mtimeMs: hit?.mtimeMs ?? 0, review: { projectName, week, relPath, ...v } satisfies ReviewSummary }
}

async function scanWikiPages(rootDir: string, cache: VaultCache): Promise<WikiPageSummary[]> {
  const files = (await readdir(join(rootDir, 'wiki')).catch(() => null))
    ?.filter((f) => f.endsWith('.md') && f !== 'index.md' && f !== 'log.md')
    .sort((a, b) => a.localeCompare(b, 'zh-CN'))
  if (!files) return []
  const pages = (await Promise.all(files.map(async (file) => {
    const relPath = `wiki/${file}`, abs = join(rootDir, relPath)
    return (await readCached(cache, `wiki:${abs}`, abs, async () => {
      const content = await readFile(abs, 'utf8')
      const fm = parseFrontmatter(content)
      const body = fm.lines.slice(fm.bodyStartLine).map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && !l.startsWith('>'))
      return {
        title: fm.fields.title || file.replace(/\.md$/i, ''), relPath,
        updated: fm.fields.updated || '', sources: parseFrontmatterList(content, 'sources'),
        excerpt: body.slice(0, 2).join(' ').slice(0, 150),
      } satisfies WikiPageSummary
    }))?.value ?? null
  }))).filter((p): p is WikiPageSummary => p !== null)
  return pages.sort((a, b) => b.updated.localeCompare(a.updated) || a.title.localeCompare(b.title, 'zh-CN'))
}

async function scanRawEntries(rootDir: string, cache: VaultCache): Promise<RawEntrySummary[]> {
  const rawDir = join(rootDir, 'raw')
  const top = await readdir(rawDir, { withFileTypes: true }).catch(() => null)
  if (!top) return []
  const items: Array<{ entry: RawEntrySummary; mtimeMs: number }> = []

  const readSrcMd = (absDir: string) => {
    const p = join(absDir, 'SOURCE.md')
    return readCached(cache, `srcmd:${p}`, p, () => readHeadUtf8(p))
  }

  const addRepoOrSnapshot = async (dirRel: string, dirName: string, preDirents: Dirent[], catOverride?: string, sourceGroup = '') => {
    const absDir = join(rootDir, dirRel)
    const directNames = preDirents.map((d) => d.name)
    const hasSrc = directNames.some((n) => n.toLowerCase() === 'source.md')
    const [allRawFiles, sourceHit] = await Promise.all([
      collectRawDirFiles(rootDir, dirRel, 4, preDirents),
      hasSrc ? readSrcMd(absDir) : Promise.resolve(null),
    ])
    const allFiles = sortRepoFiles(allRawFiles)
    if (!allFiles.length) return
    const meta = extractSourceMdMeta(sourceHit?.value ?? '', directNames.includes('repository.zip'))
    const isCodeRepo = catOverride === 'GitHub' || directNames.some((f) => /^readme/i.test(f)) ||
      /github\.com|gitlab\.com|gitee\.com|codeberg\.org/i.test(meta.sourceUrl)
    const mtimeMs = sourceHit?.mtimeMs ?? (await stat(join(rootDir, allFiles[0]!.relPath)).catch(() => null))?.mtimeMs ?? 0
    items.push({
      mtimeMs,
      entry: {
        name: dirName, kind: isCodeRepo ? 'repo' : 'folder', relPath: dirRel, openRelPath: allFiles[0]!.relPath,
        sourceUrl: meta.sourceUrl, fetched: meta.fetched, tier: isCodeRepo ? meta.tier : null,
        category: catOverride ?? (isCodeRepo ? 'GitHub' : 'files'), sourceGroup, excerpt: meta.excerpt,
        fileCount: allFiles.length, files: allFiles, citedByWiki: [],
      },
    })
  }

  const addSingleFile = async (fileRel: string, fileName: string, category: string, sourceGroup: string, companions: RawEntryFile[] = []) => {
    const absFile = join(rootDir, fileRel)
    const hit = await readCached(cache, `rawfile:${absFile}`, absFile, async () => {
      const text = await readHeadUtf8(absFile)
      const fm = parseFrontmatter(text)
      const srcMeta = fileName.toLowerCase() === 'source.md' ? extractSourceMdMeta(text, false) : null
      return {
        title: extractRawTitle(text, fileName),
        fetched: isoDateToken(fm.fields.fetched) || isoDateToken(fm.fields.date) || srcMeta?.fetched || isoDateToken(fileName),
        sourceUrl: fm.fields.source?.trim() || srcMeta?.sourceUrl || '',
        excerpt: srcMeta?.excerpt || extractRawExcerpt(text),
      }
    })
    const meta = hit?.value ?? { title: fileName.replace(/\.[^.]+$/i, ''), fetched: '', sourceUrl: '', excerpt: '' }
    const selfFile: RawEntryFile = { name: fileName, relPath: fileRel, group: '', ext: extname(fileName).toLowerCase(), isMarkdown: true }
    const files = companions.length ? [selfFile, ...companions] : [selfFile]
    items.push({
      mtimeMs: hit?.mtimeMs ?? 0,
      entry: {
        name: meta.title, kind: 'file', relPath: fileRel, openRelPath: fileRel, sourceUrl: meta.sourceUrl,
        fetched: meta.fetched, tier: null, category, sourceGroup, excerpt: meta.excerpt,
        fileCount: files.length, files, citedByWiki: [],
      },
    })
  }

  await Promise.all(top.map(async (entry) => {
    if (entry.name.startsWith('.')) return
    if (entry.isFile() && entry.name.endsWith('.md')) return addSingleFile(`raw/${entry.name}`, entry.name, 'files', '')
    if (!entry.isDirectory()) return
    if (entry.name === 'me') {
      const meEntries = await readdir(join(rawDir, 'me'), { withFileTypes: true }).catch(() => [])
      await Promise.all(meEntries.map(async (item) => {
        if (item.name === 'diary' || item.name.startsWith('.')) return
        if (item.isFile() && item.name.endsWith('.md')) return addSingleFile(`raw/me/${item.name}`, item.name, 'me', '')
        if (!item.isDirectory()) return
        const dirRel = `raw/me/${item.name}`
        const [rawFiles, srcHit, st] = await Promise.all([collectRawDirFiles(rootDir, dirRel, 5), readSrcMd(join(rootDir, dirRel)), stat(join(rootDir, dirRel)).catch(() => null)])
        const allFiles = sortFolderFiles(rawFiles)
        const meta = extractSourceMdMeta(srcHit?.value ?? '', false)
        const contentCount = allFiles.filter((f) => f.name.toLowerCase() !== 'source.md').length
        items.push({
          mtimeMs: st?.mtimeMs ?? 0,
          entry: {
            name: item.name, kind: 'folder', relPath: dirRel, openRelPath: allFiles[0]?.relPath ?? dirRel,
            sourceUrl: meta.sourceUrl, fetched: meta.fetched, tier: null, category: 'me', sourceGroup: '',
            excerpt: meta.excerpt || (contentCount > 0 ? `${contentCount} 篇笔记` : ''),
            fileCount: contentCount || allFiles.length, files: allFiles, citedByWiki: [],
          },
        })
      }))
      return
    }
    const dirRel = `raw/${entry.name}`
    const dirEntries = await readdir(join(rootDir, dirRel), { withFileTypes: true }).catch(() => [])
    if (dirEntries.some((d) => d.isFile() && (/^readme/i.test(d.name) || d.name.toLowerCase() === 'source.md'))) {
      return addRepoOrSnapshot(dirRel, entry.name, dirEntries)
    }
    const bucket = /^github$/i.test(entry.name) ? 'GitHub' : entry.name
    await Promise.all(dirEntries.map(async (child) => {
      if (child.name.startsWith('.')) return
      if (child.isFile() && child.name.endsWith('.md')) return addSingleFile(`${dirRel}/${child.name}`, child.name, bucket, '')
      if (!child.isDirectory() || IGNORED_RAW.has(child.name.toLowerCase())) return
      const subRel = `${dirRel}/${child.name}`
      const subEntries = await readdir(join(rootDir, subRel), { withFileTypes: true }).catch(() => [])
      if (bucket === 'GitHub' || subEntries.some((d) => d.isFile() && /^readme/i.test(d.name))) {
        return addRepoOrSnapshot(subRel, child.name, subEntries, bucket)
      }
      const mdFiles = subEntries.filter((d) => d.isFile() && d.name.endsWith('.md') && d.name.toLowerCase() !== 'source.md').map((d) => d.name).sort((a, b) => a.localeCompare(b, 'zh-CN'))
      const pdfs: RawEntryFile[] = subEntries.filter((d) => d.isFile() && extname(d.name).toLowerCase() === '.pdf').map((d) => ({ name: d.name, relPath: `${subRel}/${d.name}`, group: '', ext: '.pdf', isMarkdown: false }))
      if (mdFiles.length) await Promise.all(mdFiles.map((md) => addSingleFile(`${subRel}/${md}`, md, bucket, child.name, pdfs)))
      else if (subEntries.some((d) => d.isFile() && d.name.toLowerCase() === 'source.md')) await addSingleFile(`${subRel}/SOURCE.md`, 'SOURCE.md', bucket, child.name, pdfs)
      else {
        const nested = sortFolderFiles(await collectRawDirFiles(rootDir, subRel, 4, subEntries))
        if (nested.length) {
          const st = await stat(join(rootDir, subRel)).catch(() => null)
          items.push({
            mtimeMs: st?.mtimeMs ?? 0,
            entry: {
              name: child.name, kind: 'folder', relPath: subRel, openRelPath: nested[0]!.relPath,
              sourceUrl: '', fetched: '', tier: null, category: bucket, sourceGroup: '',
              excerpt: `${nested.length} 份文件`, fileCount: nested.length, files: nested, citedByWiki: [],
            },
          })
        }
      }
    }))
  }))
  return items.sort((a, b) => b.entry.fetched.localeCompare(a.entry.fetched) || b.mtimeMs - a.mtimeMs || a.entry.name.localeCompare(b.entry.name, 'zh-CN')).map((x) => x.entry)
}

// Match a complete project path in a source entry or a local Markdown link.
// A single pass avoids rewriting the newly inserted path a second time.
function rewriteProjectRefs(text: string, from: string, to: string): string {
  const oldName = basename(from)
  const newName = basename(to)
  const encodePath = (path: string) => path.split('/').map(encodeURIComponent).join('/')
  const encodedFrom = encodePath(from)
  const escapePattern = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const prefix = /(^[ \t]*(?:-\s+|sources:\s*\[)?|\]\(\s*<?|[,[]\s*)(["']?(?:\.\.\/|\.\/|\/)?)/.source
  const project = [from, encodedFrom].map(escapePattern).join('|')
  const home = [oldName, encodeURIComponent(oldName)].map(escapePattern).join('|')
  const pattern = new RegExp(prefix + '(' + project + ')/(?:((' + home + ')\\.md)(?=$|[?#\\s)>"\',\\]]))?', 'gm')
  return text.replace(pattern, (_match, lead, relative, path, file, name) => {
    const encoded = path !== from || (file && name !== oldName)
    const target = encoded ? encodePath(to) : to
    const filename = encoded ? encodeURIComponent(newName) : newName
    return lead + relative + target + '/' + (file ? filename + '.md' : '')
  })
}

export function createLifeWikiEngine(rootDirInput: string, options: LifeWikiEngineOptions = {}, sharedCache?: VaultCache): LifeWikiEngine {
  const rootDir = resolve(rootDirInput)
  const now = options.now ?? (() => new Date())
  const cache = sharedCache ?? createVaultCache()

  const invalidate = (absPath?: string) => {
    cache.git.stale = true
    if (!absPath) { cache.parsed.clear(); return }
    for (const k of cache.parsed.keys()) if (k.includes(absPath)) cache.parsed.delete(k)
  }

  async function readVaultFile(relPath: string): Promise<{ relPath: string; content: string }> {
    const { absPath, normalizedRel } = resolveVaultPath(rootDir, relPath)
    const content = await readFile(absPath, 'utf8')
    if (options.lineGuard && resolveVaultPath(rootDir, options.lineGuard.relPath).normalizedRel === normalizedRel &&
      splitLines(content).lines[options.lineGuard.index] !== options.lineGuard.rawLine) {
      throw Object.assign(new Error('条目已被修改或移动，请刷新页面后重试'), { statusCode: 409 })
    }
    return { relPath: normalizedRel, content }
  }

  async function writeVaultFile(relPath: string, content: string, expectedContent?: string | null): Promise<void> {
    const { absPath } = resolveVaultPath(rootDir, relPath)
    await mkdir(dirname(absPath), { recursive: true })
    const tempPath = join(dirname(absPath), `.life-wiki-${randomUUID()}.tmp`)
    try {
      const mode = await stat(absPath).then((i) => i.mode, (e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e; return undefined })
      await writeFile(tempPath, content, { flag: 'wx', encoding: 'utf8', mode })
      if (expectedContent !== undefined && (await readUtf8IfExists(absPath)) !== expectedContent) {
        throw Object.assign(new Error('文件已被修改。请保留草稿，对照最新原文再保存。'), { statusCode: 409 })
      }
      await rename(tempPath, absPath)
      invalidate(absPath)
    } finally { await rm(tempPath, { force: true }) }
  }

  const modifyVaultFile = async (relPath: string, fn: (content: string) => string) => {
    const { content } = await readVaultFile(relPath)
    const next = fn(content)
    if (next !== content) await writeVaultFile(relPath, next, content)
  }

  const mutateLine = (relPath: string, idx: number, label: string, fn: (lines: string[]) => void) =>
    modifyVaultFile(relPath, (c) => {
      const { lines, eol } = splitLines(c)
      if (!Number.isInteger(idx) || idx < 0 || idx >= lines.length) throw new Error(`Invalid ${label} line index: ${idx}`)
      fn(lines)
      return joinLines(lines, eol)
    })

  async function moveProject(from: string, to: string, status?: ProjectStatus) {
    const src = resolveVaultPath(rootDir, from).absPath
    const dst = resolveVaultPath(rootDir, to).absPath
    const oldName = basename(src)
    const newName = basename(dst)
    const caseOnly = from.toLowerCase() === to.toLowerCase() && process.platform === 'win32'
    if (RESERVED_DIRS.has(oldName.toLowerCase())) throw new Error('不能移动保留目录')
    if (!(await exists(src))) throw new Error(`找不到项目：${oldName}`)
    if (await exists(dst) && !caseOnly) {
      throw Object.assign(new Error(`项目已存在：${newName}`), { statusCode: 409 })
    }
    const home = `${from}/${oldName}.md`
    const hasHome = await exists(join(rootDir, home))
    if (hasHome && newName !== oldName && !caseOnly && await exists(join(src, newName + '.md'))) {
      throw Object.assign(new Error(`项目内已存在同名文件：${newName}.md`), { statusCode: 409 })
    }

    const edits: Array<{ path: string; before: string; after: string }> = []
    if (status && hasHome) {
      const before = (await readVaultFile(home)).content
      edits.push({ path: `${to}/${newName}.md`, before, after: updateFrontmatterFields(before, { status }) })
    }
    const wikiDir = join(rootDir, 'wiki')
    const files = await readdir(wikiDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return []
    })
    for (const file of files) {
      if (!file.isFile() || !file.name.toLowerCase().endsWith('.md')) continue
      const path = 'wiki/' + file.name
      const before = (await readVaultFile(path)).content
      const after = rewriteProjectRefs(before, from, to)
      if (before !== after) edits.push({ path, before, after })
    }

    const move = async (a: string, b: string) => {
      if (!caseOnly) return rename(a, b)
      const tmp = join(dirname(a), '.life-wiki-rename-' + randomUUID())
      await rename(a, tmp)
      try { await rename(tmp, b) }
      catch (error) { await rename(tmp, a); throw error }
    }
    const undo: Array<() => Promise<void>> = []
    try {
      await mkdir(dirname(dst), { recursive: true })
      await move(src, dst)
      undo.push(() => move(dst, src))
      if (hasHome && newName !== oldName) {
        const oldHome = join(dst, oldName + '.md')
        const newHome = join(dst, newName + '.md')
        await move(oldHome, newHome)
        undo.push(() => move(newHome, oldHome))
      }
      for (const edit of edits) {
        await writeVaultFile(edit.path, edit.after, edit.before)
        undo.push(() => writeVaultFile(edit.path, edit.before, edit.after))
      }
    } catch (error) {
      const failures = []
      for (const restore of undo.reverse()) {
        try { await restore() } catch (e) { failures.push(e) }
      }
      if (failures.length) throw new AggregateError([error, ...failures], `项目移动回滚不完整，请核对 ${from}、${to} 和 Wiki 引用`)
      throw error
    } finally {
      invalidate()
    }
  }

  async function requireProject(name: string): Promise<string> {
    const safe = sanitizeSegment(name)
    const home = resolveVaultPath(rootDir, `projects/${safe}/${safe}.md`).absPath
    if (safe !== name || RESERVED_DIRS.has(safe.toLowerCase()) || !(await stat(home).catch(() => null))?.isFile()) {
      throw Object.assign(new Error('项目不存在、已改名或已归档，请刷新后重新选择项目'), { statusCode: 409 })
    }
    return safe
  }

  async function createTaskFile(projectName: string, dateStr?: string): Promise<string> {
    const safe = await requireProject(projectName)
    const date = dateStr ?? formatLocalDate(now())
    const relPath = `projects/${safe}/01_tasks/${date}.md`
    if (!(await exists(resolveVaultPath(rootDir, relPath).absPath))) {
      await writeVaultFile(relPath, '---\nstatus: todo\n---\n\n## 任务\n\n## 日志\n\n## 反思\n', null)
    }
    return relPath
  }

  async function scaffoldProjectSubdirs(projectName: string, decision: string) {
    const cur = now(), today = formatLocalDate(cur), week = formatIsoWeek(cur), base = `projects/${projectName}`
    await Promise.all(['01_tasks', '02_resources', '03_reviews', '04_outputs'].map((d) => mkdir(join(rootDir, base, d), { recursive: true })))
    const seed = async (rel: string, body: string) => { if (!(await exists(join(rootDir, rel)))) await writeVaultFile(rel, body, null) }
    await Promise.all([
      seed(`${base}/01_tasks/${today}.md`, `---\nstatus: doing\n---\n\n## 任务\n\n## 日志\n\n- 决定：${decision}\n\n## 反思\n`),
      seed(`${base}/02_resources/resources.md`, '# 资料登记\n\n'),
      seed(`${base}/03_reviews/${week}.md`, EMPTY_REVIEW),
      seed(`${base}/04_outputs/outputs.md`, '# 交付物登记\n\n'),
    ])
  }

  async function scanProjectFolder(baseRel: string, projectName: string, archived: boolean, dateStr: string, selectedWeek: string, weekRange: { start: string; end: string }) {
    const homepageRelPath = `${baseRel}/${projectName}.md`, homeAbs = join(rootDir, homepageRelPath)
    const homeHit = await readCached(cache, `home:${homeAbs}:${archived ? 1 : 0}`, homeAbs, async () => {
      const fm = parseFrontmatter(await readFile(homeAbs, 'utf8'))
      return {
        status: parseProjectStatus(fm.fields.status), area: fm.fields.area ?? '',
        created: fm.fields.created ?? fm.fields.start ?? '', deadline: fm.fields.deadline ?? '',
        timeframe: fm.fields.timeframe ?? '', idea: getSectionText(fm.lines, '想法'),
        goal: getSectionText(fm.lines, '目标'), plan: parsePlanItems(fm.lines),
        recurringTasks: archived ? [] : parseRecurringTasks(fm.lines),
      }
    })
    if (!homeHit) return null
    const h = homeHit.value, tasksRel = `${baseRel}/01_tasks`, reviewsRel = `${baseRel}/03_reviews`
    const [taskEntries, reviewEntries] = await Promise.all([
      readdir(join(rootDir, tasksRel)).catch(() => [] as string[]),
      readdir(join(rootDir, reviewsRel)).catch(() => [] as string[]),
    ])
    const dateFiles = taskEntries.map((name) => ({ name, date: DATE_FILE_RE.exec(name)?.[1] ?? '' })).filter((x) => x.date).sort((a, b) => b.name.localeCompare(a.name))
    const weekFiles = reviewEntries.map((name) => ({ name, week: WEEK_FILE_RE.exec(name)?.[1] ?? '' })).filter((x) => x.week).sort((a, b) => b.name.localeCompare(a.name))

    const [parsedTasks, loadedReviews] = await Promise.all([
      Promise.all(dateFiles.map(async (it) => {
        const relPath = `${tasksRel}/${it.name}`, abs = join(rootDir, relPath)
        const hit = await readCached(cache, `task:${abs}`, abs, async () => {
          const raw = await readFile(abs, 'utf8')
          const renamedRecurring: string[] = []
          for (const m of raw.matchAll(/^<!-- life-wiki:recurring (\S+) -->\r?$/gm)) renamedRecurring.push(m[1]!)
          return { parsed: parseTaskFile(raw), renamedRecurring }
        })
        return hit ? { date: it.date, relPath, mtimeMs: hit.mtimeMs, ...hit.value } : null
      })),
      Promise.all(weekFiles.map((it) => readReviewFile(rootDir, cache, projectName, it.week, `${reviewsRel}/${it.name}`))),
    ])

    const taskFiles: TaskFileSummary[] = [], formatWarnings: FormatWarning[] = [], renamedRecurring = new Set<string>()
    let todayParsed: ReturnType<typeof parseTaskFile> | null = null, todayExists = false
    let priorTaskFile: { date: string; relPath: string; tasks: TaskItem[] } | null = null
    let weekDone = 0, weekTotal = 0, weekMinutes = 0, latestTaskMtime = 0

    for (const item of parsedTasks) {
      if (!item) continue
      if (!taskFiles.length) latestTaskMtime = item.mtimeMs
      const { date: fileDate, relPath, parsed } = item
      if (!archived && !parsed.valid) formatWarnings.push({ projectName, date: fileDate, fileRelPath: relPath, issues: parsed.formatIssues })
      if (!archived && fileDate === dateStr) {
        todayExists = true; todayParsed = parsed
        for (const k of item.renamedRecurring) renamedRecurring.add(k)
      } else if (!archived && !priorTaskFile && fileDate < dateStr) {
        const age = diffDaysSigned(fileDate, dateStr)
        if (age !== null && age >= 1 && age <= 7) priorTaskFile = { date: fileDate, relPath, tasks: parsed.tasks }
      }
      const doneCount = parsed.tasks.filter((t) => t.checked).length
      if (!archived && fileDate >= weekRange.start && fileDate <= weekRange.end) {
        weekDone += doneCount; weekTotal += parsed.tasks.length; weekMinutes += parsed.totalMinutes
      }
      taskFiles.push({ date: fileDate, relPath, status: parsed.status, valid: parsed.valid, formatIssues: parsed.formatIssues, doneCount, totalCount: parsed.tasks.length, totalMinutes: parsed.totalMinutes })
    }

    const reviewFiles = loadedReviews.map((x) => x.review)
    const selectedWeekReview = reviewFiles.find((r) => r.week === selectedWeek) ?? null
    let todayGroup: ProjectTaskGroup | null = null
    if (!archived && (h.status === 'doing' || h.status === 'todo' || todayExists)) {
      const todayKeys = new Set((todayParsed?.tasks ?? []).map((t) => taskMatchKey(t.text)))
      const recKeys = new Set(h.recurringTasks.map((r) => taskMatchKey(r.text)))
      const carryOverTasks: CarryOverTaskItem[] = []
      if (priorTaskFile && (h.status === 'doing' || h.status === 'todo')) {
        for (const t of priorTaskFile.tasks) {
          if (t.checked) continue
          const key = taskMatchKey(t.text)
          if (!key || todayKeys.has(key) || recKeys.has(key)) continue
          const clean = stripTaskFromDate(stripTrailingDuration(stripTaskPriority(t.text))).trim()
          if (clean) carryOverTasks.push({ sourceDate: priorTaskFile.date, fromLabel: t.fromDate ?? priorTaskFile.date.slice(5), sourceRelPath: priorTaskFile.relPath, sourceLineIndex: t.lineIndex, text: clean, priority: t.priority })
        }
      }
      todayGroup = {
        projectName, projectStatus: h.status, area: h.area, fileRelPath: `${baseRel}/01_tasks/${dateStr}.md`,
        exists: todayExists, status: todayParsed?.status ?? null, valid: todayExists ? (todayParsed?.valid ?? false) : true,
        formatIssues: todayParsed?.formatIssues ?? [], tasks: todayParsed?.tasks ?? [], logs: todayParsed?.logs ?? [],
        reflections: todayParsed?.reflections ?? [], totalMinutes: todayParsed?.totalMinutes ?? 0,
        recurringTasks: h.recurringTasks.filter((t) => !renamedRecurring.has(encodeURIComponent(taskMatchKey(t.text)))),
        carryOverTasks,
      }
    }
    const latestTaskDate = taskFiles[0]?.date ?? null, latestReview = reviewFiles[0] ?? null
    const activityDate = [latestTaskDate ?? '', latestReview ? isoWeekDateRange(latestReview.week).start : '', /^\d{4}-\d{2}-\d{2}$/.test(h.created) ? h.created : ''].filter(Boolean).sort().at(-1) ?? ''
    return {
      card: {
        name: projectName, archived, homepageRelPath, status: h.status, area: h.area, created: h.created,
        deadline: h.deadline, timeframe: h.timeframe, idea: h.idea, goal: h.goal, plan: h.plan,
        nextStep: h.plan.find((p) => !p.checked)?.text ?? null, latestTaskDate,
        staleDays: latestTaskDate ? diffDays(latestTaskDate, dateStr) : null,
        latestReviewRelPath: latestReview?.relPath ?? null, latestReviewStatus: latestReview?.status ?? null,
        resourcesRelPath: `${baseRel}/02_resources/resources.md`, outputsRelPath: `${baseRel}/04_outputs/outputs.md`,
        taskFiles: taskFiles.slice(0, 14), reviewFiles: reviewFiles.slice(0, 10),
      } satisfies ProjectCard,
      activityKey: `${archived ? 'archived:' : ''}${projectName}`,
      activity: { activityDate, mtimeMs: Math.max(homeHit.mtimeMs, latestTaskMtime, loadedReviews[0]?.mtimeMs ?? 0) },
      formatWarnings, todayGroup,
      draftReviews: archived ? [] : reviewFiles.filter((r) => r.status === 'draft'),
      weeks: reviewFiles.map((r) => r.week),
      weekMetric: !archived && (h.status === 'doing' || weekTotal > 0 || selectedWeekReview)
        ? { projectName, doneTasks: weekDone, totalTasks: weekTotal, totalMinutes: weekMinutes, review: selectedWeekReview } satisfies WeekProjectMetrics
        : null,
    }
  }

  async function getSnapshot(dateStrInput?: string, weekStrInput?: string, includeKnowledge = true): Promise<BoardSnapshot> {
    const dateStr = dateStrInput ?? formatLocalDate(now())
    const weekStr = weekStrInput ?? formatIsoWeek(new Date(`${dateStr}T00:00:00`))
    const weekRange = isoWeekDateRange(weekStr)
    const inboxAbs = join(rootDir, 'inbox.md')
    const [areas, hasSampleData, diaries, wikiPages, rawEntries, git, projDirs, archDirs, inboxHit, ideaFiles] = await Promise.all([
      readAreas(rootDir, cache), hasSampleDataMarker(rootDir), scanAllDiaries(rootDir, cache),
      includeKnowledge ? scanWikiPages(rootDir, cache) : Promise.resolve<WikiPageSummary[]>([]),
      includeKnowledge ? scanRawEntries(rootDir, cache) : Promise.resolve<RawEntrySummary[]>([]),
      readGitStatusFast(rootDir, cache),
      readdir(join(rootDir, 'projects'), { withFileTypes: true }).catch(() => []),
      readdir(join(rootDir, 'projects', '99_archives'), { withFileTypes: true }).catch(() => []),
      readCached(cache, `inbox:${inboxAbs}`, inboxAbs, async () => parseInbox(await readFile(inboxAbs, 'utf8'))),
      readdir(join(rootDir, 'projects', '00_ideas')).catch(() => [] as string[]),
    ])
    if (rawEntries.length && wikiPages.length) {
      const norm = wikiPages.map((p) => ({ title: p.title, sources: p.sources.map((s) => s.replace(/\\/g, '/').replace(/^\/+/, '')) }))
      for (const r of rawEntries) {
        const pre = `${r.relPath}/`
        r.citedByWiki = norm.filter((p) => p.sources.some((s) => s === r.relPath || s === r.openRelPath || s.startsWith(pre))).map((p) => p.title)
      }
    }
    const [activeRes, archivedRes, ideasRes] = await Promise.all([
      Promise.all(projDirs.filter((e) => e.isDirectory() && !RESERVED_DIRS.has(e.name)).map((e) => scanProjectFolder(`projects/${e.name}`, e.name, false, dateStr, weekStr, weekRange))),
      Promise.all(archDirs.filter((e) => e.isDirectory()).map((e) => scanProjectFolder(`projects/99_archives/${e.name}`, e.name, true, dateStr, weekStr, weekRange))),
      Promise.all(ideaFiles.filter((f) => f.endsWith('.md')).map(async (file) => {
        const relPath = `projects/00_ideas/${file}`, abs = join(rootDir, relPath)
        const hit = await readCached(cache, `idea:${abs}`, abs, async () => {
          const fm = parseFrontmatter(await readFile(abs, 'utf8'))
          const cm = /\*\*做完能带来什么真实变化[：:]\*\*\s*(.+)/.exec(getSectionText(fm.lines, '动机'))
          const cr = fm.fields.created ?? fm.fields.start ?? ''
          return {
            created: /^\d{4}-\d{2}-\d{2}$/.test(cr) ? cr : '',
            item: { name: file.replace(/\.md$/i, ''), relPath, status: parseProjectStatus(fm.fields.status ?? 'idea'), idea: getSectionText(fm.lines, '想法'), judgment: getSectionText(fm.lines, '判断'), motivationChange: cm ? cm[1]!.trim() : '' } satisfies IdeaSummary,
          }
        })
        return hit ? { ...hit.value, mtimeMs: hit.mtimeMs } : null
      })),
    ])
    const projects: ProjectCard[] = [], archivedProjects: ProjectCard[] = [], todayGroups: ProjectTaskGroup[] = []
    const formatWarnings: FormatWarning[] = [], draftReviews: ReviewSummary[] = [], weekMetrics: WeekProjectMetrics[] = []
    const weeksSet = new Set<string>([weekStr]), actMap = new Map<string, { activityDate: string; mtimeMs: number }>()
    for (const r of [...activeRes, ...archivedRes]) {
      if (!r) continue
      actMap.set(r.activityKey, r.activity)
      for (const w of r.weeks) weeksSet.add(w)
      if (r.card.archived) archivedProjects.push(r.card)
      else {
        projects.push(r.card); formatWarnings.push(...r.formatWarnings); draftReviews.push(...r.draftReviews)
        if (r.todayGroup) todayGroups.push(r.todayGroup)
        if (r.weekMetric) weekMetrics.push(r.weekMetric)
      }
    }
    const cmpAct = (ka: string, na: string, kb: string, nb: string) => {
      const a = actMap.get(ka) ?? { activityDate: '', mtimeMs: 0 }, b = actMap.get(kb) ?? { activityDate: '', mtimeMs: 0 }
      return b.activityDate.localeCompare(a.activityDate) || b.mtimeMs - a.mtimeMs || na.localeCompare(nb, 'zh-CN')
    }
    projects.sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || cmpAct(a.name, a.name, b.name, b.name))
    archivedProjects.sort((a, b) => cmpAct(`archived:${a.name}`, a.name, `archived:${b.name}`, b.name))
    const rank = new Map(projects.map((p, i) => [p.name, i]))
    const rOf = (n: string) => rank.get(n) ?? Number.MAX_SAFE_INTEGER
    todayGroups.sort((a, b) => a.exists !== b.exists ? (a.exists ? -1 : 1) : rOf(a.projectName) - rOf(b.projectName) || STATUS_ORDER[a.projectStatus] - STATUS_ORDER[b.projectStatus] || a.projectName.localeCompare(b.projectName, 'zh-CN'))
    weekMetrics.sort((a, b) => rOf(a.projectName) - rOf(b.projectName) || a.projectName.localeCompare(b.projectName, 'zh-CN'))
    draftReviews.sort((a, b) => b.week.localeCompare(a.week) || rOf(a.projectName) - rOf(b.projectName) || a.projectName.localeCompare(b.projectName, 'zh-CN'))
    formatWarnings.sort((a, b) => b.date.localeCompare(a.date))
    const ideas = ideasRes.filter((x): x is NonNullable<typeof x> => x !== null).sort((a, b) => b.created.localeCompare(a.created) || b.mtimeMs - a.mtimeMs || a.item.name.localeCompare(b.item.name, 'zh-CN')).map((x) => x.item)
    const todayDiary: DiaryEntrySummary = diaries.find((d) => d.date === dateStr) ?? {
      date: dateStr, month: dateStr.slice(0, 7), exists: false, relPath: `raw/me/diary/${dateStr}.md`, isFolder: false, preview: '', content: '', entryCount: 0, images: [],
    }
    const inbox = inboxHit?.value ?? { items: [], proposals: [] }
    return {
      date: dateStr, week: weekStr, vaultRoot: rootDir, vaultName: basename(rootDir) || rootDir, areas, hasSampleData,
      today: { diary: todayDiary, groups: todayGroups, formatWarnings }, projects, archivedProjects, ideas,
      inbox: { relPath: 'inbox.md', items: inbox.items, proposals: inbox.proposals }, diaries,
      reviewCenter: { week: weekStr, weekRange, availableWeeks: [...weeksSet].sort((a, b) => b.localeCompare(a)), projectMetrics: weekMetrics, weekDiaries: diaries.filter((d) => d.date >= weekRange.start && d.date <= weekRange.end), draftReviews },
      knowledge: { wikiPages, rawEntries }, git,
    }
  }

  async function createIdea(title: string, ideaText: string): Promise<string> {
    const safe = sanitizeSegment(title.replace(/\.md$/i, '')), relPath = `projects/00_ideas/${safe}.md`
    if (await exists(resolveVaultPath(rootDir, relPath).absPath)) throw new Error(`想法已存在：${safe}`)
    const date = formatLocalDate(now())
    await writeVaultFile(relPath, buildProjectDoc({ status: 'idea', area: '', created: date, deadline: '', idea: ideaText.trim() || safe, judgment: `再想想：待补充动机与认知。（${date}）` }), null)
    return relPath
  }

  async function addTask(projectName: string, text: string, dateStr?: string, priority: TaskPriority = 'medium'): Promise<string> {
    const cleaned = stripTaskPriority(text.trim())
    if (!cleaned) throw new Error('任务内容不能为空')
    const relPath = await createTaskFile(projectName, dateStr)
    await modifyVaultFile(relPath, (c) => appendLineToSection(c, '任务', `- [ ] [${priorityToLabel(priority)}] ${cleaned}`))
    return relPath
  }

  const deleteInboxItem = (lineIndex: number) => mutateLine('inbox.md', lineIndex, 'inbox', (l) => {
    if (!/^\s*-\s+\[[ xX]\]\s+/.test(l[lineIndex]!)) throw new Error('Target line is not an inbox checklist item')
    l.splice(lineIndex, 1)
  })

  const readInboxClean = async (lineIndex: number) => {
    const line = splitLines((await readVaultFile('inbox.md')).content).lines[lineIndex]
    if (!line) throw new Error(`Invalid inbox line index: ${lineIndex}`)
    return line.trim().replace(/^-\s+\[[ xX]\]\s+/, '').replace(/^\d{4}-\d{2}-\d{2}\s+/, '').trim()
  }

  return {
    rootDir,
    withLineGuard: (lg) => createLifeWikiEngine(rootDir, { now, lineGuard: lg }, cache),
    getSnapshot, readFile: readVaultFile, writeFile: writeVaultFile,
    async readBinaryFile(relPath) {
      const { absPath } = resolveVaultPath(rootDir, relPath)
      return { buffer: await readFile(absPath), mime: MIME_BY_EXT[extname(absPath).toLowerCase()] ?? 'application/octet-stream' }
    },
    createTaskFile, createIdea, addTask, deleteInboxItem,
    toggleTask: (p, i, m) => mutateLine(p, i, 'task', (l) => { l[i] = toggleCheckboxLine(l[i]!, m) }),
    setTaskMinutes: (p, i, m) => mutateLine(p, i, 'task', (l) => { l[i] = setCheckboxMinutes(l[i]!, m) }),
    setTaskPriority: (p, i, pr) => mutateLine(p, i, 'task', (l) => { l[i] = setCheckboxPriority(l[i]!, pr) }),
    updateTaskText: (p, i, t) => mutateLine(p, i, 'task', (l) => { l[i] = setCheckboxText(l[i]!, t) }),
    deleteTask: (p, i) => mutateLine(p, i, 'task', (l) => { if (!/^\s*-\s+\[[ xX]\]\s+/.test(l[i]!)) throw new Error('Target line is not a task checklist item'); l.splice(i, 1) }),

    async setRecurringTask(projectName, text, priority, enabled) {
      const safe = sanitizeSegment(projectName), clean = stripTaskFromDate(stripTrailingDuration(stripTaskPriority(text))).trim()
      if (!clean) throw new Error('任务内容不能为空')
      const key = taskMatchKey(clean)
      await modifyVaultFile(`projects/${safe}/${safe}.md`, (c) => {
        const cur = parseRecurringTasks(splitLines(c).lines)
        const next: RecurringTaskItem[] = enabled
          ? cur.some((it) => taskMatchKey(it.text) === key) ? cur.map((it) => (taskMatchKey(it.text) === key ? { text: clean, priority } : it)) : [...cur, { text: clean, priority }]
          : cur.filter((it) => taskMatchKey(it.text) !== key)
        return updateRecurringTasksSection(c, next)
      })
    },

    async materializeRecurringTask(projectName, text, priority, dateStr, opts) {
      const clean = stripTaskFromDate(stripTrailingDuration(stripTaskPriority(text))).trim()
      if (!clean) throw new Error('任务内容不能为空')
      const relPath = await createTaskFile(projectName, dateStr), key = taskMatchKey(clean)
      await modifyVaultFile(relPath, (c) => {
        const existing = parseTaskFile(c).tasks.find((t) => taskMatchKey(t.text) === key)
        let next: string
        if (existing) {
          const { lines, eol } = splitLines(c)
          let line = lines[existing.lineIndex]!
          if (opts?.checked !== undefined && existing.checked !== opts.checked) line = toggleCheckboxLine(line, opts.minutes ?? undefined)
          else if (opts?.minutes !== undefined) line = setCheckboxMinutes(line, opts.minutes)
          lines[existing.lineIndex] = line
          next = joinLines(lines, eol)
        } else {
          const ms = typeof opts?.minutes === 'number' && Number.isFinite(opts.minutes) && opts.minutes > 0 ? `（${Math.round(opts.minutes)} min）` : ''
          next = appendLineToSection(c, '任务', `- [${opts?.checked ? 'x' : ' '}] [${priorityToLabel(priority)}] ${clean}${ms}`)
        }
        const oldKey = opts?.originalText && taskMatchKey(opts.originalText)
        if (oldKey && oldKey !== key) {
          const marker = `<!-- life-wiki:recurring ${encodeURIComponent(oldKey)} -->`
          if (!splitLines(next).lines.includes(marker)) next = appendLineToSection(next, '任务', marker)
        }
        return next
      })
      return relPath
    },

    async carryOverTasks(projectName, dateStr, items) {
      const safe = sanitizeSegment(projectName), srcFiles = new Map<string, TaskItem[]>()
      for (const item of items) {
        const age = diffDaysSigned(item.sourceDate, dateStr)
        if (age === null || age < 1 || age > 7) throw new Error('顺延来源日期已失效，请刷新')
        if (!srcFiles.has(item.sourceDate)) srcFiles.set(item.sourceDate, parseTaskFile((await readVaultFile(`projects/${safe}/01_tasks/${item.sourceDate}.md`)).content).tasks)
        const t = srcFiles.get(item.sourceDate)!.find((x) => x.lineIndex === item.sourceLineIndex)
        if (!t || t.checked || taskMatchKey(t.text) !== taskMatchKey(item.text) || t.priority !== item.priority || (t.fromDate ?? item.sourceDate.slice(5)) !== item.fromLabel) {
          throw new Error('来源任务已变更，请刷新后再顺延')
        }
      }
      const valid = items.map((it) => ({ clean: stripTaskFromDate(stripTrailingDuration(stripTaskPriority(it.text))).trim(), priority: it.priority, fromLabel: /^\d{2}-\d{2}$/.test(it.fromLabel.trim()) ? it.fromLabel.trim() : dateStr.slice(5) })).filter((it) => it.clean)
      if (!valid.length) throw new Error('没有可顺延的任务')
      const relPath = await createTaskFile(safe, dateStr)
      await modifyVaultFile(relPath, (base) => {
        let next = base
        const keys = new Set(parseTaskFile(base).tasks.map((t) => taskMatchKey(t.text)))
        for (const it of valid) {
          const k = taskMatchKey(it.clean)
          if (!k || keys.has(k)) continue
          keys.add(k)
          next = appendLineToSection(next, '任务', `- [ ] [${priorityToLabel(it.priority)}] ${it.clean}（来自 ${it.fromLabel}）`)
        }
        return next
      })
      return relPath
    },

    updateTaskFileStatus: (p, status) => modifyVaultFile(p, (c) => updateFrontmatterFields(c, { status })),
    async appendTaskEntry(relPath, section, text) {
      const c = text.trim()
      if (!c) throw new Error('内容不能为空')
      await modifyVaultFile(relPath, (body) => appendLineToSection(body, section === 'log' ? '日志' : '反思', c.startsWith('- ') ? c : `- ${c}`))
    },

    async promoteIdeaToProject(ideaName, opts) {
      const safe = sanitizeSegment(ideaName.replace(/\.md$/i, '')), oldRel = `projects/00_ideas/${safe}.md`, newDir = resolveVaultPath(rootDir, `projects/${safe}`).absPath
      if (await exists(newDir)) throw new Error(`项目已存在：${safe}`)
      const { content: orig } = await readVaultFile(oldRel), today = formatLocalDate(now())
      let updated = updateFrontmatterFields(orig, { status: 'doing', area: opts.area.trim(), created: (opts.created ?? today).trim(), deadline: (opts.deadline ?? '').trim() })
      if (opts.goal?.trim()) updated = replaceSectionBody(updated, '目标', [opts.goal.trim()])
      if (!getSectionText(splitLines(updated).lines, '判断').startsWith('做')) updated = replaceSectionBody(updated, '判断', [`做：经评估正式立项。（${today}）`])
      const newHome = `projects/${safe}/${safe}.md`
      await mkdir(newDir, { recursive: true })
      await writeVaultFile(newHome, updated, null)
      await rm(resolveVaultPath(rootDir, oldRel).absPath, { force: true })
      invalidate()
      await scaffoldProjectSubdirs(safe, `立项「${safe}」，从想法转为正式项目。`)
      return newHome
    },

    async cancelIdea(ideaName, reason) {
      const safe = sanitizeSegment(ideaName.replace(/\.md$/i, '')), oldRel = `projects/00_ideas/${safe}.md`
      const { content: orig } = await readVaultFile(oldRel), today = formatLocalDate(now())
      const updated = replaceSectionBody(updateFrontmatterFields(orig, { status: 'cancel' }), '判断', [`不做：${reason?.trim() || '经评估暂不值得投入'}。（${today}）`])
      await mkdir(resolveVaultPath(rootDir, 'projects/99_archives').absPath, { recursive: true })
      let archiveRel = ''
      for (let n = 1; ; n += 1) {
        archiveRel = `projects/99_archives/${safe}${n === 1 ? '' : ` (${n})`}.md`
        try { await writeFile(resolveVaultPath(rootDir, archiveRel).absPath, updated, { flag: 'wx', encoding: 'utf8' }); break }
        catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err }
      }
      await rm(resolveVaultPath(rootDir, oldRel).absPath, { force: true })
      invalidate()
      return archiveRel
    },

    async createProject(opts) {
      const safe = sanitizeSegment(opts.name)
      if (RESERVED_DIRS.has(safe.toLowerCase())) throw new Error(`保留目录名不可使用：${safe}`)
      if (await exists(resolveVaultPath(rootDir, `projects/${safe}`).absPath)) throw new Error(`项目已存在：${safe}`)
      const today = formatLocalDate(now()), homeRel = `projects/${safe}/${safe}.md`
      await writeVaultFile(homeRel, buildProjectDoc({ status: 'doing', area: opts.area.trim(), created: (opts.created ?? today).trim(), deadline: (opts.deadline ?? '').trim(), idea: opts.idea?.trim() || safe, judgment: `做：直接立项开始推进。（${today}）`, goal: opts.goal?.trim() || '' }), null)
      await scaffoldProjectSubdirs(safe, `立项「${safe}」。`)
      return homeRel
    },

    async archiveProject(projectName, finalStatus) {
      const name = sanitizeSegment(projectName)
      const to = `projects/99_archives/${name}`
      await moveProject(`projects/${name}`, to, finalStatus)
      return to
    },

    async restoreProject(projectName) {
      const name = sanitizeSegment(projectName)
      const to = `projects/${name}`
      await moveProject(`projects/99_archives/${name}`, to, 'doing')
      return to
    },

    async renameProject(projectName, newName) {
      const safeOld = sanitizeSegment(projectName)
      if (RESERVED_DIRS.has(safeOld.toLowerCase())) throw new Error(`保留目录不可重命名：${safeOld}`)
      const trimmed = newName.trim()
      if (!trimmed) throw new Error('项目名称不能为空')
      if (/[<>:"/\\|?*\x00-\x1F]/.test(trimmed)) throw new Error('项目名称不能包含特殊字符 <>:"/\\|?*')
      if (trimmed.endsWith('.')) throw new Error('项目名称不能以点号结尾')
      const safeNew = sanitizeSegment(trimmed)
      if (RESERVED_DIRS.has(safeNew.toLowerCase())) throw new Error(`保留目录名不可使用：${safeNew}`)
      if (safeOld !== safeNew) await moveProject(`projects/${safeOld}`, `projects/${safeNew}`)
      else await requireProject(safeOld)
      return { name: safeNew, relPath: `projects/${safeNew}/${safeNew}.md` }
    },

    async updateProjectMeta(projectName, patch, expectedGoal) {
      const safe = sanitizeSegment(projectName)
      await modifyVaultFile(`projects/${safe}/${safe}.md`, (c) => {
        if (patch.goal !== undefined && expectedGoal !== undefined &&
            getSectionText(splitLines(c).lines, '目标') !== expectedGoal) {
          throw Object.assign(new Error('项目目标已在其他地方更新，请保留草稿，刷新后对照最新目标'), { statusCode: 409 })
        }
        const upd: Record<string, string> = {}
        for (const k of ['status', 'area', 'created', 'deadline', 'timeframe'] as const) if (patch[k] !== undefined) upd[k] = patch[k]!
        let next = Object.keys(upd).length ? updateFrontmatterFields(c, upd) : c
        if (patch.goal !== undefined) next = replaceSectionBody(next, '目标', [patch.goal.trim()])
        return next
      })
    },

    togglePlanItem: (p, i) => { const s = sanitizeSegment(p); return mutateLine(`projects/${s}/${s}.md`, i, 'plan', (l) => { l[i] = toggleCheckboxLine(l[i]!) }) },
    async addPlanItem(projectName, text) {
      const cleaned = text.trim()
      if (!cleaned) throw new Error('计划内容不能为空')
      const safe = sanitizeSegment(projectName)
      await modifyVaultFile(`projects/${safe}/${safe}.md`, (c) => {
        const parsed = splitLines(c), sec = findSection(parsed.lines, '计划')
        let base = c
        if (sec) {
          const filtered = [...parsed.lines]
          let removed = false
          for (let i = sec.endLine - 1; i >= sec.startLine; i -= 1) {
            const m = /^-\s+\[[ xX]\]\s*(.*)$/.exec((filtered[i] ?? '').trim())
            if (m && !m[1]!.replace(/^\d+[.、]\s*/, '').trim()) { filtered.splice(i, 1); removed = true }
          }
          if (removed) base = joinLines(filtered, parsed.eol)
        }
        const n = parsePlanItems(splitLines(base).lines).length + 1
        return appendLineToSection(base, '计划', `- [ ] ${/^\d+\.\s+/.test(cleaned) ? cleaned : `${n}. ${cleaned}`}`)
      })
    },

    async addInboxItem(text, dateStr) {
      const c = text.trim()
      if (!c) throw new Error('收件箱内容不能为空')
      const existing = await readUtf8IfExists(join(rootDir, 'inbox.md'))
      const line = /^- \[[ xX]\] /.test(c) ? c : `- [ ] ${dateStr ?? formatLocalDate(now())} ${c}`
      await writeVaultFile('inbox.md', appendLineToSection(existing ?? '# Inbox\n\n## 待处理\n\n## 提议\n', '待处理', line), existing)
    },
    toggleInboxItem: (i) => mutateLine('inbox.md', i, 'inbox', (l) => { l[i] = toggleCheckboxLine(l[i]!) }),
    async inboxToIdea(i, titleOverride) {
      const cleaned = await readInboxClean(i)
      const p = await createIdea(sanitizeSegment((titleOverride?.trim() || cleaned.slice(0, 24)).replace(/\.md$/i, '')), cleaned)
      await deleteInboxItem(i)
      return p
    },
    async inboxToTask(i, projectName, dateStr) {
      const p = await addTask(projectName, await readInboxClean(i), dateStr)
      await deleteInboxItem(i)
      return p
    },

    async generateWeeklyReviewDraft(projectName, weekStrInput) {
      const safe = await requireProject(projectName), weekStr = weekStrInput ?? formatIsoWeek(now()), range = isoWeekDateRange(weekStr)
      const tasksDir = resolveVaultPath(rootDir, `projects/${safe}/01_tasks`).absPath
      const files = (await readdir(tasksDir).catch(() => [] as string[])).filter((f) => DATE_FILE_RE.test(f) && f.slice(0, 10) >= range.start && f.slice(0, 10) <= range.end).sort()
      const items: string[] = []
      let totalMinutes = 0
      for (const raw of await Promise.all(files.map((f) => readUtf8IfExists(join(tasksDir, f))))) {
        const parsed = parseTaskFile(raw ?? '')
        totalMinutes += parsed.totalMinutes
        for (const t of parsed.tasks) items.push(`${items.length + 1}. ${t.checked ? '✅' : '❌'} ${t.text}`)
      }
      const hrs = totalMinutes >= 60 ? `${(totalMinutes / 60).toFixed(1)} 小时（${totalMinutes} 分钟）` : `${totalMinutes} 分钟（${(totalMinutes / 60).toFixed(1)} 小时）`
      const relPath = `projects/${safe}/03_reviews/${weekStr}.md`
      const body = `---\nstatus: draft\n---\n\n## 本周进展（${range.start.slice(5)} ~ ${range.end.slice(5)}）\n\n${(items.length ? items : ['1. （本周暂无已记录任务）']).join('\n')}\n\n本周投入：${hrs}\n\n## 问题与反思\n\n## 下周重点\n\n1. \n`
      const { absPath } = resolveVaultPath(rootDir, relPath)
      await mkdir(dirname(absPath), { recursive: true })
      try { await writeFile(absPath, body, { encoding: 'utf8', flag: 'wx' }); invalidate(absPath) }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
        const ex = await readFile(absPath, 'utf8')
        if (isEmptyReview(ex)) await writeVaultFile(relPath, body, ex)
      }
      return relPath
    },

    updateReview: (relPath, patch) => modifyVaultFile(relPath, (c) => {
      let next = patch.status !== undefined ? updateFrontmatterFields(c, { status: patch.status }) : c
      if (patch.nextWeek !== undefined) {
        const nums = patch.nextWeek.map((s) => s.trim()).filter(Boolean).map((s, i) => `${i + 1}. ${s.replace(/^\d+\.\s*/, '')}`)
        next = replaceSectionBody(next, '下周重点', nums.length ? nums : ['1. '], ['下周'])
      }
      return next
    }),

    async appendDiary(text, dateStr, timeStr) {
      const v = text.trim()
      if (!v) throw new Error('日记内容不能为空')
      const cur = now(), date = dateStr ?? formatLocalDate(cur), time = timeStr ?? formatLocalTime(cur)
      const isDir = (await stat(join(rootDir, 'raw', 'me', 'diary', date)).catch(() => null))?.isDirectory()
      let relPath = `raw/me/diary/${date}.md`
      if (isDir) {
        const files = await readdir(join(rootDir, 'raw', 'me', 'diary', date))
        const md = files.includes('日记.md') ? '日记.md' : files.find((f) => f.endsWith('.md'))
        relPath = `raw/me/diary/${date}/${md ?? '日记.md'}`
      }
      const ex = await readUtf8IfExists(join(rootDir, relPath))
      if (ex === null) { await writeVaultFile(relPath, `---\ndate: ${date}\n---\n\n## ${time}\n\n${v}\n`, null); return relPath }
      const eol = ex.includes('\r\n') ? '\r\n' : '\n'
      await writeVaultFile(relPath, `${ex.replace(/\s+$/, '')}${eol}${eol}## ${time}${eol}${eol}${v}${eol}`, ex)
      return relPath
    },

    async createWikiPage(title, body, sources = []) {
      const safe = sanitizeSegment(title.replace(/\.md$/i, '')), relPath = `wiki/${safe}.md`
      if (await exists(resolveVaultPath(rootDir, relPath).absPath)) throw new Error(`知识页已存在：${safe}`)
      const today = formatLocalDate(now()), srcBlock = sources.length ? ['sources:', ...sources.map((s) => `  - ${s}`)].join('\n') : 'sources: []'
      await writeVaultFile(relPath, `---\ntitle: ${safe}\nupdated: ${today}\n${srcBlock}\n---\n\n# ${safe}\n\n${body.trim()}\n`, null)
      const summary = body.trim().split(/\r?\n/)[0]?.slice(0, 48) || '新建知识页'
      const appendSimple = async (rel: string, fallback: string, build: (eol: string) => string) => {
        const orig = await readUtf8IfExists(join(rootDir, rel)), base = orig ?? fallback, eol = base.includes('\r\n') ? '\r\n' : '\n'
        await writeVaultFile(rel, `${base.replace(/\s+$/, '')}${build(eol)}`, orig)
      }
      await appendSimple('wiki/index.md', '# Wiki 目录\n', (e) => `${e}- [${safe}](${safe}.md)：${summary}${e}`)
      await appendSimple('wiki/log.md', '# Wiki 处理记录\n', (e) => `${e}${e}## ${today} create | ${safe}${e}${e}在 Life Wiki 界面新建知识页 [${safe}](${safe}.md)。${e}`)
      return relPath
    },

    async updateAreas(areasInput) {
      const cleaned = [...new Set(areasInput.map((a) => a.trim()).filter(Boolean))]
      if (!cleaned.length) throw new Error('至少保留一个领域')
      const orig = await readUtf8IfExists(join(rootDir, 'system/schema.md')), { lines, eol } = splitLines(orig ?? '# 知识库规则\n\n领域清单：\n')
      const idx = lines.findIndex((l) => l.trim().startsWith('领域清单')), bullets = cleaned.map((a) => `- ${a}`)
      let next: string
      if (idx === -1) next = joinLines([...lines, '', '## 领域清单', '', '领域清单：', ...bullets, ''], eol)
      else {
        let end = idx + 1
        while (end < lines.length && (!(lines[end] ?? '').trim() || /^-\s+/.test((lines[end] ?? '').trim()))) {
          if (!(lines[end] ?? '').trim() && end > idx + 1) break
          end += 1
        }
        lines.splice(idx + 1, end - (idx + 1), ...bullets)
        next = joinLines(lines, eol)
      }
      await writeVaultFile('system/schema.md', next, orig)
      return cleaned
    },

    async commitSnapshot(message) {
      const status = await readGitStatusNow(rootDir)
      if (!status.isRepo) return { committed: false, summary: '当前目录未启用本地 Git' }
      if (status.dirtyCount === 0) {
        cache.git = { isRepo: true, dirtyCount: 0, fetchedAt: Date.now(), stale: false, inFlight: null }
        return { committed: false, summary: '没有待提交的改动' }
      }
      const { stdout: stagedBot } = await execFileAsync('git', ['diff', '--cached', '--name-only', '--', ':(icase).agent'], { cwd: rootDir, windowsHide: true })
      if (stagedBot.trim()) throw new Error('暂存区包含 DSH 程序数据，请先从暂存区移除后再提交快照')
      await execFileAsync('git', ['add', '-A', '--', '.', ':(exclude,icase,glob)[.]agent/**'], { cwd: rootDir, windowsHide: true })
      await execFileAsync('git', ['commit', '-m', message?.trim() || `[Life Wiki] 手动提交快照 (${formatLocalDate(now())})`], { cwd: rootDir, windowsHide: true })
      const hash = (await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], { cwd: rootDir, windowsHide: true })).stdout.trim()
      cache.git = { isRepo: true, dirtyCount: 0, fetchedAt: Date.now(), stale: false, inFlight: null }
      return { committed: true, hash, summary: `已提交快照 ${hash}` }
    },
  }
}
