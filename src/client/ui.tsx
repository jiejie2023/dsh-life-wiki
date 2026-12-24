import { recordProgress } from './todayOrder.ts'
import React, { useEffect, useRef, useState } from 'react'
import { applyOptimisticTaskTextEdit, priorityToLabel, stripTaskFromDate, taskMatchKey } from '../shared/taskFormat.ts'
import type { CarryOverTaskItem, ProjectTaskGroup, RecurringTaskItem, ReviewStatus, TaskFileStatus, TaskPriority } from '../shared/types.ts'
import type { RunActionFn } from './App.tsx'
import { api } from './api.ts'
import { IconCheck, IconChevronDown, IconSearch, IconX } from './components/Icons.tsx'
import { applyReviewSections, parseReviewSections, type ReviewDraft } from './reviewMarkdown.ts'

export const folderBasename = (p: string) => p.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) || p

export function openDatePicker(ref: React.RefObject<HTMLInputElement | null>) {
  try { ref.current?.showPicker?.() } catch { ref.current?.focus(); ref.current?.click() }
}

/** Shared outside-click & Escape dismiss listener (replaces 10+ duplicated useEffect hooks). */
export function useDismiss(
  active: boolean,
  menus: Array<{ open: boolean; selector: string; close: () => void }>,
  onEscape?: () => void,
) {
  const latest = useRef({ menus, onEscape })
  latest.current = { menus, onEscape }
  useEffect(() => {
    if (!active) return
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null
      for (const m of latest.current.menus) if (m.open && !t?.closest(m.selector)) m.close()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (latest.current.onEscape) latest.current.onEscape()
      else for (const m of latest.current.menus) if (m.open) m.close()
    }
    document.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('mousedown', onDown); window.removeEventListener('keydown', onKey) }
  }, [active])
}

