import React, { useLayoutEffect, useEffect, useMemo, useRef, useState } from 'react'
import { formatLocalDate, formatMonthLabel, formatPillDate, formatShortDate } from '../../shared/dateUtils.ts'
import type { BoardSnapshot, IdeaSummary, ProjectCard, ProjectStatus, ProjectTaskGroup } from '../../shared/types.ts'
import type { RunActionFn } from '../App.tsx'
import { api } from '../api.ts'
import {
  IconCalendar, IconCheck, IconChevronDown, IconChevronLeft, IconChevronRight,
  IconFile, IconPlus, IconProjectPie,
} from '../components/Icons.tsx'
import { IdeaDetailView } from '../components/IdeaDetailView.tsx'
import { InlineText, MarkdownView } from '../components/MarkdownView.tsx'
import { ProjectReviewPanel } from '../components/ProjectReviewPanel.tsx'
import { ProjectTaskPanel } from '../components/ProjectTaskPanel.tsx'
import { Modal, openDatePicker, useDismiss, useTaskGroupActions } from '../ui.tsx'

type LifeCycleTab = 'doing' | 'todo' | 'pause' | 'ideas' | 'archived'
type DetailTab = 'plan' | 'tasks' | 'resources' | 'reviews' | 'outputs'

interface ProjectsViewProps {
  snapshot: BoardSnapshot; resetSignal?: number
  onOpenFile: (relPath: string, opts?: { edit?: boolean }) => void; onRunAction: RunActionFn
}

const STATUS_OPTIONS: Array<{ value: ProjectStatus; label: string }> = [
  { value: 'todo', label: '未开始' }, { value: 'doing', label: '进行中' },
  { value: 'pause', label: '暂停' }, { value: 'done', label: '已完成并归档' },
]
const STATUS_LABELS: Record<ProjectStatus, string> = {
  doing: '进行中', todo: '未开始', pause: '暂停', done: '已完成', idea: '想法', cancel: '已取消',
}

