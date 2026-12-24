import { PRIORITY_ORDER, taskMatchKey } from '../shared/taskFormat.ts'
import type { ProjectTaskGroup } from '../shared/types.ts'

function readList(key: string): string[] {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? '[]')
    return Array.isArray(value) ? value.filter((v) => typeof v === 'string') : []
  } catch { return [] }
}

const pinKey = (root: string) => 'life-wiki:pins:' + root
const activityKey = (root: string) => 'life-wiki:progress:' + root
export const pinnedProjects = (root: string) => readList(pinKey(root))
export function savePins(root: string, names: string[]) {
  try { localStorage.setItem(pinKey(root), JSON.stringify(names)) } catch { /* session only */ }
}

// Keep a bounded, device-local history. Only successful work actions call this.
export function recordProgress(root: string, date: string, name: string) {
  const key = activityKey(root), item = date + ':' + name
  const entries = [item, ...readList(key).filter((v) => v !== item)].slice(0, 300)
  try { localStorage.setItem(key, JSON.stringify(entries)) } catch { /* storage unavailable */ }
}

export function initialOrder(groups: ProjectTaskGroup[], root: string, date: string, isToday: boolean) {
  const history = readList(activityKey(root))
  const skipped = new Set(readList('life-wiki:skipped-recurring:' + date))
  const dismissed = new Set(readList('life-wiki:dismissed-carryover:' + date))
  const ranks = groups.map((g) => {
    const real = new Set(g.tasks.map((t) => taskMatchKey(t.text)))
    const pending = g.tasks.filter((t) => !t.checked).map((t) => t.priority)
    if (isToday) {
      for (const [items, hidden] of [[g.recurringTasks, skipped], [g.carryOverTasks, dismissed]] as const) {
        for (const t of items ?? []) {
          const key = taskMatchKey(t.text)
          if (key && !real.has(key) && !hidden.has(g.projectName + '::' + key)) pending.push(t.priority)
        }
      }
    }
    const recent = history.indexOf(date + ':' + g.projectName)
    const started = recent >= 0 || g.logs.length > 0 || g.reflections.length > 0 || g.tasks.some((t) => t.checked || t.minutes)
    const done = g.valid && !pending.length && (g.tasks.length > 0 || g.status === 'done')
    const priority = pending.reduce<number>((best, p) => Math.min(best, PRIORITY_ORDER[p] ?? 1), 3)
    return { name: g.projectName, bucket: done ? 2 : started ? 0 : 1, recent: recent < 0 ? Infinity : recent, priority }
  })
  ranks.sort((a, b) => a.bucket - b.bucket || a.recent - b.recent || a.priority - b.priority ||
    a.name.localeCompare(b.name, 'zh-CN', { numeric: true }))
  return new Map(ranks.map((r, i) => [r.name, i]))
}

// Reuse the rank captured on entry. Newly revealed projects stay below the existing cards.
export function stableCards(groups: ProjectTaskGroup[], ranks: Map<string, number>, pins: string[]) {
  const rank = (name: string) => {
    const index = pins.indexOf(name)
    return index >= 0 ? index - pins.length : ranks.get(name) ?? ranks.size
  }
  return [...groups].sort((a, b) => rank(a.projectName) - rank(b.projectName))
}

export function movePin(pins: string[], name: string, target: string) {
  const from = pins.indexOf(name), to = pins.indexOf(target)
  if (from < 0 || to < 0 || from === to) return pins
  const next = [...pins]
  next.splice(from, 1)
  next.splice(to, 0, name)
  return next
}
