import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import {
  access,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type {
  BoardSnapshot,
  CarryOverTaskItem,
  CommitResult,
  DiaryEntrySummary,
  FormatWarning,
  IdeaSummary,
  ProjectCard,
  ProjectStatus,
  ProjectTaskGroup,
  RawEntryFile,
  RawEntrySummary,
  RecurringTaskItem,
  ReviewStatus,
  ReviewSummary,
  TaskFileStatus,
  TaskFileSummary,
  TaskItem,
  TaskPriority,
  WeekProjectMetrics,
  WikiPageSummary,
} from '../shared/types.ts'
import {
  DURATION_SUFFIX_RE,
  stripTaskFromDate,
  taskMatchKey,
} from '../shared/taskFormat.ts'
import {
  appendLineToSection,
  diffDays,
  findAnySection,
  findSection,
  formatIsoWeek,
  formatLocalDate,
  formatLocalTime,
  getSectionText,
  isoWeekDateRange,
  joinLines,
  parseFrontmatter,
  parseFrontmatterList,
  parseInbox,
  parsePlanItems,
  parseProjectStatus,
  parseRecurringTasks,
  parseReviewStatus,
  parseTaskFile,
  priorityToLabel,
  replaceSectionBody,
  resolveVaultPath,
  setCheckboxMinutes,
  setCheckboxPriority,
  setCheckboxText,
  splitLines,
  stripTaskPriority,
  toggleCheckboxLine,
  updateFrontmatterFields,
  updateRecurringTasksSection,
} from './markdown.ts'
import { DEFAULT_AREAS, hasSampleDataMarker } from './scaffold.ts'

const EMPTY_REVIEW = [
  '---',
  'status: draft',
  '---',
  '',
  '## 本周进展',
  '',
  '本周投入：0 小时',
  '',
  '## 问题与反思',
  '',
  '## 下周重点',
  '',
].join('\n')

const execFileAsync = promisify(execFile)

const RESERVED_PROJECT_DIRS = new Set(['00_ideas', '99_archives'])
const DATE_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.md$/
const DATE_DIR_RE = /^(\d{4}-\d{2}-\d{2})$/
const WEEK_FILE_RE = /^(\d{4}-W\d{2})\.md$/
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'])

const STATUS_SORT_ORDER: Record<ProjectStatus, number> = {
  doing: 0,
  todo: 1,
  pause: 2,
  idea: 3,
  done: 4,
  cancel: 5,
}

export interface LifeWikiEngineOptions {
  lineGuard?: { index: number; rawLine: string; relPath: string }
  now?: () => Date
}

export interface LifeWikiEngine {
  readonly rootDir: string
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
  setRecurringTask(
    projectName: string,
    text: string,
    priority: TaskPriority,
    enabled: boolean,
  ): Promise<void>
  materializeRecurringTask(
    projectName: string,
    text: string,
    priority: TaskPriority,
    dateStr?: string,
    opts?: { checked?: boolean; minutes?: number | null; originalText?: string },
  ): Promise<string>
  carryOverTasks(
    projectName: string,
    dateStr: string,
    items: Array<{ text: string; priority: TaskPriority; fromLabel: string; sourceDate: string; sourceLineIndex: number }>,
  ): Promise<string>
  addTask(
    projectName: string,
    text: string,
    dateStr?: string,
    priority?: TaskPriority,
  ): Promise<string>
  updateTaskFileStatus(relPath: string, status: TaskFileStatus): Promise<void>
  appendTaskEntry(relPath: string, section: 'log' | 'reflection', text: string): Promise<void>
  createIdea(title: string, ideaText: string): Promise<string>
  promoteIdeaToProject(
    ideaName: string,
    opts: { area: string; created?: string; deadline?: string; timeframe?: string; goal?: string },
  ): Promise<string>
  cancelIdea(ideaName: string, reason?: string): Promise<string>
  createProject(opts: {
    name: string
    area: string
    created?: string
    deadline?: string
    timeframe?: string
    idea?: string
    goal?: string
  }): Promise<string>
  archiveProject(projectName: string, finalStatus: 'done' | 'cancel'): Promise<string>
  restoreProject(projectName: string): Promise<string>
  renameProject(projectName: string, newName: string): Promise<{ name: string; relPath: string }>
  updateProjectMeta(
    projectName: string,
    patch: {
      status?: ProjectStatus
      area?: string
      created?: string
      deadline?: string
      timeframe?: string
      goal?: string
    },
  ): Promise<void>
  togglePlanItem(projectName: string, lineIndex: number): Promise<void>
  addPlanItem(projectName: string, text: string): Promise<void>
  addInboxItem(text: string, dateStr?: string): Promise<void>
  toggleInboxItem(lineIndex: number): Promise<void>
  deleteInboxItem(lineIndex: number): Promise<void>
  inboxToIdea(lineIndex: number, titleOverride?: string): Promise<string>
  inboxToTask(lineIndex: number, projectName: string, dateStr?: string): Promise<string>
  generateWeeklyReviewDraft(projectName: string, weekStr?: string): Promise<string>
  updateReview(
    relPath: string,
    patch: { nextWeek?: string[]; status?: ReviewStatus },
  ): Promise<void>
  appendDiary(text: string, dateStr?: string, timeStr?: string): Promise<string>
  createWikiPage(title: string, body: string, sources?: string[]): Promise<string>
  updateAreas(areas: string[]): Promise<string[]>
  commitSnapshot(message?: string): Promise<CommitResult>
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p)
    return true
  } catch {
    return false
  }
}

async function readUtf8IfExists(p: string): Promise<string | null> {
  try {
    return await readFile(p, 'utf8')
  } catch {
    return null
  }
}

export function sanitizeSegment(name: string): string {
  const cleaned = name.trim().replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error(`非法名称：${name}`)
  }
  return cleaned
}

function mimeForExt(ext: string): string {
  switch (ext.toLowerCase()) {
    case '.png':
      return 'image/png'
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg'
    case '.webp':
      return 'image/webp'
    case '.gif':
      return 'image/gif'
    case '.svg':
      return 'image/svg+xml'
    case '.pdf':
      return 'application/pdf'
    default:
      return 'application/octet-stream'
  }
}

async function readAreas(rootDir: string): Promise<string[]> {
  const schema = await readUtf8IfExists(join(rootDir, 'system', 'schema.md'))
  if (!schema) return [...DEFAULT_AREAS]
  const { lines } = splitLines(schema)
  const idx = lines.findIndex((l) => l.trim().startsWith('领域清单'))
  if (idx === -1) return [...DEFAULT_AREAS]
  const areas: string[] = []
  for (let i = idx + 1; i < lines.length; i += 1) {
    const line = (lines[i] ?? '').trim()
    if (!line) {
      if (areas.length > 0) break
      continue
    }
    const m = /^-\s+(.+)$/.exec(line)
    if (!m) break
    areas.push(m[1]!.trim())
  }
  return areas.length > 0 ? areas : [...DEFAULT_AREAS]
}

async function scanAllDiaries(rootDir: string): Promise<DiaryEntrySummary[]> {
  const diaryDir = join(rootDir, 'raw', 'me', 'diary')
  if (!(await exists(diaryDir))) return []
  const entries = await readdir(diaryDir, { withFileTypes: true })
  const byDate = new Map<string, DiaryEntrySummary>()

  for (const entry of entries) {
    if (entry.isDirectory()) {
      const m = DATE_DIR_RE.exec(entry.name)
      if (!m) continue
      const date = m[1]!
      const folderAbs = join(diaryDir, entry.name)
      const files = await readdir(folderAbs)
      const images = files
        .filter((f) => IMAGE_EXTS.has(extname(f).toLowerCase()))
        .sort()
        .map((f) => `raw/me/diary/${date}/${f}`)
      const mdFile = files.includes('日记.md')
        ? '日记.md'
        : files.find((f) => f.endsWith('.md'))
      const relPath = `raw/me/diary/${date}/${mdFile ?? '日记.md'}`
      const content = (await readUtf8IfExists(join(rootDir, relPath))) ?? ''
      byDate.set(date, summarizeDiary(date, relPath, true, content, images))
    } else {
      const m = DATE_FILE_RE.exec(entry.name)
      if (!m) continue
      const date = m[1]!
      if (byDate.has(date)) continue
      const relPath = `raw/me/diary/${entry.name}`
      const content = (await readUtf8IfExists(join(rootDir, relPath))) ?? ''
      byDate.set(date, summarizeDiary(date, relPath, false, content, []))
    }
  }

  return [...byDate.values()].sort((a, b) => b.date.localeCompare(a.date))
}

function summarizeDiary(
  date: string,
  relPath: string,
  isFolder: boolean,
  content: string,
  images: string[],
): DiaryEntrySummary {
  const fm = parseFrontmatter(content)
  const bodyLines = fm.lines.slice(fm.bodyStartLine)
  const timeHeadings = bodyLines.filter((l) => /^##\s+\d{1,2}:\d{2}/.test(l.trim()))
  const plainLines = bodyLines
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('## ') && !l.startsWith('!['))
  const entryCount = timeHeadings.length > 0 ? timeHeadings.length : plainLines.length > 0 ? 1 : 0
  const preview = plainLines.slice(-2).join(' ').slice(0, 160)
  return {
    date,
    month: date.slice(0, 7),
    exists: true,
    relPath,
    isFolder,
    preview,
    content,
    entryCount,
    images,
  }
}

async function readReviewFile(
  rootDir: string,
  projectName: string,
  week: string,
  relPath: string,
): Promise<ReviewSummary> {
  const content = (await readUtf8IfExists(join(rootDir, relPath))) ?? ''
  const fm = parseFrontmatter(content)
  const status = parseReviewStatus(fm.fields.status)

  const thisWeekSec = findAnySection(fm.lines, ['本周进展', '本周'])
  const summaryLines: string[] = []
  let totalHoursText = ''
  if (thisWeekSec) {
    for (let i = thisWeekSec.startLine; i < thisWeekSec.endLine; i += 1) {
      const t = (fm.lines[i] ?? '').trim()
      if (!t) continue
      if (t.startsWith('本周投入')) totalHoursText = t
      else summaryLines.push(t)
    }
  }

  const nextSec = findAnySection(fm.lines, ['下周重点', '下周'])
  const nextWeekItems: string[] = []
  if (nextSec) {
    for (let i = nextSec.startLine; i < nextSec.endLine; i += 1) {
      const t = (fm.lines[i] ?? '').trim()
      if (!t) continue
      const stripped = t.replace(/^\d+\.\s*/, '').replace(/^-\s*/, '').trim()
      if (stripped) nextWeekItems.push(stripped)
    }
  }

  return {
    projectName,
    week,
    relPath,
    status,
    summaryLines: summaryLines.slice(0, 10),
    totalHoursText,
    nextWeekItems,
  }
}