/** Shared optimistic task-group mutation handlers (used by both TodayView and ProjectsView). */
export function useTaskGroupActions(
  root: string, date: string,
  dispatch: (
    projectName: string,
    fileRelPath: string,
    action: () => Promise<unknown>,
    patchGroup: (g: ProjectTaskGroup) => ProjectTaskGroup,
    toast?: string,
  ) => Promise<boolean>,
) {
  const progress: typeof dispatch = (name, path, action, patch, toast) =>
    dispatch(name, path, async () => {
      const result = await action()
      recordProgress(root, date, name)
      return result
    }, patch, toast)
  const rawOf = (g: ProjectTaskGroup, lineIndex: number) => g.tasks.find((t) => t.lineIndex === lineIndex)?.rawLine ?? ''
  const sumMin = (tasks: ProjectTaskGroup['tasks']) => tasks.reduce((s, t) => s + (t.minutes ?? 0), 0)

  return {
    onToggleTask: (g: ProjectTaskGroup, idx: number, minutes?: number) => {
      void progress(g.projectName, g.fileRelPath, () => api.toggleTask(g.fileRelPath, idx, rawOf(g, idx), minutes), (cur) => {
        const tasks = cur.tasks.map((t) => t.lineIndex === idx ? { ...t, checked: !t.checked, minutes: !t.checked ? (minutes ?? t.minutes) : t.minutes } : t)
        return { ...cur, tasks, totalMinutes: sumMin(tasks) }
      })
    },
    onSetMinutes: (g: ProjectTaskGroup, idx: number, minutes: number | null) => {
      void progress(g.projectName, g.fileRelPath, () => api.setTaskMinutes(g.fileRelPath, idx, rawOf(g, idx), minutes), (cur) => {
        const tasks = cur.tasks.map((t) => (t.lineIndex === idx ? { ...t, minutes } : t))
        return { ...cur, tasks, totalMinutes: sumMin(tasks) }
      })
    },
    onSetPriority: (g: ProjectTaskGroup, idx: number, priority: TaskPriority) => {
      void dispatch(g.projectName, g.fileRelPath, () => api.setTaskPriority(g.fileRelPath, idx, rawOf(g, idx), priority), (cur) => ({
        ...cur, tasks: cur.tasks.map((t) => (t.lineIndex === idx ? { ...t, priority } : t)),
      }))
    },
    onUpdateTaskText: (g: ProjectTaskGroup, idx: number, text: string) => {
      void dispatch(g.projectName, g.fileRelPath, () => api.updateTaskText(g.fileRelPath, idx, rawOf(g, idx), text), (cur) => {
        const tasks = cur.tasks.map((t) => (t.lineIndex === idx ? applyOptimisticTaskTextEdit(t, text) : t))
        return { ...cur, tasks, totalMinutes: sumMin(tasks) }
      })
    },
    onDeleteTask: (g: ProjectTaskGroup, idx: number) => {
      void dispatch(g.projectName, g.fileRelPath, () => api.deleteTask(g.fileRelPath, idx, rawOf(g, idx)), (cur) => {
        const tasks = cur.tasks.filter((t) => t.lineIndex !== idx)
        return { ...cur, tasks, totalMinutes: sumMin(tasks) }
      })
    },
    onToggleRecurring: (g: ProjectTaskGroup, text: string, priority: TaskPriority, enabled: boolean) => {
      const clean = stripTaskFromDate(text).trim(), key = taskMatchKey(clean)
      void dispatch(g.projectName, g.fileRelPath, () => api.setRecurringTask(g.projectName, clean, priority, enabled), (cur) => {
        const list = cur.recurringTasks ?? []
        const nextRec = enabled
          ? list.some((r) => taskMatchKey(r.text) === key) ? list.map((r) => (taskMatchKey(r.text) === key ? { text: clean, priority } : r)) : [...list, { text: clean, priority }]
          : list.filter((r) => taskMatchKey(r.text) !== key)
        return { ...cur, recurringTasks: nextRec }
      }, enabled ? '已设为每日重复' : '已取消每日重复')
    },
    onMaterializeRecurring: (g: ProjectTaskGroup, item: RecurringTaskItem, opts: { checked?: boolean; minutes?: number | null; nextText?: string }) => {
      const targetText = opts.nextText?.trim() || item.text, key = taskMatchKey(targetText)
      void progress(g.projectName, g.fileRelPath, () => api.materializeRecurringTask(g.projectName, targetText, item.priority, date, { originalText: item.text, checked: opts.checked, minutes: opts.minutes }), (cur) => {
        const ms = typeof opts.minutes === 'number' && opts.minutes > 0 ? `（${Math.round(opts.minutes)} min）` : ''
        const tasks = cur.tasks.some((t) => taskMatchKey(t.text) === key)
          ? cur.tasks.map((t) => taskMatchKey(t.text) === key ? { ...t, checked: opts.checked ?? t.checked, minutes: opts.minutes !== undefined ? opts.minutes : t.minutes } : t)
          : [...cur.tasks, { lineIndex: Date.now(), checked: Boolean(opts.checked), text: `[${priorityToLabel(item.priority)}] ${targetText}${ms}`, priority: item.priority, minutes: opts.minutes ?? null, fromDate: null, rawLine: `- [${opts.checked ? 'x' : ' '}] [${priorityToLabel(item.priority)}] ${targetText}${ms}` }]
        return { ...cur, exists: true, status: cur.status ?? 'doing', tasks, totalMinutes: sumMin(tasks) }
      })
    },
    onCarryOver: (g: ProjectTaskGroup, items: CarryOverTaskItem[]) => {
      const payload = items.map(({ text, priority, fromLabel, sourceDate, sourceLineIndex }) => ({ text, priority, fromLabel, sourceDate, sourceLineIndex }))
      const brought = new Set(items.map((it) => taskMatchKey(it.text)))
      void progress(g.projectName, g.fileRelPath, () => api.carryOverTasks(g.projectName, date, payload), (cur) => {
        const existing = new Set(cur.tasks.map((t) => taskMatchKey(t.text)))
        const add = items.filter((it) => !existing.has(taskMatchKey(it.text))).map((it, i) => ({
          lineIndex: Date.now() + i, checked: false, text: `[${priorityToLabel(it.priority)}] ${it.text}（来自 ${it.fromLabel}）`,
          priority: it.priority, minutes: null, fromDate: it.fromLabel, rawLine: `- [ ] [${priorityToLabel(it.priority)}] ${it.text}（来自 ${it.fromLabel}）`,
        }))
        return { ...cur, exists: true, status: cur.status ?? 'doing', tasks: [...cur.tasks, ...add], carryOverTasks: (cur.carryOverTasks ?? []).filter((c) => !brought.has(taskMatchKey(c.text))) }
      }, items.length > 1 ? `已移入 ${items.length} 项到今日` : '已移入今日')
    },
    onAddTask: (projectName: string, text: string, priority: TaskPriority) =>
      progress(projectName, `projects/${projectName}/01_tasks/${date}.md`, () => api.addTask(projectName, text, date, priority), (cur) => ({
        ...cur, exists: true, status: cur.status ?? 'doing',
        tasks: [...cur.tasks, { lineIndex: Date.now(), checked: false, text: `[${priorityToLabel(priority)}] ${text}`, priority, minutes: null, fromDate: null, rawLine: `- [ ] [${priorityToLabel(priority)}] ${text}` }],
      })),
    onSelectStatus: (g: ProjectTaskGroup, next: TaskFileStatus) => {
      if (g.status === next) return
      void dispatch(g.projectName, g.fileRelPath, () => api.updateTaskStatus(g.fileRelPath, next), (cur) => ({ ...cur, status: next }))
    },
    onAppendNote: (g: ProjectTaskGroup, section: 'log' | 'reflection', text: string) =>
      progress(g.projectName, g.fileRelPath, async () => {
        const rel = g.exists ? g.fileRelPath : (await api.createTaskFile(g.projectName, date)).relPath
        await api.appendTaskEntry(rel, section, text)
      }, (cur) => section === 'log' ? { ...cur, exists: true, logs: [...cur.logs, text] } : { ...cur, exists: true, reflections: [...cur.reflections, text] }),
  }
}

