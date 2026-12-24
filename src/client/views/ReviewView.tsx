import { diaryTimeline } from '../../shared/diaryTimeline.ts'
import React, { useEffect, useMemo, useState } from 'react'
import { formatReadableDate, isoWeekDateRange, shiftIsoWeek } from '../../shared/dateUtils.ts'
import type { BoardSnapshot, DiaryEntrySummary, ReviewStatus, WeekProjectMetrics } from '../../shared/types.ts'
import type { RunActionFn } from '../App.tsx'
import { api } from '../api.ts'
import { IconCheck, IconChevronDown, IconChevronLeft, IconChevronRight, IconFile, IconPlus, IconProjectPie } from '../components/Icons.tsx'
import { ReviewModeTabs, ReviewSectionBody, type ReviewSectionTab } from '../components/ProjectReviewPanel.tsx'
import { parseReviewWeekLine, type ReviewWeekItem } from '../reviewMarkdown.ts'
import { ReviewStatusMenu, useDismiss, useReviewEditor } from '../ui.tsx'

interface ReviewViewProps {
  snapshot: BoardSnapshot; selectedWeek: string; onWeekChange: (nextWeek: string) => void
  onOpenFile: (relPath: string, opts?: { edit?: boolean }) => void; onRunAction: RunActionFn
}