function splitQuickIdea(raw: string): { title: string; body: string } {
  const text = raw.trim(), colon = text.search(/[：:]/)
  if (colon > 0 && colon <= 28) return { title: text.slice(0, colon).trim(), body: text.slice(colon + 1).trim() || text }
  const clean = text.replace(/[<>:"/\\|?*]/g, '').trim()
  return { title: clean.length > 28 ? clean.slice(0, 28).trim() : clean, body: text }
}
const stripNum = (t: string) => t.replace(/^\s*\d+[.、]\s*/, '').trim()
const emptyTaskGroup = (p: ProjectCard, date: string): ProjectTaskGroup => ({
  projectName: p.name, projectStatus: p.status, area: p.area, fileRelPath: `projects/${p.name}/01_tasks/${date}.md`,
  exists: false, status: null, valid: true, formatIssues: [], tasks: [], logs: [], reflections: [],
  totalMinutes: 0, recurringTasks: [], carryOverTasks: [],
})

export function ProjectsView({ snapshot, resetSignal = 0, onOpenFile, onRunAction }: ProjectsViewProps) {
  const [subTab, setSubTab] = useState<LifeCycleTab>('doing')
  const [areaFilter, setAreaFilter] = useState('ALL')
  const [selectedProjectName, setSelectedProjectName] = useState<string | null>(null)
  const [selectedIdeaName, setSelectedIdeaName] = useState<string | null>(null)
  const [selectedArchived, setSelectedArchived] = useState(false)
  const [detailTab, setDetailTab] = useState<DetailTab>('plan')
  const [newPlanText, setNewPlanText] = useState('')
  const [goalDraft, setGoalDraft] = useState<{ base: string; text: string } | null>(null)
  const [savingGoal, setSavingGoal] = useState(false)
  const [editingTitle, setEditingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  const [statusMenuOpen, setStatusMenuOpen] = useState(false)
  const [areaMenuOpen, setAreaMenuOpen] = useState(false)
  const [editingDateField, setEditingDateField] = useState<'created' | 'deadline' | null>(null)
  const [inlineDoc, setInlineDoc] = useState<{ path: string; content: string } | null>(null)
  const [inlineDocLoading, setInlineDocLoading] = useState(false)
  const [selectedTaskDate, setSelectedTaskDate] = useState(snapshot.date)
  const [taskDateMenuOpen, setTaskDateMenuOpen] = useState(false)
  const [historicalTask, setHistoricalTask] = useState<{ projectName: string; date: string; group: ProjectTaskGroup | null } | null>(null)
  const [historicalLoading, setHistoricalLoading] = useState(false)
  const [quickIdeaText, setQuickIdeaText] = useState('')

  const [showNewProject, setShowNewProject] = useState(false)
  const [projForm, setProjForm] = useState({ name: '', area: snapshot.areas[0] ?? '个人', deadline: '', goal: '' })
  const [promoteTarget, setPromoteTarget] = useState<IdeaSummary | null>(null)
  const [promoteForm, setPromoteForm] = useState({ area: snapshot.areas[0] ?? '个人', deadline: '', goal: '' })
  const [cancelTarget, setCancelTarget] = useState<IdeaSummary | null>(null)
  const [cancelReason, setCancelReason] = useState('')

  const lastResetRef = useRef(resetSignal)
  const skipPlanBlur = useRef(false)
  const goalRef = useRef<HTMLTextAreaElement | null>(null)
  const titleInputRef = useRef<HTMLInputElement | null>(null)
  const titleLock = useRef(false)
  const titleCancelled = useRef(false)
  const taskDateInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (resetSignal !== lastResetRef.current) { lastResetRef.current = resetSignal; setSelectedProjectName(null); setSelectedIdeaName(null) }
  }, [resetSignal])
  useEffect(() => { setEditingTitle(false) }, [selectedProjectName])

  const archivedList = useMemo(() => [...snapshot.projects.filter((p) => p.status === 'done' || p.status === 'cancel'), ...snapshot.archivedProjects], [snapshot.projects, snapshot.archivedProjects])
  const currentRawList = useMemo(() => subTab === 'archived' ? archivedList : snapshot.projects.filter((p) => p.status === subTab), [snapshot.projects, archivedList, subTab])
  const tabAreas = useMemo(() => [...new Set(currentRawList.map((p) => p.area).filter(Boolean))], [currentRawList])
  const visibleProjects = useMemo(() => (areaFilter === 'ALL' || !tabAreas.includes(areaFilter) ? currentRawList : currentRawList.filter((p) => p.area === areaFilter)), [currentRawList, areaFilter, tabAreas])

  const activeDetail = selectedProjectName
    ? ((selectedArchived ? archivedList : snapshot.projects).find((p) => p.name === selectedProjectName) ?? snapshot.archivedProjects.find((p) => p.name === selectedProjectName) ?? null)
    : null
  const activeIdea = selectedIdeaName ? (snapshot.ideas.find((i) => i.name === selectedIdeaName) ?? null) : null

  const listRef = useRef<HTMLDivElement>(null)
  const listPosition = useRef<{ main: HTMLElement; top: number } | null>(null)
  const rememberList = () => {
    const main = listRef.current?.closest('main')
    if (main) listPosition.current = { main, top: main.scrollTop }
  }
  const inDetail = Boolean(activeIdea || activeDetail)
  useLayoutEffect(() => {
    const saved = listPosition.current
    if (!saved) return
    saved.main.scrollTop = inDetail ? 0 : saved.top
    if (!inDetail) listPosition.current = null
  }, [inDetail])

  const displayedGoal = goalDraft?.text ?? activeDetail?.goal ?? ''
  useEffect(() => { if (goalRef.current) { goalRef.current.style.height = 'auto'; goalRef.current.style.height = `${goalRef.current.scrollHeight}px` } }, [displayedGoal, activeDetail?.name])

  useEffect(() => {
    if (!activeDetail || (detailTab !== 'resources' && detailTab !== 'outputs')) return
    const targetPath = detailTab === 'resources' ? activeDetail.resourcesRelPath : activeDetail.outputsRelPath
    let alive = true
    setInlineDocLoading(true)
    api.readFile(targetPath)
      .then((res) => { if (alive) setInlineDoc({ path: targetPath, content: res.content }) })
      .catch(() => { if (alive) setInlineDoc({ path: targetPath, content: '' }) })
      .finally(() => { if (alive) setInlineDocLoading(false) })
    return () => { alive = false }
  }, [activeDetail?.resourcesRelPath, activeDetail?.outputsRelPath, detailTab, snapshot])

  useEffect(() => {
    if (!activeDetail || activeDetail.archived || detailTab !== 'tasks' || selectedTaskDate === snapshot.date) return
    let alive = true
    setHistoricalLoading(true)
    api.getSnapshot(selectedTaskDate, undefined, snapshot.vaultRoot, true)
      .then((res) => { if (alive) setHistoricalTask({ projectName: activeDetail.name, date: selectedTaskDate, group: res.today.groups.find((g) => g.projectName === activeDetail.name) ?? null }) })
      .catch(() => { if (alive) setHistoricalTask({ projectName: activeDetail.name, date: selectedTaskDate, group: null }) })
      .finally(() => { if (alive) setHistoricalLoading(false) })
    return () => { alive = false }
  }, [activeDetail?.name, activeDetail?.archived, detailTab, selectedTaskDate, snapshot.date, snapshot.vaultRoot])

  useDismiss(statusMenuOpen || areaMenuOpen || Boolean(editingDateField) || taskDateMenuOpen, [
    { open: statusMenuOpen, selector: '[data-proj-status]', close: () => setStatusMenuOpen(false) },
    { open: areaMenuOpen, selector: '[data-proj-area]', close: () => setAreaMenuOpen(false) },
    { open: Boolean(editingDateField), selector: '[data-proj-date]', close: () => setEditingDateField(null) },
    { open: taskDateMenuOpen, selector: '[data-task-date-menu]', close: () => setTaskDateMenuOpen(false) },
  ], () => {})

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      if (showNewProject) setShowNewProject(false)
      else if (promoteTarget) setPromoteTarget(null)
      else if (cancelTarget) setCancelTarget(null)
      else if (document.querySelector('.lw-backdrop')) return
      else if (statusMenuOpen || areaMenuOpen || editingDateField || taskDateMenuOpen) { setStatusMenuOpen(false); setAreaMenuOpen(false); setEditingDateField(null); setTaskDateMenuOpen(false) }
      else if (selectedProjectName) setSelectedProjectName(null)
      else if (selectedIdeaName) setSelectedIdeaName(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [showNewProject, promoteTarget, cancelTarget, statusMenuOpen, areaMenuOpen, editingDateField, taskDateMenuOpen, selectedProjectName, selectedIdeaName])

  const openProjectDetail = (p: ProjectCard) => {
    setSelectedIdeaName(null); setSelectedProjectName(p.name); setSelectedArchived(p.archived)
    setDetailTab('plan'); setSelectedTaskDate(p.archived ? (p.taskFiles[0]?.date ?? snapshot.date) : snapshot.date)
    setTaskDateMenuOpen(false); setHistoricalTask(null); setNewPlanText(''); setGoalDraft(null)
    setStatusMenuOpen(false); setAreaMenuOpen(false); setEditingDateField(null)
  }

  const taskHandlers = useTaskGroupActions(snapshot.vaultRoot, selectedTaskDate, (projectName, _rel, action, patchGroup, toast) => {
    const isTodayDate = selectedTaskDate === snapshot.date
    if (!isTodayDate && activeDetail) {
      setHistoricalTask((prev) => {
        const base = prev && prev.projectName === projectName && prev.date === selectedTaskDate && prev.group ? prev.group : emptyTaskGroup(activeDetail, selectedTaskDate)
        return { projectName, date: selectedTaskDate, group: patchGroup(base) }
      })
    }
    return onRunAction(async () => {
      await action()
      if (!isTodayDate) {
        const fresh = await api.getSnapshot(selectedTaskDate, undefined, snapshot.vaultRoot, true)
        setHistoricalTask({ projectName, date: selectedTaskDate, group: fresh.today.groups.find((g) => g.projectName === projectName) ?? null })
      }
    }, isTodayDate
      ? { toast, optimistic: (prev) => ({ ...prev, today: { ...prev.today, groups: prev.today.groups.map((g) => (g.projectName === projectName ? patchGroup(g) : g)) } }) }
      : { toast })
  })

  const patchMeta = (project: ProjectCard, patch: Partial<Pick<ProjectCard, 'status' | 'area' | 'created' | 'deadline'>>) =>
    void onRunAction(() => api.updateProjectMeta(project.name, patch), {
      optimistic: (prev) => ({ ...prev, projects: prev.projects.map((p) => (p.name === project.name ? { ...p, ...patch } : p)) }),
    })

  const saveGoal = async (project: ProjectCard) => {
    if (!goalDraft || savingGoal) return
    const goal = goalDraft.text.trim()
    if (goal === goalDraft.base) {
      setGoalDraft(null)
      return
    }
    setSavingGoal(true)
    try {
      const ok = await onRunAction(() => api.updateProjectMeta(project.name, { goal }, goalDraft.base))
      if (ok) setGoalDraft((current) => current === goalDraft ? null : current)
    } finally {
      setSavingGoal(false)
    }
  }

  const handleAddPlan = async (project: ProjectCard) => {
    const val = newPlanText.trim()
    if (!val) return
    setNewPlanText('')
    await onRunAction(() => api.addPlanItem(project.name, val), {
      optimistic: (prev) => ({ ...prev, projects: prev.projects.map((p) => (p.name !== project.name ? p : { ...p, plan: [...p.plan, { lineIndex: Date.now(), checked: false, text: val, rawLine: `- [ ] ${val}` }] })) }),
    })
  }

  const handleQuickIdea = async (e: React.FormEvent) => {
    e.preventDefault()
    const raw = quickIdeaText.trim()
    if (!raw) return
    const { title, body } = splitQuickIdea(raw)
    if (!title) return
    setQuickIdeaText('')
    await onRunAction(() => api.createIdea(title, body), {
      toast: `已记入想法「${title}」`,
      optimistic: (prev) => ({ ...prev, ideas: [{ name: title, relPath: `projects/00_ideas/${title}.md`, status: 'idea', idea: body, judgment: '', motivationChange: '' }, ...prev.ideas.filter((i) => i.name !== title)] }),
    })
  }

  const openPromote = (idea: IdeaSummary) => { setPromoteTarget(idea); setPromoteForm({ area: snapshot.areas[0] ?? '个人', deadline: '', goal: '' }) }
  const openCancel = (idea: IdeaSummary) => { setCancelTarget(idea); setCancelReason('') }

  const modals = (
    <>
      {showNewProject && (
        <Modal title="新建项目" onClose={() => setShowNewProject(false)} onSubmit={async (e) => {
          e.preventDefault()
          if (!projForm.name.trim()) return
          const { name, area, deadline, goal } = projForm
          setProjForm({ name: '', area: snapshot.areas[0] ?? '个人', deadline: '', goal: '' }); setShowNewProject(false); setSubTab('doing')
          await onRunAction(() => api.createProject({ name: name.trim(), area, created: formatLocalDate(new Date()), deadline: deadline.trim(), goal: goal.trim() || undefined }))
        }} footer={<><button type="button" className="lw-btn lw-btn-ghost" onClick={() => setShowNewProject(false)}>取消</button><button type="submit" className="lw-btn lw-btn-primary">创建</button></>}>
          <div><label className="lw-field-label">名称</label><input className="lw-input" value={projForm.name} onChange={(e) => setProjForm({ ...projForm, name: e.target.value })} autoFocus required /></div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div><label className="lw-field-label">领域</label><select className="lw-select" value={projForm.area} onChange={(e) => setProjForm({ ...projForm, area: e.target.value })}>{snapshot.areas.map((a) => <option key={a} value={a}>{a}</option>)}</select></div>
            <div><label className="lw-field-label">截止日期（可选）</label><input type="date" className="lw-input" value={projForm.deadline} onChange={(e) => setProjForm({ ...projForm, deadline: e.target.value })} /></div>
          </div>
          <div><label className="lw-field-label">目标</label><textarea className="lw-textarea" value={projForm.goal} onChange={(e) => setProjForm({ ...projForm, goal: e.target.value })} placeholder="可选" /></div>
        </Modal>
      )}
      {promoteTarget && (
        <Modal title={`立项：${promoteTarget.name}`} onClose={() => setPromoteTarget(null)} onSubmit={async (e) => {
          e.preventDefault()
          const target = promoteTarget, { area, deadline, goal } = promoteForm
          setPromoteTarget(null); setSelectedIdeaName(null); setSubTab('doing')
          await onRunAction(() => api.promoteIdea(target.name, { area, created: formatLocalDate(new Date()), deadline: deadline.trim(), goal: goal.trim() || undefined }), { toast: `已立项「${target.name}」` })
        }} footer={<><button type="button" className="lw-btn lw-btn-ghost" onClick={() => setPromoteTarget(null)}>取消</button><button type="submit" className="lw-btn lw-btn-primary">确认立项</button></>}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div><label className="lw-field-label">领域</label><select className="lw-select" value={promoteForm.area} onChange={(e) => setPromoteForm({ ...promoteForm, area: e.target.value })}>{snapshot.areas.map((a) => <option key={a} value={a}>{a}</option>)}</select></div>
            <div><label className="lw-field-label">截止日期（可选）</label><input type="date" className="lw-input" value={promoteForm.deadline} onChange={(e) => setPromoteForm({ ...promoteForm, deadline: e.target.value })} /></div>
          </div>
          <div><label className="lw-field-label">目标</label><textarea className="lw-textarea" value={promoteForm.goal} onChange={(e) => setPromoteForm({ ...promoteForm, goal: e.target.value })} /></div>
        </Modal>
      )}
      {cancelTarget && (
        <Modal title={`放弃想法：${cancelTarget.name}`} onClose={() => setCancelTarget(null)} onSubmit={async (e) => {
          e.preventDefault()
          const target = cancelTarget, reason = cancelReason.trim() || undefined
          setCancelTarget(null); setSelectedIdeaName(null); setCancelReason('')
          await onRunAction(() => api.cancelIdea(target.name, reason))
        }} footer={<><button type="button" className="lw-btn lw-btn-ghost" onClick={() => setCancelTarget(null)}>取消</button><button type="submit" className="lw-btn lw-btn-danger">归档放弃</button></>}>
          <div><label className="lw-field-label">原因（可选，将移入归档）</label><textarea className="lw-textarea" value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} autoFocus /></div>
        </Modal>
      )}
    </>
  )

  if (activeIdea) {
    return <><IdeaDetailView idea={activeIdea} todayIso={snapshot.date} onBack={() => setSelectedIdeaName(null)} onPromote={openPromote} onCancel={openCancel} onOpenFile={onOpenFile} onRunAction={onRunAction} />{modals}</>
  }

  if (activeDetail) {
    const donePlan = activeDetail.plan.filter((i) => i.checked).length, totalPlan = activeDetail.plan.length
    const isOverdue = !activeDetail.archived && activeDetail.status !== 'done' && Boolean(activeDetail.deadline) && activeDetail.deadline < snapshot.date

    return (
      <div className="lw-canvas">
        <div className="lw-between">
          <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" style={{ marginLeft: -6, paddingLeft: 4, gap: 4 }} onClick={() => setSelectedProjectName(null)}><IconChevronLeft size={15} />项目</button>
          <div className="lw-row" style={{ gap: 6 }}>
            {activeDetail.archived ? (
              <button type="button" className="lw-btn lw-btn-sm lw-btn-primary" onClick={() => void onRunAction(async () => { await api.restoreProject(activeDetail.name); setSelectedArchived(false); setSubTab('doing') }, { toast: '已恢复项目' })}>恢复项目</button>
            ) : (
              <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" onClick={() => void onRunAction(async () => { await api.archiveProject(activeDetail.name, 'done'); setSelectedProjectName(null); setSubTab('archived') }, { toast: '已归档' })}>归档</button>
            )}
            <button type="button" className="lw-icon-btn" title="打开主页原文" onClick={() => onOpenFile(activeDetail.homepageRelPath)}><IconFile size={15} /></button>
          </div>
        </div>

        <div className="lw-stack" style={{ gap: 12 }}>
          <div className="lw-row" style={{ gap: 11 }}>
            <IconProjectPie ratio={totalPlan > 0 ? donePlan / totalPlan : 0} size={22} />
            {!activeDetail.archived && editingTitle ? (
              <input ref={titleInputRef} className="lw-h1-input" type="text" aria-label="修改项目名称" value={titleDraft} onChange={(e) => setTitleDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return
                  if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur() }
                  else if (e.key === 'Escape') { e.preventDefault(); titleCancelled.current = true; setEditingTitle(false); setTitleDraft(activeDetail.name) }
                }}
                onBlur={() => {
                  if (titleCancelled.current) { titleCancelled.current = false; return }
                  if (!document.hasFocus() || titleLock.current) return
                  const nextName = titleDraft.trim(), oldName = activeDetail.name
                  if (!nextName || nextName === oldName) { setEditingTitle(false); setTitleDraft(oldName); return }
                  titleLock.current = true; setEditingTitle(false); setSelectedProjectName(nextName)
                  void onRunAction(async () => {
                    const renamed = await api.renameProject(oldName, nextName)
                    setSelectedProjectName(renamed.name)
                    setHistoricalTask((p) => (p && p.projectName === oldName ? null : p))
                  }, {
                    toast: `已重命名为「${nextName}」`,
                    optimistic: (prev) => ({
                      ...prev,
                      projects: prev.projects.map((p) => (p.name === oldName ? { ...p, name: nextName, homepageRelPath: `projects/${nextName}/${nextName}.md`, resourcesRelPath: `projects/${nextName}/02_resources/resources.md`, outputsRelPath: `projects/${nextName}/04_outputs/outputs.md` } : p)),
                      today: { ...prev.today, groups: prev.today.groups.map((g) => (g.projectName === oldName ? { ...g, projectName: nextName, fileRelPath: g.fileRelPath.replace(`projects/${oldName}/`, `projects/${nextName}/`) } : g)) },
                    }),
                  }).then((ok) => { if (!ok) setSelectedProjectName(oldName); titleLock.current = false })
                }} />
            ) : !activeDetail.archived ? (
              <h1 className="lw-h1 lw-h1-editable" title="点击修改项目名称" onClick={() => {
                titleCancelled.current = false; setTitleDraft(activeDetail.name); setEditingTitle(true)
                setTimeout(() => { titleInputRef.current?.focus(); titleInputRef.current?.select() }, 0)
              }}>{activeDetail.name}</h1>
            ) : <h1 className="lw-h1">{activeDetail.name}</h1>}
          </div>

          <div className="lw-meta-strip">
            {!activeDetail.archived ? (
              <div className="lw-menu-wrap" data-proj-status>
                <button type="button" className="lw-chip-btn" onClick={() => setStatusMenuOpen((v) => !v)}>
                  <span className={`lw-status-dot ${activeDetail.status}`} /><span>{STATUS_LABELS[activeDetail.status]}</span><IconChevronDown size={12} />
                </button>
                {statusMenuOpen && (
                  <div className="lw-menu" style={{ left: 0, right: 'auto', minWidth: 148 }}>
                    {STATUS_OPTIONS.map((opt) => (
                      <button key={opt.value} type="button" className={`lw-menu-item ${activeDetail.status === opt.value ? 'active' : ''}`} onClick={() => {
                        setStatusMenuOpen(false)
                        if (opt.value === 'done') { void onRunAction(async () => { await api.archiveProject(activeDetail.name, 'done'); setSelectedProjectName(null); setSubTab('archived') }, { toast: `「${activeDetail.name}」已完成并归档` }); return }
                        if (activeDetail.status !== opt.value) patchMeta(activeDetail, { status: opt.value })
                      }}>
                        <span className={`lw-status-dot ${opt.value}`} /><span style={{ flex: 1 }}>{opt.label}</span>{activeDetail.status === opt.value && <IconCheck size={12} />}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ) : <span className="lw-chip-btn" style={{ cursor: 'default' }}><span className={`lw-status-dot ${activeDetail.status}`} />{STATUS_LABELS[activeDetail.status]}</span>}

            {!activeDetail.archived ? (
              <div className="lw-menu-wrap" data-proj-area>
                <button type="button" className="lw-chip-btn" onClick={() => setAreaMenuOpen((v) => !v)}><span>{activeDetail.area || '选择领域'}</span><IconChevronDown size={12} /></button>
                {areaMenuOpen && (
                  <div className="lw-menu" style={{ left: 0, right: 'auto', minWidth: 120 }}>
                    {[...new Set([...snapshot.areas, ...(activeDetail.area ? [activeDetail.area] : [])])].map((a) => (
                      <button key={a} type="button" className={`lw-menu-item ${activeDetail.area === a ? 'active' : ''}`} onClick={() => { setAreaMenuOpen(false); patchMeta(activeDetail, { area: a }) }}>
                        <span style={{ flex: 1 }}>{a}</span>{activeDetail.area === a && <IconCheck size={12} />}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ) : activeDetail.area ? <span className="lw-chip-btn" style={{ cursor: 'default' }}>{activeDetail.area}</span> : null}

            <div data-proj-date style={{ display: 'inline-flex', alignItems: 'center' }}>
              {editingDateField === 'created' && !activeDetail.archived
                ? <input type="date" className="lw-input" style={{ width: 142, height: 27, padding: '0 8px', fontSize: 12.5 }} value={activeDetail.created} autoFocus onChange={(e) => { setEditingDateField(null); patchMeta(activeDetail, { created: e.target.value }) }} />
                : <button type="button" className="lw-chip-btn" disabled={activeDetail.archived} onClick={() => setEditingDateField('created')}>创建 {activeDetail.created ? formatShortDate(activeDetail.created) : '未设'}</button>}
            </div>

            <div data-proj-date style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              {editingDateField === 'deadline' && !activeDetail.archived ? (
                <>
                  <input type="date" className="lw-input" style={{ width: 142, height: 27, padding: '0 8px', fontSize: 12.5 }} value={activeDetail.deadline} autoFocus onChange={(e) => { setEditingDateField(null); patchMeta(activeDetail, { deadline: e.target.value }) }} />
                  {activeDetail.deadline && <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" onClick={() => { setEditingDateField(null); patchMeta(activeDetail, { deadline: '' }) }}>清除</button>}
                </>
              ) : (
                <button type="button" className={`lw-chip-btn ${isOverdue ? 'overdue' : ''}`} disabled={activeDetail.archived} onClick={() => setEditingDateField('deadline')}>
                  {activeDetail.deadline ? `截止 ${formatShortDate(activeDetail.deadline)}` : '+ 截止日期'}
                </button>
              )}
            </div>
          </div>

          {!activeDetail.archived ? (
            goalDraft !== null || !activeDetail.goal ? (
              <>
                <textarea ref={goalRef} className="lw-goal-edit" rows={1} autoFocus={goalDraft !== null}
                  readOnly={savingGoal} value={goalDraft?.text ?? ''}
                  onChange={(e) => setGoalDraft({ base: goalDraft?.base ?? activeDetail.goal, text: e.target.value })}
                  onBlur={() => void saveGoal(activeDetail)}
                  placeholder="写一句可检验的项目目标…" />
                {goalDraft && goalDraft.base !== activeDetail.goal && (
                  <div className="lw-muted">
                    最新目标为「{activeDetail.goal}」。请对照上方草稿。
                    <button type="button" className="lw-btn lw-btn-sm" onClick={() => setGoalDraft(null)}>采用最新目标</button>
                    <button type="button" className="lw-btn lw-btn-sm" onClick={() => setGoalDraft({ ...goalDraft, base: activeDetail.goal })}>基于最新目标继续编辑</button>
                  </div>
                )}
              </>
            ) : (
              <div className="lw-goal-edit" style={{ cursor: 'text' }} title="点击编辑目标" onClick={() => setGoalDraft({ base: activeDetail.goal, text: activeDetail.goal })}>
                <InlineText text={activeDetail.goal} baseRelPath={activeDetail.homepageRelPath} onOpenFile={(rel) => onOpenFile(rel)} />
              </div>
            )
          ) : activeDetail.goal ? (
            <div style={{ fontSize: 14, color: 'var(--lw-text-2)' }}><InlineText text={activeDetail.goal} baseRelPath={activeDetail.homepageRelPath} onOpenFile={(rel) => onOpenFile(rel)} /></div>
          ) : null}
        </div>

        <div className="lw-tabs-bar">
          <div className="lw-subtabs">
            {([['plan', 'Plan', `${activeDetail.name}.md · ## 计划`], ['tasks', 'Tasks', '01_tasks/'], ['resources', 'Resources', '02_resources/resources.md'], ['reviews', 'Reviews', '03_reviews/'], ['outputs', 'Outputs', '04_outputs/outputs.md']] as Array<[DetailTab, string, string]>).map(([k, label, tip]) => (
              <button key={k} type="button" className={`lw-subtab ${detailTab === k ? 'active' : ''}`} title={tip} onClick={() => setDetailTab(k)}>{label}</button>
            ))}
          </div>
          {(detailTab === 'resources' || detailTab === 'outputs') && (
            <div className="lw-tabs-bar-right"><button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" onClick={() => onOpenFile(detailTab === 'resources' ? activeDetail.resourcesRelPath : activeDetail.outputsRelPath, { edit: true })}>编辑原文</button></div>
          )}
          {detailTab === 'reviews' && !activeDetail.archived && !activeDetail.reviewFiles.some((r) => r.week === snapshot.week && !r.isPlaceholder) && (
            <div className="lw-tabs-bar-right"><button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" onClick={() => void onRunAction(() => api.generateWeeklyReview(activeDetail.name, snapshot.week), { toast: `已生成 ${snapshot.week} 周复盘` })}>生成本周复盘</button></div>
          )}
        </div>

        {detailTab === 'plan' ? (
          <div className="lw-list">
            {activeDetail.plan.map((item) => (
              <div key={item.lineIndex} className="lw-item-row" style={{ alignItems: 'center' }}>
                <button type="button" className={`lw-check ${item.checked ? 'checked' : ''}`} style={{ marginTop: 0 }} disabled={activeDetail.archived}
                  onClick={() => void onRunAction(() => api.togglePlanItem(activeDetail.name, item.lineIndex, item.rawLine), {
                    optimistic: (prev) => ({ ...prev, projects: prev.projects.map((p) => (p.name !== activeDetail.name ? p : { ...p, plan: p.plan.map((x) => (x.lineIndex === item.lineIndex ? { ...x, checked: !x.checked } : x)) })) }),
                  })}>{item.checked && <IconCheck />}</button>
                <span className={`lw-item-title ${item.checked ? 'lw-item-done' : ''}`}><InlineText text={stripNum(item.text)} baseRelPath={activeDetail.homepageRelPath} onOpenFile={(rel) => onOpenFile(rel)} /></span>
                {!activeDetail.archived && !item.checked && (
                  <div className="lw-hover-actions">
                    <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" title="把这一步加入今日任务"
                      onClick={() => { const c = stripNum(item.text); if (c) void onRunAction(() => api.addTask(activeDetail.name, c, undefined, 'medium'), { toast: '已加入今日任务' }) }}>→ 今日</button>
                  </div>
                )}
              </div>
            ))}
            {!activeDetail.archived && (
              <form className="lw-item-row" style={{ alignItems: 'center', paddingTop: 6, paddingBottom: 6 }} onSubmit={(e) => { e.preventDefault(); void handleAddPlan(activeDetail) }}>
                <span className="lw-bullet-slot"><IconPlus size={14} /></span>
                <input className="lw-inline-input" style={{ flex: 1, padding: 0, fontSize: 13.5 }} value={newPlanText} onChange={(e) => setNewPlanText(e.target.value)}
                  onKeyDown={(e) => { if (!e.nativeEvent.isComposing && e.key === 'Escape' && newPlanText) { e.preventDefault(); e.stopPropagation(); skipPlanBlur.current = true; setNewPlanText(''); e.currentTarget.blur() } }}
                  onBlur={() => { if (skipPlanBlur.current) { skipPlanBlur.current = false; return } if (typeof document !== 'undefined' && !document.hasFocus()) return; void handleAddPlan(activeDetail) }}
                  placeholder="添加计划" />
              </form>
            )}
          </div>
        ) : detailTab === 'tasks' ? (
          activeDetail.archived ? (
            activeDetail.taskFiles.length === 0 ? <div className="lw-empty">暂无任务记录</div> : (
              <div className="lw-list">
                {activeDetail.taskFiles.map((tf) => (
                  <div key={tf.relPath} className="lw-project-row" style={{ padding: '11px 12px' }} onClick={() => onOpenFile(tf.relPath)}>
                    <div className="lw-row" style={{ gap: 9 }}><span className={`lw-status-dot ${tf.status ?? 'todo'}`} /><span className="lw-mono" style={{ fontSize: 13.5 }}>{tf.date}</span></div>
                    <div className="lw-row" style={{ gap: 12 }}><span className="lw-muted">{tf.doneCount}/{tf.totalCount}</span>{tf.totalMinutes > 0 && <span className="lw-muted">{tf.totalMinutes} min</span>}</div>
                  </div>
                ))}
              </div>
            )
          ) : (() => {
            const fileByDate = new Map(activeDetail.taskFiles.map((tf) => [tf.date, tf]))
            const navAsc = [...new Set([snapshot.date, selectedTaskDate, ...activeDetail.taskFiles.map((tf) => tf.date)])].sort((a, b) => a.localeCompare(b))
            const ci = navAsc.indexOf(selectedTaskDate), prevD = ci > 0 ? navAsc[ci - 1]! : null, nextD = ci >= 0 && ci < navAsc.length - 1 ? navAsc[ci + 1]! : null
            const monthMap = new Map<string, string[]>()
            for (const d of [...navAsc].reverse()) { const ym = d.slice(0, 7); (monthMap.get(ym) ?? monthMap.set(ym, []).get(ym)!).push(d) }
            const isTodaySel = selectedTaskDate === snapshot.date
            const activeGroup = isTodaySel
              ? (snapshot.today.groups.find((g) => g.projectName === activeDetail.name) ?? emptyTaskGroup(activeDetail, selectedTaskDate))
              : (historicalTask?.projectName === activeDetail.name && historicalTask.date === selectedTaskDate && historicalTask.group ? historicalTask.group : emptyTaskGroup(activeDetail, selectedTaskDate))
            const curTf = fileByDate.get(selectedTaskDate)

            const dateSwitcherEl = (
              <div className="lw-row" style={{ gap: 2, marginLeft: -6 }} data-task-date-menu>
                <button type="button" className="lw-icon-btn" style={{ height: 26, minWidth: 26 }} disabled={!prevD} title={prevD ? `上一条记录 (${prevD})` : '没有更早的记录'} onClick={() => { if (prevD) { setTaskDateMenuOpen(false); setSelectedTaskDate(prevD) } }}><IconChevronLeft size={14} /></button>
                <div className="lw-menu-wrap">
                  <button type="button" className={`lw-status-trigger ${taskDateMenuOpen ? 'open' : ''}`} style={{ color: 'var(--lw-text)', fontWeight: 600 }} onClick={() => setTaskDateMenuOpen((v) => !v)}>
                    {curTf && <span className={`lw-status-dot ${curTf.status ?? 'todo'}`} style={{ width: 6, height: 6 }} />}
                    <span className="lw-mono">{formatPillDate(selectedTaskDate)}</span><IconChevronDown size={12} />
                  </button>
                  {taskDateMenuOpen && (
                    <div className="lw-menu lw-date-menu" role="menu">
                      <div className="lw-date-menu-scroll">
                        {[...monthMap.entries()].map(([ym, dates]) => (
                          <React.Fragment key={ym}>
                            <div className="lw-date-month">{formatMonthLabel(ym)}</div>
                            {dates.map((d) => {
                              const tf = fileByDate.get(d), active = d === selectedTaskDate
                              return (
                                <button key={d} type="button" role="menuitem" className={`lw-menu-item ${active ? 'active' : ''}`} onClick={() => { setSelectedTaskDate(d); setTaskDateMenuOpen(false) }}>
                                  <span className={`lw-status-dot ${tf ? (tf.status ?? 'todo') : 'pause'}`} style={{ width: 6, height: 6, opacity: tf ? 1 : 0.35 }} />
                                  <span className="lw-mono" style={{ flex: 1 }}>{formatPillDate(d)}</span>
                                  <span style={{ width: 12, display: 'inline-flex', justifyContent: 'center' }}>{active && <IconCheck size={12} />}</span>
                                </button>
                              )
                            })}
                          </React.Fragment>
                        ))}
                      </div>
                      <div className="lw-date-menu-foot">
                        <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" style={{ height: 24, padding: '0 6px', fontSize: 12, width: '100%' }} onClick={() => openDatePicker(taskDateInputRef)}><IconCalendar size={12} />选择其他日期</button>
                      </div>
                    </div>
                  )}
                </div>
                <button type="button" className="lw-icon-btn" style={{ height: 26, minWidth: 26 }} disabled={!nextD} title={nextD ? `下一条记录 (${nextD})` : '已是最新记录'} onClick={() => { if (nextD) { setTaskDateMenuOpen(false); setSelectedTaskDate(nextD) } }}><IconChevronRight size={14} /></button>
                <input ref={taskDateInputRef} type="date" className="lw-sr-date" value={selectedTaskDate} onChange={(e) => { if (e.target.value) { setSelectedTaskDate(e.target.value); setTaskDateMenuOpen(false) } }} />
              </div>
            )

            if (!isTodaySel && historicalLoading) return <div className="lw-stack" style={{ gap: 10 }}><div className="lw-section-head">{dateSwitcherEl}</div><div className="lw-muted">读取中…</div></div>
            return <ProjectTaskPanel key={activeDetail.name} group={activeGroup} headerLeft={dateSwitcherEl} isToday={isTodaySel} {...taskHandlers} onOpenFile={onOpenFile} />
          })()
        ) : detailTab === 'resources' || detailTab === 'outputs' ? (
          inlineDocLoading ? <div className="lw-muted">读取中…</div>
            : inlineDoc?.content.trim() ? <MarkdownView content={inlineDoc.content} baseRelPath={inlineDoc.path} onOpenFile={(rel) => onOpenFile(rel)} />
            : <div className="lw-empty">暂无记录，点右上角「编辑原文」添加。</div>
        ) : <ProjectReviewPanel key={activeDetail.name} project={activeDetail} currentWeek={snapshot.week} onOpenFile={onOpenFile} onRunAction={onRunAction} />}
      </div>
    )
  }

  return (
    <div ref={listRef} className="lw-canvas">
      <form className="lw-capture" onSubmit={(e) => void handleQuickIdea(e)}>
        <input className="lw-inline-input" style={{ padding: '2px 0' }} value={quickIdeaText} onChange={(e) => setQuickIdeaText(e.target.value)} placeholder="记一个新想法…" />
        {quickIdeaText.trim()
          ? <button type="submit" className="lw-btn lw-btn-sm lw-btn-primary">记下</button>
          : snapshot.ideas.length > 0 && subTab !== 'ideas' ? <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" onClick={() => setSubTab('ideas')}>待立项 {snapshot.ideas.length}</button> : null}
      </form>

      <div className="lw-tabs-bar">
        <div className="lw-subtabs">
          {([['doing', '进行中'], ['todo', '未开始'], ['pause', '暂停'], ['ideas', '想法'], ['archived', '归档']] as Array<[LifeCycleTab, string]>).map(([k, label]) => (
            <button key={k} type="button" className={`lw-subtab ${subTab === k ? 'active' : ''}`} onClick={() => { setSubTab(k); setAreaFilter('ALL') }}>{label}</button>
          ))}
        </div>
        <div className="lw-tabs-bar-right">
          <button type="button" className="lw-btn lw-btn-sm lw-btn-primary" onClick={() => { setProjForm({ name: '', area: snapshot.areas[0] ?? '个人', deadline: '', goal: '' }); setShowNewProject(true) }}>
            <IconPlus size={13} />新建项目
          </button>
        </div>
      </div>

      {subTab !== 'ideas' && tabAreas.length >= 2 && (
        <div className="lw-row" style={{ gap: 6, marginTop: -8 }}>
          {['ALL', ...tabAreas].map((a) => (
            <button key={a} type="button" className={`lw-mode-tab ${areaFilter === a ? 'active' : ''}`} onClick={() => setAreaFilter(a)}>{a === 'ALL' ? '全部' : a}</button>
          ))}
        </div>
      )}

      {subTab === 'ideas' ? (
        snapshot.ideas.length === 0 ? <div className="lw-empty">暂无待立项的想法</div> : (
          <div className="lw-list">
            {snapshot.ideas.map((idea) => (
              <div key={idea.relPath} className="lw-project-row" onClick={() => { rememberList(); setSelectedIdeaName(idea.name) }}>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="lw-row" style={{ gap: 9 }}>
                    <span style={{ width: 15, height: 15, borderRadius: '50%', border: '1.5px dashed var(--lw-muted)', flexShrink: 0 }} />
                    <span style={{ fontWeight: 600, fontSize: 14.5 }}>{idea.name}</span>
                  </div>
                  {idea.idea && <div className="lw-meta lw-ellipsis" style={{ marginTop: 3, paddingLeft: 24 }}>{idea.idea}</div>}
                </div>
                <div className="lw-row lw-hover-actions" onClick={(e) => e.stopPropagation()}>
                  <button type="button" className="lw-btn lw-btn-sm lw-btn-primary" onClick={() => openPromote(idea)}>立项</button>
                  <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" onClick={() => openCancel(idea)}>放弃</button>
                </div>
              </div>
            ))}
          </div>
        )
      ) : visibleProjects.length === 0 ? <div className="lw-empty">当前分组下没有项目</div> : (
        <div className="lw-list">
          {visibleProjects.map((p) => {
            const done = p.plan.filter((i) => i.checked).length, total = p.plan.length
            const overdue = !p.archived && p.status !== 'done' && Boolean(p.deadline) && p.deadline < snapshot.date
            return (
              <div key={p.homepageRelPath} className="lw-project-row" onClick={() => { rememberList(); openProjectDetail(p) }}>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="lw-row" style={{ gap: 9 }}><IconProjectPie ratio={total > 0 ? done / total : 0} size={16} /><span style={{ fontWeight: 600, fontSize: 14.5 }}>{p.name}</span></div>
                  {(p.nextStep || p.goal) && (
                    <div className="lw-meta lw-ellipsis" style={{ marginTop: 3, paddingLeft: 25 }}><InlineText text={p.nextStep ? stripNum(p.nextStep) : p.goal} baseRelPath={p.homepageRelPath} /></div>
                  )}
                </div>
                {((areaFilter === 'ALL' && p.area) || p.deadline) && (
                  <div className="lw-row" style={{ gap: 12, flexShrink: 0 }}>
                    {areaFilter === 'ALL' && p.area && <span className="lw-muted">{p.area}</span>}
                    {p.deadline && <span className="lw-muted" style={overdue ? { color: 'var(--lw-danger)', fontWeight: 500 } : undefined}>{formatShortDate(p.deadline)}</span>}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
      {modals}
    </div>
  )
}
