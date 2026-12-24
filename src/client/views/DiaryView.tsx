import { diaryTimeline } from '../../shared/diaryTimeline.ts'
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { formatLocalDate, formatMonthLabel, parseStrictYmd, WEEKDAYS } from '../../shared/dateUtils.ts'
import type { BoardSnapshot, DiaryEntrySummary } from '../../shared/types.ts'
import type { RunActionFn } from '../App.tsx'
import { api, rawFileUrl } from '../api.ts'
import { IconCalendar, IconCheck, IconChevronDown, IconChevronLeft, IconChevronRight, IconFile, IconX } from '../components/Icons.tsx'
import { MarkdownView } from '../components/MarkdownView.tsx'
import { Lightbox, openDatePicker, SearchBox, useDismiss } from '../ui.tsx'

export interface DiaryMemory {
  month?: string; day?: string | null; query?: string; limit?: number; listTop?: number
}

interface DiaryViewProps {
  memory: DiaryMemory
  snapshot: BoardSnapshot; defaultDate: string
  onOpenFile: (relPath: string, opts?: { edit?: boolean }) => void; onRunAction: RunActionFn
}

const PAGE_SIZE = 24

function formatComposerDate(iso: string, todayIso: string): string {
  const ms = parseStrictYmd(iso)
  if (ms === null) return iso
  const dt = new Date(ms), y = dt.getUTCFullYear(), m = dt.getUTCMonth() + 1, d = dt.getUTCDate()
  const wd = WEEKDAYS[dt.getUTCDay()] ?? ''
  return iso === todayIso ? `${m}月${d}日 · ${wd}` : `${y}年${m}月${d}日 · 补记`
}

function parseDayMeta(iso: string) {
  const ms = parseStrictYmd(iso)
  if (ms === null) return { day: iso, weekday: '' }
  const dt = new Date(ms)
  return { day: String(dt.getUTCDate()).padStart(2, '0'), weekday: WEEKDAYS[dt.getUTCDay()] ?? '' }
}

const unreferencedImages = (e: DiaryEntrySummary) =>
  e.images.filter((p) => { const b = p.split('/').pop() ?? p; return !e.content.includes(b) && !e.content.includes(encodeURI(b)) })