async function scanWikiPages(rootDir: string): Promise<WikiPageSummary[]> {
  const wikiDir = join(rootDir, 'wiki')
  if (!(await exists(wikiDir))) return []
  const files = (await readdir(wikiDir))
    .filter((f) => f.endsWith('.md') && f !== 'index.md' && f !== 'log.md')
    .sort((a, b) => a.localeCompare(b, 'zh-CN'))

  const pages: WikiPageSummary[] = []
  for (const file of files) {
    const relPath = `wiki/${file}`
    const content = (await readUtf8IfExists(join(rootDir, relPath))) ?? ''
    const fm = parseFrontmatter(content)
    const sources = parseFrontmatterList(content, 'sources')
    const bodyLines = fm.lines
      .slice(fm.bodyStartLine)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('#') && !l.startsWith('>'))
    pages.push({
      title: fm.fields.title || file.replace(/\.md$/i, ''),
      relPath,
      updated: fm.fields.updated || '',
      sources,
      excerpt: bodyLines.slice(0, 2).join(' ').slice(0, 150),
    })
  }
  return pages.sort(
    (a, b) => b.updated.localeCompare(a.updated) || a.title.localeCompare(b.title, 'zh-CN'),
  )
}

const IGNORED_RAW_SUBDIRS = new Set([
  '.git',
  'node_modules',
  'assets',
  'images',
  'img',
  '__pycache__',
])
const READABLE_RAW_EXTS = new Set(['.md', '.txt', '.pdf'])
const MARKDOWN_RAW_EXTS = new Set(['.md', '.txt'])

function extractIsoDateToken(raw: string | undefined): string {
  if (!raw) return ''
  const m = /(\d{4}-\d{2}-\d{2})/.exec(raw)
  return m ? m[1]! : ''
}