function cleanDiarySnippet(entry: DiaryEntrySummary): string {
  const body = diaryTimeline(entry, true).map((seg) => seg.body).join('\n')
  const text = body.split('\n')
    .map((l) => l.trim().replace(/^>\s*\[![a-zA-Z0-9_-]+\][+-]?\s*/, '').replace(/^>\s?/, '').replace(/<\/?font\b[^>]*>/gi, '').replace(/^!\[[^\]]*\]\([^)]+\)$/, ''))
    .filter((l) => l && !/^#{1,4}\s+/.test(l) && !/^---+$/.test(l))
    .join(' ').replace(/[*`#_]/g, '').replace(/\s+/g, ' ').trim()
  return text || entry.preview || '（点击查看原文）'
}

function WeekReviewCard({ metric, onOpenFile, onRunAction }: { metric: WeekProjectMetrics; onOpenFile: (p: string, o?: { edit?: boolean }) => void; onRunAction: RunActionFn }) {
  const rev = metric.review!, relPath = rev.relPath
  const [mode, setMode] = useState<ReviewSectionTab>('progress')
  const [statusMenuOpen, setStatusMenuOpen] = useState(false)
  const summaryKey = `${rev.status ?? ''}|${rev.summaryLines.join('\n')}|${rev.nextWeekItems.join('\n')}`

  const { rawContent, draft, loading, commitDraft, flushSave } = useReviewEditor(
    relPath, summaryKey,
    () => ({
      status: rev.status === 'final' ? 'final' : 'draft',
      thisWeekItems: rev.summaryLines.map(parseReviewWeekLine).filter((x): x is ReviewWeekItem => x !== null),
      totalHoursLine: rev.totalHoursText, reflections: [], nextWeekItems: rev.nextWeekItems,
    }),
    onRunAction,
  )

  useEffect(() => { setMode('progress'); setStatusMenuOpen(false) }, [relPath])
  useDismiss(statusMenuOpen, [{ open: statusMenuOpen, selector: `[data-rv-card-status="${relPath}"]`, close: () => setStatusMenuOpen(false) }])

  const curStatus: ReviewStatus = draft?.status ?? (rev.status === 'final' ? 'final' : 'draft')
  const hours = metric.totalMinutes > 0 ? `${(metric.totalMinutes / 60).toFixed(1)} 小时` : null
  const ratio = useMemo(() => {
    const items = (draft?.thisWeekItems ?? []).filter((it) => it.done !== null)
    return items.length ? items.filter((it) => it.done).length / items.length : metric.totalTasks > 0 ? metric.doneTasks / metric.totalTasks : 0
  }, [draft?.thisWeekItems, metric.doneTasks, metric.totalTasks])

  return (
    <section className="lw-stack" style={{ gap: 6 }}>
      <div className="lw-section-head">
        <div className="lw-row" style={{ gap: 9, minWidth: 0 }}>
          <IconProjectPie ratio={ratio} size={16} />
          <h2 className="lw-section-title">{metric.projectName}</h2>
          {hours && <span className="lw-muted">{hours}</span>}
        </div>
        <div className="lw-row" style={{ gap: 2, flexShrink: 0 }}>
          <ReviewModeTabs mode={mode} onChange={setMode} />
          <div data-rv-card-status={relPath}>
            <ReviewStatusMenu status={curStatus} open={statusMenuOpen} setOpen={setStatusMenuOpen} dataAttr="data-rv-inner"
              onSelect={(val) => {
                if (draft && rawContent !== null) commitDraft({ ...draft, status: val }, true)
                else void onRunAction(() => api.updateReview(relPath, { status: val }))
              }} />
          </div>
          <button type="button" className="lw-icon-btn" style={{ height: 26, minWidth: 26 }} title="编辑复盘原文" onClick={() => onOpenFile(relPath, { edit: true })}><IconFile size={14} /></button>
        </div>
      </div>
      {loading && !draft ? <div className="lw-muted" style={{ padding: '4px 0' }}>读取中…</div>
        : draft ? <ReviewSectionBody mode={mode} draft={draft} relPath={relPath} onOpenFile={onOpenFile} onCommitDraft={commitDraft} onFlushSave={() => void flushSave()} /> : null}
    </section>
  )
}

export function ReviewView({ snapshot, selectedWeek, onWeekChange, onOpenFile, onRunAction }: ReviewViewProps) {
  const { reviewCenter } = snapshot
  const [weekMenuOpen, setWeekMenuOpen] = useState(false)
  const [generateMenuOpen, setGenerateMenuOpen] = useState(false)
  const isSwitchingWeek = reviewCenter.week !== selectedWeek

  useEffect(() => { setGenerateMenuOpen(false) }, [selectedWeek])
  useDismiss(weekMenuOpen || generateMenuOpen, [
    { open: weekMenuOpen, selector: '[data-rv-week-menu]', close: () => setWeekMenuOpen(false) },
    { open: generateMenuOpen, selector: '[data-rv-gen-menu]', close: () => setGenerateMenuOpen(false) },
  ])

  const draftWeeks = useMemo(() => new Set(reviewCenter.draftReviews.map((r) => r.week)), [reviewCenter.draftReviews])
  const weeksByYear = useMemo(() => {
    const m = new Map<string, string[]>()
    for (const w of [...new Set([snapshot.week, selectedWeek, ...reviewCenter.availableWeeks])].filter(Boolean).sort((a, b) => b.localeCompare(a))) {
      const y = w.slice(0, 4); (m.get(y) ?? m.set(y, []).get(y)!).push(w)
    }
    return [...m.entries()]
  }, [snapshot.week, selectedWeek, reviewCenter.availableWeeks])

  const reviewedMetrics = useMemo(() => reviewCenter.projectMetrics.filter((m) => m.review), [reviewCenter.projectMetrics])
  const missingMetrics = useMemo(() => reviewCenter.projectMetrics.filter((m) => !m.review || m.review.isPlaceholder), [reviewCenter.projectMetrics])
  const range = isSwitchingWeek ? isoWeekDateRange(selectedWeek) : reviewCenter.weekRange
  const displayRange = `${range.start.slice(5)} ~ ${range.end.slice(5)}`

  return (
    <div className="lw-canvas-wide">
      <div className="lw-page-head">
        <div className="lw-row" style={{ gap: 4 }} data-rv-week-menu>
          <button type="button" className="lw-icon-btn" style={{ marginLeft: -6 }} title="上一周" onClick={() => onWeekChange(shiftIsoWeek(selectedWeek, -1))}><IconChevronLeft /></button>
          <div className="lw-menu-wrap">
            <button type="button" className={`lw-status-trigger ${weekMenuOpen ? 'open' : ''}`} style={{ height: 34, padding: '0 8px' }} onClick={() => setWeekMenuOpen((v) => !v)}>
              <span className="lw-h1 lw-mono" style={{ fontSize: 22 }}>{selectedWeek}</span><IconChevronDown size={14} />
            </button>
            {weekMenuOpen && (
              <div className="lw-menu lw-date-menu" role="menu">
                <div className="lw-date-menu-scroll">
                  {weeksByYear.map(([year, weeks]) => (
                    <React.Fragment key={year}>
                      <div className="lw-date-month">{year}年</div>
                      {weeks.map((w) => {
                        const active = w === selectedWeek, hasDraft = draftWeeks.has(w)
                        return (
                          <button key={w} type="button" role="menuitem" className={`lw-menu-item ${active ? 'active' : ''}`} onClick={() => { onWeekChange(w); setWeekMenuOpen(false) }}>
                            <span className={`lw-status-dot ${hasDraft ? 'todo' : 'done'}`} style={{ opacity: hasDraft ? 1 : 0.25 }} />
                            <span className="lw-mono" style={{ flex: 1 }}>{w}</span>
                            <span style={{ width: 12, display: 'inline-flex', justifyContent: 'center' }}>{active && <IconCheck size={12} />}</span>
                          </button>
                        )
                      })}
                    </React.Fragment>
                  ))}
                </div>
              </div>
            )}
          </div>
          <button type="button" className="lw-icon-btn" title="下一周" onClick={() => onWeekChange(shiftIsoWeek(selectedWeek, 1))}><IconChevronRight /></button>
          <span className="lw-muted lw-mono" style={{ marginLeft: 8 }}>{displayRange}</span>
        </div>
      </div>

      <div className="lw-review-grid" style={{ opacity: isSwitchingWeek ? 0.45 : 1, pointerEvents: isSwitchingWeek ? 'none' : undefined, transition: 'opacity 0.12s' }}>
        <div className="lw-stack" style={{ gap: 28 }}>
          {reviewedMetrics.length === 0
            ? <div className="lw-empty">{reviewCenter.projectMetrics.length === 0 ? '暂无活跃项目' : '这一周暂无复盘。'}</div>
            : reviewedMetrics.map((m) => <WeekReviewCard key={`${m.projectName}:${m.review!.relPath}`} metric={m} onOpenFile={onOpenFile} onRunAction={onRunAction} />)}
          {missingMetrics.length > 0 && (
            <div style={{ paddingTop: 2 }}>
              <div className="lw-menu-wrap" data-rv-gen-menu>
                <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" style={{ color: 'var(--lw-text-3)', paddingLeft: 2 }} onClick={() => setGenerateMenuOpen((v) => !v)}>
                  <IconPlus size={13} /><span>生成项目复盘</span><IconChevronDown size={12} />
                </button>
                {generateMenuOpen && (
                  <div className="lw-menu" role="menu" style={{ left: 0, right: 'auto', minWidth: 200, maxHeight: 260, overflowY: 'auto' }}>
                    {missingMetrics.map((m) => (
                      <button key={m.projectName} type="button" role="menuitem" className="lw-menu-item" onClick={() => {
                        setGenerateMenuOpen(false)
                        void onRunAction(() => api.generateWeeklyReview(m.projectName, selectedWeek), { toast: `已生成 ${m.projectName} ${selectedWeek} 复盘` })
                      }}>
                        <span className="lw-status-dot doing" /><span className="lw-ellipsis" style={{ flex: 1 }}>{m.projectName}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        <aside className="lw-stack" style={{ gap: 14 }}>
          <div className="lw-section-head"><h2 className="lw-section-title">本周日记</h2></div>
          {reviewCenter.weekDiaries.length === 0 ? <div className="lw-muted">本周暂无日记</div> : (
            <div className="lw-stack" style={{ gap: 4 }}>
              {[...reviewCenter.weekDiaries].reverse().map((d) => (
                <div key={d.relPath} className="lw-project-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 4, padding: '10px 10px', margin: '0 -10px' }} onClick={() => onOpenFile(d.relPath)}>
                  <div style={{ fontSize: 13, fontWeight: 600 }}>{formatReadableDate(d.date)}</div>
                  <div style={{ fontSize: 13.5, color: 'var(--lw-text-2)', lineHeight: 1.65, display: '-webkit-box', WebkitLineClamp: 4, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{cleanDiarySnippet(d)}</div>
                </div>
              ))}
            </div>
          )}
        </aside>
      </div>
    </div>
  )
}
