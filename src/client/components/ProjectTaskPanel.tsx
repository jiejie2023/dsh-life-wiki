import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  cleanTaskDisplayText, normalizePriority, priorityToLabel as priorityLabel,
  sortTasks, stripTaskPriority, taskMatchKey,
} from '../../shared/taskFormat.ts'
import type { CarryOverTaskItem, ProjectTaskGroup, RecurringTaskItem, TaskFileStatus, TaskItem, TaskPriority } from '../../shared/types.ts'
import { useDismiss } from '../ui.tsx'
import { IconCheck, IconChevronDown, IconClock, IconFile, IconPlus, IconRepeat, IconX } from './Icons.tsx'
import { InlineText } from './MarkdownView.tsx'

export { normalizePriority, priorityLabel, sortTasks }

const readDailySet = (key: string): string[] => {
  if (typeof window === 'undefined' || !key) return []
  try { const p = JSON.parse(window.localStorage.getItem(key) ?? '[]'); return Array.isArray(p) ? p.filter((x): x is string => typeof x === 'string') : [] } catch { return [] }
}
const writeDailySet = (key: string, items: string[]) => {
  if (typeof window === 'undefined' || !key) return
  try { if (!items.length) window.localStorage.removeItem(key); else window.localStorage.setItem(key, JSON.stringify(items)) } catch { /* ignore */ }
}

type RenderEntry =
  | (TaskItem & { isVirtual: false; key: string; recurringItem?: undefined })
  | (TaskItem & { isVirtual: true; key: string; recurringItem: RecurringTaskItem })

export const TASK_STATUS_OPTIONS: Array<{ value: TaskFileStatus; label: string }> = [
  { value: 'todo', label: '未开始' }, { value: 'doing', label: '进行中' }, { value: 'done', label: '已完成' },
]
export const PRIORITY_OPTIONS: Array<{ value: TaskPriority; label: string }> = [
  { value: 'high', label: '高' }, { value: 'medium', label: '中' }, { value: 'low', label: '低' },
]
const cleanBullet = (line: string) => line.replace(/^\s*[-*•·]+\s+/, '').trim()

export interface ProjectTaskPanelProps {
  group: ProjectTaskGroup; title?: string; headerLeft?: React.ReactNode
  collapseCompleted?: boolean; readOnly?: boolean; isToday?: boolean; autoFocusAdd?: boolean
  onToggleTask: (group: ProjectTaskGroup, lineIndex: number, minutes?: number) => void
  onSetMinutes: (group: ProjectTaskGroup, lineIndex: number, minutes: number | null) => void
  onSetPriority: (group: ProjectTaskGroup, lineIndex: number, priority: TaskPriority) => void
  onUpdateTaskText: (group: ProjectTaskGroup, lineIndex: number, text: string) => void
  onDeleteTask: (group: ProjectTaskGroup, lineIndex: number) => void
  onToggleRecurring?: (group: ProjectTaskGroup, text: string, priority: TaskPriority, enabled: boolean) => void
  onMaterializeRecurring?: (group: ProjectTaskGroup, item: RecurringTaskItem, opts: { checked?: boolean; minutes?: number | null; nextText?: string }) => void
  onCarryOver?: (group: ProjectTaskGroup, items: CarryOverTaskItem[]) => void
  onAddTask: (projectName: string, text: string, priority: TaskPriority) => Promise<boolean>
  onSelectStatus: (group: ProjectTaskGroup, next: TaskFileStatus) => void
  onAppendNote: (group: ProjectTaskGroup, section: 'log' | 'reflection', text: string) => Promise<boolean>
  onOpenFile: (relPath: string) => void
}

