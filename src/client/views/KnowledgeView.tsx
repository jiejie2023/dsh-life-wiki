import React, { useEffect, useMemo, useRef, useState } from 'react'
import { formatMonthLabel, formatPillDate } from '../../shared/dateUtils.ts'
import type { BoardSnapshot, RawEntryFile, RawEntrySummary, WikiPageSummary } from '../../shared/types.ts'
import type { RunActionFn } from '../App.tsx'
import { api, rawFileUrl } from '../api.ts'
import { IconChevronDown, IconChevronLeft, IconChevronRight, IconExternal, IconFile, IconFolder, IconPlus, IconX } from '../components/Icons.tsx'
import { MarkdownView } from '../components/MarkdownView.tsx'
import { Modal, SearchBox } from '../ui.tsx'

interface KnowledgeViewProps {
  snapshot: BoardSnapshot; resetSignal?: number
  onOpenFile: (relPath: string, opts?: { edit?: boolean }) => void; onRunAction: RunActionFn
}

type DetailState =
  | { kind: 'wiki'; relPath: string }
  | { kind: 'raw-file'; entry: RawEntrySummary; fileRelPath: string; parentFolder?: RawEntrySummary }
  | { kind: 'raw-repo'; entry: RawEntrySummary; activeFileRelPath: string }
  | { kind: 'raw-folder'; entry: RawEntrySummary; showSource: boolean }

const PAGE_STEP = 40
const BUCKET_ORDER: Record<string, number> = { web: 0, GitHub: 1, x: 2, me: 90, files: 99 }
const cmpBuckets = (a: string, b: string) => (BUCKET_ORDER[a] ?? 50) - (BUCKET_ORDER[b] ?? 50) || a.localeCompare(b, 'zh-CN')
const monthHeading = (iso: string) => (/^\d{4}-\d{2}/.test(iso) ? formatMonthLabel(iso.slice(0, 7)) : '未标日期')
const fileTitle = (f: RawEntryFile) => (f.name.split('/').pop() ?? f.name).replace(/\.md$/i, '')
const fileTabLabel = (f: RawEntryFile) => {
  const l = f.name.toLowerCase()
  if (!f.group) {
    if (/^readme[._-](zh|cn)/i.test(l)) return 'README (中文)'
    if (l === 'readme.md') return 'README'
    if (/^readme[._-]en/i.test(l)) return 'README (EN)'
    if (l === 'source.md') return 'SOURCE'
  }
  return f.name.replace(/\.md$/i, '')
}

function groupByMonth(items: RawEntrySummary[]) {
  const map = new Map<string, RawEntrySummary[]>()
  for (const it of items) { const m = monthHeading(it.fetched); (map.get(m) ?? map.set(m, []).get(m)!).push(it) }
  return [...map.entries()].map(([month, entries]) => ({ month, entries }))
}

