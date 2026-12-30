import { isAbsolute, normalize, relative, resolve } from 'node:path'
import {
  diffDays,
  diffDaysSigned,
  formatIsoWeek,
  formatLocalDate,
  formatLocalTime,
  isoWeekDateRange,
  parseStrictYmd,
} from '../shared/dateUtils.ts'
import {
  appendLineToSection,
  detectEol,
  findAnySection,
  findSection,
  getSectionText,
  joinLines,
  parseFrontmatter,
  parseFrontmatterList,
  replaceSectionBody,
  splitLines,
  updateFrontmatterFields,
  type FrontmatterResult,
  type SectionRange,
} from '../shared/mdSections.ts'
import {
  FROM_DATE_SUFFIX_RE,
  mergeEditedTaskBody,
  parseFromDate,
  parseTaskDuration,
  parseTaskPriority,
  priorityToLabel,
  stripTaskPriority,
  stripTrailingDuration,
  taskMatchKey,
} from '../shared/taskFormat.ts'
import type {
  InboxItem,
  PlanItem,
  ProjectStatus,
  RecurringTaskItem,
  ReviewStatus,
  TaskFileStatus,
  TaskItem,
  TaskPriority,
} from '../shared/types.ts'

export {
  appendLineToSection,
  detectEol,
  diffDays,
  diffDaysSigned,
  findAnySection,
  findSection,
  formatIsoWeek,
  formatLocalDate,
  formatLocalTime,
  getSectionText,
  isoWeekDateRange,
  joinLines,
  parseFromDate,
  parseFrontmatter,
  parseFrontmatterList,
  parseStrictYmd,
  parseTaskDuration,
  parseTaskPriority,
  priorityToLabel,
  replaceSectionBody,
  splitLines,
  stripTaskPriority,
  updateFrontmatterFields,
  type FrontmatterResult,
  type SectionRange,
}

const VALID_PROJECT_STATUSES = new Set<ProjectStatus>(['idea', 'cancel', 'todo', 'doing', 'pause', 'done'])
const VALID_TASK_STATUSES = new Set<TaskFileStatus>(['todo', 'doing', 'done'])
const VALID_REVIEW_STATUSES = new Set<ReviewStatus>(['draft', 'final'])
const FORBIDDEN_TOP_SEGMENTS = new Set(['.agent', '.git'])

function parseCheckboxMatch(line: string): [string, string, string, string] {
  const m = /^(\s*-\s+\[)([ xX])(\]\s+)(.*)$/.exec(line)
  if (!m) throw new Error(`Line is not a markdown checkbox: ${line}`)
  return [m[1]!, m[2]!, m[3]!, m[4]!]
}

export function setCheckboxPriority(line: string, priority: TaskPriority): string {
  const [pre, mark, mid, body] = parseCheckboxMatch(line)
  return `${pre}${mark}${mid}[${priorityToLabel(priority)}] ${stripTaskPriority(body)}`
}

export function setCheckboxText(line: string, nextText: string): string {
  const [pre, mark, mid, body] = parseCheckboxMatch(line)
  return `${pre}${mark}${mid}${mergeEditedTaskBody(body, nextText)}`
}

export function setCheckboxMinutes(line: string, minutes: number | null): string {
  const [pre, mark, mid, body] = parseCheckboxMatch(line)
  const cleaned = stripTrailingDuration(body)
  if (typeof minutes === 'number' && Number.isFinite(minutes) && minutes > 0) {
    return `${pre}${mark}${mid}${cleaned}（${Math.round(minutes)} min）`
  }
  return `${pre}${mark}${mid}${cleaned}`
}

export function toggleCheckboxLine(line: string, minutes?: number): string {
  const [pre, mark, mid, body] = parseCheckboxMatch(line)
  const nextChecked = mark.toLowerCase() !== 'x'
  const toggled = `${pre}${nextChecked ? 'x' : ' '}${mid}${body}`
  if (nextChecked && typeof minutes === 'number' && Number.isFinite(minutes) && minutes > 0) {
    return setCheckboxMinutes(toggled, minutes)
  }
  return toggled
}

function makeTaskItem(lineIndex: number, mark: string, text: string, rawLine: string): TaskItem {
  return {
    lineIndex,
    checked: mark.toLowerCase() === 'x',
    text,
    priority: parseTaskPriority(text),
    minutes: parseTaskDuration(text),
    fromDate: parseFromDate(text),
    rawLine,
  }
}

