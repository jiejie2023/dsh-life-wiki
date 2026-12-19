import React, { useEffect, useRef, useState } from 'react'
import type { ProjectCard } from '../../shared/types.ts'
import type { RunActionFn } from '../App.tsx'
import { api } from '../api.ts'
import type { ReviewDraft } from '../reviewMarkdown.ts'
import { ReviewStatusMenu, useDismiss, useReviewEditor } from '../ui.tsx'
import { IconCheck, IconChevronDown, IconChevronLeft, IconChevronRight, IconFile, IconPlus, IconX } from './Icons.tsx'
import { InlineText } from './MarkdownView.tsx'

export type ReviewSectionTab = 'progress' | 'reflection' | 'nextWeek'
export const REVIEW_TABS: ReadonlyArray<readonly [ReviewSectionTab, string]> = [['progress', '进展'], ['reflection', '反思'], ['nextWeek', '下周']]

export function ReviewModeTabs({ mode, onChange }: { mode: ReviewSectionTab; onChange: (next: ReviewSectionTab) => void }) {
  return (
    <div className="lw-mode-tabs" role="tablist">
      {REVIEW_TABS.map(([key, label]) => (
        <button key={key} type="button" role="tab" aria-selected={mode === key} className={`lw-mode-tab ${mode === key ? 'active' : ''}`} onClick={() => onChange(key)}>{label}</button>
      ))}
    </div>
  )
}