export function KnowledgeView({ snapshot, resetSignal = 0, onOpenFile, onRunAction }: KnowledgeViewProps) {
  const [subTab, setSubTab] = useState<'raw' | 'wiki'>('raw')
  const [rawBucket, setRawBucket] = useState('')
  const [tierFilter, setTierFilter] = useState<'ALL' | 'L3' | 'L2' | 'L1'>('ALL')
  const [sourceFilter, setSourceFilter] = useState<string | null>(null)
  const [citedOnly, setCitedOnly] = useState(false)
  const [visibleLimit, setVisibleLimit] = useState(PAGE_STEP)
  const [query, setQuery] = useState('')
  const [detail, setDetail] = useState<DetailState | null>(null)
  const [docState, setDocState] = useState<{ path: string; content: string } | null>(null)
  const [docLoading, setDocLoading] = useState(false)
  const [docError, setDocError] = useState<string | null>(null)
  const [editingWiki, setEditingWiki] = useState(false)
  const [wikiDraft, setWikiDraft] = useState('')
  const [savingWiki, setSavingWiki] = useState(false)
  const [wikiSourcesOpen, setWikiSourcesOpen] = useState(false)
  const [folderQuery, setFolderQuery] = useState('')
  const [showNewWiki, setShowNewWiki] = useState(false)
  const [newWiki, setNewWiki] = useState({ title: '', sources: '', body: '' })

  const lastReset = useRef(resetSignal)
  useEffect(() => { if (resetSignal !== lastReset.current) { lastReset.current = resetSignal; setDetail(null); setEditingWiki(false) } }, [resetSignal])

  const { wikiPages, rawEntries } = snapshot.knowledge
  const rawBuckets = useMemo(() => {
    const c = new Map<string, number>()
    for (const r of rawEntries) c.set(r.category, (c.get(r.category) ?? 0) + 1)
    return [...c.entries()].sort(([a], [b]) => cmpBuckets(a, b)).map(([name, count]) => ({ name, count }))
  }, [rawEntries])
  const activeBucket = rawBucket && rawBuckets.some((b) => b.name === rawBucket) ? rawBucket : (rawBuckets[0]?.name ?? '')

  const activeDetail: DetailState | null = useMemo(() => {
    if (!detail || detail.kind === 'wiki') return detail
    const fresh = rawEntries.find((r) => r.relPath === detail.entry.relPath) ?? detail.entry
    if (detail.kind === 'raw-file') {
      const parent = detail.parentFolder ? (rawEntries.find((r) => r.relPath === detail.parentFolder!.relPath) ?? detail.parentFolder) : undefined
      return { ...detail, entry: fresh, parentFolder: parent }
    }
    return { ...detail, entry: fresh }
  }, [detail, rawEntries])

  const activeDocRelPath = !activeDetail ? null
    : activeDetail.kind === 'wiki' ? activeDetail.relPath
    : activeDetail.kind === 'raw-file' ? activeDetail.fileRelPath
    : activeDetail.kind === 'raw-repo' ? activeDetail.activeFileRelPath
    : activeDetail.showSource ? (activeDetail.entry.files.find((f) => !f.group && f.name.toLowerCase() === 'source.md')?.relPath ?? null) : null

  useEffect(() => {
    if (!activeDocRelPath) { setDocState(null); setDocError(null); setDocLoading(false); setEditingWiki(false); return }
    let alive = true
    setDocLoading(true); setDocError(null); setEditingWiki(false); setWikiSourcesOpen(false)
    api.readFile(activeDocRelPath)
      .then((res) => { if (alive) { setDocState({ path: activeDocRelPath, content: res.content }); setWikiDraft(res.content) } })
      .catch((err) => { if (alive) { setDocState(null); setDocError(err instanceof Error ? err.message : String(err)) } })
      .finally(() => { if (alive) setDocLoading(false) })
    return () => { alive = false }
  }, [activeDocRelPath])

  const saveWiki = async () => {
    if (!activeDetail || activeDetail.kind !== 'wiki' || savingWiki) return
    setSavingWiki(true)
    try {
      await onRunAction(async () => {
        await api.writeFile(activeDetail.relPath, wikiDraft, docState?.content ?? '')
        setDocState({ path: activeDetail.relPath, content: wikiDraft }); setEditingWiki(false)
      }, { toast: '已保存知识页' })
    } finally { setSavingWiki(false) }
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's' && editingWiki) { e.preventDefault(); void saveWiki(); return }
      if (e.key !== 'Escape' || e.defaultPrevented) return
      if (showNewWiki) { e.preventDefault(); setShowNewWiki(false); return }
      if (document.querySelector('.lw-backdrop')) return
      if (editingWiki) { e.preventDefault(); setEditingWiki(false); if (docState) setWikiDraft(docState.content) }
      else if (activeDetail?.kind === 'raw-file' && activeDetail.parentFolder) { e.preventDefault(); setDetail({ kind: 'raw-folder', entry: activeDetail.parentFolder, showSource: false }) }
      else if (activeDetail?.kind === 'raw-folder' && activeDetail.showSource) { e.preventDefault(); setDetail({ ...activeDetail, showSource: false }) }
      else if (activeDetail) { e.preventDefault(); setDetail(null) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [showNewWiki, editingWiki, docState, activeDetail, wikiDraft, savingWiki])

  const openRawEntry = (entry: RawEntrySummary, specificRel?: string) => {
    setFolderQuery('')
    if (entry.kind === 'repo') setDetail({ kind: 'raw-repo', entry, activeFileRelPath: specificRel && entry.files.some((f) => f.relPath === specificRel) ? specificRel : entry.openRelPath })
    else if (entry.kind === 'folder') setDetail(specificRel ? { kind: 'raw-file', entry, fileRelPath: specificRel, parentFolder: entry } : { kind: 'raw-folder', entry, showSource: false })
    else setDetail({ kind: 'raw-file', entry, fileRelPath: specificRel ?? entry.openRelPath })
  }
  const openWiki = (relPath: string) => setDetail({ kind: 'wiki', relPath })

  const openInternal = (relPath: string) => {
    const norm = relPath.replace(/\\/g, '/').replace(/^\/+/, '')
    if (norm.startsWith('wiki/') && norm !== 'wiki/index.md' && norm !== 'wiki/log.md') { openWiki(norm); return }
    if (norm.startsWith('raw/')) {
      const m = rawEntries.find((r) => r.relPath === norm || r.openRelPath === norm || norm.startsWith(`${r.relPath}/`) || r.files.some((f) => f.relPath === norm))
      if (m) { openRawEntry(m, norm === m.relPath && m.kind === 'folder' ? undefined : /\.(md|txt)$/i.test(norm) ? norm : undefined); return }
    }
    onOpenFile(relPath)
  }

  const bucketAll = useMemo(() => rawEntries.filter((r) => r.category === activeBucket), [rawEntries, activeBucket])
  const bucketHasCited = useMemo(() => bucketAll.some((r) => r.citedByWiki.length > 0), [bucketAll])
  const filteredBucket = useMemo(() => bucketAll.filter((r) =>
    (activeBucket !== 'GitHub' || tierFilter === 'ALL' || r.tier === tierFilter) &&
    (!sourceFilter || r.sourceGroup === sourceFilter) && (!citedOnly || r.citedByWiki.length > 0)), [bucketAll, activeBucket, tierFilter, sourceFilter, citedOnly])
  const visibleBucket = useMemo(() => filteredBucket.slice(0, visibleLimit), [filteredBucket, visibleLimit])
  const remaining = Math.max(0, filteredBucket.length - visibleBucket.length)

  const trimmedQuery = query.trim().toLowerCase()
  const searchResults = useMemo(() => {
    if (!trimmedQuery) return null
    const wikiHits = wikiPages.filter((p) => p.title.toLowerCase().includes(trimmedQuery) || p.excerpt.toLowerCase().includes(trimmedQuery) || p.relPath.toLowerCase().includes(trimmedQuery) || p.sources.some((s) => s.toLowerCase().includes(trimmedQuery)))
    const rawByBucket = new Map<string, Array<{ entry: RawEntrySummary; matchedFile?: RawEntryFile }>>()
    const pushHit = (b: string, h: { entry: RawEntrySummary; matchedFile?: RawEntryFile }) => (rawByBucket.get(b) ?? rawByBucket.set(b, []).get(b)!).push(h)
    for (const entry of rawEntries) {
      const top = [entry.name, entry.category, entry.sourceGroup, entry.excerpt, entry.sourceUrl, entry.relPath].some((s) => s.toLowerCase().includes(trimmedQuery))
      if (top) pushHit(entry.category, { entry })
      if (entry.kind === 'folder' || entry.kind === 'repo') {
        for (const f of entry.files) {
          if (f.name.toLowerCase() === 'source.md' || (f.relPath === entry.openRelPath && top)) continue
          if (f.name.toLowerCase().includes(trimmedQuery) || f.group.toLowerCase().includes(trimmedQuery)) pushHit(entry.category, { entry, matchedFile: f })
        }
      }
    }
    const bucketGroups = [...rawByBucket.entries()].sort(([a], [b]) => cmpBuckets(a, b)).map(([bucket, hits]) => ({ bucket, hits }))
    return { wikiHits, bucketGroups, totalHits: wikiHits.length + bucketGroups.reduce((s, g) => s + g.hits.length, 0) }
  }, [trimmedQuery, wikiPages, rawEntries])

  const renderCitedBadges = (titles: string[]) => titles.map((t) => {
    const w = wikiPages.find((p) => p.title === t)
    return <button key={t} type="button" className="lw-chip-btn" title={`跳转至知识页「${t}」`} onClick={() => w && openWiki(w.relPath)}>已入 Wiki · {t}</button>
  })

  const renderDocBody = (baseRelPath?: string) =>
    docLoading ? <div className="lw-muted">读取中…</div>
      : docError ? <div style={{ color: 'var(--lw-danger)', fontSize: 13.5 }}>{docError}</div>
      : <MarkdownView content={docState?.content ?? ''} baseRelPath={baseRelPath} hideFrontmatter onOpenFile={openInternal} />

  const renderWikiRow = (page: WikiPageSummary, showMeta = true) => (
    <div key={page.relPath} className="lw-project-row" onClick={() => openWiki(page.relPath)}>
      <div style={{ minWidth: 0, flex: 1 }}>
        <div className="lw-row" style={{ gap: 8 }}>
          <span style={{ fontWeight: 600, fontSize: 14.5 }}>{page.title}</span>
          {showMeta && page.sources.length > 0 && <span className="lw-muted">{page.sources.length} 份依据</span>}
        </div>
        {page.excerpt && <div className="lw-meta lw-ellipsis" style={{ marginTop: 3 }}>{page.excerpt.replace(/[*`#_]/g, '')}</div>}
      </div>
      <div className="lw-row" style={{ gap: 8, flexShrink: 0 }}>
        {page.updated && <span className="lw-muted lw-mono">{page.updated}</span>}
        {showMeta && <span style={{ color: 'var(--lw-muted)', display: 'inline-flex' }}><IconChevronRight size={14} /></span>}
      </div>
    </div>
  )

  if (activeDetail) {
    if (activeDetail.kind === 'wiki') {
      const meta = wikiPages.find((p) => p.relPath === activeDetail.relPath)
      const heading = meta?.title ?? activeDetail.relPath.replace(/^wiki\//, '').replace(/\.md$/i, '')
      const renderSrcButtons = (list: string[]) => list.map((src) => (
        <button key={src} type="button" className="lw-chip-btn lw-mono" style={{ fontSize: 11.5 }} title={`打开来源 ${src}`} onClick={() => openInternal(src)}>{src}</button>
      ))
      return (
        <div className="lw-canvas">
          <div className="lw-between">
            <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" style={{ marginLeft: -6, paddingLeft: 4, gap: 4 }} onClick={() => setDetail(null)}><IconChevronLeft size={15} />Wiki</button>
            <div className="lw-row" style={{ gap: 6 }}>
              {editingWiki ? (
                <>
                  <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" onClick={() => { setEditingWiki(false); if (docState) setWikiDraft(docState.content) }}>取消</button>
                  <button type="button" className="lw-btn lw-btn-sm lw-btn-primary" disabled={savingWiki} onClick={() => void saveWiki()}>{savingWiki ? '保存中…' : '保存'}</button>
                </>
              ) : <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" onClick={() => { if (docState) setWikiDraft(docState.content); setEditingWiki(true) }}>编辑</button>}
            </div>
          </div>
          <div className="lw-stack" style={{ gap: 10 }}>
            <h1 className="lw-h1">{heading}</h1>
            {(meta?.updated || (meta && meta.sources.length > 0)) && (
              <div className="lw-stack" style={{ gap: 8 }}>
                <div className="lw-meta-strip">
                  {meta?.updated && <span className="lw-tag">更新 {meta.updated}</span>}
                  {meta && meta.sources.length > 0 && (meta.sources.length <= 3 ? renderSrcButtons(meta.sources) : (
                    <button type="button" className="lw-chip-btn" onClick={() => setWikiSourcesOpen((v) => !v)}><span>依据原件 ({meta.sources.length})</span><IconChevronDown size={12} /></button>
                  ))}
                </div>
                {wikiSourcesOpen && meta && meta.sources.length > 3 && <div className="lw-meta-strip">{renderSrcButtons(meta.sources)}</div>}
              </div>
            )}
          </div>
          {editingWiki ? <textarea className="lw-textarea lw-mono lw-kb-editor" value={wikiDraft} onChange={(e) => setWikiDraft(e.target.value)} autoFocus /> : renderDocBody(activeDetail.relPath)}
        </div>
      )
    }

    if (activeDetail.kind === 'raw-repo') {
      const { entry, activeFileRelPath } = activeDetail
      const activeFile = entry.files.find((f) => f.relPath === activeFileRelPath) ?? entry.files[0]
      return (
        <div className="lw-canvas">
          <div className="lw-between">
            <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" style={{ marginLeft: -6, paddingLeft: 4, gap: 4 }} onClick={() => setDetail(null)}><IconChevronLeft size={15} />{entry.category}</button>
            <div className="lw-row" style={{ gap: 6 }}>
              {entry.sourceUrl && <a href={entry.sourceUrl} target="_blank" rel="noreferrer" className="lw-btn lw-btn-sm lw-btn-ghost" style={{ textDecoration: 'none' }}><IconExternal size={13} />原始链接</a>}
              {activeFile?.isMarkdown && <button type="button" className="lw-icon-btn" title="查看/编辑原文" onClick={() => onOpenFile(activeFile.relPath, { edit: true })}><IconFile size={14} /></button>}
            </div>
          </div>
          <div className="lw-stack" style={{ gap: 10 }}>
            <h1 className="lw-h1">{entry.name}</h1>
            <div className="lw-meta-strip">
              {entry.tier && <span className="lw-tag lw-tag-accent">{entry.tier}</span>}
              {entry.fetched && <span className="lw-tag lw-mono">{entry.fetched}</span>}
              <span className="lw-tag">{entry.files.length} 份文档</span>
              {renderCitedBadges(entry.citedByWiki)}
            </div>
          </div>
          {entry.files.length > 1 && (
            <div className="lw-tabs-bar lw-kb-filetabs">
              <div className="lw-subtabs" style={{ flexWrap: 'nowrap', overflowX: 'auto' }}>
                {entry.files.map((f) => (
                  <button key={f.relPath} type="button" className={`lw-subtab ${f.relPath === activeFile?.relPath ? 'active' : ''}`} style={{ whiteSpace: 'nowrap', flexShrink: 0 }} title={f.name}
                    onClick={() => setDetail({ kind: 'raw-repo', entry, activeFileRelPath: f.relPath })}>{fileTabLabel(f)}</button>
                ))}
              </div>
            </div>
          )}
          {activeFile && !activeFile.isMarkdown ? (
            <div className="lw-surface-box lw-between">
              <span className="lw-mono" style={{ fontSize: 13 }}>{activeFile.name}</span>
              <a href={rawFileUrl(activeFile.relPath)} target="_blank" rel="noreferrer" className="lw-btn lw-btn-sm lw-btn-primary" style={{ textDecoration: 'none' }}>打开文件</a>
            </div>
          ) : renderDocBody(activeFile?.relPath ?? entry.openRelPath)}
        </div>
      )
    }

    if (activeDetail.kind === 'raw-folder') {
      const { entry, showSource } = activeDetail
      const sourceFile = entry.files.find((f) => !f.group && f.name.toLowerCase() === 'source.md')
      const contentFiles = entry.files.filter((f) => !(!f.group && f.name.toLowerCase() === 'source.md'))
      const fq = folderQuery.trim().toLowerCase()
      const filteredFiles = fq ? contentFiles.filter((f) => f.name.toLowerCase().includes(fq) || f.group.toLowerCase().includes(fq)) : contentFiles
      const grouped = new Map<string, RawEntryFile[]>()
      for (const f of filteredFiles) { const k = f.group || '根目录'; (grouped.get(k) ?? grouped.set(k, []).get(k)!).push(f) }
      const groupList = [...grouped.entries()]
      return (
        <div className="lw-canvas">
          <div className="lw-between">
            <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" style={{ marginLeft: -6, paddingLeft: 4, gap: 4 }} onClick={() => showSource ? setDetail({ ...activeDetail, showSource: false }) : setDetail(null)}>
              <IconChevronLeft size={15} />{showSource ? entry.name : entry.category}
            </button>
            {sourceFile && <button type="button" className={`lw-btn lw-btn-sm ${showSource ? 'lw-btn-primary' : 'lw-btn-ghost'}`} onClick={() => setDetail({ ...activeDetail, showSource: !showSource })}>SOURCE</button>}
          </div>
          <div className="lw-between" style={{ gap: 12 }}>
            <div className="lw-row" style={{ gap: 10 }}><h1 className="lw-h1">{entry.name}</h1><span className="lw-muted">{contentFiles.length} 篇</span></div>
            {!showSource && contentFiles.length > 6 && <SearchBox value={folderQuery} onChange={setFolderQuery} placeholder="筛选目录内文件" />}
          </div>
          {showSource ? renderDocBody(sourceFile?.relPath) : groupList.length === 0 ? <div className="lw-empty">没有匹配的文件</div> : (
            <div className="lw-stack" style={{ gap: 20 }}>
              {groupList.map(([grp, files]) => (
                <section key={grp} className="lw-stack" style={{ gap: 4 }}>
                  {(groupList.length > 1 || grp !== '根目录') && <div className="lw-diary-month-head">{grp} · {files.length}</div>}
                  <div className="lw-list">
                    {files.map((f) => (
                      <div key={f.relPath} className="lw-project-row" style={{ padding: '10px 12px' }}
                        onClick={() => f.isMarkdown ? setDetail({ kind: 'raw-file', entry, fileRelPath: f.relPath, parentFolder: entry }) : window.open(rawFileUrl(f.relPath), '_blank', 'noopener,noreferrer')}>
                        <div className="lw-row" style={{ gap: 8, minWidth: 0, flex: 1 }}>
                          <span style={{ color: 'var(--lw-muted)', display: 'inline-flex' }}><IconFile size={14} /></span>
                          <span className="lw-ellipsis" style={{ fontSize: 14, fontWeight: 500 }}>{fileTitle(f)}</span>
                        </div>
                        <span style={{ color: 'var(--lw-muted)', display: 'inline-flex' }}><IconChevronRight size={14} /></span>
                      </div>
                    ))}
                  </div>
                </section>
              ))}
            </div>
          )}
        </div>
      )
    }

    const { entry, fileRelPath, parentFolder } = activeDetail
    const nested = parentFolder?.files.find((f) => f.relPath === fileRelPath)
    const backLabel = parentFolder ? (nested?.group ? `${parentFolder.name} / ${nested.group}` : parentFolder.name) : entry.category
    return (
      <div className="lw-canvas">
        <div className="lw-between">
          <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" style={{ marginLeft: -6, paddingLeft: 4, gap: 4 }}
            onClick={() => parentFolder ? setDetail({ kind: 'raw-folder', entry: parentFolder, showSource: false }) : setDetail(null)}>
            <IconChevronLeft size={15} />{backLabel}
          </button>
          <div className="lw-row" style={{ gap: 6 }}>
            {!parentFolder && entry.sourceUrl && <a href={entry.sourceUrl} target="_blank" rel="noreferrer" className="lw-btn lw-btn-sm lw-btn-ghost" style={{ textDecoration: 'none' }}><IconExternal size={13} />打开原网页</a>}
            <button type="button" className="lw-icon-btn" title="打开原文文件" onClick={() => onOpenFile(fileRelPath, { edit: true })}><IconFile size={14} /></button>
          </div>
        </div>
        <div className="lw-stack" style={{ gap: 10 }}>
          <h1 className="lw-h1">{nested ? fileTitle(nested) : entry.name}</h1>
          <div className="lw-meta-strip">
            <span className="lw-tag">{entry.sourceGroup ? `${entry.category} · ${entry.sourceGroup}` : entry.category}</span>
            {!parentFolder && entry.fetched && <span className="lw-tag lw-mono">{entry.fetched}</span>}
            {!parentFolder && renderCitedBadges(entry.citedByWiki)}
            {!parentFolder && entry.files.filter((f) => !f.isMarkdown).map((att) => (
              <a key={att.relPath} href={rawFileUrl(att.relPath)} target="_blank" rel="noreferrer" className="lw-chip-btn" style={{ textDecoration: 'none' }}><IconExternal size={12} />{att.name}</a>
            ))}
          </div>
        </div>
        {renderDocBody(fileRelPath)}
      </div>
    )
  }

  const renderRawRow = (entry: RawEntrySummary) => {
    const isFolder = entry.kind === 'folder', isRepo = entry.kind === 'repo'
    return (
      <div key={entry.relPath} className="lw-project-row" style={{ padding: '12px 12px', alignItems: 'center' }} onClick={() => openRawEntry(entry)}>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div className="lw-row" style={{ gap: 8, flexWrap: 'nowrap', minWidth: 0 }}>
            {isFolder && <span style={{ color: 'var(--lw-accent)', display: 'inline-flex', flexShrink: 0 }}><IconFolder size={15} /></span>}
            <span className="lw-ellipsis" style={{ fontWeight: 550, fontSize: 14 }}>{entry.name}</span>
            {isRepo && entry.tier && <span className={`lw-tag ${entry.tier === 'L3' ? 'lw-tag-accent' : ''}`}>{entry.tier}</span>}
            {isFolder && <span className="lw-muted">{entry.fileCount} 篇</span>}
            {!isRepo && !isFolder && entry.sourceGroup && entry.sourceGroup.toLowerCase() !== entry.name.toLowerCase() && (
              <button type="button" className="lw-kb-source-pill" title={`仅看 ${entry.sourceGroup}`} onClick={(e) => {
                e.stopPropagation(); if (query) setQuery(''); if (subTab !== 'raw') setSubTab('raw')
                setRawBucket(entry.category); setSourceFilter(sourceFilter === entry.sourceGroup ? null : entry.sourceGroup); setVisibleLimit(PAGE_STEP)
              }}>{entry.sourceGroup}</button>
            )}
            {entry.citedByWiki.length > 0 && <span className="lw-tag lw-tag-accent" title={`已被 Wiki 引用：${entry.citedByWiki.join('、')}`}>Wiki</span>}
          </div>
          {entry.excerpt && (isRepo || isFolder || entry.category === 'me') && <div className="lw-meta lw-ellipsis" style={{ marginTop: 3 }}>{entry.excerpt}</div>}
        </div>
        <div className="lw-row" style={{ gap: 8, flexShrink: 0, flexWrap: 'nowrap' }}>
          {entry.fetched && <span className="lw-muted lw-mono" title={entry.fetched}>{formatPillDate(entry.fetched)}</span>}
          {entry.sourceUrl && <a href={entry.sourceUrl} target="_blank" rel="noreferrer" className="lw-icon-btn lw-hover-actions" style={{ height: 26, minWidth: 26 }} title="原始链接" onClick={(e) => e.stopPropagation()}><IconExternal size={13} /></a>}
          {(isFolder || isRepo) && <span style={{ color: 'var(--lw-muted)', display: 'inline-flex' }}><IconChevronRight size={14} /></span>}
        </div>
      </div>
    )
  }

  return (
    <div className="lw-canvas">
      <div className="lw-tabs-bar">
        <div className="lw-subtabs">
          {([['raw', 'Raw', rawEntries.length], ['wiki', 'Wiki', wikiPages.length]] as const).map(([k, label, cnt]) => (
            <button key={k} type="button" className={`lw-subtab ${subTab === k && !trimmedQuery ? 'active' : ''}`} onClick={() => { setSubTab(k); if (trimmedQuery) setQuery('') }}>
              {label}<span className="lw-muted" style={{ fontWeight: 400 }}>{cnt}</span>
            </button>
          ))}
        </div>
        <div className="lw-tabs-bar-right">
          <SearchBox value={query} onChange={setQuery} placeholder="搜全库" />
          {subTab === 'wiki' && !trimmedQuery && (
            <>
              <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" title="查看 wiki/index.md" onClick={() => onOpenFile('wiki/index.md')}>目录</button>
              <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" title="查看 wiki/log.md" onClick={() => onOpenFile('wiki/log.md')}>日志</button>
              <button type="button" className="lw-btn lw-btn-sm lw-btn-primary" onClick={() => setShowNewWiki(true)}><IconPlus size={13} />新建</button>
            </>
          )}
        </div>
      </div>

      {searchResults ? (
        searchResults.totalHits === 0 ? <div className="lw-empty">未找到与「{query.trim()}」相关的知识页或原件</div> : (
          <div className="lw-stack" style={{ gap: 22 }}>
            {searchResults.wikiHits.length > 0 && (
              <section className="lw-stack" style={{ gap: 4 }}>
                <div className="lw-diary-month-head">Wiki · {searchResults.wikiHits.length}</div>
                <div className="lw-list">{searchResults.wikiHits.map((p) => renderWikiRow(p, false))}</div>
              </section>
            )}
            {searchResults.bucketGroups.map(({ bucket, hits }) => (
              <section key={bucket} className="lw-stack" style={{ gap: 4 }}>
                <div className="lw-diary-month-head">{bucket} · {hits.length}</div>
                <div className="lw-list">
                  {hits.map(({ entry, matchedFile }) => matchedFile ? (
                    <div key={matchedFile.relPath} className="lw-project-row" style={{ padding: '11px 12px' }} onClick={() => openRawEntry(entry, matchedFile.relPath)}>
                      <div className="lw-row" style={{ gap: 8, minWidth: 0, flex: 1 }}>
                        <span style={{ color: 'var(--lw-muted)', display: 'inline-flex' }}><IconFile size={14} /></span>
                        <span className="lw-ellipsis" style={{ fontWeight: 550, fontSize: 14 }}>{fileTitle(matchedFile)}</span>
                        <span className="lw-muted">{entry.name}{matchedFile.group ? ` / ${matchedFile.group}` : ''}</span>
                      </div>
                      <span style={{ color: 'var(--lw-muted)', display: 'inline-flex' }}><IconChevronRight size={14} /></span>
                    </div>
                  ) : renderRawRow(entry))}
                </div>
              </section>
            ))}
          </div>
        )
      ) : subTab === 'wiki' ? (
        wikiPages.length === 0 ? <div className="lw-empty">暂无知识页</div> : <div className="lw-list">{wikiPages.map((p) => renderWikiRow(p))}</div>
      ) : rawBuckets.length === 0 ? <div className="lw-empty">暂无原件</div> : (
        <div className="lw-stack" style={{ gap: 16 }}>
          <div className="lw-between" style={{ marginTop: -8, gap: 10 }}>
            <div className="lw-row" style={{ gap: 4, marginLeft: -8 }}>
              {rawBuckets.map((b) => (
                <button key={b.name} type="button" className={`lw-mode-tab ${activeBucket === b.name ? 'active' : ''}`}
                  onClick={() => { setRawBucket(b.name); setTierFilter('ALL'); setSourceFilter(null); setCitedOnly(false); setVisibleLimit(PAGE_STEP) }}>
                  {b.name}<span style={{ opacity: 0.65, marginLeft: 4, fontWeight: 400 }}>{b.count}</span>
                </button>
              ))}
            </div>
            <div className="lw-row" style={{ gap: 4 }}>
              {sourceFilter && <button type="button" className="lw-chip-btn" style={{ height: 24, fontSize: 12 }} onClick={() => setSourceFilter(null)}><span>{sourceFilter}</span><IconX size={11} /></button>}
              {activeBucket === 'GitHub' && (
                <div className="lw-row" style={{ gap: 2 }}>
                  {(['ALL', 'L3', 'L2', 'L1'] as const).map((tier) => (
                    <button key={tier} type="button" className={`lw-mode-tab ${tierFilter === tier ? 'active' : ''}`} style={{ height: 24, padding: '0 7px', fontSize: 12 }}
                      onClick={() => { setTierFilter(tier); setVisibleLimit(PAGE_STEP) }}>{tier === 'ALL' ? '全部' : tier}</button>
                  ))}
                </div>
              )}
              {bucketHasCited && <button type="button" className={`lw-mode-tab ${citedOnly ? 'active' : ''}`} style={{ height: 24, padding: '0 7px', fontSize: 12 }} onClick={() => setCitedOnly((v) => !v)}>已入 Wiki</button>}
            </div>
          </div>

          {filteredBucket.length === 0 ? <div className="lw-empty">当前筛选下暂无原件</div>
            : activeBucket === 'me' || activeBucket === 'files' ? <div className="lw-list">{visibleBucket.map(renderRawRow)}</div>
            : (
              <div className="lw-stack" style={{ gap: 20 }}>
                {groupByMonth(visibleBucket).map(({ month, entries }) => (
                  <section key={month} className="lw-stack" style={{ gap: 4 }}>
                    <div className="lw-diary-month-head">{month} · {entries.length}</div>
                    <div className="lw-list">{entries.map(renderRawRow)}</div>
                  </section>
                ))}
              </div>
            )}

          {remaining > 0 && (
            <div style={{ display: 'flex', justifyContent: 'center', paddingTop: 4 }}>
              <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" onClick={() => setVisibleLimit((n) => n + PAGE_STEP)}>展开更早（剩余 {remaining} 条）</button>
            </div>
          )}
        </div>
      )}

      {showNewWiki && (
        <Modal title="新建知识页" onClose={() => setShowNewWiki(false)} onSubmit={async (e) => {
          e.preventDefault()
          if (!newWiki.title.trim()) return
          const title = newWiki.title.trim(), body = newWiki.body.trim(), sources = newWiki.sources.split(/[\n,，]/).map((s) => s.trim()).filter(Boolean)
          setNewWiki({ title: '', sources: '', body: '' }); setShowNewWiki(false)
          await onRunAction(async () => { const res = await api.createWikiPage(title, body, sources); setSubTab('wiki'); setDetail({ kind: 'wiki', relPath: res.relPath }) })
        }} footer={<><button type="button" className="lw-btn lw-btn-ghost" onClick={() => setShowNewWiki(false)}>取消</button><button type="submit" className="lw-btn lw-btn-primary">保存</button></>}>
          <div><label className="lw-field-label">标题</label><input className="lw-input" value={newWiki.title} onChange={(e) => setNewWiki({ ...newWiki, title: e.target.value })} autoFocus required /></div>
          <div><label className="lw-field-label">依据原件（可选）</label><input className="lw-input lw-mono" value={newWiki.sources} onChange={(e) => setNewWiki({ ...newWiki, sources: e.target.value })} placeholder="raw/..." /></div>
          <div><label className="lw-field-label">正文</label><textarea className="lw-textarea" style={{ minHeight: 150 }} value={newWiki.body} onChange={(e) => setNewWiki({ ...newWiki, body: e.target.value })} /></div>
        </Modal>
      )}
    </div>
  )
}