export function parseTaskFile(content: string): {
  status: TaskFileStatus | null
  valid: boolean
  formatIssues: string[]
  tasks: TaskItem[]
  logs: string[]
  reflections: string[]
  totalMinutes: number
} {
  const fm = parseFrontmatter(content)
  const formatIssues: string[] = []
  let status: TaskFileStatus | null = null

  if (!fm.hasFrontmatter) {
    formatIssues.push('缺少 YAML frontmatter（--- status: ... ---）')
  } else if (!fm.fields.status || !VALID_TASK_STATUSES.has(fm.fields.status as TaskFileStatus)) {
    formatIssues.push('status 字段无效或缺失（应为 todo / doing / done）')
  } else {
    status = fm.fields.status as TaskFileStatus
  }

  const locate = (names: string[]) =>
    names
      .map((n) => findSection(fm.lines, n))
      .filter((s): s is SectionRange => s !== null)
      .sort((a, b) => a.startLine - b.startLine)

  const taskSections = locate(['任务', '待办'])
  const logSections = locate(['日志', '记录'])
  const refSec = findSection(fm.lines, '反思')

  if (taskSections.length === 0 && logSections.length === 0) {
    formatIssues.push('缺少 `## 任务` 栏目')
  }

  const tasks: TaskItem[] = []
  for (const sec of taskSections) {
    const before = tasks.length
    for (let i = sec.startLine; i < sec.endLine; i += 1) {
      const rawLine = fm.lines[i] ?? ''
      const m = /^-\s+\[([ xX])\]\s+(.*)$/.exec(rawLine.trim())
      if (m) tasks.push(makeTaskItem(i, m[1]!, m[2]!.trim(), rawLine))
    }
    if (tasks.length === before && fm.lines.slice(sec.startLine, sec.endLine).some((l) => l.trim().length > 0)) {
      formatIssues.push('`## 任务` 栏未使用标准 `- [ ]` 勾选框')
    }
  }

  const logs = logSections
    .flatMap((s) => fm.lines.slice(s.startLine, s.endLine))
    .map((l) => l.trim())
    .filter(Boolean)

  if (taskSections.length === 0 && logSections.length === 0) {
    const end = refSec ? refSec.headingLine : fm.lines.length
    for (let i = fm.bodyStartLine; i < end; i += 1) {
      const rawLine = fm.lines[i] ?? ''
      const trimmed = rawLine.trim()
      if (!trimmed || /^#\s+/.test(trimmed)) continue
      const m = /^-\s+\[([ xX])\]\s+(.*)$/.exec(trimmed)
      if (m) tasks.push(makeTaskItem(i, m[1]!, m[2]!.trim(), rawLine))
      else logs.push(trimmed)
    }
  }

  const reflections = refSec
    ? fm.lines.slice(refSec.startLine, refSec.endLine).map((l) => l.trim()).filter(Boolean)
    : []

  return {
    status,
    valid: formatIssues.length === 0,
    formatIssues,
    tasks,
    logs,
    reflections,
    totalMinutes: tasks.reduce((sum, t) => sum + (t.minutes ?? 0), 0),
  }
}

export function parseProjectStatus(value: string | undefined): ProjectStatus {
  return value && VALID_PROJECT_STATUSES.has(value as ProjectStatus) ? (value as ProjectStatus) : 'todo'
}

export function parseReviewStatus(value: string | undefined): ReviewStatus | null {
  return value && VALID_REVIEW_STATUSES.has(value as ReviewStatus) ? (value as ReviewStatus) : null
}

export function parsePlanItems(lines: string[]): PlanItem[] {
  const sec = findSection(lines, '计划')
  if (!sec) return []
  const items: PlanItem[] = []
  for (let i = sec.startLine; i < sec.endLine; i += 1) {
    const rawLine = lines[i] ?? ''
    const m = /^-\s+\[([ xX])\]\s+(.*)$/.exec(rawLine.trim())
    if (!m) continue
    const text = m[2]!.trim()
    if (!text.replace(/^\d+[.、]\s*/, '').trim()) continue
    items.push({ lineIndex: i, checked: m[1]!.toLowerCase() === 'x', text, rawLine })
  }
  return items
}

export function parseRecurringTasks(lines: string[]): RecurringTaskItem[] {
  const sec = findSection(lines, '每日重复')
  if (!sec) return []
  const items: RecurringTaskItem[] = []
  const seen = new Set<string>()
  for (let i = sec.startLine; i < sec.endLine; i += 1) {
    const m = /^-\s+(?:\[[ xX]\]\s+)?(.+)$/.exec((lines[i] ?? '').trim())
    if (!m) continue
    const rawBody = m[1]!.trim()
    const priority = parseTaskPriority(rawBody)
    const text = stripTrailingDuration(stripTaskPriority(rawBody)).replace(FROM_DATE_SUFFIX_RE, ' ').trim()
    if (!text) continue
    const key = taskMatchKey(text)
    if (seen.has(key)) continue
    seen.add(key)
    items.push({ text, priority })
  }
  return items
}

export function updateRecurringTasksSection(content: string, items: RecurringTaskItem[]): string {
  const { lines, eol } = splitLines(content)
  const sec = findSection(lines, '每日重复')
  if (items.length === 0) {
    if (!sec) return content
    const next = [...lines]
    next.splice(sec.headingLine, sec.endLine - sec.headingLine)
    const idx = Math.max(0, sec.headingLine - 1)
    while (idx < next.length - 1 && (next[idx] ?? '').trim() === '' && (next[idx + 1] ?? '').trim() === '') {
      next.splice(idx, 1)
    }
    return joinLines(next, eol)
  }
  const bodyLines = items.map((it) => `- [${priorityToLabel(it.priority)}] ${it.text}`)
  if (sec) return replaceSectionBody(content, '每日重复', bodyLines)
  const next = [...lines]
  const summarySec = findSection(next, '总结')
  if (summarySec) {
    const ins = ['## 每日重复', '', ...bodyLines, '']
    if (summarySec.headingLine > 0 && (next[summarySec.headingLine - 1] ?? '').trim() !== '') ins.unshift('')
    next.splice(summarySec.headingLine, 0, ...ins)
    return joinLines(next, eol)
  }
  if (next.length > 0 && next[next.length - 1]?.trim() !== '') next.push('')
  next.push('## 每日重复', '', ...bodyLines, '')
  return joinLines(next, eol)
}

export function parseInbox(content: string): { items: InboxItem[]; proposals: string[] } {
  const { lines } = splitLines(content)
  const items: InboxItem[] = []
  const pending = findSection(lines, '待处理')
  if (pending) {
    for (let i = pending.startLine; i < pending.endLine; i += 1) {
      const rawLine = lines[i] ?? ''
      const m = /^-\s+\[([ xX])\]\s+(.*)$/.exec(rawLine.trim())
      if (m) items.push({ lineIndex: i, checked: m[1]!.toLowerCase() === 'x', text: m[2]!.trim(), rawLine })
    }
  }
  const proposals: string[] = []
  const prop = findSection(lines, '提议')
  if (prop) {
    for (let i = prop.startLine; i < prop.endLine; i += 1) {
      const t = (lines[i] ?? '').trim()
      if (t && !t.startsWith('AI 觉得规矩要改')) proposals.push(t.replace(/^-\s+/, ''))
    }
  }
  return { items, proposals }
}

/**
 * Resolves a vault-relative path with strict containment and case/dot-insensitive system isolation.
 * Rejects NUL bytes, drive-letter/UNC/absolute paths, root '.', traversal '..', and '.agent'/'.git'.
 */
export function resolveVaultPath(vaultRoot: string, relPath: string): {
  absPath: string
  normalizedRel: string
} {
  if (!relPath || typeof relPath !== 'string' || relPath.includes('\0')) {
    throw new Error('Path is required')
  }
  // A vault can contain paths written on another OS. Check both separators.
  if (/^(?:[\\/]|[a-zA-Z]:)/.test(relPath)) {
    throw new Error(`Path must be relative to vault: ${relPath}`)
  }
  const cleaned = relPath.replace(/\\/g, '/')
  if (!cleaned || cleaned === '.') throw new Error(`Invalid relative path: ${relPath}`)
  const rootAbs = resolve(vaultRoot)
  const targetAbs = resolve(rootAbs, cleaned)
  const rel = relative(rootAbs, targetAbs)
  if (!rel || rel === '.' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Path escapes outside vault: ${relPath}`)
  }
  const normalizedRel = normalize(rel).replace(/\\/g, '/')
  for (const seg of normalizedRel.split('/')) {
    const canonical = seg.trim().toLowerCase().replace(/[. ]+$/, '')
    if (FORBIDDEN_TOP_SEGMENTS.has(canonical)) {
      throw new Error(`Forbidden path inside vault: ${normalizedRel}`)
    }
  }
  return { absPath: targetAbs, normalizedRel }
}
