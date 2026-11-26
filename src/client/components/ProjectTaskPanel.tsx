import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  cleanTaskDisplayText,
  normalizePriority,
  priorityToLabel as priorityLabel,
  sortTasks,
  stripTaskPriority,
  taskMatchKey,
} from '../../shared/taskFormat.ts'
import type {
  CarryOverTaskItem,
  ProjectTaskGroup,
  RecurringTaskItem,
  TaskFileStatus,
  TaskItem,
  TaskPriority,
} from '../../shared/types.ts'
import {
  IconCheck,
  IconChevronDown,
  IconClock,
  IconFile,
  IconPlus,
  IconRepeat,
  IconX,
} from './Icons.tsx'
import { InlineText } from './MarkdownView.tsx'

export { normalizePriority, priorityLabel, sortTasks }

function readDailySet(storageKey: string): string[] {
  if (typeof window === 'undefined' || !storageKey) return []
  try {
    const raw = window.localStorage.getItem(storageKey)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

function writeDailySet(storageKey: string, items: string[]): void {
  if (typeof window === 'undefined' || !storageKey) return
  try {
    if (items.length === 0) window.localStorage.removeItem(storageKey)
    else window.localStorage.setItem(storageKey, JSON.stringify(items))
  } catch {
    // ignore storage quota errors
  }
}

type RenderTaskEntry =
  | (TaskItem & { isVirtual: false; key: string; recurringItem?: undefined })
  | (TaskItem & { isVirtual: true; key: string; recurringItem: RecurringTaskItem })

export const TASK_STATUS_OPTIONS: Array<{ value: TaskFileStatus; label: string }> = [
  { value: 'todo', label: '未开始' },
  { value: 'doing', label: '进行中' },
  { value: 'done', label: '已完成' },
]

export const PRIORITY_OPTIONS: Array<{ value: TaskPriority; label: string }> = [
  { value: 'high', label: '高' },
  { value: 'medium', label: '中' },
  { value: 'low', label: '低' },
]

function cleanDisplayBullet(line: string): string {
  return line.replace(/^\s*[-*•·]+\s+/, '').trim()
}

export interface ProjectTaskPanelProps {
  group: ProjectTaskGroup
  /** When provided, renders a section title on the left and mode tabs on the right (Today layout). */
  title?: string
  /** Optional custom left header control (e.g., compact date switcher in Project Tasks tab). */
  headerLeft?: React.ReactNode
  readOnly?: boolean
  isToday?: boolean
  autoFocusAdd?: boolean
  onToggleTask: (group: ProjectTaskGroup, lineIndex: number, minutes?: number) => void
  onSetMinutes: (group: ProjectTaskGroup, lineIndex: number, minutes: number | null) => void
  onSetPriority: (group: ProjectTaskGroup, lineIndex: number, priority: TaskPriority) => void
  onUpdateTaskText: (group: ProjectTaskGroup, lineIndex: number, text: string) => void
  onDeleteTask: (group: ProjectTaskGroup, lineIndex: number) => void
  onToggleRecurring?: (
    group: ProjectTaskGroup,
    text: string,
    priority: TaskPriority,
    enabled: boolean,
  ) => void
  onMaterializeRecurring?: (
    group: ProjectTaskGroup,
    item: RecurringTaskItem,
    opts: { checked?: boolean; minutes?: number | null; nextText?: string },
  ) => void
  onCarryOver?: (group: ProjectTaskGroup, items: CarryOverTaskItem[]) => void
  onAddTask: (projectName: string, text: string, priority: TaskPriority) => Promise<boolean>
  onSelectStatus: (group: ProjectTaskGroup, next: TaskFileStatus) => void
  onAppendNote: (group: ProjectTaskGroup, section: 'log' | 'reflection', text: string) => Promise<boolean>
  onOpenFile: (relPath: string) => void
}

export function ProjectTaskPanel({
  group,
  title,
  headerLeft,
  readOnly = false,
  isToday = false,
  autoFocusAdd = false,
  onToggleTask,
  onSetMinutes,
  onSetPriority,
  onUpdateTaskText,
  onDeleteTask,
  onToggleRecurring,
  onMaterializeRecurring,
  onCarryOver,
  onAddTask,
  onSelectStatus,
  onAppendNote,
  onOpenFile,
}: ProjectTaskPanelProps) {
  const panelDate = /(\d{4}-\d{2}-\d{2})\.md$/.exec(group.fileRelPath)?.[1] ?? ''
  const dismissCarryStorageKey = panelDate ? `life-wiki:dismissed-carryover:${panelDate}` : ''
  const skipRecurringStorageKey = panelDate ? `life-wiki:skipped-recurring:${panelDate}` : ''

  const hasInitialTasks =
    group.tasks.length > 0 ||
    (isToday &&
      ((group.recurringTasks?.length ?? 0) > 0 || (group.carryOverTasks?.length ?? 0) > 0))
  const [mode, setMode] = useState<'task' | 'log' | 'reflection'>(() =>
    !hasInitialTasks && group.logs.length > 0 ? 'log' : 'task',
  )
  const [dismissedCarryKeys, setDismissedCarryKeys] = useState<string[]>(() =>
    readDailySet(dismissCarryStorageKey),
  )
  const [skippedRecurringKeys, setSkippedRecurringKeys] = useState<string[]>(() =>
    readDailySet(skipRecurringStorageKey),
  )
  const [newTaskText, setNewTaskText] = useState('')
  const [draftPrio, setDraftPrio] = useState<TaskPriority>('medium')
  const [newPrioOpen, setNewPrioOpen] = useState(false)
  const [prioOpenKey, setPrioOpenKey] = useState<string | null>(null)
  const [durationOpenKey, setDurationOpenKey] = useState<string | null>(null)
  const [customMinutes, setCustomMinutes] = useState('')
  const [editingLineKey, setEditingLineKey] = useState<string | null>(null)
  const [editingDraft, setEditingDraft] = useState('')
  const [statusMenuOpen, setStatusMenuOpen] = useState(false)
  const [logInput, setLogInput] = useState('')
  const [reflectionInput, setReflectionInput] = useState('')
  const addInputRef = useRef<HTMLInputElement>(null)
  const addTaskFormRef = useRef<HTMLFormElement>(null)
  const skipAddBlurRef = useRef(false)
  const editTextareaRef = useRef<HTMLTextAreaElement | null>(null)
  const editOrigRef = useRef('')
  const editHandledRef = useRef(false)

  const pending = useRef(new Set<string>())
  async function submitOnce(key: string, submit: () => Promise<boolean>, clear: () => void) {
    if (pending.current.has(key)) return
    pending.current.add(key)
    try { if (await submit()) clear() }
    finally { pending.current.delete(key) }
  }
  const commitNewTask = () => {
    const cleaned = newTaskText.trim()
    if (!cleaned) {
      setNewPrioOpen(false)
      return
    }
    setNewPrioOpen(false)
    void submitOnce('task', () => onAddTask(group.projectName, cleaned, draftPrio),
      () => setNewTaskText(value => value.trim() === cleaned ? '' : value))
  }

  const commitNewLog = () => {
    const text = logInput.trim()
    if (!text) return
    void submitOnce('log', () => onAppendNote(group, 'log', text),
      () => setLogInput(value => value.trim() === text ? '' : value))
  }

  const commitNewReflection = () => {
    const text = reflectionInput.trim()
    if (!text) return
    void submitOnce('reflection', () => onAppendNote(group, 'reflection', text),
      () => setReflectionInput(value => value.trim() === text ? '' : value))
  }

  useEffect(() => {
    const hasTaskBody =
      group.tasks.length > 0 ||
      (isToday &&
        ((group.recurringTasks?.length ?? 0) > 0 || (group.carryOverTasks?.length ?? 0) > 0))
    setMode(!hasTaskBody && group.logs.length > 0 ? 'log' : 'task')
    setDismissedCarryKeys(readDailySet(dismissCarryStorageKey))
    setSkippedRecurringKeys(readDailySet(skipRecurringStorageKey))
    setNewTaskText('')
    setNewPrioOpen(false)
    setPrioOpenKey(null)
    setDurationOpenKey(null)
    setCustomMinutes('')
    setEditingLineKey(null)
    setEditingDraft('')
    setStatusMenuOpen(false)
    setLogInput('')
    setReflectionInput('')
  }, [group.fileRelPath])

  const dismissCarryKey = (matchKey: string) => {
    const scoped = `${group.projectName}::${matchKey}`
    setDismissedCarryKeys((prev) => {
      if (prev.includes(scoped)) return prev
      const next = [...prev, scoped]
      writeDailySet(dismissCarryStorageKey, next)
      return next
    })
  }

  const skipRecurringTodayKey = (matchKey: string) => {
    const scoped = `${group.projectName}::${matchKey}`
    setSkippedRecurringKeys((prev) => {
      if (prev.includes(scoped)) return prev
      const next = [...prev, scoped]
      writeDailySet(skipRecurringStorageKey, next)
      return next
    })
  }

  useEffect(() => {
    if (mode !== 'task') {
      setEditingLineKey(null)
      setEditingDraft('')
    }
  }, [mode])

  useEffect(() => {
    if (!editingLineKey || !editTextareaRef.current) return
    const el = editTextareaRef.current
    el.focus()
    const end = el.value.length
    el.setSelectionRange(end, end)
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
  }, [editingLineKey])

  useEffect(() => {
    if (!editingLineKey || !editTextareaRef.current) return
    const el = editTextareaRef.current
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
  }, [editingLineKey, editingDraft])

  const startEditTask = (rowKey: string, displayText: string) => {
    if (readOnly) return
    if (typeof window !== 'undefined' && window.getSelection()?.toString()) return
    editHandledRef.current = false
    editOrigRef.current = displayText
    setStatusMenuOpen(false)
    setDurationOpenKey(null)
    setPrioOpenKey(null)
    setNewPrioOpen(false)
    setEditingLineKey(rowKey)
    setEditingDraft(displayText)
  }

  const cancelEditTask = () => {
    editHandledRef.current = true
    setEditingLineKey(null)
    setEditingDraft('')
  }

  const commitEditTask = (entry: RenderTaskEntry) => {
    if (editHandledRef.current) return
    editHandledRef.current = true
    const trimmed = editingDraft.replace(/\r?\n/g, ' ').trim()
    setEditingLineKey(null)
    setEditingDraft('')
    if (!trimmed || !stripTaskPriority(trimmed).trim()) return
    if (trimmed === editOrigRef.current.trim()) return
    if (entry.isVirtual) {
      onMaterializeRecurring?.(group, entry.recurringItem, {
        checked: false,
        nextText: trimmed,
      })
    } else {
      onUpdateTaskText(group, entry.lineIndex, trimmed)
    }
  }

  useEffect(() => {
    if (autoFocusAdd && mode === 'task') {
      addInputRef.current?.focus()
    }
  }, [autoFocusAdd, mode])

  useEffect(() => {
    if (!statusMenuOpen && !durationOpenKey && !prioOpenKey && !newPrioOpen) return
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null
      if (statusMenuOpen && !target?.closest('[data-status-menu]')) setStatusMenuOpen(false)
      if (durationOpenKey && !target?.closest('[data-duration-menu]')) setDurationOpenKey(null)
      if (prioOpenKey && !target?.closest('[data-prio-menu]')) setPrioOpenKey(null)
      if (newPrioOpen && !target?.closest('[data-new-prio-menu]')) setNewPrioOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setStatusMenuOpen(false)
        setDurationOpenKey(null)
        setPrioOpenKey(null)
        setNewPrioOpen(false)
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [statusMenuOpen, durationOpenKey, prioOpenKey, newPrioOpen])

  const curStatus: TaskFileStatus = group.status ?? 'doing'
  const curStatusLabel =
    TASK_STATUS_OPTIONS.find((o) => o.value === curStatus)?.label ?? '进行中'

  const recurringKeySet = useMemo(
    () => new Set((group.recurringTasks ?? []).map((r) => taskMatchKey(r.text))),
    [group.recurringTasks],
  )

  const realTaskKeySet = useMemo(
    () => new Set(group.tasks.map((t) => taskMatchKey(t.text))),
    [group.tasks],
  )

  const dismissedCarrySet = useMemo(() => new Set(dismissedCarryKeys), [dismissedCarryKeys])
  const skippedRecurringSet = useMemo(() => new Set(skippedRecurringKeys), [skippedRecurringKeys])

  const visibleCarryOvers = useMemo(() => {
    if (!isToday || readOnly) return []
    return (group.carryOverTasks ?? []).filter((item) => {
      const key = taskMatchKey(item.text)
      if (!key || realTaskKeySet.has(key)) return false
      return !dismissedCarrySet.has(`${group.projectName}::${key}`)
    })
  }, [isToday, readOnly, group.carryOverTasks, group.projectName, realTaskKeySet, dismissedCarrySet])

  const sortedEntries = useMemo<RenderTaskEntry[]>(() => {
    const realEntries: RenderTaskEntry[] = group.tasks.map((t) => ({
      ...t,
      isVirtual: false,
      key: `real:${t.lineIndex}`,
    }))
    const virtualEntries: RenderTaskEntry[] =
      isToday && !readOnly
        ? (group.recurringTasks ?? [])
            .filter((r) => {
              const key = taskMatchKey(r.text)
              if (!key || realTaskKeySet.has(key)) return false
              return !skippedRecurringSet.has(`${group.projectName}::${key}`)
            })
            .map((r, idx) => ({
              lineIndex: 1_000_000 + idx,
              checked: false,
              text: `[${priorityLabel(r.priority)}] ${r.text}`,
              priority: r.priority,
              minutes: null,
              fromDate: null,
              rawLine: `- [ ] [${priorityLabel(r.priority)}] ${r.text}`,
              isVirtual: true,
              key: `rec:${taskMatchKey(r.text)}`,
              recurringItem: r,
            }))
        : []
    return sortTasks([...realEntries, ...virtualEntries]) as RenderTaskEntry[]
  }, [
    group.tasks,
    group.recurringTasks,
    group.projectName,
    isToday,
    readOnly,
    realTaskKeySet,
    skippedRecurringSet,
  ])

  const hasLeftHeader = Boolean(title || headerLeft)

  const modeTabsEl = (
    <div
      className="lw-mode-tabs"
      role="tablist"
      style={hasLeftHeader ? undefined : { marginRight: 0, marginLeft: -8 }}
    >
      {(
        [
          ['task', '任务'],
          ['log', '日志'],
          ['reflection', '反思'],
        ] as const
      ).map(([key, label]) => (
        <button
          key={key}
          type="button"
          role="tab"
          aria-selected={mode === key}
          className={`lw-mode-tab ${mode === key ? 'active' : ''}`}
          onClick={() => setMode(key)}
        >
          {label}
        </button>
      ))}
    </div>
  )

  const rightControlsEl = group.exists ? (
    <>
      {!readOnly ? (
        <div className="lw-menu-wrap" data-status-menu>
          <button
            type="button"
            className={`lw-status-trigger ${statusMenuOpen ? 'open' : ''}`}
            onClick={() => setStatusMenuOpen((v) => !v)}
          >
            <span className={`lw-status-dot ${curStatus}`} />
            <span>{curStatusLabel}</span>
            <IconChevronDown size={12} />
          </button>

          {statusMenuOpen && (
            <div className="lw-menu" role="menu">
              {TASK_STATUS_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  role="menuitem"
                  className={`lw-menu-item ${curStatus === opt.value ? 'active' : ''}`}
                  onClick={() => {
                    setStatusMenuOpen(false)
                    onSelectStatus(group, opt.value)
                  }}
                >
                  <span className={`lw-status-dot ${opt.value}`} />
                  <span style={{ flex: 1 }}>{opt.label}</span>
                  {curStatus === opt.value && <IconCheck size={12} />}
                </button>
              ))}
            </div>
          )}
        </div>
      ) : (
        <span className="lw-status-trigger" style={{ cursor: 'default' }}>
          <span className={`lw-status-dot ${curStatus}`} />
          <span>{curStatusLabel}</span>
        </span>
      )}

      <button
        type="button"
        className="lw-icon-btn"
        style={{ height: 26, minWidth: 26 }}
        title="打开原文"
        onClick={() => onOpenFile(group.fileRelPath)}
      >
        <IconFile size={14} />
      </button>
    </>
  ) : null

  return (
    <section className="lw-stack" style={{ gap: 6 }}>
      {/* Header Bar */}
      <div className="lw-section-head">
        {hasLeftHeader ? (
          <>
            {headerLeft ?? <h2 className="lw-section-title">{title}</h2>}
            <div className="lw-row" style={{ gap: 2 }}>
              {modeTabsEl}
              {rightControlsEl}
            </div>
          </>
        ) : (
          <>
            {modeTabsEl}
            <div className="lw-row" style={{ gap: 2 }}>
              {rightControlsEl}
            </div>
          </>
        )}
      </div>

      {/* Body: 任务 / 日志 / 反思 */}
      {mode === 'task' ? (
        <div className="lw-list">
          {visibleCarryOvers.length > 0 && (
            <div className="lw-carryover-box" data-carryover-box>
              <div className="lw-carryover-head">
                <span className="lw-carryover-title">
                  <IconClock size={12} />
                  <span>{visibleCarryOvers[0]!.fromLabel} 未完成</span>
                  <span className="lw-carryover-count">{visibleCarryOvers.length}</span>
                </span>
                {visibleCarryOvers.length > 1 && onCarryOver && (
                  <button
                    type="button"
                    className="lw-carryover-all-btn"
                    onClick={() => onCarryOver(group, visibleCarryOvers)}
                  >
                    全部移入
                  </button>
                )}
              </div>
              {visibleCarryOvers.map((item) => {
                const key = taskMatchKey(item.text)
                const prio = normalizePriority(item.priority)
                return (
                  <div key={`carry-${key}`} className="lw-carryover-row">
                    <span className={`lw-prio-btn ${prio}`} style={{ cursor: 'default' }}>
                      {priorityLabel(prio)}
                    </span>
                    <span className="lw-carryover-text" title={item.text}>
                      <InlineText
                        text={item.text}
                        baseRelPath={group.fileRelPath}
                        onOpenFile={onOpenFile}
                      />
                    </span>
                    <div className="lw-carryover-actions">
                      {onCarryOver && (
                        <button
                          type="button"
                          className="lw-carryover-add-btn"
                          title="移入今日任务"
                          onClick={() => onCarryOver(group, [item])}
                        >
                          <IconPlus size={12} />
                          <span>移入</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="lw-carryover-dismiss-btn"
                        title="忽略，不再提示"
                        aria-label="忽略未完成任务"
                        onClick={() => dismissCarryKey(key)}
                      >
                        <IconX size={13} />
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}

          {sortedEntries.map((entry) => {
            const rowKey = `${group.fileRelPath}:${entry.key}`
            const durOpen = durationOpenKey === rowKey
            const prioOpen = prioOpenKey === rowKey
            const isEditing = editingLineKey === rowKey && !readOnly
            const taskPrio = normalizePriority(entry.priority)
            const displayText = cleanTaskDisplayText(entry.text, entry.minutes !== null)
            const entryMatchKey = taskMatchKey(entry.text)
            const isRecurring = recurringKeySet.has(entryMatchKey)

            const applyDuration = (mins: number | null) => {
              setDurationOpenKey(null)
              setCustomMinutes('')
              if (entry.isVirtual) {
                if (mins !== null) {
                  onMaterializeRecurring?.(group, entry.recurringItem, {
                    checked: true,
                    minutes: mins,
                  })
                }
                return
              }
              if (!entry.checked && mins !== null) {
                onToggleTask(group, entry.lineIndex, mins)
              } else {
                onSetMinutes(group, entry.lineIndex, mins)
              }
            }

            return (
              <div
                key={entry.key}
                className={`lw-item-row ${isEditing ? 'editing' : ''}`}
                style={{ alignItems: 'center' }}
              >
                <button
                  type="button"
                  className={`lw-check ${entry.checked ? 'checked' : ''}`}
                  style={{ marginTop: 0 }}
                  disabled={readOnly}
                  onClick={() => {
                    setDurationOpenKey(null)
                    setCustomMinutes('')
                    if (entry.isVirtual) {
                      onMaterializeRecurring?.(group, entry.recurringItem, { checked: true })
                    } else {
                      onToggleTask(group, entry.lineIndex)
                    }
                  }}
                  aria-label={entry.checked ? '取消完成' : '标记完成'}
                >
                  {entry.checked && <IconCheck />}
                </button>

                {isEditing ? (
                  <textarea
                    ref={editTextareaRef}
                    className="lw-task-edit-box"
                    rows={1}
                    aria-label="编辑任务内容"
                    value={editingDraft}
                    onChange={(e) => setEditingDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing) return
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault()
                        commitEditTask(entry)
                      } else if (e.key === 'Escape') {
                        e.preventDefault()
                        e.stopPropagation()
                        cancelEditTask()
                      }
                    }}
                    onBlur={() => commitEditTask(entry)}
                  />
                ) : (
                  <div
                    className={`lw-item-title ${entry.checked ? 'lw-item-done' : ''} ${readOnly ? '' : 'lw-item-title-editable'}`}
                    title={readOnly ? undefined : '点击编辑任务'}
                    onClick={() => startEditTask(rowKey, displayText)}
                  >
                    <InlineText
                      text={displayText}
                      baseRelPath={group.fileRelPath}
                      onOpenFile={onOpenFile}
                    />
                    {entry.fromDate && (
                      <span className="lw-muted" style={{ marginLeft: 8 }}>
                        {entry.fromDate}
                      </span>
                    )}
                  </div>
                )}

                <div className="lw-row" style={{ gap: 6, flexShrink: 0, flexWrap: 'nowrap' }}>
                  <div data-prio-menu style={{ display: 'inline-flex', alignItems: 'center' }}>
                    {prioOpen && !readOnly ? (
                      <div className="lw-prio-picker">
                        {PRIORITY_OPTIONS.map((opt) => (
                          <button
                            key={opt.value}
                            type="button"
                            className={`lw-prio-btn ${opt.value}`}
                            onClick={() => {
                              setPrioOpenKey(null)
                              if (entry.isVirtual) {
                                onToggleRecurring?.(
                                  group,
                                  entry.recurringItem.text,
                                  opt.value,
                                  true,
                                )
                              } else {
                                onSetPriority(group, entry.lineIndex, opt.value)
                              }
                            }}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    ) : (
                      <button
                        type="button"
                        className={`lw-prio-btn ${taskPrio}`}
                        title={readOnly ? undefined : '点击修改优先级'}
                        disabled={readOnly}
                        onClick={() => setPrioOpenKey(rowKey)}
                      >
                        {priorityLabel(taskPrio)}
                      </button>
                    )}
                  </div>

                  <div
                    data-duration-menu
                    style={{ minWidth: 48, display: 'flex', justifyContent: 'flex-end' }}
                  >
                    {durOpen && !readOnly ? (
                      <form
                        className="lw-popover-row"
                        onSubmit={(e) => {
                          e.preventDefault()
                          const parsed = Number(customMinutes.trim())
                          if (Number.isFinite(parsed) && parsed > 0) {
                            applyDuration(parsed)
                          }
                        }}
                      >
                        {[15, 30, 45, 60].map((m) => (
                          <button
                            key={m}
                            type="button"
                            className="lw-pop-chip"
                            onClick={() => applyDuration(m)}
                          >
                            {m} min
                          </button>
                        ))}
                        <input
                          className="lw-inline-input"
                          style={{
                            width: 44,
                            fontSize: 12,
                            padding: '2px 4px',
                            textAlign: 'center',
                          }}
                          placeholder="min"
                          value={customMinutes}
                          onChange={(e) => setCustomMinutes(e.target.value)}
                          autoFocus
                        />
                        {entry.minutes !== null && (
                          <button
                            type="button"
                            className="lw-pop-chip"
                            title="清除耗时"
                            onClick={() => applyDuration(null)}
                          >
                            清除
                          </button>
                        )}
                      </form>
                    ) : entry.minutes !== null ? (
                      <button
                        type="button"
                        className="lw-time-btn"
                        title={readOnly ? undefined : '点击修改耗时'}
                        disabled={readOnly}
                        onClick={() => {
                          setCustomMinutes(String(entry.minutes ?? ''))
                          setDurationOpenKey(rowKey)
                        }}
                      >
                        {entry.minutes} min
                      </button>
                    ) : !readOnly ? (
                      <div className="lw-hover-actions">
                        <button
                          type="button"
                          className="lw-icon-btn"
                          style={{ height: 24, minWidth: 24, padding: '0 5px' }}
                          title="记录用时"
                          onClick={() => {
                            setCustomMinutes('')
                            setDurationOpenKey(rowKey)
                          }}
                        >
                          <IconClock size={13} />
                        </button>
                      </div>
                    ) : null}
                  </div>

                  {!readOnly && onToggleRecurring && (
                    <div
                      className={isRecurring ? undefined : 'lw-hover-actions'}
                      style={{ width: 22, display: 'inline-flex', justifyContent: 'center' }}
                    >
                      <button
                        type="button"
                        className={`lw-icon-btn lw-repeat-btn ${isRecurring ? 'active' : ''}`}
                        style={{ height: 22, minWidth: 22, padding: 0 }}
                        title={isRecurring ? '每日重复（点击取消）' : '设为每日重复'}
                        aria-label={isRecurring ? '取消每日重复' : '设为每日重复'}
                        aria-pressed={isRecurring}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          const targetText = entry.isVirtual
                            ? entry.recurringItem.text
                            : displayText
                          onToggleRecurring(group, targetText, taskPrio, !isRecurring)
                        }}
                      >
                        <IconRepeat size={12} />
                      </button>
                    </div>
                  )}

                  {!readOnly && (
                    <div
                      className="lw-hover-actions"
                      style={{ width: 22, justifyContent: 'center' }}
                    >
                      <button
                        type="button"
                        className="lw-icon-btn lw-task-del-btn"
                        style={{ height: 22, minWidth: 22, padding: 0 }}
                        title={entry.isVirtual ? '仅今日跳过' : '删除任务'}
                        aria-label={entry.isVirtual ? '仅今日跳过' : '删除任务'}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          cancelEditTask()
                          setDurationOpenKey(null)
                          setPrioOpenKey(null)
                          if (entry.isVirtual) {
                            skipRecurringTodayKey(entryMatchKey)
                          } else {
                            onDeleteTask(group, entry.lineIndex)
                          }
                        }}
                      >
                        <IconX size={12} />
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )
          })}

          {!readOnly && (
            <form
              ref={addTaskFormRef}
              className="lw-item-row"
              style={{ alignItems: 'center', paddingTop: 6, paddingBottom: 6 }}
              onSubmit={(e) => {
                e.preventDefault()
                commitNewTask()
              }}
              onBlur={(e) => {
                if (skipAddBlurRef.current) {
                  skipAddBlurRef.current = false
                  return
                }
                if (typeof document !== 'undefined' && !document.hasFocus()) return
                if (addTaskFormRef.current?.contains(e.relatedTarget as Node | null)) return
                commitNewTask()
              }}
            >
              <span className="lw-bullet-slot">
                <IconPlus size={14} />
              </span>
              <input
                ref={addInputRef}
                className="lw-inline-input"
                style={{ flex: 1, padding: 0, fontSize: 13.5 }}
                value={newTaskText}
                onChange={(e) => setNewTaskText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return
                  if (e.key === 'Escape' && (newTaskText || newPrioOpen)) {
                    e.preventDefault()
                    e.stopPropagation()
                    skipAddBlurRef.current = true
                    setNewTaskText('')
                    setNewPrioOpen(false)
                    e.currentTarget.blur()
                  }
                }}
                placeholder="添加任务"
              />
              {(newTaskText.trim() || newPrioOpen) && (
                <div
                  className="lw-row"
                  style={{ gap: 6, flexShrink: 0, flexWrap: 'nowrap' }}
                  data-new-prio-menu
                >
                  {newPrioOpen ? (
                    <div className="lw-prio-picker">
                      {PRIORITY_OPTIONS.map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          className={`lw-prio-btn ${opt.value}`}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            setDraftPrio(opt.value)
                            setNewPrioOpen(false)
                            addInputRef.current?.focus()
                          }}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <button
                      type="button"
                      className={`lw-prio-btn ${draftPrio}`}
                      title="新任务优先级（点击切换高/中/低）"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => setNewPrioOpen(true)}
                    >
                      {priorityLabel(draftPrio)}
                    </button>
                  )}
                  <span style={{ minWidth: onToggleRecurring ? 104 : 76 }} />
                </div>
              )}
            </form>
          )}
        </div>
      ) : mode === 'log' ? (
        <div className="lw-list">
          {group.logs.map((l, i) => {
            const subhead = /^#{2,4}\s+(.+)$/.exec(l.trim())
            if (subhead) {
              return (
                <div key={`l-${i}`} className="lw-review-subhead">
                  <InlineText
                    text={subhead[1]!.trim()}
                    baseRelPath={group.fileRelPath}
                    onOpenFile={onOpenFile}
                  />
                </div>
              )
            }
            return (
              <div key={`l-${i}`} className="lw-item-row">
                <span className="lw-bullet-slot">
                  <span className="lw-bullet-dot" />
                </span>
                <div className="lw-item-title">
                  <InlineText
                    text={cleanDisplayBullet(l)}
                    baseRelPath={group.fileRelPath}
                    onOpenFile={onOpenFile}
                  />
                </div>
              </div>
            )
          })}
          {!readOnly && (
            <form
              className="lw-item-row"
              style={{ alignItems: 'center', paddingTop: 6, paddingBottom: 6 }}
              onSubmit={(e) => {
                e.preventDefault()
                commitNewLog()
              }}
            >
              <span className="lw-bullet-slot">
                <IconPlus size={14} />
              </span>
              <input
                className="lw-inline-input"
                style={{ flex: 1, padding: 0, fontSize: 13.5 }}
                value={logInput}
                onChange={(e) => setLogInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return
                  if (e.key === 'Escape' && logInput) {
                    e.preventDefault()
                    e.stopPropagation()
                    skipAddBlurRef.current = true
                    setLogInput('')
                    e.currentTarget.blur()
                  }
                }}
                onBlur={() => {
                  if (skipAddBlurRef.current) {
                    skipAddBlurRef.current = false
                    return
                  }
                  if (typeof document !== 'undefined' && !document.hasFocus()) return
                  commitNewLog()
                }}
                placeholder="添加日志"
              />
            </form>
          )}
        </div>
      ) : (
        <div className="lw-list">
          {group.reflections.map((r, i) => {
            const subhead = /^#{2,4}\s+(.+)$/.exec(r.trim())
            if (subhead) {
              return (
                <div key={`r-${i}`} className="lw-review-subhead">
                  <InlineText
                    text={subhead[1]!.trim()}
                    baseRelPath={group.fileRelPath}
                    onOpenFile={onOpenFile}
                  />
                </div>
              )
            }
            return (
              <div key={`r-${i}`} className="lw-item-row">
                <span className="lw-bullet-slot">
                  <span className="lw-bullet-dot reflection" />
                </span>
                <div className="lw-item-title">
                  <InlineText
                    text={cleanDisplayBullet(r)}
                    baseRelPath={group.fileRelPath}
                    onOpenFile={onOpenFile}
                  />
                </div>
              </div>
            )
          })}
          {!readOnly && (
            <form
              className="lw-item-row"
              style={{ alignItems: 'center', paddingTop: 6, paddingBottom: 6 }}
              onSubmit={(e) => {
                e.preventDefault()
                commitNewReflection()
              }}
            >
              <span className="lw-bullet-slot">
                <IconPlus size={14} />
              </span>
              <input
                className="lw-inline-input"
                style={{ flex: 1, padding: 0, fontSize: 13.5 }}
                value={reflectionInput}
                onChange={(e) => setReflectionInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return
                  if (e.key === 'Escape' && reflectionInput) {
                    e.preventDefault()
                    e.stopPropagation()
                    skipAddBlurRef.current = true
                    setReflectionInput('')
                    e.currentTarget.blur()
                  }
                }}
                onBlur={() => {
                  if (skipAddBlurRef.current) {
                    skipAddBlurRef.current = false
                    return
                  }
                  if (typeof document !== 'undefined' && !document.hasFocus()) return
                  commitNewReflection()
                }}
                placeholder="添加反思"
              />
            </form>
          )}
        </div>
      )}
    </section>
  )
}
