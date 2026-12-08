import type { TaskItem, TaskPriority } from './types.ts'

export const PRIORITY_ORDER: Record<TaskPriority, number> = { high: 0, medium: 1, low: 2 }

export const PRIORITY_PREFIX_RE =
  /^\s*(?:\[\s*(高|中|低|P1|P2|P3)\s*\]|【\s*(高|中|低)\s*】)\s*/i

export const DURATION_SUFFIX_RE =
  /\s*[（(]\s*(\d+(?:\.\d+)?)\s*(分钟|分|min|小时|h)\s*[）)]\s*$/i

export const FROM_DATE_SUFFIX_RE = /\s*[（(]\s*来自\s*(\d{2}-\d{2})\s*[）)]\s*/g

const TRAILING_META_RE =
  /(?:\s*[（(]\s*(?:(\d+(?:\.\d+)?)\s*(分钟|分|min|小时|h)|来自\s*(\d{2}-\d{2}))\s*[）)])+\s*$/i

export function normalizePriority(p: unknown): TaskPriority {
  return p === 'high' || p === 'low' ? p : 'medium'
}

export function priorityToLabel(priority: TaskPriority): '高' | '中' | '低' {
  return priority === 'high' ? '高' : priority === 'low' ? '低' : '中'
}

export function parseTaskPriority(text: string): TaskPriority {
  const m = PRIORITY_PREFIX_RE.exec(text)
  const token = (m?.[1] ?? m?.[2] ?? '').toUpperCase()
  return token === '高' || token === 'P1' ? 'high' : token === '低' || token === 'P3' ? 'low' : 'medium'
}

export function stripTaskPriority(text: string): string {
  return text.replace(PRIORITY_PREFIX_RE, '').trimStart()
}

/** Parse trailing duration token (anchored to suffix metadata cluster so mid-sentence durations like "准备（30 分钟）演讲" are never misread). */
export function parseTaskDuration(text: string): number | null {
  const tail = TRAILING_META_RE.exec(text)?.[0]
  if (!tail) return null
  const m = /[（(]\s*(\d+(?:\.\d+)?)\s*(分钟|分|min|小时|h)\s*[）)]/i.exec(tail)
  if (!m) return null
  const num = Number(m[1])
  if (!Number.isFinite(num)) return null
  const unit = m[2]!.toLowerCase()
  return unit === '小时' || unit === 'h' ? Math.round(num * 60) : Math.round(num)
}

export function parseFromDate(text: string): string | null {
  const m = /[（(]\s*来自\s*(\d{2}-\d{2})\s*[）)]/.exec(text)
  return m ? m[1]! : null
}

export function stripTaskFromDate(text: string): string {
  return text.replace(FROM_DATE_SUFFIX_RE, ' ').trim()
}

export function stripTrailingDuration(text: string): string {
  const tailMatch = TRAILING_META_RE.exec(text)
  if (!tailMatch) return text.trimEnd()
  const head = text.slice(0, tailMatch.index).trimEnd()
  const fromDate = parseFromDate(tailMatch[0])
  return fromDate ? `${head}（来自 ${fromDate}）` : head
}

export function taskMatchKey(text: string): string {
  return stripTaskFromDate(stripTrailingDuration(stripTaskPriority(text)))
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

export function cleanTaskDisplayText(text: string, hasMinutes: boolean): string {
  let out = text.replace(PRIORITY_PREFIX_RE, '')
  if (hasMinutes) out = stripTrailingDuration(out)
  return out.replace(FROM_DATE_SUFFIX_RE, ' ').trimEnd()
}

/**
 * Rebuilds a task body canonically as `[prio] <core>（来自 MM-DD）（N min）`,
 * preserving orthogonal priority/fromDate/duration unless explicitly provided in nextText.
 */
export function mergeEditedTaskBody(origBody: string, nextText: string): string {
  const cleanedInput = nextText.replace(/\r?\n/g, ' ').trim()
  if (!cleanedInput || !stripTaskPriority(cleanedInput).trim()) {
    throw new Error('任务内容不能为空')
  }

  const hasInputPrio = PRIORITY_PREFIX_RE.test(cleanedInput)
  const inputMins = parseTaskDuration(cleanedInput)
  const inputFrom = parseFromDate(cleanedInput)

  const prioPrefix = hasInputPrio
    ? ''
    : PRIORITY_PREFIX_RE.test(origBody)
      ? `[${priorityToLabel(parseTaskPriority(origBody))}] `
      : ''

  const fromDate = inputFrom ?? parseFromDate(origBody)
  const origDurRaw = TRAILING_META_RE.exec(origBody)?.[0]
  const origDurToken = origDurRaw
    ? /[（(]\s*\d+(?:\.\d+)?\s*(?:分钟|分|min|小时|h)\s*[）)]/i.exec(origDurRaw)?.[0] ?? ''
    : ''
  const inputDurRaw = inputMins !== null
    ? /[（(]\s*\d+(?:\.\d+)?\s*(?:分钟|分|min|小时|h)\s*[）)]/i.exec(TRAILING_META_RE.exec(cleanedInput)![0])?.[0] ?? ''
    : ''
  const durToken = inputDurRaw || origDurToken

  const core = stripTaskFromDate(stripTrailingDuration(cleanedInput))
  return `${prioPrefix}${core}${fromDate ? `（来自 ${fromDate}）` : ''}${durToken}`
}

export function applyOptimisticTaskTextEdit(task: TaskItem, nextText: string): TaskItem {
  const merged = mergeEditedTaskBody(task.text, nextText)
  const prefix = /^(\s*-\s+\[[ xX]\]\s+)/.exec(task.rawLine)?.[1] ?? `- [${task.checked ? 'x' : ' '}] `
  return {
    ...task,
    text: merged,
    priority: parseTaskPriority(merged),
    minutes: parseTaskDuration(merged),
    fromDate: parseFromDate(merged),
    rawLine: `${prefix}${merged}`,
  }
}

export function sortTasks(tasks: readonly TaskItem[]): TaskItem[] {
  return [...tasks].sort(
    (a, b) =>
      Number(a.checked) - Number(b.checked) ||
      PRIORITY_ORDER[normalizePriority(a.priority)] - PRIORITY_ORDER[normalizePriority(b.priority)] ||
      a.lineIndex - b.lineIndex,
  )
}