export function EditableReviewLine({ value, disabled, baseRelPath, className, onOpenFile, onChange, onCommit }: {
  value: string; disabled?: boolean; baseRelPath?: string; className?: string
  onOpenFile?: (relPath: string) => void; onChange: (next: string) => void; onCommit: () => void
}) {
  const [editing, setEditing] = useState(false)
  const ref = useRef<HTMLTextAreaElement | null>(null)
  useEffect(() => { if (editing && ref.current) { ref.current.style.height = 'auto'; ref.current.style.height = `${ref.current.scrollHeight}px` } }, [editing, value])
  if (!editing || disabled) {
    return (
      <div className={`${className ?? 'lw-review-text'} ${disabled ? 'readonly' : ''}`} onClick={() => { if (!disabled) setEditing(true) }}>
        <InlineText text={value} baseRelPath={baseRelPath} onOpenFile={onOpenFile} />
      </div>
    )
  }
  return (
    <textarea ref={ref} className="lw-review-edit-box" rows={1} autoFocus value={value} onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => { if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Escape') { e.preventDefault(); e.currentTarget.blur() } }}
      onBlur={() => { setEditing(false); onCommit() }} />
  )
}

export function ReviewSectionBody({ mode, draft, relPath, readOnly = false, onOpenFile, onCommitDraft, onFlushSave }: {
  mode: ReviewSectionTab; draft: ReviewDraft; relPath: string; readOnly?: boolean
  onOpenFile: (relPath: string, opts?: { edit?: boolean }) => void
  onCommitDraft: (next: ReviewDraft, immediate?: boolean) => void; onFlushSave: () => void
}) {
  const [inputVal, setInputVal] = useState('')
  const skipBlur = useRef(false)
  useEffect(() => { setInputVal('') }, [mode, relPath])

  const commitAdd = () => {
    const text = inputVal.trim()
    if (!text) return
    setInputVal('')
    if (mode === 'progress') {
      const cleaned = draft.thisWeekItems.filter((it) => !(it.done === null && /^[（(].*暂无.*[）)]$/.test(it.text.trim())))
      onCommitDraft({ ...draft, thisWeekItems: [...cleaned, { done: true, text }] }, true)
    } else if (mode === 'reflection') onCommitDraft({ ...draft, reflections: [...draft.reflections, text] }, true)
    else onCommitDraft({ ...draft, nextWeekItems: [...draft.nextWeekItems, text] }, true)
  }

  const rows = mode === 'progress'
    ? draft.thisWeekItems.map((it, i) => ({ key: `tw-${i}`, text: it.text, done: it.done }))
    : mode === 'reflection'
      ? draft.reflections.map((text, i) => ({ key: `rf-${i}`, text, done: null as boolean | null }))
      : draft.nextWeekItems.map((text, i) => ({ key: `nw-${i}`, text, done: null as boolean | null }))

  const updateRow = (idx: number, val: string) => {
    if (mode === 'progress') onCommitDraft({ ...draft, thisWeekItems: draft.thisWeekItems.map((it, i) => (i === idx ? { ...it, text: val } : it)) })
    else if (mode === 'reflection') onCommitDraft({ ...draft, reflections: draft.reflections.map((s, i) => (i === idx ? val : s)) })
    else onCommitDraft({ ...draft, nextWeekItems: draft.nextWeekItems.map((s, i) => (i === idx ? val : s)) })
  }

  const removeRow = (idx: number) => {
    if (mode === 'progress') onCommitDraft({ ...draft, thisWeekItems: draft.thisWeekItems.filter((_, i) => i !== idx) }, true)
    else if (mode === 'reflection') onCommitDraft({ ...draft, reflections: draft.reflections.filter((_, i) => i !== idx) }, true)
    else onCommitDraft({ ...draft, nextWeekItems: draft.nextWeekItems.filter((_, i) => i !== idx) }, true)
  }

  const placeholder = mode === 'progress' ? '添加本周进展' : mode === 'reflection' ? '添加问题或反思' : '添加下周重点'

  return (
    <div className="lw-list">
      {rows.map((row, idx) => {
        const isSubhead = row.done === null && mode !== 'nextWeek' && /^\*\*[^*]+\*\*$/.test(row.text.trim())
        const isPlaceholder = mode === 'progress' && row.done === null && /^[（(].*暂无.*[）)]$/.test(row.text.trim())
        return (
          <div key={row.key} className="lw-item-row" style={{ alignItems: 'flex-start', paddingTop: 5, paddingBottom: 5 }}>
            {mode === 'progress' && row.done !== null ? (
              <button type="button" className={`lw-check ${row.done ? 'checked' : ''}`} style={{ marginTop: 4 }} disabled={readOnly}
                title={row.done ? '已完成（点击切为未完成）' : '未完成（点击切为已完成）'}
                onClick={() => onCommitDraft({ ...draft, thisWeekItems: draft.thisWeekItems.map((it, i) => (i === idx ? { ...it, done: !it.done } : it)) }, true)}>
                {row.done && <IconCheck />}
              </button>
            ) : mode === 'nextWeek' ? (
              <span className="lw-bullet-slot lw-mono" style={{ fontSize: 12, color: 'var(--lw-muted)', marginTop: 3 }}>{idx + 1}.</span>
            ) : !isSubhead && !isPlaceholder ? (
              <span className="lw-bullet-slot" style={{ marginTop: 3 }}><span className={`lw-bullet-dot ${mode === 'reflection' ? 'reflection' : ''}`} /></span>
            ) : null}

            <EditableReviewLine value={row.text} disabled={readOnly} baseRelPath={relPath}
              className={isSubhead ? 'lw-review-text lw-review-subhead' : isPlaceholder ? 'lw-review-text lw-muted' : 'lw-review-text'}
              onOpenFile={(p) => onOpenFile(p)} onChange={(val) => updateRow(idx, val)} onCommit={onFlushSave} />

            {!readOnly && (
              <div className="lw-hover-actions" style={{ marginTop: 1 }}>
                <button type="button" className="lw-icon-btn" style={{ height: 22, minWidth: 22, padding: 0 }} title="移除" onClick={() => removeRow(idx)}><IconX size={12} /></button>
              </div>
            )}
          </div>
        )
      })}
      {!readOnly && (
        <form className="lw-item-row" style={{ alignItems: 'center', paddingTop: 6, paddingBottom: 6 }} onSubmit={(e) => { e.preventDefault(); commitAdd() }}>
          <span className="lw-bullet-slot"><IconPlus size={14} /></span>
          <input className="lw-inline-input" style={{ flex: 1, padding: 0, fontSize: 13.5 }} value={inputVal} onChange={(e) => setInputVal(e.target.value)}
            onKeyDown={(e) => { if (!e.nativeEvent.isComposing && e.key === 'Escape' && inputVal) { e.preventDefault(); e.stopPropagation(); skipBlur.current = true; setInputVal(''); e.currentTarget.blur() } }}
            onBlur={() => { if (skipBlur.current) { skipBlur.current = false; return } if (typeof document !== 'undefined' && !document.hasFocus()) return; commitAdd() }}
            placeholder={placeholder} />
        </form>
      )}
    </div>
  )
}

export function ProjectReviewPanel({ project, currentWeek, onOpenFile, onRunAction }: {
  project: ProjectCard; currentWeek: string
  onOpenFile: (relPath: string, opts?: { edit?: boolean }) => void; onRunAction: RunActionFn
}) {
  const weeksAsc = [...project.reviewFiles].map((r) => r.week).sort((a, b) => a.localeCompare(b))
  const latestWeek = weeksAsc.at(-1) ?? ''
  const [selectedWeek, setSelectedWeek] = useState(latestWeek)
  const [mode, setMode] = useState<ReviewSectionTab>('progress')
  const [menuOpen, setMenuOpen] = useState(false)
  const [statusMenuOpen, setStatusMenuOpen] = useState(false)

  useEffect(() => {
    if (!project.reviewFiles.length) setSelectedWeek('')
    else if (!project.reviewFiles.some((r) => r.week === selectedWeek)) setSelectedWeek(latestWeek)
  }, [project.name, project.reviewFiles.length, latestWeek, selectedWeek])

  const selected = project.reviewFiles.find((r) => r.week === selectedWeek) ?? project.reviewFiles[0] ?? null
  const { rawContent, draft, loading, saving, commitDraft, flushSave } = useReviewEditor(selected?.relPath ?? null, selected?.isPlaceholder ? 'empty' : 'filled', null, onRunAction)

  useEffect(() => { setMode('progress') }, [selected?.relPath])
  useDismiss(menuOpen || statusMenuOpen, [
    { open: menuOpen, selector: '[data-review-week-menu]', close: () => setMenuOpen(false) },
    { open: statusMenuOpen, selector: '[data-review-status-menu]', close: () => setStatusMenuOpen(false) },
  ])

  const handleSwitchWeek = async (next: string) => { await flushSave(); setSelectedWeek(next); setMenuOpen(false) }
  const handleGenerate = async () => {
    await flushSave()
    await onRunAction(() => api.generateWeeklyReview(project.name, currentWeek), { toast: `已生成 ${currentWeek} 周复盘` })
    setSelectedWeek(currentWeek)
  }

  if (!project.reviewFiles.length || !selected) {
    return (
      <div className="lw-empty">
        暂无周复盘
        {!project.archived && <div style={{ marginTop: 12 }}><button type="button" className="lw-btn lw-btn-sm lw-btn-primary" onClick={() => void handleGenerate()}>生成本周复盘 ({currentWeek})</button></div>}
      </div>
    )
  }

  const curIdx = weeksAsc.indexOf(selected.week)
  const prevWeek = curIdx > 0 ? weeksAsc[curIdx - 1]! : null
  const nextWeek = curIdx >= 0 && curIdx < weeksAsc.length - 1 ? weeksAsc[curIdx + 1]! : null
  const hasCurrent = project.reviewFiles.some((r) => r.week === currentWeek && !r.isPlaceholder)

  return (
    <div className="lw-stack" style={{ gap: 6 }}>
      <div className="lw-section-head">
        <div className="lw-row" style={{ gap: 2 }} data-review-week-menu>
          <button type="button" className="lw-icon-btn" style={{ height: 26, minWidth: 26 }} disabled={!prevWeek} title={prevWeek ? `上一周 (${prevWeek})` : '没有更早的复盘'} onClick={() => prevWeek && void handleSwitchWeek(prevWeek)}><IconChevronLeft size={14} /></button>
          <div className="lw-menu-wrap">
            <button type="button" className={`lw-status-trigger ${menuOpen ? 'open' : ''}`} style={{ color: 'var(--lw-text)', fontWeight: 600 }} onClick={() => setMenuOpen((v) => !v)}>
              <span className={`lw-status-dot ${(draft?.status ?? selected.status) === 'final' ? 'done' : 'todo'}`} style={{ width: 6, height: 6 }} />
              <span className="lw-mono">{selected.week}</span><IconChevronDown size={12} />
            </button>
            {menuOpen && (
              <div className="lw-menu lw-date-menu" role="menu">
                <div className="lw-date-menu-scroll">
                  {[...project.reviewFiles].sort((a, b) => b.week.localeCompare(a.week)).map((rf) => {
                    const active = rf.week === selected.week
                    return (
                      <button key={rf.relPath} type="button" role="menuitem" className={`lw-menu-item ${active ? 'active' : ''}`} onClick={() => void handleSwitchWeek(rf.week)}>
                        <span className={`lw-status-dot ${rf.status === 'final' ? 'done' : 'todo'}`} style={{ width: 6, height: 6 }} />
                        <span className="lw-mono" style={{ flex: 1 }}>{rf.week}</span>
                        <span style={{ width: 12, display: 'inline-flex', justifyContent: 'center' }}>{active && <IconCheck size={12} />}</span>
                      </button>
                    )
                  })}
                </div>
                {!project.archived && !hasCurrent && (
                  <div className="lw-date-menu-foot">
                    <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" style={{ height: 24, padding: '0 6px', fontSize: 12, width: '100%' }} onClick={() => void handleGenerate()}>+ 生成本周复盘 ({currentWeek})</button>
                  </div>
                )}
              </div>
            )}
          </div>
          <button type="button" className="lw-icon-btn" style={{ height: 26, minWidth: 26 }} disabled={!nextWeek} title={nextWeek ? `下一周 (${nextWeek})` : '已是最新复盘'} onClick={() => nextWeek && void handleSwitchWeek(nextWeek)}><IconChevronRight size={14} /></button>
        </div>

        <div className="lw-row" style={{ gap: 2 }}>
          <ReviewModeTabs mode={mode} onChange={setMode} />
          {saving && <span className="lw-muted" style={{ marginRight: 4 }}>保存中…</span>}
          {draft && <ReviewStatusMenu status={draft.status} open={statusMenuOpen} setOpen={setStatusMenuOpen} readOnly={project.archived} dataAttr="data-review-status-menu" onSelect={(val) => commitDraft({ ...draft, status: val }, true)} />}
          <button type="button" className="lw-icon-btn" style={{ height: 26, minWidth: 26 }} title="打开复盘原文" onClick={() => onOpenFile(selected.relPath)}><IconFile size={14} /></button>
        </div>
      </div>

      {loading || !draft || rawContent === null
        ? <div className="lw-muted" style={{ padding: '12px 0' }}>读取中…</div>
        : <ReviewSectionBody mode={mode} draft={draft} relPath={selected.relPath} readOnly={project.archived} onOpenFile={onOpenFile} onCommitDraft={commitDraft} onFlushSave={() => void flushSave()} />}
    </div>
  )
}