export function DiaryView({ memory, snapshot, defaultDate, onOpenFile, onRunAction }: DiaryViewProps) {
  const [writeTime, setWriteTime] = useState('')
  const [choosingTime, setChoosingTime] = useState(false)
  const today = formatLocalDate()
  const [customDate, setWriteDate] = useState('')
  const [draft, setDraft] = useState('')
  const [selectedMonth, setSelectedMonth] = useState(memory.month ?? 'ALL')
  const [selectedDayFilter, changeDay] = useState<string | null>(memory.day ?? null)
  const writeDate = customDate || selectedDayFilter || defaultDate
  const [monthMenuOpen, setMonthMenuOpen] = useState(false)
  const [query, setQuery] = useState(memory.query ?? '')
  const [visibleLimit, setVisibleLimit] = useState(memory.limit ?? PAGE_SIZE)
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null)
  const composerRef = useRef<HTMLTextAreaElement | null>(null)
  const writeDateRef = useRef<HTMLInputElement | null>(null)
  const jumpDateRef = useRef<HTMLInputElement | null>(null)
  const submitting = useRef(false)
  const restoreTop = useRef<number | null>(null)
  const setSelectedDayFilter = (day: string | null, back = false) => {
    const main = composerRef.current?.closest('main')
    if (draft.trim() || writeTime) setWriteDate(writeDate)
    else setWriteDate('')
    if (day && !selectedDayFilter) memory.listTop = main?.scrollTop ?? 0
    if (day !== selectedDayFilter) restoreTop.current = back ? memory.listTop ?? 0 : 0
    changeDay(day)
  }
  useLayoutEffect(() => {
    Object.assign(memory, { month: selectedMonth, day: selectedDayFilter, query, limit: visibleLimit })
    const main = composerRef.current?.closest('main')
    if (main && restoreTop.current !== null) main.scrollTop = restoreTop.current
    restoreTop.current = null
  }, [memory, selectedMonth, selectedDayFilter, query, visibleLimit])

  useEffect(() => {
    const el = composerRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.max(54, el.scrollHeight)}px`
  }, [draft])

  useDismiss(
    monthMenuOpen || Boolean(lightboxSrc),
    [{ open: monthMenuOpen, selector: '[data-diary-month-menu]', close: () => setMonthMenuOpen(false) }],
    () => (lightboxSrc ? setLightboxSrc(null) : setMonthMenuOpen(false)),
  )

  const monthsDesc = useMemo(() => [...new Set(snapshot.diaries.map((d) => d.month).filter(Boolean))].sort((a, b) => b.localeCompare(a)), [snapshot.diaries])
  const monthsAsc = useMemo(() => [...monthsDesc].reverse(), [monthsDesc])
  const yearGroups = useMemo(() => {
    const m = new Map<string, string[]>()
    for (const ym of monthsDesc) { const y = ym.slice(0, 4); (m.get(y) ?? m.set(y, []).get(y)!).push(ym) }
    return [...m.entries()]
  }, [monthsDesc])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return snapshot.diaries.filter((d) =>
      (!selectedDayFilter || d.date === selectedDayFilter) &&
      (selectedDayFilter || selectedMonth === 'ALL' || d.month === selectedMonth) &&
      (!q || d.date.includes(q) || d.content.toLowerCase().includes(q)))
  }, [snapshot.diaries, selectedMonth, selectedDayFilter, query])

  const entriesByMonth = useMemo(() => {
    const m = new Map<string, DiaryEntrySummary[]>()
    for (const e of filtered.slice(0, visibleLimit)) { const ym = e.month || e.date.slice(0, 7); (m.get(ym) ?? m.set(ym, []).get(ym)!).push(e) }
    return [...m.entries()]
  }, [filtered, visibleLimit])

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault()
    const trimmed = draft.trim()
    if (!trimmed || submitting.current) return
    if (composerRef.current?.form && !composerRef.current.form.reportValidity()) return
    submitting.current = true
    try {
      if (await onRunAction(() => api.appendDiary(trimmed, writeDate, writeTime || undefined))) {
        setDraft((v) => (v.trim() === trimmed ? '' : v))
        setWriteTime((v) => v === writeTime ? '' : v)
        setChoosingTime(false)
      }
    }
    finally { submitting.current = false }
  }

  const curIdx = selectedMonth !== 'ALL' ? monthsAsc.indexOf(selectedMonth) : -1
  const prevMonth = curIdx > 0 ? monthsAsc[curIdx - 1]! : null
  const nextMonth = curIdx >= 0 && curIdx < monthsAsc.length - 1 ? monthsAsc[curIdx + 1]! : null
  const triggerLabel = selectedDayFilter ? selectedDayFilter + ' · 从早到晚' : (selectedMonth === 'ALL' ? '全部月份' : formatMonthLabel(selectedMonth))

  return (
    <div className="lw-canvas">
      <form className="lw-diary-composer" onSubmit={(e) => void handleSubmit(e)}>
        <textarea ref={composerRef} className="lw-diary-textarea" rows={2} value={draft} onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); void handleSubmit() } }}
          placeholder="写点此刻的想法或生活…" />
        <div className="lw-between">
          <div style={{ position: 'relative', display: 'inline-flex', alignItems: 'center', flexWrap: 'wrap' }}>
            <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost"
              style={{ marginLeft: -6, padding: '0 7px', height: 26, fontSize: 12.5, color: writeDate !== today ? 'var(--lw-accent-text)' : 'var(--lw-muted)' }}
              title="切换记录日期" onClick={() => openDatePicker(writeDateRef)}>
              <IconCalendar size={12.5} /><span>{formatComposerDate(writeDate, today)}</span>
            </button>
            <input ref={writeDateRef} type="date" className="lw-sr-date" value={writeDate} onChange={(e) => { if (e.target.value) setWriteDate(e.target.value) }} />
            {choosingTime || writeTime ? <>
              <input aria-label="补记时间" type="time" value={writeTime} autoFocus
                style={{ color: 'var(--lw-text-2)', fontSize: 12, border: 0, background: 'transparent', width: 100 }}
                onChange={(e) => setWriteTime(e.target.value)} />
              <button type="button" className="lw-icon-btn" title="恢复当前时间" onClick={() => { setWriteTime(''); setChoosingTime(false) }}><IconX size={12} /></button>
            </> : (
              <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" title="默认记录当前时间，点此补记" onClick={() => setChoosingTime(true)}>补记时间</button>
            )}
          </div>
          <button type="submit" className="lw-btn lw-btn-sm lw-btn-primary" disabled={!draft.trim()}>记录</button>
        </div>
      </form>

      <div className="lw-diary-toolbar">
        <div className="lw-row" style={{ gap: 2, marginLeft: -6 }} data-diary-month-menu>
          {selectedMonth !== 'ALL' && !selectedDayFilter && (
            <button type="button" className="lw-icon-btn" style={{ height: 26, minWidth: 26 }} disabled={!prevMonth}
              title={prevMonth ? `上个月 (${prevMonth})` : '没有更早的月份'} onClick={() => { if (prevMonth) { setSelectedMonth(prevMonth); setVisibleLimit(PAGE_SIZE) } }}>
              <IconChevronLeft size={14} />
            </button>
          )}
          <div className="lw-menu-wrap">
            <button type="button" className={`lw-status-trigger ${monthMenuOpen ? 'open' : ''}`} style={{ color: 'var(--lw-text)', fontWeight: 600 }} onClick={() => setMonthMenuOpen((v) => !v)}>
              <span>{triggerLabel}</span><IconChevronDown size={12} />
            </button>
            {monthMenuOpen && (
              <div className="lw-menu lw-date-menu" role="menu">
                <div className="lw-date-menu-scroll">
                  <button type="button" role="menuitem" className={`lw-menu-item ${selectedMonth === 'ALL' && !selectedDayFilter ? 'active' : ''}`}
                    onClick={() => { setSelectedMonth('ALL'); setSelectedDayFilter(null); setVisibleLimit(PAGE_SIZE); setMonthMenuOpen(false) }}>
                    <span style={{ flex: 1 }}>全部月份</span>
                    <span style={{ width: 12, display: 'inline-flex', justifyContent: 'center' }}>{selectedMonth === 'ALL' && !selectedDayFilter && <IconCheck size={12} />}</span>
                  </button>
                  {yearGroups.map(([year, yms]) => (
                    <React.Fragment key={year}>
                      <div className="lw-date-month">{year}年</div>
                      {yms.map((ym) => {
                        const active = !selectedDayFilter && selectedMonth === ym
                        return (
                          <button key={ym} type="button" role="menuitem" className={`lw-menu-item ${active ? 'active' : ''}`}
                            onClick={() => { setSelectedMonth(ym); setSelectedDayFilter(null); setVisibleLimit(PAGE_SIZE); setMonthMenuOpen(false) }}>
                            <span style={{ flex: 1 }}>{Number(ym.slice(5, 7))}月</span>
                            <span style={{ width: 12, display: 'inline-flex', justifyContent: 'center' }}>{active && <IconCheck size={12} />}</span>
                          </button>
                        )
                      })}
                    </React.Fragment>
                  ))}
                </div>
                <div className="lw-date-menu-foot">
                  <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" style={{ height: 24, padding: '0 6px', fontSize: 12, width: '100%' }} onClick={() => openDatePicker(jumpDateRef)}>
                    <IconCalendar size={12} />跳到指定日期
                  </button>
                </div>
              </div>
            )}
          </div>
          {selectedMonth !== 'ALL' && !selectedDayFilter && (
            <button type="button" className="lw-icon-btn" style={{ height: 26, minWidth: 26 }} disabled={!nextMonth}
              title={nextMonth ? `下个月 (${nextMonth})` : '已是最新月份'} onClick={() => { if (nextMonth) { setSelectedMonth(nextMonth); setVisibleLimit(PAGE_SIZE) } }}>
              <IconChevronRight size={14} />
            </button>
          )}
          {selectedDayFilter && (
            <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" title="返回日记列表" onClick={() => setSelectedDayFilter(null, true)}><IconChevronLeft size={13} />返回列表</button>
          )}
          <input ref={jumpDateRef} type="date" className="lw-sr-date" value={selectedDayFilter ?? defaultDate} onChange={(e) => { if (e.target.value) { setSelectedDayFilter(e.target.value); setMonthMenuOpen(false) } }} />
        </div>
        <SearchBox value={query} onChange={(v) => { setQuery(v); setVisibleLimit(PAGE_SIZE) }} placeholder="搜索" />
      </div>

      {filtered.length === 0 ? (
        <div className="lw-empty">{snapshot.diaries.length === 0 ? '还没有日记，在上面写下第一句吧。' : selectedDayFilter ? `${selectedDayFilter} 还没有日记记录` : '没有匹配的日记'}</div>
      ) : (
        <div className="lw-stack" style={{ gap: 28 }}>
          {entriesByMonth.map(([ym, entries]) => (
            <div key={ym} className="lw-stack" style={{ gap: 22 }}>
              {selectedMonth === 'ALL' && !selectedDayFilter && <div className="lw-diary-month-head">{formatMonthLabel(ym)}</div>}
              {entries.map((entry) => {
                const { day, weekday } = parseDayMeta(entry.date)
                const parts = entry.parts ?? [entry]
                const segs = diaryTimeline(entry, Boolean(selectedDayFilter))
                const extraImgs = unreferencedImages(entry)
                return (
                  <article key={entry.relPath} data-scroll-anchor={entry.date} className="lw-diary-entry lw-diary-day">
                    <div className="lw-diary-gutter"><button type="button" className="lw-diary-daynum" style={{ background: 'none', border: 0, cursor: 'pointer', padding: 0 }}
                      title={selectedDayFilter ? '返回日记列表' : '按从早到晚的顺序看这一天'}
                      onClick={() => setSelectedDayFilter(selectedDayFilter ? null : entry.date, !!selectedDayFilter)}>{day}</button><span className="lw-diary-weekday">{weekday}</span></div>
                    <div className="lw-diary-body">
                      <div className="lw-hover-actions lw-diary-edit-btn">
                        {parts.map((part, index) => (
                          <button key={part.relPath} type="button" className="lw-icon-btn" style={{ height: 24, minWidth: 24 }}
                            title={parts.length === 1 ? '编辑原文' : part.relPath}
                            onClick={() => onOpenFile(part.relPath, { edit: true })}>
                            <IconFile size={13.5} />{parts.length > 1 && (index === 0 ? '文字' : '图文')}
                          </button>
                        ))}
                      </div>
                      {segs.length === 0 ? <span className="lw-muted">空白日记</span> : segs.map((seg, i) => (
                        <div key={`${entry.date}-${i}`} className="lw-diary-seg">
                          {seg.time && <span className="lw-diary-time">{seg.time}</span>}
                          <MarkdownView content={seg.body} baseRelPath={seg.path} hideFrontmatter onOpenImage={setLightboxSrc} onOpenFile={(rel) => onOpenFile(rel)} />
                        </div>
                      ))}
                      {extraImgs.length > 0 && (
                        <div className="lw-photo-grid">
                          {extraImgs.map((p) => { const url = rawFileUrl(p); return <img key={p} src={url} alt={p} className="lw-photo-thumb" onClick={() => setLightboxSrc(url)} /> })}
                        </div>
                      )}
                    </div>
                  </article>
                )
              })}
            </div>
          ))}
          {filtered.length > visibleLimit && (
            <div style={{ display: 'flex', justifyContent: 'center', paddingTop: 4 }}>
              <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" onClick={() => setVisibleLimit((v) => v + PAGE_SIZE)}>显示更早的日记</button>
            </div>
          )}
        </div>
      )}
      {lightboxSrc && <Lightbox src={lightboxSrc} onClose={() => setLightboxSrc(null)} />}
    </div>
  )
}