/** Shared review file loader + optimistic writer used by WeekReviewCard and ProjectReviewPanel. */
export function useReviewEditor(relPath: string | null, reloadKey: string, fallback: (() => ReviewDraft | null) | null, onRunAction: RunActionFn) {
  const [rawContent, setRawContent] = useState<string | null>(null)
  const [draft, setDraft] = useState<ReviewDraft | null>(null)
  const [loading, setLoading] = useState(Boolean(relPath))
  const [saving, setSaving] = useState(false)
  const dirtyRef = useRef(false)
  const rawRef = useRef<string | null>(null)
  const draftRef = useRef<ReviewDraft | null>(null)

  useEffect(() => {
    if (!relPath) { setRawContent(null); setDraft(null); setLoading(false); return }
    let alive = true
    setLoading(true); dirtyRef.current = false
    api.readFile(relPath).then((res) => {
      if (!alive) return
      const parsed = parseReviewSections(res.content)
      setRawContent(res.content); setDraft(parsed); rawRef.current = res.content; draftRef.current = parsed
    }).catch(() => {
      if (!alive) return
      const fb = fallback?.() ?? null
      setRawContent(null); setDraft(fb); rawRef.current = null; draftRef.current = fb
    }).finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [relPath, reloadKey])

  const persistNow = async (next: ReviewDraft) => {
    const base = rawRef.current
    if (!relPath || base === null) return
    const nextMd = applyReviewSections(base, next)
    dirtyRef.current = false
    if (nextMd === base) return
    setSaving(true)
    try {
      const ok = await onRunAction(async () => { await api.writeFile(relPath, nextMd, base); rawRef.current = nextMd; setRawContent(nextMd) })
      if (!ok) dirtyRef.current = true
    } finally { setSaving(false) }
  }

  const commitDraft = (next: ReviewDraft, immediate = false) => {
    setDraft(next); draftRef.current = next; dirtyRef.current = true
    if (immediate) void persistNow(next)
  }

  const flushSave = async () => { if (dirtyRef.current && draftRef.current) await persistNow(draftRef.current) }
  return { rawContent, draft, loading, saving, commitDraft, flushSave }
}

export function ReviewStatusMenu({
  status, open, setOpen, readOnly, dataAttr, onSelect,
}: {
  status: ReviewStatus; open: boolean; setOpen: (fn: (v: boolean) => boolean) => void
  readOnly?: boolean; dataAttr: string; onSelect: (next: ReviewStatus) => void
}) {
  if (readOnly) {
    return <span className="lw-status-trigger" style={{ cursor: 'default' }}><span className={`lw-status-dot ${status === 'final' ? 'done' : 'todo'}`} /><span>{status === 'final' ? '已审核' : '待审核'}</span></span>
  }
  return (
    <div className="lw-menu-wrap" {...{ [dataAttr]: '' }}>
      <button type="button" className={`lw-status-trigger ${open ? 'open' : ''}`} onClick={() => setOpen((v) => !v)}>
        <span className={`lw-status-dot ${status === 'final' ? 'done' : 'todo'}`} />
        <span>{status === 'final' ? '已审核' : '待审核'}</span>
        <IconChevronDown size={12} />
      </button>
      {open && (
        <div className="lw-menu" role="menu">
          {([['draft', '待审核', 'todo'], ['final', '已审核', 'done']] as const).map(([val, label, dot]) => (
            <button key={val} type="button" role="menuitem" className={`lw-menu-item ${status === val ? 'active' : ''}`}
              onClick={() => { setOpen(() => false); if (status !== val) onSelect(val) }}>
              <span className={`lw-status-dot ${dot}`} /><span style={{ flex: 1 }}>{label}</span>{status === val && <IconCheck size={12} />}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

export function SearchBox({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder: string }) {
  return (
    <div className="lw-diary-search">
      <IconSearch size={13} />
      <input className="lw-inline-input" style={{ fontSize: 13, padding: 0 }} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} />
      {value && <button type="button" className="lw-icon-btn" style={{ height: 20, minWidth: 20, padding: 0 }} onClick={() => onChange('')} aria-label="清空搜索"><IconX size={12} /></button>}
    </div>
  )
}

export function Lightbox({ src, onClose }: { src: string; onClose: () => void }) {
  return (
    <div className="lw-backdrop lw-backdrop-center" onClick={(e) => { e.stopPropagation(); onClose() }}>
      <img src={src} alt="预览" style={{ maxWidth: '92vw', maxHeight: '88vh', borderRadius: 10, boxShadow: 'var(--lw-shadow-lg)' }} />
    </div>
  )
}

export function Modal({ title, onClose, onSubmit, children, footer }: {
  title: string; onClose: () => void; onSubmit?: (e: React.FormEvent) => void; children: React.ReactNode; footer?: React.ReactNode
}) {
  const inner = (
    <>
      <div className="lw-panel-header"><strong>{title}</strong><button type="button" className="lw-icon-btn" onClick={onClose}><IconX /></button></div>
      <div className="lw-panel-body lw-stack" style={{ gap: 12 }}>{children}</div>
      {footer && <div className="lw-panel-footer">{footer}</div>}
    </>
  )
  return (
    <div className="lw-backdrop lw-backdrop-center" onClick={onClose}>
      {onSubmit
        ? <form className="lw-modal" onClick={(e) => e.stopPropagation()} onSubmit={onSubmit}>{inner}</form>
        : <div className="lw-modal" onClick={(e) => e.stopPropagation()}>{inner}</div>}
    </div>
  )
}

export function AutoTextarea({ value, onChange, onBlur, placeholder, className = 'lw-idea-field' }: {
  value: string; onChange: (v: string) => void; onBlur: () => void; placeholder: string; className?: string
}) {
  const ref = useRef<HTMLTextAreaElement | null>(null)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
  }, [value])
  return <textarea ref={ref} className={className} rows={1} value={value} onChange={(e) => onChange(e.target.value)} onBlur={onBlur} placeholder={placeholder} />
}