function stripInlineMd(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*`#_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function extractRawTitle(content: string, fallbackFileName: string): string {
  const fm = parseFrontmatter(content)
  if (fm.fields.title?.trim()) return fm.fields.title.trim()

  const bodyLines = fm.lines.slice(fm.bodyStartLine)
  for (let i = 0; i < Math.min(bodyLines.length, 25); i += 1) {
    const line = (bodyLines[i] ?? '').trim()
    const titleLine = /^Title\s*[:：]\s*(.+)$/i.exec(line)
    if (titleLine && titleLine[1]!.trim()) return titleLine[1]!.trim()
  }

  for (let i = 0; i < Math.min(bodyLines.length, 40); i += 1) {
    const line = (bodyLines[i] ?? '').trim()
    const h1 = /^#\s+(.+)$/.exec(line)
    if (h1 && h1[1]!.trim()) {
      const cleaned = h1[1]!.trim().replace(/^来源记录\s*[｜|：:]\s*/, '').trim()
      if (cleaned) return cleaned
    }
  }

  const base = fallbackFileName.replace(/\.[^.]+$/i, '')
  const stripped = base.replace(/^\d{4}-\d{2}-\d{2}[-_\s]+/, '').trim()
  return stripped || base
}

function extractRawExcerpt(content: string): string {
  const fm = parseFrontmatter(content)
  const bodyLines = fm.lines.slice(fm.bodyStartLine)
  let inFence = false
  for (const rawLine of bodyLines) {
    const t = rawLine.trim()
    if (t.startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (inFence || !t) continue
    if (
      t.startsWith('#') ||
      t.startsWith('![') ||
      t.startsWith('|') ||
      /^---+$/.test(t) ||
      /^(?:Title|URL Source|Published Time|Author|Posted|Markdown Content)\s*:/i.test(t) ||
      /^(?:作者|发布|原文|原始地址|获取日期|版本)[：:]/.test(t)
    ) {
      continue
    }
    const cleaned = stripInlineMd(t.replace(/^[-*>]\s+/, ''))
    if (cleaned.length >= 6) return cleaned.slice(0, 150)
  }
  return ''
}

function extractSourceMdMeta(
  sourceContent: string,
  hasZip: boolean,
): {
  sourceUrl: string
  fetched: string
  excerpt: string
  tier: 'L1' | 'L2' | 'L3'
} {
  const urlMatch = /-\s*原始地址[：:]\s*(\S+)/.exec(sourceContent)
  const dateMatch = /-\s*获取日期[：:]\s*([^\r\n]+)/.exec(sourceContent)
  const descMatch = /-\s*说明[：:]\s*([^\r\n]+)/.exec(sourceContent)
  const explicitTier = /档位[：:]\s*\*{0,2}(L[123])\b/i.exec(sourceContent)

  const rawUrl = urlMatch?.[1]?.trim() ?? ''
  const sourceUrl = rawUrl && rawUrl !== '—' && rawUrl !== '-' ? rawUrl : ''
  const fetched = extractIsoDateToken(dateMatch?.[1])
  let rawDesc = descMatch?.[1] ?? ''
  if (!rawDesc.trim()) {
    const secDesc = getSectionText(splitLines(sourceContent).lines, '说明')
    rawDesc = secDesc.split(/\r?\n/).find((l) => l.trim().length > 0) ?? ''
  }
  const cleanedDesc = rawDesc.replace(/^\*{0,2}简介\*{0,2}[—–\-：:\s]*/, '').trim()
  const excerpt = stripInlineMd(cleanedDesc).slice(0, 150)

  let tier: 'L1' | 'L2' | 'L3'
  if (explicitTier) {
    tier = explicitTier[1]!.toUpperCase() as 'L1' | 'L2' | 'L3'
  } else if (
    /D:\\Software|本地代码路径|本地路径[：:]|个人\s*Fork|实战二开|\bL3\b/i.test(sourceContent)
  ) {
    tier = 'L3'
  } else if (hasZip) {
    tier = 'L2'
  } else {
    tier = 'L1'
  }

  return { sourceUrl, fetched, excerpt, tier }
}

async function collectRawDirFiles(
  rootDir: string,
  dirRel: string,
  maxDepth = 4,
): Promise<RawEntryFile[]> {
  const out: RawEntryFile[] = []
  async function walk(curRel: string, subPrefix: string, depth: number): Promise<void> {
    if (depth > maxDepth) return
    const dirents = await readdir(join(rootDir, curRel), { withFileTypes: true }).catch(() => [])
    for (const d of dirents) {
      if (d.name.startsWith('.')) continue
      if (d.isDirectory()) {
        if (IGNORED_RAW_SUBDIRS.has(d.name.toLowerCase())) continue
        const nextSub = subPrefix ? `${subPrefix}/${d.name}` : d.name
        await walk(`${curRel}/${d.name}`, nextSub, depth + 1)
      } else if (d.isFile()) {
        if (/^license(\.[^.]+)?$/i.test(d.name)) continue
        const ext = extname(d.name).toLowerCase()
        if (!READABLE_RAW_EXTS.has(ext)) continue
        out.push({
          name: subPrefix ? `${subPrefix}/${d.name}` : d.name,
          relPath: `${curRel}/${d.name}`,
          group: subPrefix,
          ext,
          isMarkdown: MARKDOWN_RAW_EXTS.has(ext),
        })
      }
    }
  }
  await walk(dirRel, '', 0)
  return out
}

function rankRepoDocFile(f: RawEntryFile): number {
  const lower = f.name.toLowerCase()
  if (!f.group) {
    if (/^readme[._-](zh|cn)/i.test(lower)) return 0
    if (lower === 'readme.md') return 1
    if (lower === 'source.md') return 2
    if (/^readme/i.test(lower)) return 3
    if (f.isMarkdown) return 4
    return 6
  }
  return f.isMarkdown ? 5 : 7
}

function sortRepoFiles(files: RawEntryFile[]): RawEntryFile[] {
  return [...files].sort(
    (a, b) => rankRepoDocFile(a) - rankRepoDocFile(b) || a.name.localeCompare(b.name, 'zh-CN'),
  )
}

function sortFolderFiles(files: RawEntryFile[]): RawEntryFile[] {
  return [...files].sort((a, b) => {
    const aSrc = !a.group && a.name.toLowerCase() === 'source.md' ? 0 : 1
    const bSrc = !b.group && b.name.toLowerCase() === 'source.md' ? 0 : 1
    if (aSrc !== bSrc) return aSrc - bSrc
    return a.group.localeCompare(b.group, 'zh-CN') || a.name.localeCompare(b.name, 'zh-CN')
  })
}

async function scanRawEntries(rootDir: string): Promise<RawEntrySummary[]> {
  const rawDir = join(rootDir, 'raw')
  if (!(await exists(rawDir))) return []
  const top = await readdir(rawDir, { withFileTypes: true })
  const items: Array<{ entry: RawEntrySummary; mtimeMs: number }> = []

  const pushRepoOrSnapshot = async (
    dirRel: string,
    dirName: string,
    categoryOverride?: string,
    sourceGroup = '',
  ): Promise<void> => {
    const absDir = join(rootDir, dirRel)
    const directNames = await readdir(absDir).catch(() => [] as string[])
    const sourceContent = (await readUtf8IfExists(join(absDir, 'SOURCE.md'))) ?? ''
    const hasZip = directNames.includes('repository.zip')
    const meta = extractSourceMdMeta(sourceContent, hasZip)
    const allFiles = sortRepoFiles(await collectRawDirFiles(rootDir, dirRel))
    if (allFiles.length === 0) return

    const hasReadme = directNames.some((f) => /^readme/i.test(f))
    const isCodeRepo =
      categoryOverride === 'GitHub' ||
      hasReadme ||
      /github\.com|gitlab\.com|gitee\.com|codeberg\.org/i.test(meta.sourceUrl)

    const st = await stat(join(rootDir, allFiles[0]!.relPath)).catch(() => null)
    items.push({
      mtimeMs: st?.mtimeMs ?? 0,
      entry: {
        name: dirName,
        kind: isCodeRepo ? 'repo' : 'folder',
        relPath: dirRel,
        openRelPath: allFiles[0]!.relPath,
        sourceUrl: meta.sourceUrl,
        fetched: meta.fetched,
        tier: isCodeRepo ? meta.tier : null,
        category: categoryOverride ?? (isCodeRepo ? 'GitHub' : 'files'),
        sourceGroup,
        excerpt: meta.excerpt,
        fileCount: allFiles.length,
        files: allFiles,
        citedByWiki: [],
      },
    })
  }

  const pushSingleFile = async (
    fileRel: string,
    fileName: string,
    category: string,
    sourceGroup: string,
    companionFiles: RawEntryFile[] = [],
  ): Promise<void> => {
    const absFile = join(rootDir, fileRel)
    const [content, st] = await Promise.all([
      readUtf8IfExists(absFile),
      stat(absFile).catch(() => null),
    ])
    const text = content ?? ''
    const fm = parseFrontmatter(text)
    const isSource = fileName.toLowerCase() === 'source.md'
    const sourceMeta = isSource ? extractSourceMdMeta(text, false) : null
    const fetched =
      extractIsoDateToken(fm.fields.fetched) ||
      extractIsoDateToken(fm.fields.date) ||
      sourceMeta?.fetched ||
      extractIsoDateToken(fileName)
    const sourceUrl = fm.fields.source?.trim() || sourceMeta?.sourceUrl || ''
    const title = extractRawTitle(text, fileName)
    const excerpt = sourceMeta?.excerpt || extractRawExcerpt(text)
    const selfFile: RawEntryFile = {
      name: fileName,
      relPath: fileRel,
      group: '',
      ext: extname(fileName).toLowerCase(),
      isMarkdown: true,
    }
    const files = companionFiles.length > 0 ? [selfFile, ...companionFiles] : [selfFile]
    items.push({
      mtimeMs: st?.mtimeMs ?? 0,
      entry: {
        name: title,
        kind: 'file',
        relPath: fileRel,
        openRelPath: fileRel,
        sourceUrl,
        fetched,
        tier: null,
        category,
        sourceGroup,
        excerpt,
        fileCount: files.length,
        files,
        citedByWiki: [],
      },
    })
  }

  for (const entry of top) {
    if (entry.name.startsWith('.')) continue

    // 1. Direct file at raw/ root -> 'files'
    if (entry.isFile() && entry.name.endsWith('.md')) {
      await pushSingleFile(`raw/${entry.name}`, entry.name, 'files', '')
      continue
    }
    if (!entry.isDirectory()) continue

    // 2. Personal area raw/me/ (excluding diary/, which has its own top-level tab)
    if (entry.name === 'me') {
      const meEntries = await readdir(join(rawDir, 'me'), { withFileTypes: true })
      for (const item of meEntries) {
        if (item.name === 'diary' || item.name.startsWith('.')) continue
        if (item.isFile() && item.name.endsWith('.md')) {
          await pushSingleFile(`raw/me/${item.name}`, item.name, 'me', '')
        } else if (item.isDirectory()) {
          const dirRel = `raw/me/${item.name}`
          const allFiles = sortFolderFiles(await collectRawDirFiles(rootDir, dirRel, 5))
          const sourceContent = (await readUtf8IfExists(join(rootDir, dirRel, 'SOURCE.md'))) ?? ''
          const meta = extractSourceMdMeta(sourceContent, false)
          const contentCount = allFiles.filter((f) => f.name.toLowerCase() !== 'source.md').length
          const st = await stat(join(rootDir, dirRel)).catch(() => null)
          items.push({
            mtimeMs: st?.mtimeMs ?? 0,
            entry: {
              name: item.name,
              kind: 'folder',
              relPath: dirRel,
              openRelPath: allFiles[0]?.relPath ?? dirRel,
              sourceUrl: meta.sourceUrl,
              fetched: meta.fetched,
              tier: null,
              category: 'me',
              sourceGroup: '',
              excerpt: meta.excerpt || (contentCount > 0 ? `${contentCount} 篇笔记` : ''),
              fileCount: contentCount || allFiles.length,
              files: allFiles,
              citedByWiki: [],
            },
          })
        }
      }
      continue
    }

    // 3. Inspect raw/<dirName>/ to distinguish standalone repo/unit vs dynamic source container
    const dirRel = `raw/${entry.name}`
    const dirEntries = await readdir(join(rootDir, dirRel), { withFileTypes: true })
    const isStandaloneUnit = dirEntries.some(
      (d) => d.isFile() && (/^readme/i.test(d.name) || d.name.toLowerCase() === 'source.md'),
    )

    if (isStandaloneUnit) {
      await pushRepoOrSnapshot(dirRel, entry.name)
      continue
    }

    // 4. Dynamic source container (e.g. raw/web/, raw/x/, raw/bilibili/, raw/github/, raw/播客/)
    const bucketName = /^github$/i.test(entry.name) ? 'GitHub' : entry.name
    for (const child of dirEntries) {
      if (child.name.startsWith('.')) continue
      if (child.isFile() && child.name.endsWith('.md')) {
        await pushSingleFile(`${dirRel}/${child.name}`, child.name, bucketName, '')
        continue
      }
      if (!child.isDirectory() || IGNORED_RAW_SUBDIRS.has(child.name.toLowerCase())) continue

      const subRel = `${dirRel}/${child.name}`
      const subEntries = await readdir(join(rootDir, subRel), { withFileTypes: true })
      const hasSubReadme = subEntries.some((d) => d.isFile() && /^readme/i.test(d.name))
      if (bucketName === 'GitHub' || hasSubReadme) {
        await pushRepoOrSnapshot(subRel, child.name, bucketName)
        continue
      }

      const mdFiles = subEntries
        .filter((d) => d.isFile() && d.name.endsWith('.md') && d.name.toLowerCase() !== 'source.md')
        .map((d) => d.name)
        .sort((a, b) => a.localeCompare(b, 'zh-CN'))
      const hasSubSource = subEntries.some(
        (d) => d.isFile() && d.name.toLowerCase() === 'source.md',
      )
      const nonMdFiles: RawEntryFile[] = subEntries
        .filter((d) => {
          if (!d.isFile()) return false
          const ext = extname(d.name).toLowerCase()
          return ext === '.pdf'
        })
        .map((d) => ({
          name: d.name,
          relPath: `${subRel}/${d.name}`,
          group: '',
          ext: extname(d.name).toLowerCase(),
          isMarkdown: false,
        }))

      if (mdFiles.length > 0) {
        for (const mdName of mdFiles) {
          await pushSingleFile(`${subRel}/${mdName}`, mdName, bucketName, child.name, nonMdFiles)
        }
      } else if (hasSubSource) {
        await pushSingleFile(`${subRel}/SOURCE.md`, 'SOURCE.md', bucketName, child.name, nonMdFiles)
      } else {
        // Deeper nested folder without top-level md/SOURCE.md: collect recursively so nothing is lost
        const nested = sortFolderFiles(await collectRawDirFiles(rootDir, subRel, 4))
        if (nested.length > 0) {
          const st = await stat(join(rootDir, subRel)).catch(() => null)
          items.push({
            mtimeMs: st?.mtimeMs ?? 0,
            entry: {
              name: child.name,
              kind: 'folder',
              relPath: subRel,
              openRelPath: nested[0]!.relPath,
              sourceUrl: '',
              fetched: '',
              tier: null,
              category: bucketName,
              sourceGroup: '',
              excerpt: `${nested.length} 份文件`,
              fileCount: nested.length,
              files: nested,
              citedByWiki: [],
            },
          })
        }
      }
    }
  }

  return items
    .sort(
      (a, b) =>
        b.entry.fetched.localeCompare(a.entry.fetched) ||
        b.mtimeMs - a.mtimeMs ||
        a.entry.name.localeCompare(b.entry.name, 'zh-CN'),
    )
    .map((x) => x.entry)
}

async function readGitStatus(rootDir: string): Promise<{ isRepo: boolean; dirtyCount: number }> {
  if (!(await exists(join(rootDir, '.git')))) return { isRepo: false, dirtyCount: 0 }
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain', '--', '.', ':(exclude,icase,glob)[.]agent/**'], {
      cwd: rootDir,
      windowsHide: true,
    })
    const lines = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
    return { isRepo: true, dirtyCount: lines.length }
  } catch {
    return { isRepo: true, dirtyCount: 0 }
  }
}

export function createLifeWikiEngine(
  rootDirInput: string,
  options: LifeWikiEngineOptions = {},
): LifeWikiEngine {
  const rootDir = resolve(rootDirInput)
  const now = options.now ?? (() => new Date())

  async function readVaultFile(relPath: string): Promise<{ relPath: string; content: string }> {
    const { absPath, normalizedRel } = resolveVaultPath(rootDir, relPath)
    const content = await readFile(absPath, 'utf8')
    if (options.lineGuard && resolveVaultPath(rootDir, options.lineGuard.relPath).normalizedRel === normalizedRel && splitLines(content).lines[options.lineGuard.index] !== options.lineGuard.rawLine) {
      throw Object.assign(new Error('条目已被修改或移动，请刷新页面后重试'), { statusCode: 409 })
    }
    return { relPath: normalizedRel, content }
  }

  async function writeVaultFile(relPath: string, content: string, expectedContent?: string): Promise<void> {
    const { absPath } = resolveVaultPath(rootDir, relPath)
    await mkdir(dirname(absPath), { recursive: true })
    const tempPath = join(dirname(absPath), '.life-wiki-' + randomUUID() + '.tmp')
    try {
      const previousMode = await stat(absPath).then(info => info.mode, (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
        return undefined
      })
      await writeFile(tempPath, content, { flag: 'wx', encoding: 'utf8', mode: previousMode })
      if (expectedContent !== undefined && (await readUtf8IfExists(absPath)) !== expectedContent) {
        throw Object.assign(new Error('文件已被修改。请保留草稿，对照最新原文再保存。'), { statusCode: 409 })
      }
      await rename(tempPath, absPath)
    } finally {
      await rm(tempPath, { force: true })
    }
  }

  async function readBinaryFile(relPath: string): Promise<{ buffer: Buffer; mime: string }> {
    const { absPath } = resolveVaultPath(rootDir, relPath)
    const buffer = await readFile(absPath)
    return { buffer, mime: mimeForExt(extname(absPath)) }
  }

  async function createTaskFile(projectName: string, dateStr?: string): Promise<string> {
    const safeProject = sanitizeSegment(projectName)
    const date = dateStr ?? formatLocalDate(now())
    const relPath = `projects/${safeProject}/01_tasks/${date}.md`
    const { absPath } = resolveVaultPath(rootDir, relPath)
    if (!(await exists(absPath))) {
      await writeVaultFile(
        relPath,
        ['---', 'status: todo', '---', '', '## 任务', '', '## 日志', '', '## 反思', ''].join('\n'),
      )
    }
    return relPath
  }

  async function scaffoldProjectSubdirs(projectName: string, decisionLine: string): Promise<void> {
    const current = now()
    const today = formatLocalDate(current)
    const week = formatIsoWeek(current)
    const base = `projects/${projectName}`

    await mkdir(join(rootDir, base, '01_tasks'), { recursive: true })
    await mkdir(join(rootDir, base, '02_resources'), { recursive: true })
    await mkdir(join(rootDir, base, '03_reviews'), { recursive: true })
    await mkdir(join(rootDir, base, '04_outputs'), { recursive: true })

    const taskRel = `${base}/01_tasks/${today}.md`
    if (!(await exists(join(rootDir, taskRel)))) {
      await writeVaultFile(
        taskRel,
        [
          '---',
          'status: doing',
          '---',
          '',
          '## 任务',
          '',
          '## 日志',
          '',
          `- 决定：${decisionLine}`,
          '',
          '## 反思',
          '',
        ].join('\n'),
      )
    }

    const resRel = `${base}/02_resources/resources.md`
    if (!(await exists(join(rootDir, resRel)))) {
      await writeVaultFile(resRel, '# 资料登记\n\n')
    }

    const revRel = `${base}/03_reviews/${week}.md`
    if (!(await exists(join(rootDir, revRel)))) {
      await writeVaultFile(
        revRel,
        EMPTY_REVIEW,
      )
    }

    const outRel = `${base}/04_outputs/outputs.md`
    if (!(await exists(join(rootDir, outRel)))) {
      await writeVaultFile(outRel, '# 交付物登记\n\n')
    }
  }

  async function scanProjectFolder(
    baseRel: string,
    projectName: string,
    archived: boolean,
    dateStr: string,
    selectedWeek: string,
    weekRange: { start: string; end: string },
    formatWarnings: FormatWarning[],
    todayGroups: ProjectTaskGroup[],
    draftReviews: ReviewSummary[],
    availableWeeksSet: Set<string>,
    weekMetrics: WeekProjectMetrics[],
    activityByKey: Map<string, { activityDate: string; mtimeMs: number }>,
  ): Promise<ProjectCard | null> {
    const homepageRelPath = `${baseRel}/${projectName}.md`
    const homepageContent = await readUtf8IfExists(join(rootDir, homepageRelPath))
    if (homepageContent === null) return null

    const fm = parseFrontmatter(homepageContent)
    const status = parseProjectStatus(fm.fields.status)
    const area = fm.fields.area ?? ''
    const created = fm.fields.created ?? fm.fields.start ?? ''
    const deadline = fm.fields.deadline ?? ''
    const timeframe = fm.fields.timeframe ?? ''
    const idea = getSectionText(fm.lines, '想法')
    const goal = getSectionText(fm.lines, '目标')
    const plan = parsePlanItems(fm.lines)
    const recurringTasks = archived ? [] : parseRecurringTasks(fm.lines)
    const nextStep = plan.find((p) => !p.checked)?.text ?? null

    // Scan 01_tasks/
    const tasksDirRel = `${baseRel}/01_tasks`
    const tasksDirAbs = join(rootDir, tasksDirRel)
    const taskFiles: TaskFileSummary[] = []
    let todayParsed: ReturnType<typeof parseTaskFile> | null = null
    const renamedRecurring = new Set<string>()
    let todayExists = false
    let priorTaskFile: { date: string; relPath: string; tasks: TaskItem[] } | null = null
    let weekDone = 0
    let weekTotal = 0
    let weekMinutes = 0

    if (await exists(tasksDirAbs)) {
      const files = await readdir(tasksDirAbs)
      const dateFiles = files
        .map((name) => ({ name, match: DATE_FILE_RE.exec(name) }))
        .filter((x): x is { name: string; match: RegExpExecArray } => x.match !== null)
        .sort((a, b) => b.name.localeCompare(a.name))

      for (const item of dateFiles) {
        const fileDate = item.match[1]!
        const fileRelPath = `${tasksDirRel}/${item.name}`
        const raw = (await readUtf8IfExists(join(rootDir, fileRelPath))) ?? ''
        const parsed = parseTaskFile(raw)

        if (!archived && !parsed.valid) {
          formatWarnings.push({
            projectName,
            date: fileDate,
            fileRelPath,
            issues: parsed.formatIssues,
          })
        }

        if (!archived && fileDate === dateStr) {
          todayExists = true
          todayParsed = parsed
          for (const match of raw.matchAll(/^<!-- life-wiki:recurring (\S+) -->\r?$/gm)) {
            renamedRecurring.add(match[1]!)
          }
        } else if (!archived && !priorTaskFile && fileDate < dateStr) {
          const daysAgo = diffDays(fileDate, dateStr)
          if (daysAgo !== null && daysAgo <= 7) {
            priorTaskFile = { date: fileDate, relPath: fileRelPath, tasks: parsed.tasks }
          }
        }

        if (!archived && fileDate >= weekRange.start && fileDate <= weekRange.end) {
          weekDone += parsed.tasks.filter((t) => t.checked).length
          weekTotal += parsed.tasks.length
          weekMinutes += parsed.totalMinutes
        }

        taskFiles.push({
          date: fileDate,
          relPath: fileRelPath,
          status: parsed.status,
          valid: parsed.valid,
          formatIssues: parsed.formatIssues,
          doneCount: parsed.tasks.filter((t) => t.checked).length,
          totalCount: parsed.tasks.length,
          totalMinutes: parsed.totalMinutes,
        })
      }
    }

    // Scan 03_reviews/
    const reviewsDirRel = `${baseRel}/03_reviews`
    const reviewsDirAbs = join(rootDir, reviewsDirRel)
    const reviewFiles: ReviewSummary[] = []
    let selectedWeekReview: ReviewSummary | null = null
    if (await exists(reviewsDirAbs)) {
      const files = await readdir(reviewsDirAbs)
      const weekFiles = files
        .map((name) => ({ name, match: WEEK_FILE_RE.exec(name) }))
        .filter((x): x is { name: string; match: RegExpExecArray } => x.match !== null)
        .sort((a, b) => b.name.localeCompare(a.name))

      for (const item of weekFiles) {
        const week = item.match[1]!
        availableWeeksSet.add(week)
        const fileRelPath = `${reviewsDirRel}/${item.name}`
        const review = await readReviewFile(rootDir, projectName, week, fileRelPath)
        reviewFiles.push(review)
        if (week === selectedWeek) selectedWeekReview = review
        if (!archived && review.status === 'draft') {
          draftReviews.push(review)
        }
      }
    }

    if (!archived && (status === 'doing' || status === 'todo' || todayExists)) {
      const todayKeys = new Set((todayParsed?.tasks ?? []).map((t) => taskMatchKey(t.text)))
      const recurringKeys = new Set(recurringTasks.map((r) => taskMatchKey(r.text)))
      const carryOverTasks: CarryOverTaskItem[] = []
      if (priorTaskFile && (status === 'doing' || status === 'todo')) {
        for (const t of priorTaskFile.tasks) {
          if (t.checked) continue
          const key = taskMatchKey(t.text)
          if (!key || todayKeys.has(key) || recurringKeys.has(key)) continue
          const cleanText = stripTaskFromDate(
            stripTaskPriority(t.text).replace(DURATION_SUFFIX_RE, ''),
          ).trim()
          if (!cleanText) continue
          carryOverTasks.push({
            sourceDate: priorTaskFile.date,
            fromLabel: t.fromDate ?? priorTaskFile.date.slice(5),
            sourceRelPath: priorTaskFile.relPath,
            sourceLineIndex: t.lineIndex,
            text: cleanText,
            priority: t.priority,
          })
        }
      }

      todayGroups.push({
        projectName,
        projectStatus: status,
        area,
        fileRelPath: `${baseRel}/01_tasks/${dateStr}.md`,
        exists: todayExists,
        status: todayParsed?.status ?? null,
        valid: todayExists ? (todayParsed?.valid ?? false) : true,
        formatIssues: todayParsed?.formatIssues ?? [],
        tasks: todayParsed?.tasks ?? [],
        logs: todayParsed?.logs ?? [],
        reflections: todayParsed?.reflections ?? [],
        totalMinutes: todayParsed?.totalMinutes ?? 0,
        recurringTasks: recurringTasks.filter(t => !renamedRecurring.has(encodeURIComponent(taskMatchKey(t.text)))),
        carryOverTasks,
      })
    }

    if (!archived && (status === 'doing' || weekTotal > 0 || selectedWeekReview !== null)) {
      weekMetrics.push({
        projectName,
        doneTasks: weekDone,
        totalTasks: weekTotal,
        totalMinutes: weekMinutes,
        review: selectedWeekReview,
      })
    }

    const latestTaskDate = taskFiles[0]?.date ?? null
    const staleDays = latestTaskDate ? diffDays(latestTaskDate, dateStr) : null
    const latestReview = reviewFiles[0] ?? null

    const latestReviewDate = latestReview ? isoWeekDateRange(latestReview.week).start : ''
    const createdDate = /^\d{4}-\d{2}-\d{2}$/.test(created) ? created : ''
    const activityDate =
      [latestTaskDate ?? '', latestReviewDate, createdDate]
        .filter((d) => d.length > 0)
        .sort()
        .at(-1) ?? ''

    const statTargets = [
      join(rootDir, homepageRelPath),
      taskFiles[0] ? join(rootDir, taskFiles[0].relPath) : null,
      latestReview ? join(rootDir, latestReview.relPath) : null,
    ].filter((p): p is string => p !== null)
    const stats = await Promise.all(statTargets.map((p) => stat(p).catch(() => null)))
    const mtimeMs = stats.reduce((max, st) => Math.max(max, st?.mtimeMs ?? 0), 0)
    activityByKey.set(`${archived ? 'archived:' : ''}${projectName}`, { activityDate, mtimeMs })

    return {
      name: projectName,
      archived,
      homepageRelPath,
      status,
      area,
      created,
      deadline,
      timeframe,
      idea,
      goal,
      plan,
      nextStep,
      latestTaskDate,
      staleDays,
      latestReviewRelPath: latestReview?.relPath ?? null,
      latestReviewStatus: latestReview?.status ?? null,
      resourcesRelPath: `${baseRel}/02_resources/resources.md`,
      outputsRelPath: `${baseRel}/04_outputs/outputs.md`,
      taskFiles: taskFiles.slice(0, 14),
      reviewFiles: reviewFiles.slice(0, 10),
    }
  }

  async function getSnapshot(dateStrInput?: string, weekStrInput?: string, includeKnowledge = true): Promise<BoardSnapshot> {
    const current = now()
    const dateStr = dateStrInput ?? formatLocalDate(current)
    const weekStr = weekStrInput ?? formatIsoWeek(new Date(`${dateStr}T00:00:00`))
    const weekRange = isoWeekDateRange(weekStr)

    const [areas, hasSampleData, diaries, wikiPages, rawEntries, git] = await Promise.all([
      readAreas(rootDir),
      hasSampleDataMarker(rootDir),
      scanAllDiaries(rootDir),
      includeKnowledge ? scanWikiPages(rootDir) : [],
      includeKnowledge ? scanRawEntries(rootDir) : [],
      readGitStatus(rootDir),
    ])

    // Populate bidirectional Wiki -> Raw citation badges
    for (const rawEntry of rawEntries) {
      const dirPrefix = `${rawEntry.relPath}/`
      const cited: string[] = []
      for (const page of wikiPages) {
        const hit = page.sources.some((src) => {
          const norm = src.replace(/\\/g, '/').replace(/^\/+/, '')
          return (
            norm === rawEntry.relPath ||
            norm === rawEntry.openRelPath ||
            norm.startsWith(dirPrefix)
          )
        })
        if (hit) cited.push(page.title)
      }
      rawEntry.citedByWiki = cited
    }

    const todayDiary: DiaryEntrySummary = diaries.find((d) => d.date === dateStr) ?? {
      date: dateStr,
      month: dateStr.slice(0, 7),
      exists: false,
      relPath: `raw/me/diary/${dateStr}.md`,
      isFolder: false,
      preview: '',
      content: '',
      entryCount: 0,
      images: [],
    }

    const projects: ProjectCard[] = []
    const archivedProjects: ProjectCard[] = []
    const todayGroups: ProjectTaskGroup[] = []
    const formatWarnings: FormatWarning[] = []
    const draftReviews: ReviewSummary[] = []
    const weekMetrics: WeekProjectMetrics[] = []
    const availableWeeksSet = new Set<string>([weekStr])
    const activityByKey = new Map<string, { activityDate: string; mtimeMs: number }>()

    const projectsDir = join(rootDir, 'projects')
    if (await exists(projectsDir)) {
      const entries = await readdir(projectsDir, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.isDirectory() || RESERVED_PROJECT_DIRS.has(entry.name)) continue
        const card = await scanProjectFolder(
          `projects/${entry.name}`,
          entry.name,
          false,
          dateStr,
          weekStr,
          weekRange,
          formatWarnings,
          todayGroups,
          draftReviews,
          availableWeeksSet,
          weekMetrics,
          activityByKey,
        )
        if (card) projects.push(card)
      }
    }

    const archivesDir = join(rootDir, 'projects', '99_archives')
    if (await exists(archivesDir)) {
      const entries = await readdir(archivesDir, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const card = await scanProjectFolder(
          `projects/99_archives/${entry.name}`,
          entry.name,
          true,
          dateStr,
          weekStr,
          weekRange,
          formatWarnings,
          todayGroups,
          draftReviews,
          availableWeeksSet,
          weekMetrics,
          activityByKey,
        )
        if (card) archivedProjects.push(card)
      }
    }

    const compareByActivity = (
      keyA: string,
      nameA: string,
      keyB: string,
      nameB: string,
    ): number => {
      const aMeta = activityByKey.get(keyA) ?? { activityDate: '', mtimeMs: 0 }
      const bMeta = activityByKey.get(keyB) ?? { activityDate: '', mtimeMs: 0 }
      return (
        bMeta.activityDate.localeCompare(aMeta.activityDate) ||
        bMeta.mtimeMs - aMeta.mtimeMs ||
        nameA.localeCompare(nameB, 'zh-CN')
      )
    }

    projects.sort(
      (a, b) =>
        STATUS_SORT_ORDER[a.status] - STATUS_SORT_ORDER[b.status] ||
        compareByActivity(a.name, a.name, b.name, b.name),
    )
    archivedProjects.sort((a, b) =>
      compareByActivity(`archived:${a.name}`, a.name, `archived:${b.name}`, b.name),
    )

    const projectRank = new Map<string, number>(projects.map((p, idx) => [p.name, idx]))
    const rankOf = (name: string): number => projectRank.get(name) ?? Number.MAX_SAFE_INTEGER

    todayGroups.sort((a, b) => {
      if (a.exists !== b.exists) return a.exists ? -1 : 1
      return (
        rankOf(a.projectName) - rankOf(b.projectName) ||
        STATUS_SORT_ORDER[a.projectStatus] - STATUS_SORT_ORDER[b.projectStatus] ||
        a.projectName.localeCompare(b.projectName, 'zh-CN')
      )
    })
    weekMetrics.sort(
      (a, b) =>
        rankOf(a.projectName) - rankOf(b.projectName) ||
        a.projectName.localeCompare(b.projectName, 'zh-CN'),
    )
    draftReviews.sort(
      (a, b) =>
        b.week.localeCompare(a.week) ||
        rankOf(a.projectName) - rankOf(b.projectName) ||
        a.projectName.localeCompare(b.projectName, 'zh-CN'),
    )
    formatWarnings.sort((a, b) => b.date.localeCompare(a.date))

    // Inbox
    const inboxContent = (await readUtf8IfExists(join(rootDir, 'inbox.md'))) ?? ''
    const inbox = parseInbox(inboxContent)

    // Ideas (00_ideas) — most recently created/updated first
    const ideasDir = join(rootDir, 'projects', '00_ideas')
    const ideasWithActivity: Array<{ item: IdeaSummary; created: string; mtimeMs: number }> = []
    if (await exists(ideasDir)) {
      const ideaFiles = (await readdir(ideasDir)).filter((f) => f.endsWith('.md'))
      for (const file of ideaFiles) {
        const relPath = `projects/00_ideas/${file}`
        const absPath = join(rootDir, relPath)
        const [raw, st] = await Promise.all([
          readUtf8IfExists(absPath),
          stat(absPath).catch(() => null),
        ])
        const fm = parseFrontmatter(raw ?? '')
        const motivation = getSectionText(fm.lines, '动机')
        const changeMatch = /\*\*做完能带来什么真实变化[：:]\*\*\s*(.+)/.exec(motivation)
        const createdRaw = fm.fields.created ?? fm.fields.start ?? ''
        ideasWithActivity.push({
          created: /^\d{4}-\d{2}-\d{2}$/.test(createdRaw) ? createdRaw : '',
          mtimeMs: st?.mtimeMs ?? 0,
          item: {
            name: file.replace(/\.md$/i, ''),
            relPath,
            status: parseProjectStatus(fm.fields.status ?? 'idea'),
            idea: getSectionText(fm.lines, '想法'),
            judgment: getSectionText(fm.lines, '判断'),
            motivationChange: changeMatch ? changeMatch[1]!.trim() : '',
          },
        })
      }
    }
    ideasWithActivity.sort(
      (a, b) =>
        b.created.localeCompare(a.created) ||
        b.mtimeMs - a.mtimeMs ||
        a.item.name.localeCompare(b.item.name, 'zh-CN'),
    )
    const ideas = ideasWithActivity.map((x) => x.item)

    const weekDiaries = diaries.filter(
      (d) => d.date >= weekRange.start && d.date <= weekRange.end,
    )
    const availableWeeks = [...availableWeeksSet].sort((a, b) => b.localeCompare(a))

    return {
      date: dateStr,
      week: weekStr,
      vaultRoot: rootDir,
      vaultName: basename(rootDir) || rootDir,
      areas,
      hasSampleData,
      today: {
        diary: todayDiary,
        groups: todayGroups,
        formatWarnings,
      },
      projects,
      archivedProjects,
      ideas,
      inbox: {
        relPath: 'inbox.md',
        items: inbox.items,
        proposals: inbox.proposals,
      },
      diaries,
      reviewCenter: {
        week: weekStr,
        weekRange,
        availableWeeks,
        projectMetrics: weekMetrics,
        weekDiaries,
        draftReviews,
      },
      knowledge: {
        wikiPages,
        rawEntries,
      },
      git,
    }
  }

  async function createIdea(title: string, ideaText: string): Promise<string> {
    const safeTitle = sanitizeSegment(title.replace(/\.md$/i, ''))
    const relPath = `projects/00_ideas/${safeTitle}.md`
    const { absPath } = resolveVaultPath(rootDir, relPath)
    if (await exists(absPath)) throw new Error(`想法已存在：${safeTitle}`)
    const date = formatLocalDate(now())
    await writeVaultFile(
      relPath,
      [
        '---',
        'status: idea',
        'area: ',
        `created: ${date}`,
        'deadline: ',
        '---',
        '',
        '## 想法',
        '',
        ideaText.trim() || safeTitle,
        '',
        '## 动机',
        '',
        '**为什么想做：** ',
        '**不做会怎样：** ',
        '**要付出什么：** ',
        '**做完能带来什么真实变化：** ',
        '',
        '## 认知',
        '',
        '',
        '## 判断',
        '',
        `再想想：待补充动机与认知。（${date}）`,
        '',
        '## 目标',
        '',
        '## 计划',
        '',
        '## 总结',
        '',
        '**结果：** ',
        '**动机回看：** ',
        '**经验：** ',
        '',
      ].join('\n'),
    )
    return relPath
  }

  async function addTask(
    projectName: string,
    text: string,
    dateStr?: string,
    priority: TaskPriority = 'medium',
  ): Promise<string> {
    const cleaned = stripTaskPriority(text.trim())
    if (!cleaned) throw new Error('任务内容不能为空')
    const relPath = await createTaskFile(projectName, dateStr)
    const { content } = await readVaultFile(relPath)
    const updated = appendLineToSection(
      content,
      '任务',
      `- [ ] [${priorityToLabel(priority)}] ${cleaned}`,
    )
    await writeVaultFile(relPath, updated, content)
    return relPath
  }

  async function deleteInboxItem(lineIndex: number): Promise<void> {
    const { content } = await readVaultFile('inbox.md')
    const { lines, eol } = splitLines(content)
    if (lineIndex < 0 || lineIndex >= lines.length) {
      throw new Error(`Invalid inbox line index: ${lineIndex}`)
    }
    if (!/^\s*-\s+\[[ xX]\]\s+/.test(lines[lineIndex]!)) {
      throw new Error('Target line is not an inbox checklist item')
    }
    lines.splice(lineIndex, 1)
    await writeVaultFile('inbox.md', joinLines(lines, eol), content)
  }

  return {
    rootDir,
    getSnapshot,
    readFile: readVaultFile,
    writeFile: writeVaultFile,
    readBinaryFile,
    createTaskFile,
    createIdea,
    addTask,
    deleteInboxItem,

    async toggleTask(relPath, lineIndex, minutes) {
      const { content } = await readVaultFile(relPath)
      const { lines, eol } = splitLines(content)
      if (lineIndex < 0 || lineIndex >= lines.length) {
        throw new Error(`Invalid task line index: ${lineIndex}`)
      }
      lines[lineIndex] = toggleCheckboxLine(lines[lineIndex]!, minutes)
      await writeVaultFile(relPath, joinLines(lines, eol), content)
    },

    async setTaskMinutes(relPath, lineIndex, minutes) {
      const { content } = await readVaultFile(relPath)
      const { lines, eol } = splitLines(content)
      if (lineIndex < 0 || lineIndex >= lines.length) {
        throw new Error(`Invalid task line index: ${lineIndex}`)
      }
      lines[lineIndex] = setCheckboxMinutes(lines[lineIndex]!, minutes)
      await writeVaultFile(relPath, joinLines(lines, eol), content)
    },

    async setTaskPriority(relPath, lineIndex, priority) {
      const { content } = await readVaultFile(relPath)
      const { lines, eol } = splitLines(content)
      if (lineIndex < 0 || lineIndex >= lines.length) {
        throw new Error(`Invalid task line index: ${lineIndex}`)
      }
      lines[lineIndex] = setCheckboxPriority(lines[lineIndex]!, priority)
      await writeVaultFile(relPath, joinLines(lines, eol), content)
    },

    async updateTaskText(relPath, lineIndex, text) {
      const { content } = await readVaultFile(relPath)
      const { lines, eol } = splitLines(content)
      if (lineIndex < 0 || lineIndex >= lines.length) {
        throw new Error(`Invalid task line index: ${lineIndex}`)
      }
      lines[lineIndex] = setCheckboxText(lines[lineIndex]!, text)
      await writeVaultFile(relPath, joinLines(lines, eol), content)
    },

    async deleteTask(relPath, lineIndex) {
      const { content } = await readVaultFile(relPath)
      const { lines, eol } = splitLines(content)
      if (lineIndex < 0 || lineIndex >= lines.length) {
        throw new Error(`Invalid task line index: ${lineIndex}`)
      }
      if (!/^\s*-\s+\[[ xX]\]\s+/.test(lines[lineIndex]!)) {
        throw new Error('Target line is not a task checklist item')
      }
      lines.splice(lineIndex, 1)
      await writeVaultFile(relPath, joinLines(lines, eol), content)
    },

    async setRecurringTask(projectName, text, priority, enabled) {
      const safe = sanitizeSegment(projectName)
      const homeRel = `projects/${safe}/${safe}.md`
      const { content } = await readVaultFile(homeRel)
      const clean = stripTaskFromDate(stripTaskPriority(text).replace(DURATION_SUFFIX_RE, '')).trim()
      if (!clean) throw new Error('任务内容不能为空')

      const key = taskMatchKey(clean)
      const current = parseRecurringTasks(splitLines(content).lines)
      let nextList: RecurringTaskItem[]
      if (enabled) {
        const idx = current.findIndex((it) => taskMatchKey(it.text) === key)
        if (idx >= 0) {
          nextList = current.map((it, i) => (i === idx ? { text: clean, priority } : it))
        } else {
          nextList = [...current, { text: clean, priority }]
        }
      } else {
        nextList = current.filter((it) => taskMatchKey(it.text) !== key)
      }
      await writeVaultFile(homeRel, updateRecurringTasksSection(content, nextList), content)
    },

    async materializeRecurringTask(projectName, text, priority, dateStr, opts) {
      const clean = stripTaskFromDate(stripTaskPriority(text).replace(DURATION_SUFFIX_RE, '')).trim()
      if (!clean) throw new Error('任务内容不能为空')
      const relPath = await createTaskFile(projectName, dateStr)
      const { content } = await readVaultFile(relPath)
      const parsed = parseTaskFile(content)
      const key = taskMatchKey(clean)
      const existing = parsed.tasks.find((t) => taskMatchKey(t.text) === key)

      const saveMaterialized = async (next: string) => {
        const oldKey = opts?.originalText && taskMatchKey(opts.originalText)
        if (oldKey && oldKey !== key) {
          const marker = '<!-- life-wiki:recurring ' + encodeURIComponent(oldKey) + ' -->'
          if (!splitLines(next).lines.includes(marker)) next = appendLineToSection(next, '任务', marker)
        }
        await writeVaultFile(relPath, next, content)
      }

      if (existing) {
        const { lines, eol } = splitLines(content)
        let line = lines[existing.lineIndex]!
        if (opts?.checked !== undefined && existing.checked !== opts.checked) {
          line = toggleCheckboxLine(line, opts.minutes ?? undefined)
        } else if (opts?.minutes !== undefined) {
          line = setCheckboxMinutes(line, opts.minutes)
        }
        lines[existing.lineIndex] = line
        await saveMaterialized(joinLines(lines, eol))
        return relPath
      }

      const checkMark = opts?.checked ? 'x' : ' '
      const minsSuffix =
        typeof opts?.minutes === 'number' && Number.isFinite(opts.minutes) && opts.minutes > 0
          ? `（${Math.round(opts.minutes)} min）`
          : ''
      const newLine = `- [${checkMark}] [${priorityToLabel(priority)}] ${clean}${minsSuffix}`
      await saveMaterialized(appendLineToSection(content, '任务', newLine))
      return relPath
    },

    async carryOverTasks(projectName, dateStr, items) {
      const sourceFiles = new Map<string, TaskItem[]>()
      for (const item of items) {
        const age = diffDays(item.sourceDate, dateStr)
        if (!/^\d{4}-\d{2}-\d{2}$/.test(item.sourceDate) || age === null || age < 1 || age > 7)
          throw new Error('顺延来源日期已失效，请刷新')
        if (!sourceFiles.has(item.sourceDate)) {
          const source = await readVaultFile('projects/' + sanitizeSegment(projectName) + '/01_tasks/' + item.sourceDate + '.md')
          sourceFiles.set(item.sourceDate, parseTaskFile(source.content).tasks)
        }
        const task = sourceFiles.get(item.sourceDate)!.find(t => t.lineIndex === item.sourceLineIndex)
        if (!task || task.checked || taskMatchKey(task.text) !== taskMatchKey(item.text) ||
            task.priority !== item.priority || (task.fromDate ?? item.sourceDate.slice(5)) !== item.fromLabel)
          throw new Error('来源任务已变更，请刷新后再顺延')
      }
      const validItems = items
        .map((it) => ({
          clean: stripTaskFromDate(
            stripTaskPriority(it.text).replace(DURATION_SUFFIX_RE, ''),
          ).trim(),
          priority: it.priority,
          fromLabel: /^\d{2}-\d{2}$/.test(it.fromLabel.trim())
            ? it.fromLabel.trim()
            : dateStr.slice(5),
        }))
        .filter((it) => it.clean.length > 0)
      if (validItems.length === 0) throw new Error('没有可顺延的任务')

      const relPath = await createTaskFile(projectName, dateStr)
      const base = (await readVaultFile(relPath)).content
      let content = base
      const existingKeys = new Set(parseTaskFile(content).tasks.map((t) => taskMatchKey(t.text)))

      for (const item of validItems) {
        const key = taskMatchKey(item.clean)
        if (!key || existingKeys.has(key)) continue
        existingKeys.add(key)
        const line = `- [ ] [${priorityToLabel(item.priority)}] ${item.clean}（来自 ${item.fromLabel}）`
        content = appendLineToSection(content, '任务', line)
      }
      await writeVaultFile(relPath, content, base)
      return relPath
    },

    async updateTaskFileStatus(relPath, status) {
      const { content } = await readVaultFile(relPath)
      await writeVaultFile(relPath, updateFrontmatterFields(content, { status }), content)
    },

    async appendTaskEntry(relPath, section, text) {
      const cleaned = text.trim()
      if (!cleaned) throw new Error('内容不能为空')
      const { content } = await readVaultFile(relPath)
      const heading = section === 'log' ? '日志' : '反思'
      const line = cleaned.startsWith('- ') ? cleaned : `- ${cleaned}`
      await writeVaultFile(relPath, appendLineToSection(content, heading, line), content)
    },

    async promoteIdeaToProject(ideaName, opts) {
      const safe = sanitizeSegment(ideaName.replace(/\.md$/i, ''))
      const oldRel = `projects/00_ideas/${safe}.md`
      const newDirAbs = resolveVaultPath(rootDir, `projects/${safe}`).absPath
      if (await exists(newDirAbs)) throw new Error(`项目已存在：${safe}`)

      const { content: orig } = await readVaultFile(oldRel)
      const today = formatLocalDate(now())
      let updated = updateFrontmatterFields(orig, {
        status: 'doing',
        area: opts.area.trim(),
        created: (opts.created ?? today).trim(),
        deadline: (opts.deadline ?? '').trim(),
      })
      if (opts.goal?.trim()) {
        updated = replaceSectionBody(updated, '目标', [opts.goal.trim()])
      }
      const existingJudgment = getSectionText(splitLines(updated).lines, '判断')
      if (!existingJudgment.startsWith('做')) {
        updated = replaceSectionBody(updated, '判断', [`做：经评估正式立项。（${today}）`])
      }

      const newHomeRel = `projects/${safe}/${safe}.md`
      await mkdir(newDirAbs, { recursive: true })
      await writeVaultFile(newHomeRel, updated)
      const { absPath: oldAbs } = resolveVaultPath(rootDir, oldRel)
      const { rm } = await import('node:fs/promises')
      await rm(oldAbs, { force: true })

      await scaffoldProjectSubdirs(safe, `立项「${safe}」，从想法转为正式项目。`)
      return newHomeRel
    },

    async cancelIdea(ideaName, reason) {
      const safe = sanitizeSegment(ideaName.replace(/\.md$/i, ''))
      const oldRel = `projects/00_ideas/${safe}.md`
      const { content: orig } = await readVaultFile(oldRel)
      const today = formatLocalDate(now())
      let updated = updateFrontmatterFields(orig, { status: 'cancel' })
      updated = replaceSectionBody(updated, '判断', [
        `不做：${reason?.trim() || '经评估暂不值得投入'}。（${today}）`,
      ])
      await mkdir(resolveVaultPath(rootDir, 'projects/99_archives').absPath, { recursive: true })
      let archiveRel = ''
      for (let number = 1; ; number += 1) {
        const suffix = number === 1 ? '' : ' (' + number + ')'
        archiveRel = 'projects/99_archives/' + safe + suffix + '.md'
        try {
          await writeFile(resolveVaultPath(rootDir, archiveRel).absPath, updated, { flag: 'wx' })
          break
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
        }
      }
      const { absPath: oldAbs } = resolveVaultPath(rootDir, oldRel)
      const { rm } = await import('node:fs/promises')
      await rm(oldAbs, { force: true })
      return archiveRel
    },

    async createProject(opts) {
      const safe = sanitizeSegment(opts.name)
      const dirAbs = resolveVaultPath(rootDir, `projects/${safe}`).absPath
      if (await exists(dirAbs)) throw new Error(`项目已存在：${safe}`)
      const today = formatLocalDate(now())
      const homeRel = `projects/${safe}/${safe}.md`
      await writeVaultFile(
        homeRel,
        [
          '---',
          'status: doing',
          `area: ${opts.area.trim()}`,
          `created: ${(opts.created ?? today).trim()}`,
          `deadline: ${(opts.deadline ?? '').trim()}`,
          '---',
          '',
          '## 想法',
          '',
          opts.idea?.trim() || safe,
          '',
          '## 动机',
          '',
          '**为什么想做：** ',
          '**不做会怎样：** ',
          '**要付出什么：** ',
          '**做完能带来什么真实变化：** ',
          '',
          '## 认知',
          '',
          '',
          '## 判断',
          '',
          `做：直接立项开始推进。（${today}）`,
          '',
          '## 目标',
          '',
          opts.goal?.trim() || '',
          '',
          '## 计划',
          '',
          '## 总结',
          '',
          '**结果：** ',
          '**动机回看：** ',
          '**经验：** ',
          '',
        ].join('\n'),
      )
      await scaffoldProjectSubdirs(safe, `立项「${safe}」。`)
      return homeRel
    },

    async archiveProject(projectName, finalStatus) {
      const safe = sanitizeSegment(projectName)
      const srcDir = resolveVaultPath(rootDir, `projects/${safe}`).absPath
      const dstDir = resolveVaultPath(rootDir, `projects/99_archives/${safe}`).absPath
      if (!(await exists(srcDir))) throw new Error(`找不到项目：${safe}`)
      if (await exists(dstDir)) throw new Error(`归档目录已存在同名项目：${safe}`)

      const homeRel = `projects/${safe}/${safe}.md`
      if (await exists(join(rootDir, homeRel))) {
        const { content } = await readVaultFile(homeRel)
        await writeVaultFile(homeRel, updateFrontmatterFields(content, { status: finalStatus }))
      }
      await mkdir(dirname(dstDir), { recursive: true })
      await rename(srcDir, dstDir)
      return `projects/99_archives/${safe}`
    },

    async restoreProject(projectName) {
      const safe = sanitizeSegment(projectName)
      const srcDir = resolveVaultPath(rootDir, `projects/99_archives/${safe}`).absPath
      const dstDir = resolveVaultPath(rootDir, `projects/${safe}`).absPath
      if (!(await exists(srcDir))) throw new Error(`找不到已归档项目：${safe}`)
      if (await exists(dstDir)) throw new Error(`活跃项目中已存在同名项目：${safe}`)

      await rename(srcDir, dstDir)
      const homeRel = `projects/${safe}/${safe}.md`
      if (await exists(join(rootDir, homeRel))) {
        const { content } = await readVaultFile(homeRel)
        await writeVaultFile(homeRel, updateFrontmatterFields(content, { status: 'doing' }))
      }
      return `projects/${safe}`
    },

    async renameProject(projectName, newName) {
      const safeOld = sanitizeSegment(projectName)
      if (RESERVED_PROJECT_DIRS.has(safeOld.toLowerCase())) {
        throw new Error(`保留目录不可重命名：${safeOld}`)
      }
      const trimmed = newName.trim()
      if (!trimmed) throw new Error('项目名称不能为空')
      if (/[<>:"/\\|?*\x00-\x1F]/.test(trimmed)) {
        throw new Error('项目名称不能包含特殊字符 <>:"/\\|?*')
      }
      if (trimmed.endsWith('.')) {
        throw new Error('项目名称不能以点号结尾')
      }
      const safeNew = sanitizeSegment(trimmed)
      if (RESERVED_PROJECT_DIRS.has(safeNew.toLowerCase())) {
        throw new Error(`保留目录名不可使用：${safeNew}`)
      }

      const srcDir = resolveVaultPath(rootDir, `projects/${safeOld}`).absPath
      if (!(await exists(srcDir))) throw new Error(`找不到项目：${safeOld}`)

      const nextHomeRel = `projects/${safeNew}/${safeNew}.md`
      if (safeOld === safeNew) {
        return { name: safeOld, relPath: nextHomeRel }
      }

      const dstDir = resolveVaultPath(rootDir, `projects/${safeNew}`).absPath
      const isCaseOnly = safeOld.toLowerCase() === safeNew.toLowerCase()
      if (!isCaseOnly && (await exists(dstDir))) {
        throw Object.assign(new Error(`项目已存在：${safeNew}`), { statusCode: 409 })
      }
      const oldHomeInSrc = join(srcDir, `${safeOld}.md`)
      const newHomeInSrc = join(srcDir, `${safeNew}.md`)
      if (!isCaseOnly && (await exists(oldHomeInSrc)) && (await exists(newHomeInSrc))) {
        throw Object.assign(new Error(`项目内已存在同名文件：${safeNew}.md`), { statusCode: 409 })
      }

      const renameCaseSafe = async (fromPath: string, toPath: string, tmpSibling: string) => {
        if (isCaseOnly) {
          await rename(fromPath, tmpSibling)
          try {
            await rename(tmpSibling, toPath)
          } catch (err) {
            await rename(tmpSibling, fromPath).catch(() => {})
            throw err
          }
        } else {
          await rename(fromPath, toPath)
        }
      }

      const tmpDir = resolveVaultPath(rootDir, `projects/.life-wiki-rename-${randomUUID()}`).absPath
      await renameCaseSafe(srcDir, dstDir, tmpDir)

      try {
        const oldHomeInDst = join(dstDir, `${safeOld}.md`)
        const newHomeInDst = join(dstDir, `${safeNew}.md`)
        if (await exists(oldHomeInDst)) {
          const tmpHome = join(dstDir, `.life-wiki-rename-${randomUUID()}.md`)
          await renameCaseSafe(oldHomeInDst, newHomeInDst, tmpHome)
        }
      } catch (err) {
        const rollbackTmp = resolveVaultPath(
          rootDir,
          `projects/.life-wiki-rollback-${randomUUID()}`,
        ).absPath
        await renameCaseSafe(dstDir, srcDir, rollbackTmp).catch(() => {})
        throw err
      }

      // Sync project path references in wiki/*.md per schema rules
      const wikiDir = join(rootDir, 'wiki')
      if (await exists(wikiDir)) {
        const wikiFiles = await readdir(wikiDir).catch(() => [] as string[])
        const oldPrefix = `projects/${safeOld}/`
        const oldHomePrefix = `projects/${safeOld}/${safeOld}.md`
        const newPrefix = `projects/${safeNew}/`
        const newHomePrefix = `projects/${safeNew}/${safeNew}.md`
        for (const fileName of wikiFiles) {
          if (!fileName.toLowerCase().endsWith('.md')) continue
          const wikiRel = `wiki/${fileName}`
          const orig = await readUtf8IfExists(join(wikiDir, fileName))
          if (!orig || !orig.includes(oldPrefix)) continue
          const next = orig
            .replaceAll(oldHomePrefix, newHomePrefix)
            .replaceAll(oldPrefix, newPrefix)
          if (next !== orig) {
            await writeVaultFile(wikiRel, next, orig)
          }
        }
      }

      return { name: safeNew, relPath: nextHomeRel }
    },

    async updateProjectMeta(projectName, patch) {
      const safe = sanitizeSegment(projectName)
      const relPath = `projects/${safe}/${safe}.md`
      const { content } = await readVaultFile(relPath)
      const updates: Record<string, string> = {}
      if (patch.status !== undefined) updates.status = patch.status
      if (patch.area !== undefined) updates.area = patch.area
      if (patch.created !== undefined) updates.created = patch.created
      if (patch.deadline !== undefined) updates.deadline = patch.deadline
      if (patch.timeframe !== undefined) updates.timeframe = patch.timeframe
      let next = Object.keys(updates).length > 0 ? updateFrontmatterFields(content, updates) : content
      if (patch.goal !== undefined) {
        next = replaceSectionBody(next, '目标', [patch.goal.trim()])
      }
      await writeVaultFile(relPath, next)
    },

    async togglePlanItem(projectName, lineIndex) {
      const safe = sanitizeSegment(projectName)
      const relPath = `projects/${safe}/${safe}.md`
      const { content } = await readVaultFile(relPath)
      const { lines, eol } = splitLines(content)
      if (lineIndex < 0 || lineIndex >= lines.length) {
        throw new Error(`Invalid plan line index: ${lineIndex}`)
      }
      lines[lineIndex] = toggleCheckboxLine(lines[lineIndex]!)
      await writeVaultFile(relPath, joinLines(lines, eol), content)
    },

    async addPlanItem(projectName, text) {
      const cleaned = text.trim()
      if (!cleaned) throw new Error('计划内容不能为空')
      const safe = sanitizeSegment(projectName)
      const relPath = `projects/${safe}/${safe}.md`
      const { content } = await readVaultFile(relPath)
      const parsed = splitLines(content)
      const sec = findSection(parsed.lines, '计划')
      let cleanedContent = content
      if (sec) {
        const filtered = [...parsed.lines]
        let removed = false
        for (let i = sec.endLine - 1; i >= sec.startLine; i -= 1) {
          const m = /^-\s+\[[ xX]\]\s*(.*)$/.exec((filtered[i] ?? '').trim())
          if (m && !m[1]!.replace(/^\d+[.、]\s*/, '').trim()) {
            filtered.splice(i, 1)
            removed = true
          }
        }
        if (removed) cleanedContent = joinLines(filtered, parsed.eol)
      }
      const existing = parsePlanItems(splitLines(cleanedContent).lines)
      const nextNum = existing.length + 1
      const hasNumber = /^\d+\.\s+/.test(cleaned)
      const newLine = `- [ ] ${hasNumber ? cleaned : `${nextNum}. ${cleaned}`}`
      await writeVaultFile(relPath, appendLineToSection(cleanedContent, '计划', newLine))
    },

    async addInboxItem(text, dateStr) {
      const cleaned = text.trim()
      if (!cleaned) throw new Error('收件箱内容不能为空')
      const date = dateStr ?? formatLocalDate(now())
      const existing =
        (await readUtf8IfExists(join(rootDir, 'inbox.md'))) ??
        '# Inbox\n\n## 待处理\n\n## 提议\n'
      const line = /^- \[[ xX]\] /.test(cleaned) ? cleaned : `- [ ] ${date} ${cleaned}`
      await writeVaultFile('inbox.md', appendLineToSection(existing, '待处理', line))
    },

    async toggleInboxItem(lineIndex) {
      const { content } = await readVaultFile('inbox.md')
      const { lines, eol } = splitLines(content)
      if (lineIndex < 0 || lineIndex >= lines.length) {
        throw new Error(`Invalid inbox line index: ${lineIndex}`)
      }
      lines[lineIndex] = toggleCheckboxLine(lines[lineIndex]!)
      await writeVaultFile('inbox.md', joinLines(lines, eol), content)
    },

    async inboxToIdea(lineIndex, titleOverride) {
      const { content } = await readVaultFile('inbox.md')
      const { lines } = splitLines(content)
      const line = lines[lineIndex]
      if (!line) throw new Error(`Invalid inbox line index: ${lineIndex}`)
      const cleaned = line
        .trim()
        .replace(/^-\s+\[[ xX]\]\s+/, '')
        .replace(/^\d{4}-\d{2}-\d{2}\s+/, '')
        .trim()
      const title = sanitizeSegment(
        (titleOverride?.trim() || cleaned.slice(0, 24)).replace(/\.md$/i, ''),
      )
      const ideaPath = await createIdea(title, cleaned)
      await deleteInboxItem(lineIndex)
      return ideaPath
    },

    async inboxToTask(lineIndex, projectName, dateStr) {
      const { content } = await readVaultFile('inbox.md')
      const { lines } = splitLines(content)
      const line = lines[lineIndex]
      if (!line) throw new Error(`Invalid inbox line index: ${lineIndex}`)
      const cleaned = line
        .trim()
        .replace(/^-\s+\[[ xX]\]\s+/, '')
        .replace(/^\d{4}-\d{2}-\d{2}\s+/, '')
        .trim()
      const taskPath = await addTask(projectName, cleaned, dateStr)
      await deleteInboxItem(lineIndex)
      return taskPath
    },

    async generateWeeklyReviewDraft(projectName, weekStrInput) {
      const safe = sanitizeSegment(projectName)
      const weekStr = weekStrInput ?? formatIsoWeek(now())
      const range = isoWeekDateRange(weekStr)
      const tasksDirAbs = resolveVaultPath(rootDir, `projects/${safe}/01_tasks`).absPath
      const summaryItems: string[] = []
      let totalMinutes = 0

      if (await exists(tasksDirAbs)) {
        const files = (await readdir(tasksDirAbs))
          .filter((f) => DATE_FILE_RE.test(f))
          .sort()
        for (const f of files) {
          const d = f.slice(0, 10)
          if (d < range.start || d > range.end) continue
          const raw = (await readUtf8IfExists(join(tasksDirAbs, f))) ?? ''
          const parsed = parseTaskFile(raw)
          totalMinutes += parsed.totalMinutes
          for (const t of parsed.tasks) {
            summaryItems.push(`${summaryItems.length + 1}. ${t.checked ? '✅' : '❌'} ${t.text}`)
          }
        }
      }

      const hoursText =
        totalMinutes >= 60
          ? `${(totalMinutes / 60).toFixed(1)} 小时（${totalMinutes} 分钟）`
          : `${totalMinutes} 分钟（${(totalMinutes / 60).toFixed(1)} 小时）`

      const relPath = `projects/${safe}/03_reviews/${weekStr}.md`
      const body = [
        '---',
        'status: draft',
        '---',
        '',
        `## 本周进展（${range.start.slice(5)} ~ ${range.end.slice(5)}）`,
        '',
        ...(summaryItems.length > 0 ? summaryItems : ['1. （本周暂无已记录任务）']),
        '',
        `本周投入：${hoursText}`,
        '',
        '## 问题与反思',
        '',
        '## 下周重点',
        '',
        '1. ',
        '',
      ].join('\n')
      const { absPath } = resolveVaultPath(rootDir, relPath)
      await mkdir(dirname(absPath), { recursive: true })
      try {
        await writeFile(absPath, body, { encoding: 'utf8', flag: 'wx' })
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
        const existing = await readFile(absPath, 'utf8')
        if (existing.replace(/\r\n/g, '\n') === EMPTY_REVIEW) await writeVaultFile(relPath, body, existing)
      }
      return relPath
    },

    async updateReview(relPath, patch) {
      let { content } = await readVaultFile(relPath)
      if (patch.status !== undefined) {
        content = updateFrontmatterFields(content, { status: patch.status })
      }
      if (patch.nextWeek !== undefined) {
        const numbered = patch.nextWeek
          .map((item) => item.trim())
          .filter((item) => item.length > 0)
          .map((item, idx) => `${idx + 1}. ${item.replace(/^\d+\.\s*/, '')}`)
        content = replaceSectionBody(
          content,
          '下周重点',
          numbered.length > 0 ? numbered : ['1. '],
          ['下周'],
        )
      }
      await writeVaultFile(relPath, content)
    },

    async appendDiary(text, dateStr, timeStr) {
      const verbatim = text.trim()
      if (!verbatim) throw new Error('日记内容不能为空')
      const current = now()
      const date = dateStr ?? formatLocalDate(current)
      const time = timeStr ?? formatLocalTime(current)

      const folderAbs = join(rootDir, 'raw', 'me', 'diary', date)
      const folderSt = await stat(folderAbs).catch(() => null)
      const relPath = folderSt?.isDirectory()
        ? `raw/me/diary/${date}/日记.md`
        : `raw/me/diary/${date}.md`
      const existing = await readUtf8IfExists(join(rootDir, relPath))

      if (existing === null) {
        await writeVaultFile(
          relPath,
          ['---', `date: ${date}`, '---', '', `## ${time}`, '', verbatim, ''].join('\n'),
        )
        return relPath
      }

      const eol = existing.includes('\r\n') ? '\r\n' : '\n'
      const trimmedEnd = existing.replace(/\s+$/, '')
      await writeVaultFile(relPath, `${trimmedEnd}${eol}${eol}## ${time}${eol}${eol}${verbatim}${eol}`)
      return relPath
    },

    async createWikiPage(title, body, sources = []) {
      const safe = sanitizeSegment(title.replace(/\.md$/i, ''))
      const relPath = `wiki/${safe}.md`
      const { absPath } = resolveVaultPath(rootDir, relPath)
      if (await exists(absPath)) throw new Error(`知识页已存在：${safe}`)
      const today = formatLocalDate(now())
      const sourcesBlock =
        sources.length > 0 ? ['sources:', ...sources.map((s) => `  - ${s}`)] : ['sources: []']
      const page = [
        '---',
        `title: ${safe}`,
        `updated: ${today}`,
        ...sourcesBlock,
        '---',
        '',
        `# ${safe}`,
        '',
        body.trim(),
        '',
      ].join('\n')
      await writeVaultFile(relPath, page)

      // Update wiki/index.md and wiki/log.md
      const indexExisting = (await readUtf8IfExists(join(rootDir, 'wiki/index.md'))) ?? '# Wiki 目录\n'
      const indexEol = indexExisting.includes('\r\n') ? '\r\n' : '\n'
      const summary = body.trim().split(/\r?\n/)[0]?.slice(0, 48) || '新建知识页'
      await writeVaultFile(
        'wiki/index.md',
        `${indexExisting.replace(/\s+$/, '')}${indexEol}- [${safe}](${safe}.md)：${summary}${indexEol}`,
      )

      const logExisting = (await readUtf8IfExists(join(rootDir, 'wiki/log.md'))) ?? '# Wiki 处理记录\n'
      const logEol = logExisting.includes('\r\n') ? '\r\n' : '\n'
      await writeVaultFile(
        'wiki/log.md',
        `${logExisting.replace(/\s+$/, '')}${logEol}${logEol}## ${today} create | ${safe}${logEol}${logEol}在 Life Wiki 界面新建知识页 [${safe}](${safe}.md)。${logEol}`,
      )
      return relPath
    },

    async updateAreas(areasInput) {
      const cleaned = [
        ...new Set(
          areasInput
            .map((a) => a.trim())
            .filter((a) => a.length > 0),
        ),
      ]
      if (cleaned.length === 0) throw new Error('至少保留一个领域')
      const schemaRel = 'system/schema.md'
      const existing =
        (await readUtf8IfExists(join(rootDir, schemaRel))) ?? '# 知识库规则\n\n领域清单：\n'
      const { lines, eol } = splitLines(existing)
      const idx = lines.findIndex((l) => l.trim().startsWith('领域清单'))
      const bulletLines = cleaned.map((a) => `- ${a}`)

      if (idx === -1) {
        const next = [...lines, '', '## 领域清单', '', '领域清单：', ...bulletLines, '']
        await writeVaultFile(schemaRel, joinLines(next, eol))
      } else {
        let end = idx + 1
        while (end < lines.length && ((lines[end] ?? '').trim() === '' || /^-\s+/.test((lines[end] ?? '').trim()))) {
          if ((lines[end] ?? '').trim() === '' && end > idx + 1) break
          end += 1
        }
        lines.splice(idx + 1, end - (idx + 1), ...bulletLines)
        await writeVaultFile(schemaRel, joinLines(lines, eol))
      }
      return cleaned
    },

    async commitSnapshot(message) {
      const status = await readGitStatus(rootDir)
      if (!status.isRepo) {
        return { committed: false, summary: '当前目录未启用本地 Git' }
      }
      if (status.dirtyCount === 0) {
        return { committed: false, summary: '没有待提交的改动' }
      }
      const { stdout: stagedBotFiles } = await execFileAsync('git',
        ['diff', '--cached', '--name-only', '--', ':(icase).agent'], { cwd: rootDir, windowsHide: true })
      if (stagedBotFiles.trim()) throw new Error('暂存区包含 DSH 程序数据，请先从暂存区移除后再提交快照')
      const msg = message?.trim() || `[Life Wiki] 手动提交快照 (${formatLocalDate(now())})`
      await execFileAsync('git', ['add', '-A', '--', '.', ':(exclude,icase,glob)[.]agent/**'], { cwd: rootDir, windowsHide: true })
      await execFileAsync('git', ['commit', '-m', msg], { cwd: rootDir, windowsHide: true })
      const { stdout } = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], {
        cwd: rootDir,
        windowsHide: true,
      })
      const hash = stdout.trim()
      return { committed: true, hash, summary: `已提交快照 ${hash}` }
    },
  }
}