function NoteList({ items, kind, fileRelPath, readOnly, value, setValue, onCommit, onOpenFile }: {
  items: string[]; kind: 'log' | 'reflection'; fileRelPath: string; readOnly: boolean
  value: string; setValue: (v: string) => void; onCommit: () => void; onOpenFile: (rel: string) => void
}) {
  const skipBlur = useRef(false)
  return (
    <div className="lw-list">
      {items.map((line, i) => {
        const sub = /^#{2,4}\s+(.+)$/.exec(line.trim())
        if (sub) return <div key={`${kind}-${i}`} className="lw-review-subhead"><InlineText text={sub[1]!.trim()} baseRelPath={fileRelPath} onOpenFile={onOpenFile} /></div>
        return (
          <div key={`${kind}-${i}`} className="lw-item-row">
            <span className="lw-bullet-slot"><span className={`lw-bullet-dot ${kind === 'reflection' ? 'reflection' : ''}`} /></span>
            <div className="lw-item-title"><InlineText text={cleanBullet(line)} baseRelPath={fileRelPath} onOpenFile={onOpenFile} /></div>
          </div>
        )
      })}
      {!readOnly && (
        <form className="lw-item-row" style={{ alignItems: 'center', paddingTop: 6, paddingBottom: 6 }} onSubmit={(e) => { e.preventDefault(); onCommit() }}>
          <span className="lw-bullet-slot"><IconPlus size={14} /></span>
          <input className="lw-inline-input" style={{ flex: 1, padding: 0, fontSize: 13.5 }} value={value} onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => { if (!e.nativeEvent.isComposing && e.key === 'Escape' && value) { e.preventDefault(); e.stopPropagation(); skipBlur.current = true; setValue(''); e.currentTarget.blur() } }}
            onBlur={() => { if (skipBlur.current) { skipBlur.current = false; return } if (typeof document !== 'undefined' && !document.hasFocus()) return; onCommit() }}
            placeholder={kind === 'log' ? '添加日志' : '添加反思'} />
        </form>
      )}
    </div>
  )
}

