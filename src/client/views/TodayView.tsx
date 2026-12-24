import { initialOrder, movePin, pinnedProjects, savePins, stableCards } from '../todayOrder.ts'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { formatLocalDate, formatReadableDate, shiftDate } from '../../shared/dateUtils.ts'
import type { BoardSnapshot, ProjectTaskGroup } from '../../shared/types.ts'
import type { RunActionFn } from '../App.tsx'
import { api } from '../api.ts'
import { IconChevronDown, IconChevronLeft, IconChevronRight, IconPlus, IconStar } from '../components/Icons.tsx'
import { ProjectTaskPanel } from '../components/ProjectTaskPanel.tsx'
import { Modal, openDatePicker, useDismiss, useTaskGroupActions } from '../ui.tsx'

interface TodayViewProps {
  orderRevision: number; snapshot: BoardSnapshot; selectedDate: string; onDateChange: (nextDate: string) => void
  onOpenFile: (relPath: string) => void; onJumpToDiary: () => void; onRunAction: RunActionFn
}

export function TodayView({ orderRevision, snapshot, selectedDate, onDateChange, onOpenFile, onJumpToDiary, onRunAction }: TodayViewProps) {
  const [diaryText, setDiaryText] = useState('')
  const [revealedProjects, setRevealedProjects] = useState<Record<string, boolean>>({})
  const [focusProject, setFocusProject] = useState<string | null>(null)
  const [addMenuOpen, setAddMenuOpen] = useState(false)
  const [warningsModalOpen, setWarningsModalOpen] = useState(false)
  const dateInputRef = useRef<HTMLInputElement>(null)
  const submittingDiary = useRef(false)

  const { diary, groups, formatWarnings } = snapshot.today
  const isToday = selectedDate === formatLocalDate(new Date())

  useEffect(() => { setRevealedProjects({}); setFocusProject(null); setAddMenuOpen(false) }, [selectedDate])

  useDismiss(
    addMenuOpen || warningsModalOpen,
    [{ open: addMenuOpen, selector: '[data-add-project-menu]', close: () => setAddMenuOpen(false) }],
    () => (warningsModalOpen ? setWarningsModalOpen(false) : setAddMenuOpen(false)),
  )

  const hasTodayWarning = useMemo(() => formatWarnings.some((w) => w.date === selectedDate), [formatWarnings, selectedDate])

  const [pins, setPins] = useState(() => pinnedProjects(snapshot.vaultRoot))
  const { activeGroups, idleGroups } = useMemo(() => {
    const active: ProjectTaskGroup[] = [], idle: ProjectTaskGroup[] = []
    for (const g of groups) {
      const hasContent = g.tasks.length > 0 || g.logs.length > 0 || g.reflections.length > 0 || (g.exists && !g.valid) ||
        (isToday && ((g.recurringTasks?.length ?? 0) > 0 || (g.carryOverTasks?.length ?? 0) > 0))
      ;(hasContent || (isToday && pins.includes(g.projectName)) || revealedProjects[g.projectName] === true ? active : idle).push(g)
    }
    return { activeGroups: active, idleGroups: idle }
  }, [groups, revealedProjects, isToday, pins])

  const dragged = useRef<string | null>(null)
  const updatePins = (next: string[]) => { setPins(next); savePins(snapshot.vaultRoot, next) }
  const captureOrder = () => initialOrder(activeGroups, snapshot.vaultRoot, snapshot.date, isToday)
  const [order, setOrder] = useState(() => ({ revision: orderRevision, ranks: captureOrder() }))
  if (order.revision !== orderRevision) setOrder({ revision: orderRevision, ranks: captureOrder() })
  const added = activeGroups.filter((g) => !order.ranks.has(g.projectName))
  if (added.length && order.revision === orderRevision) {
    const ranks = new Map(order.ranks)
    for (const g of added) ranks.set(g.projectName, ranks.size)
    setOrder({ revision: orderRevision, ranks })
  }
  const cards = stableCards(activeGroups, order.ranks, pins)

  const taskHandlers = useTaskGroupActions(snapshot.vaultRoot, selectedDate, (projectName, fileRelPath, action, patchGroup, toast) =>
    onRunAction(action, {
      toast,
      optimistic: (prev) => ({
        ...prev,
        today: { ...prev.today, groups: prev.today.groups.map((g) => (g.fileRelPath === fileRelPath || g.projectName === projectName ? patchGroup(g) : g)) },
      }),
    }),
  )

  const handleDiaryAppend = async (e: React.FormEvent) => {
    e.preventDefault()
    const trimmed = diaryText.trim()
    if (!trimmed || submittingDiary.current) return
    submittingDiary.current = true
    try {
      const saved = await onRunAction(() => api.appendDiary(trimmed, selectedDate), {
        optimistic: (prev) => ({
          ...prev,
          today: { ...prev.today, diary: { ...prev.today.diary, exists: true, preview: trimmed, entryCount: prev.today.diary.entryCount + 1 } },
        }),
      })
      if (saved) setDiaryText((v) => (v.trim() === trimmed ? '' : v))
    } finally { submittingDiary.current = false }
  }

  return (
    <div className="lw-canvas">
      <div className="lw-page-head">
        <div className="lw-row" style={{ gap: 8 }}>
          <span style={{ color: 'var(--lw-gold)', display: 'inline-flex', alignItems: 'center' }}><IconStar size={20} /></span>
          <h1 className="lw-h1" style={{ cursor: 'pointer' }} title="点击选择日期" onClick={() => openDatePicker(dateInputRef)}>{formatReadableDate(selectedDate)}</h1>
          <input ref={dateInputRef} type="date" className="lw-sr-date" value={selectedDate} onChange={(e) => { if (e.target.value) onDateChange(e.target.value) }} />
          <button type="button" className="lw-icon-btn" title="前一天" onClick={() => onDateChange(shiftDate(selectedDate, -1))}><IconChevronLeft /></button>
          <button type="button" className="lw-icon-btn" title="后一天" onClick={() => onDateChange(shiftDate(selectedDate, 1))}><IconChevronRight /></button>
          {!isToday && <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" onClick={() => onDateChange(formatLocalDate(new Date()))}>回到今天</button>}
        </div>

        {formatWarnings.length > 0 && (
          <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost"
            style={{ color: hasTodayWarning ? 'var(--lw-warn)' : 'var(--lw-text-3)', padding: '0 6px' }}
            title="查看格式不规范的历史任务文件" onClick={() => setWarningsModalOpen(true)}>
            {formatWarnings.length} 项格式提醒
          </button>
        )}
      </div>

      <div className="lw-stack" style={{ gap: 6 }}>
        <form className="lw-capture" onSubmit={(e) => void handleDiaryAppend(e)}>
          <input className="lw-inline-input" style={{ padding: '2px 0' }} value={diaryText} onChange={(e) => setDiaryText(e.target.value)} placeholder={isToday ? "记一句今天的日记…" : "补记 " + selectedDate + " 的日记…"} />
          {diaryText.trim()
            ? <button type="submit" className="lw-btn lw-btn-sm lw-btn-primary">记下</button>
            : diary.exists ? <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" onClick={onJumpToDiary}>已记 {diary.entryCount || 1} 段</button> : null}
        </form>
        {diary.exists && diary.preview && (
          <div className="lw-muted lw-ellipsis" style={{ cursor: 'pointer' }} onClick={() => onOpenFile(diary.previewPath ?? diary.relPath)}>{diary.preview}</div>
        )}
      </div>

      {activeGroups.length === 0 ? (
        <div className="lw-empty">{groups.length === 0 ? '还没有项目，去「项目」页新建一个吧。' : isToday ? '今天暂无任务。' : '这一天暂无任务。'}</div>
      ) : (
        <div className="lw-stack" style={{ gap: 28 }}>
          {cards.map((group) => {
            const name = group.projectName, pinned = pins.includes(name)
            return (
              <div key={name} data-scroll-anchor={name}
                onDragOver={(e) => { if (dragged.current && pinned) e.preventDefault() }}
                onDrop={(e) => {
                  if (!dragged.current || !pinned) return
                  e.preventDefault()
                  updatePins(movePin(pins, dragged.current, name))
                  dragged.current = null
                }}>
                <ProjectTaskPanel group={group} isToday={isToday} collapseCompleted
                  headerLeft={<div className="lw-row" style={{ gap: 4, minWidth: 0 }}>
                    <button type="button" className="lw-icon-btn" aria-pressed={pinned}
                      style={{ color: pinned ? 'var(--lw-gold)' : 'var(--lw-text-3)', minWidth: 24, padding: 2 }}
                      title={pinned ? '取消置顶 · 拖动可调整置顶顺序' : '置顶项目'} draggable={pinned}
                      onDragStart={(e) => { dragged.current = name; e.dataTransfer.setData('text/plain', name); e.dataTransfer.effectAllowed = 'move' }}
                      onDragEnd={() => { dragged.current = null }}
                      onClick={() => updatePins(pinned ? pins.filter((v) => v !== name) : [name, ...pins])}>
                      <span aria-hidden="true" style={{ fontSize: 16 }}>{pinned ? '★' : '☆'}</span>
                    </button>
                    <h2 className="lw-section-title">{name}</h2>
                  </div>}
                  autoFocusAdd={focusProject === name} {...taskHandlers} onOpenFile={onOpenFile} />
              </div>
            )
          })}
        </div>
      )}

      {idleGroups.length > 0 && (
        <div style={{ paddingTop: 4 }}>
          <div className="lw-menu-wrap" data-add-project-menu>
            <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" style={{ color: 'var(--lw-text-3)', paddingLeft: 2 }} onClick={() => setAddMenuOpen((v) => !v)}>
              <IconPlus size={13} /><span>添加项目任务</span><IconChevronDown size={12} />
            </button>
            {addMenuOpen && (
              <div className="lw-menu" role="menu" style={{ left: 0, right: 'auto', minWidth: 200, maxHeight: 260, overflowY: 'auto' }}>
                {idleGroups.map((g) => (
                  <button key={g.projectName} type="button" role="menuitem" className="lw-menu-item" onClick={() => {
                    setAddMenuOpen(false)
                    setRevealedProjects((prev) => ({ ...prev, [g.projectName]: true }))
                    setFocusProject(g.projectName)
                  }}>
                    <span className={`lw-status-dot ${g.projectStatus === 'doing' ? 'doing' : 'todo'}`} />
                    <span className="lw-ellipsis" style={{ flex: 1 }}>{g.projectName}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {warningsModalOpen && (
        <Modal title={`非标任务文件 (${formatWarnings.length})`} onClose={() => setWarningsModalOpen(false)}>
          {formatWarnings.map((w) => (
            <div key={w.fileRelPath} className="lw-between" style={{ padding: '4px 0' }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 13.5, fontWeight: 500 }}>{w.projectName} · {w.date}</div>
                <div className="lw-muted">{w.issues.join(' / ')}</div>
              </div>
              <button type="button" className="lw-btn lw-btn-sm" onClick={() => { setWarningsModalOpen(false); onOpenFile(w.fileRelPath) }}>打开</button>
            </div>
          ))}
        </Modal>
      )}
    </div>
  )
}