export function ProjectTaskPanel({
  group, title, headerLeft, collapseCompleted = false, readOnly = false, isToday = false, autoFocusAdd = false,
  onToggleTask, onSetMinutes, onSetPriority, onUpdateTaskText, onDeleteTask,
  onToggleRecurring, onMaterializeRecurring, onCarryOver, onAddTask, onSelectStatus, onAppendNote, onOpenFile,
}: ProjectTaskPanelProps) {
  const panelDate = /(\d{4}-\d{2}-\d{2})\.md$/.exec(group.fileRelPath)?.[1] ?? ''
  const dismissKey = panelDate ? `life-wiki:dismissed-carryover:${panelDate}` : ''
  const skipRecKey = panelDate ? `life-wiki:skipped-recurring:${panelDate}` : ''
  const hasTasks = (g: ProjectTaskGroup) => g.tasks.length > 0 || (isToday && ((g.recurringTasks?.length ?? 0) > 0 || (g.carryOverTasks?.length ?? 0) > 0))

  const [mode, setMode] = useState<'task' | 'log' | 'reflection'>(() => (!hasTasks(group) && group.logs.length > 0 ? 'log' : 'task'))
  const [dismissedCarry, setDismissedCarry] = useState<string[]>(() => readDailySet(dismissKey))
  const [skippedRec, setSkippedRec] = useState<string[]>(() => readDailySet(skipRecKey))
  const [newTaskText, setNewTaskText] = useState('')
  const [draftPrio, setDraftPrio] = useState<TaskPriority>('medium')
  const [newPrioOpen, setNewPrioOpen] = useState(false)
  const [prioOpenKey, setPrioOpenKey] = useState<string | null>(null)
  const [durationOpenKey, setDurationOpenKey] = useState<string | null>(null)
  const [customMinutes, setCustomMinutes] = useState('')
  const [editingKey, setEditingKey] = useState<string | null>(null)
  const [editingDraft, setEditingDraft] = useState('')
  const [statusMenuOpen, setStatusMenuOpen] = useState(false)
  const [noteInput, setNoteInput] = useState<{ log: string; reflection: string }>({ log: '', reflection: '' })

  const addInputRef = useRef<HTMLInputElement>(null)
  const addFormRef = useRef<HTMLFormElement>(null)
  const skipAddBlur = useRef(false)
  const editRef = useRef<HTMLTextAreaElement | null>(null)
  const editOrig = useRef('')
  const editDone = useRef(false)
  const pending = useRef(new Set<string>())

  const submitOnce = async (key: string, submit: () => Promise<boolean>, clear: () => void) => {
    if (pending.current.has(key)) return
    pending.current.add(key)
    try { if (await submit()) clear() } finally { pending.current.delete(key) }
  }

  const commitNewTask = () => {
    const cleaned = newTaskText.trim()
    setNewPrioOpen(false)
    if (!cleaned) return
    void submitOnce('task', () => onAddTask(group.projectName, cleaned, draftPrio), () => setNewTaskText((v) => (v.trim() === cleaned ? '' : v)))
  }

  const commitNote = (kind: 'log' | 'reflection') => {
    const text = noteInput[kind].trim()
    if (!text) return
    void submitOnce(kind, () => onAppendNote(group, kind, text), () => setNoteInput((p) => (p[kind].trim() === text ? { ...p, [kind]: '' } : p)))
  }

  useEffect(() => {
    setMode(!hasTasks(group) && group.logs.length > 0 ? 'log' : 'task')
    setDismissedCarry(readDailySet(dismissKey)); setSkippedRec(readDailySet(skipRecKey))
    setNewTaskText(''); setNewPrioOpen(false); setPrioOpenKey(null); setDurationOpenKey(null); setCustomMinutes('')
    setEditingKey(null); setEditingDraft(''); setStatusMenuOpen(false); setNoteInput({ log: '', reflection: '' })
  }, [group.fileRelPath])

  useEffect(() => { if (mode !== 'task') { setEditingKey(null); setEditingDraft('') } }, [mode])
  useEffect(() => {
    if (!editingKey || !editRef.current) return
    const el = editRef.current
    el.focus(); el.setSelectionRange(el.value.length, el.value.length)
    el.style.height = 'auto'; el.style.height = `${el.scrollHeight}px`
  }, [editingKey])
  useEffect(() => {
    if (!editingKey || !editRef.current) return
    editRef.current.style.height = 'auto'; editRef.current.style.height = `${editRef.current.scrollHeight}px`
  }, [editingKey, editingDraft])
  useEffect(() => { if (autoFocusAdd && mode === 'task') addInputRef.current?.focus() }, [autoFocusAdd, mode])

  useDismiss(statusMenuOpen || Boolean(durationOpenKey) || Boolean(prioOpenKey) || newPrioOpen, [
    { open: statusMenuOpen, selector: '[data-status-menu]', close: () => setStatusMenuOpen(false) },
    { open: Boolean(durationOpenKey), selector: '[data-duration-menu]', close: () => setDurationOpenKey(null) },
    { open: Boolean(prioOpenKey), selector: '[data-prio-menu]', close: () => setPrioOpenKey(null) },
    { open: newPrioOpen, selector: '[data-new-prio-menu]', close: () => setNewPrioOpen(false) },
  ])

  const addDailyKey = (setter: React.Dispatch<React.SetStateAction<string[]>>, storageKey: string, matchKey: string) => {
    const scoped = `${group.projectName}::${matchKey}`
    setter((prev) => { if (prev.includes(scoped)) return prev; const next = [...prev, scoped]; writeDailySet(storageKey, next); return next })
  }

  const startEdit = (rowKey: string, displayText: string) => {
    if (readOnly || (typeof window !== 'undefined' && window.getSelection()?.toString())) return
    editDone.current = false; editOrig.current = displayText
    setStatusMenuOpen(false); setDurationOpenKey(null); setPrioOpenKey(null); setNewPrioOpen(false)
    setEditingKey(rowKey); setEditingDraft(displayText)
  }
  const cancelEdit = () => { editDone.current = true; setEditingKey(null); setEditingDraft('') }
  const commitEdit = (entry: RenderEntry) => {
    if (editDone.current) return
    editDone.current = true
    const trimmed = editingDraft.replace(/\r?\n/g, ' ').trim()
    setEditingKey(null); setEditingDraft('')
    if (!trimmed || !stripTaskPriority(trimmed).trim() || trimmed === editOrig.current.trim()) return
    if (entry.isVirtual) onMaterializeRecurring?.(group, entry.recurringItem, { checked: false, nextText: trimmed })
    else onUpdateTaskText(group, entry.lineIndex, trimmed)
  }

  const curStatus: TaskFileStatus = group.status ?? 'doing'
  const curStatusLabel = TASK_STATUS_OPTIONS.find((o) => o.value === curStatus)?.label ?? '进行中'
  const recKeys = useMemo(() => new Set((group.recurringTasks ?? []).map((r) => taskMatchKey(r.text))), [group.recurringTasks])
  const realKeys = useMemo(() => new Set(group.tasks.map((t) => taskMatchKey(t.text))), [group.tasks])
  const dismissedSet = useMemo(() => new Set(dismissedCarry), [dismissedCarry])
  const skippedSet = useMemo(() => new Set(skippedRec), [skippedRec])

  const visibleCarryOvers = useMemo(() => (!isToday || readOnly ? [] : (group.carryOverTasks ?? []).filter((it) => {
    const k = taskMatchKey(it.text); return k && !realKeys.has(k) && !dismissedSet.has(`${group.projectName}::${k}`)
  })), [isToday, readOnly, group.carryOverTasks, group.projectName, realKeys, dismissedSet])

  const sortedEntries = useMemo<RenderEntry[]>(() => {
    const real: RenderEntry[] = group.tasks.map((t) => ({ ...t, isVirtual: false, key: `real:${t.lineIndex}` }))
    const virt: RenderEntry[] = isToday && !readOnly
      ? (group.recurringTasks ?? [])
          .filter((r) => { const k = taskMatchKey(r.text); return k && !realKeys.has(k) && !skippedSet.has(`${group.projectName}::${k}`) })
          .map((r, i) => ({
            lineIndex: 1_000_000 + i, checked: false, text: `[${priorityLabel(r.priority)}] ${r.text}`, priority: r.priority,
            minutes: null, fromDate: null, rawLine: `- [ ] [${priorityLabel(r.priority)}] ${r.text}`,
            isVirtual: true, key: `rec:${taskMatchKey(r.text)}`, recurringItem: r,
          }))
      : []
    return sortTasks([...real, ...virt]) as RenderEntry[]
  }, [group.tasks, group.recurringTasks, group.projectName, isToday, readOnly, realKeys, skippedSet])

  const [showCompleted, setShowCompleted] = useState(!collapseCompleted)
  const completedCount = sortedEntries.filter((entry) => entry.checked).length
  const hasLeftHeader = Boolean(title || headerLeft)
  const modeTabsEl = (
    <div className="lw-mode-tabs" role="tablist" style={hasLeftHeader ? undefined : { marginRight: 0, marginLeft: -8 }}>
      {([['task', '任务'], ['log', '日志'], ['reflection', '反思']] as const).map(([k, label]) => (
        <button key={k} type="button" role="tab" aria-selected={mode === k} className={`lw-mode-tab ${mode === k ? 'active' : ''}`} onClick={() => setMode(k)}>{label}</button>
      ))}
    </div>
  )
  const rightControlsEl = group.exists ? (
    <>
      {!readOnly ? (
        <div className="lw-menu-wrap" data-status-menu>
          <button type="button" className={`lw-status-trigger ${statusMenuOpen ? 'open' : ''}`} onClick={() => setStatusMenuOpen((v) => !v)}>
            <span className={`lw-status-dot ${curStatus}`} /><span>{curStatusLabel}</span><IconChevronDown size={12} />
          </button>
          {statusMenuOpen && (
            <div className="lw-menu" role="menu">
              {TASK_STATUS_OPTIONS.map((opt) => (
                <button key={opt.value} type="button" role="menuitem" className={`lw-menu-item ${curStatus === opt.value ? 'active' : ''}`}
                  onClick={() => { setStatusMenuOpen(false); onSelectStatus(group, opt.value) }}>
                  <span className={`lw-status-dot ${opt.value}`} /><span style={{ flex: 1 }}>{opt.label}</span>{curStatus === opt.value && <IconCheck size={12} />}
                </button>
              ))}
            </div>
          )}
        </div>
      ) : <span className="lw-status-trigger" style={{ cursor: 'default' }}><span className={`lw-status-dot ${curStatus}`} /><span>{curStatusLabel}</span></span>}
      <button type="button" className="lw-icon-btn" style={{ height: 26, minWidth: 26 }} title="打开原文" onClick={() => onOpenFile(group.fileRelPath)}><IconFile size={14} /></button>
    </>
  ) : null

  return (
    <section className="lw-stack" style={{ gap: 6 }}>
      <div className="lw-section-head">
        {hasLeftHeader
          ? <>{headerLeft ?? <h2 className="lw-section-title">{title}</h2>}<div className="lw-row" style={{ gap: 2 }}>{modeTabsEl}{rightControlsEl}</div></>
          : <>{modeTabsEl}<div className="lw-row" style={{ gap: 2 }}>{rightControlsEl}</div></>}
      </div>

      {mode === 'task' ? (
        <div className="lw-list">
          {visibleCarryOvers.length > 0 && (
            <div className="lw-carryover-box" data-carryover-box>
              <div className="lw-carryover-head">
                <span className="lw-carryover-title"><IconClock size={12} /><span>{visibleCarryOvers[0]!.fromLabel} 未完成</span><span className="lw-carryover-count">{visibleCarryOvers.length}</span></span>
                {visibleCarryOvers.length > 1 && onCarryOver && <button type="button" className="lw-carryover-all-btn" onClick={() => onCarryOver(group, visibleCarryOvers)}>全部移入</button>}
              </div>
              {visibleCarryOvers.map((item) => {
                const k = taskMatchKey(item.text), prio = normalizePriority(item.priority)
                return (
                  <div key={`carry-${k}`} className="lw-carryover-row">
                    <span className={`lw-prio-btn ${prio}`} style={{ cursor: 'default' }}>{priorityLabel(prio)}</span>
                    <span className="lw-carryover-text" title={item.text}><InlineText text={item.text} baseRelPath={group.fileRelPath} onOpenFile={onOpenFile} /></span>
                    <div className="lw-carryover-actions">
                      {onCarryOver && <button type="button" className="lw-carryover-add-btn" title="移入今日任务" onClick={() => onCarryOver(group, [item])}><IconPlus size={12} /><span>移入</span></button>}
                      <button type="button" className="lw-carryover-dismiss-btn" title="忽略，不再提示" aria-label="忽略未完成任务" onClick={() => addDailyKey(setDismissedCarry, dismissKey, k)}><IconX size={13} /></button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}

          {sortedEntries.map((entry) => {
            if (entry.checked && !showCompleted) return null
            const rowKey = `${group.fileRelPath}:${entry.key}`, durOpen = durationOpenKey === rowKey, prioOpen = prioOpenKey === rowKey
            const isEditing = editingKey === rowKey && !readOnly, taskPrio = normalizePriority(entry.priority)
            const displayText = cleanTaskDisplayText(entry.text, entry.minutes !== null)
            const matchKey = taskMatchKey(entry.text), isRec = recKeys.has(matchKey)
            const applyDuration = (mins: number | null) => {
              setDurationOpenKey(null); setCustomMinutes('')
              if (entry.isVirtual) { if (mins !== null) onMaterializeRecurring?.(group, entry.recurringItem, { checked: true, minutes: mins }); return }
              if (!entry.checked && mins !== null) onToggleTask(group, entry.lineIndex, mins)
              else onSetMinutes(group, entry.lineIndex, mins)
            }
            return (
              <div key={entry.key} className={`lw-item-row ${isEditing ? 'editing' : ''}`} style={{ alignItems: 'center' }}>
                <button type="button" className={`lw-check ${entry.checked ? 'checked' : ''}`} style={{ marginTop: 0 }} disabled={readOnly}
                  aria-label={entry.checked ? '取消完成' : '标记完成'} onClick={() => {
                    setDurationOpenKey(null); setCustomMinutes('')
                    if (entry.isVirtual) onMaterializeRecurring?.(group, entry.recurringItem, { checked: true })
                    else onToggleTask(group, entry.lineIndex)
                  }}>
                  {entry.checked && <IconCheck />}
                </button>

                {isEditing ? (
                  <textarea ref={editRef} className="lw-task-edit-box" rows={1} aria-label="编辑任务内容" value={editingDraft} onChange={(e) => setEditingDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing) return
                      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); commitEdit(entry) }
                      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelEdit() }
                    }} onBlur={() => commitEdit(entry)} />
                ) : (
                  <div className={`lw-item-title ${entry.checked ? 'lw-item-done' : ''} ${readOnly ? '' : 'lw-item-title-editable'}`}
                    title={readOnly ? undefined : '点击编辑任务'} onClick={() => startEdit(rowKey, displayText)}>
                    <InlineText text={displayText} baseRelPath={group.fileRelPath} onOpenFile={onOpenFile} />
                    {entry.fromDate && <span className="lw-muted" style={{ marginLeft: 8 }}>{entry.fromDate}</span>}
                  </div>
                )}

                <div className="lw-row" style={{ gap: 6, flexShrink: 0, flexWrap: 'nowrap' }}>
                  <div data-prio-menu style={{ display: 'inline-flex', alignItems: 'center' }}>
                    {prioOpen && !readOnly ? (
                      <div className="lw-prio-picker">
                        {PRIORITY_OPTIONS.map((opt) => (
                          <button key={opt.value} type="button" className={`lw-prio-btn ${opt.value}`} onClick={() => {
                            setPrioOpenKey(null)
                            if (entry.isVirtual) onToggleRecurring?.(group, entry.recurringItem.text, opt.value, true)
                            else onSetPriority(group, entry.lineIndex, opt.value)
                          }}>{opt.label}</button>
                        ))}
                      </div>
                    ) : (
                      <button type="button" className={`lw-prio-btn ${taskPrio}`} title={readOnly ? undefined : '点击修改优先级'} disabled={readOnly} onClick={() => setPrioOpenKey(rowKey)}>{priorityLabel(taskPrio)}</button>
                    )}
                  </div>

                  <div data-duration-menu style={{ minWidth: 48, display: 'flex', justifyContent: 'flex-end' }}>
                    {durOpen && !readOnly ? (
                      <form className="lw-popover-row" onSubmit={(e) => { e.preventDefault(); const n = Number(customMinutes.trim()); if (Number.isFinite(n) && n > 0) applyDuration(n) }}>
                        {[15, 30, 45, 60].map((m) => <button key={m} type="button" className="lw-pop-chip" onClick={() => applyDuration(m)}>{m} min</button>)}
                        <input className="lw-inline-input" style={{ width: 44, fontSize: 12, padding: '2px 4px', textAlign: 'center' }} placeholder="min" value={customMinutes} onChange={(e) => setCustomMinutes(e.target.value)} autoFocus />
                        {entry.minutes !== null && <button type="button" className="lw-pop-chip" title="清除耗时" onClick={() => applyDuration(null)}>清除</button>}
                      </form>
                    ) : entry.minutes !== null ? (
                      <button type="button" className="lw-time-btn" title={readOnly ? undefined : '点击修改耗时'} disabled={readOnly} onClick={() => { setCustomMinutes(String(entry.minutes ?? '')); setDurationOpenKey(rowKey) }}>{entry.minutes} min</button>
                    ) : !readOnly ? (
                      <div className="lw-hover-actions">
                        <button type="button" className="lw-icon-btn" style={{ height: 24, minWidth: 24, padding: '0 5px' }} title="记录用时" onClick={() => { setCustomMinutes(''); setDurationOpenKey(rowKey) }}><IconClock size={13} /></button>
                      </div>
                    ) : null}
                  </div>

                  {!readOnly && onToggleRecurring && (
                    <div className={isRec ? undefined : 'lw-hover-actions'} style={{ width: 22, display: 'inline-flex', justifyContent: 'center' }}>
                      <button type="button" className={`lw-icon-btn lw-repeat-btn ${isRec ? 'active' : ''}`} style={{ height: 22, minWidth: 22, padding: 0 }}
                        title={isRec ? '每日重复（点击取消）' : '设为每日重复'} aria-label={isRec ? '取消每日重复' : '设为每日重复'} aria-pressed={isRec}
                        onMouseDown={(e) => e.preventDefault()} onClick={() => onToggleRecurring(group, entry.isVirtual ? entry.recurringItem.text : displayText, taskPrio, !isRec)}>
                        <IconRepeat size={12} />
                      </button>
                    </div>
                  )}

                  {!readOnly && (
                    <div className="lw-hover-actions" style={{ width: 22, justifyContent: 'center' }}>
                      <button type="button" className="lw-icon-btn lw-task-del-btn" style={{ height: 22, minWidth: 22, padding: 0 }}
                        title={entry.isVirtual ? '仅今日跳过' : '删除任务'} aria-label={entry.isVirtual ? '仅今日跳过' : '删除任务'}
                        onMouseDown={(e) => e.preventDefault()} onClick={() => {
                          cancelEdit(); setDurationOpenKey(null); setPrioOpenKey(null)
                          if (entry.isVirtual) addDailyKey(setSkippedRec, skipRecKey, matchKey)
                          else onDeleteTask(group, entry.lineIndex)
                        }}>
                        <IconX size={12} />
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )
          })}

          {collapseCompleted && completedCount > 0 && (
            <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" aria-expanded={showCompleted}
              style={{ color: 'var(--lw-text-3)', alignSelf: 'flex-start' }} onClick={() => setShowCompleted((v) => !v)}>
              {showCompleted ? '收起已完成' : '查看已完成'} · {completedCount}
            </button>
          )}

          {!readOnly && (
            <form ref={addFormRef} className="lw-item-row" style={{ alignItems: 'center', paddingTop: 6, paddingBottom: 6 }}
              onSubmit={(e) => { e.preventDefault(); commitNewTask() }}
              onBlur={(e) => {
                if (skipAddBlur.current) { skipAddBlur.current = false; return }
                if (typeof document !== 'undefined' && !document.hasFocus()) return
                if (addFormRef.current?.contains(e.relatedTarget as Node | null)) return
                commitNewTask()
              }}>
              <span className="lw-bullet-slot"><IconPlus size={14} /></span>
              <input ref={addInputRef} className="lw-inline-input" style={{ flex: 1, padding: 0, fontSize: 13.5 }} value={newTaskText} onChange={(e) => setNewTaskText(e.target.value)}
                onKeyDown={(e) => {
                  if (!e.nativeEvent.isComposing && e.key === 'Escape' && (newTaskText || newPrioOpen)) {
                    e.preventDefault(); e.stopPropagation(); skipAddBlur.current = true; setNewTaskText(''); setNewPrioOpen(false); e.currentTarget.blur()
                  }
                }} placeholder="添加任务" />
              {(newTaskText.trim() || newPrioOpen) && (
                <div className="lw-row" style={{ gap: 6, flexShrink: 0, flexWrap: 'nowrap' }} data-new-prio-menu>
                  {newPrioOpen ? (
                    <div className="lw-prio-picker">
                      {PRIORITY_OPTIONS.map((opt) => (
                        <button key={opt.value} type="button" className={`lw-prio-btn ${opt.value}`} onMouseDown={(e) => e.preventDefault()}
                          onClick={() => { setDraftPrio(opt.value); setNewPrioOpen(false); addInputRef.current?.focus() }}>{opt.label}</button>
                      ))}
                    </div>
                  ) : (
                    <button type="button" className={`lw-prio-btn ${draftPrio}`} title="新任务优先级（点击切换高/中/低）" onMouseDown={(e) => e.preventDefault()} onClick={() => setNewPrioOpen(true)}>{priorityLabel(draftPrio)}</button>
                  )}
                  <span style={{ minWidth: onToggleRecurring ? 104 : 76 }} />
                </div>
              )}
            </form>
          )}
        </div>
      ) : (
        <NoteList items={mode === 'log' ? group.logs : group.reflections} kind={mode} fileRelPath={group.fileRelPath} readOnly={readOnly}
          value={noteInput[mode]} setValue={(v) => setNoteInput((p) => ({ ...p, [mode]: v }))} onCommit={() => commitNote(mode)} onOpenFile={onOpenFile} />
      )}
    </section>
  )
}
