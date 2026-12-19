import React, { useCallback, useEffect, useRef, useState } from 'react'
import { formatIsoWeek, formatLocalDate } from '../shared/dateUtils.ts'
import type { BoardSnapshot, VaultSettings } from '../shared/types.ts'
import { api, bindDisplayedVault } from './api.ts'
import { IconChevronDown, IconGit, IconInbox, IconPlus, IconRefresh, IconSettings } from './components/Icons.tsx'
import { ensureStyles } from './styles.ts'
import { folderBasename, useDismiss } from './ui.tsx'
import { DiaryView } from './views/DiaryView.tsx'
import { FileDrawer } from './views/FileDrawer.tsx'
import { InboxDrawer } from './views/InboxDrawer.tsx'
import { KnowledgeView } from './views/KnowledgeView.tsx'
import { OnboardingView } from './views/OnboardingView.tsx'
import { ProjectsView } from './views/ProjectsView.tsx'
import { ReviewView } from './views/ReviewView.tsx'
import { SettingsModal } from './views/SettingsModal.tsx'
import { TodayView } from './views/TodayView.tsx'

export type MainTab = 'today' | 'projects' | 'diary' | 'review' | 'knowledge'
export type RunActionFn = (
  action: () => Promise<unknown>,
  opts?: { toast?: string; optimistic?: (prev: BoardSnapshot) => BoardSnapshot; reloadSettings?: boolean },
) => Promise<boolean>

function detectHostTheme(): 'light' | 'dark' {
  if (typeof document === 'undefined') return 'light'
  const root = document.documentElement, body = document.body
  // DSH Desktop uses a boolean body attribute, including for system theme changes.
  if (body?.hasAttribute('data-ds-dark-theme')) return 'dark'
  if (body && root.hasAttribute('data-ds-theme-source')) return 'light'
  if (root.classList.contains('dark') || body?.classList.contains('dark') || root.getAttribute('data-theme') === 'dark' || body?.getAttribute('data-theme') === 'dark') return 'dark'
  if (root.classList.contains('light') || root.getAttribute('data-theme') === 'light') return 'light'
  try {
    const m = getComputedStyle(body || root).backgroundColor.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/)
    const alpha = m && m[4] !== undefined ? Number(m[4]) : 1
    if (m && alpha > 0.1) {
      const lum = (0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3])) / 255
      if (lum < 0.4) return 'dark'
      if (lum > 0.6) return 'light'
    }
  } catch { /* ignore */ }
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

const NAV_ITEMS: ReadonlyArray<[MainTab, string]> = [
  ['today', '今日'], ['projects', '项目'], ['diary', '日记'], ['review', '复盘'], ['knowledge', '知识库'],
]

export function LifeWikiApp() {
  ensureStyles()

  const [theme, setTheme] = useState<'light' | 'dark'>(detectHostTheme)
  const [settings, setSettings] = useState<VaultSettings | null>(null)
  const [snapshot, setSnapshot] = useState<BoardSnapshot | null>(null)
  const [initialLoading, setInitialLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [switchingVault, setSwitchingVault] = useState(false)

  const [activeTab, setActiveTab] = useState<MainTab>('today')
  const [projectsResetSignal, setProjectsResetSignal] = useState(0)
  const [knowledgeResetSignal, setKnowledgeResetSignal] = useState(0)
  const [selectedDate, setSelectedDate] = useState(() => formatLocalDate(new Date()))
  const [selectedWeek, setSelectedWeek] = useState(() => formatIsoWeek(new Date()))

  const [vaultMenuOpen, setVaultMenuOpen] = useState(false)
  const [inboxOpen, setInboxOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [drawerFile, setDrawerFile] = useState<{ path: string; edit?: boolean } | null>(null)
  const [toast, setToast] = useState<{ text: string; isError: boolean } | null>(null)

  const snapshotRef = useRef<BoardSnapshot | null>(null)
  snapshotRef.current = snapshot
  const settingsLoadedRef = useRef(false)
  const knowledgeLoadedVaultRef = useRef<string | null>(null)
  const fetchSeqRef = useRef(0)

  const showToast = useCallback((text: string, isError = false) => setToast({ text, isError }), [])

  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(null), 2600)
    return () => clearTimeout(t)
  }, [toast])

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
    const sync = () => setTheme(detectHostTheme())
    sync()
    const obs = new MutationObserver(sync)
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme', 'data-ds-theme-source'] })
    if (document.body) obs.observe(document.body, { attributes: true, attributeFilter: ['class', 'data-theme', 'data-ds-dark-theme'] })
    return () => obs.disconnect()
  }, [])

  useDismiss(vaultMenuOpen, [{ open: vaultMenuOpen, selector: '[data-vault-menu]', close: () => setVaultMenuOpen(false) }], () => {})

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || drawerFile) return
      if (inboxOpen) { e.preventDefault(); setInboxOpen(false) }
      else if (settingsOpen) { e.preventDefault(); setSettingsOpen(false) }
      else if (vaultMenuOpen) { e.preventDefault(); setVaultMenuOpen(false) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [drawerFile, inboxOpen, settingsOpen, vaultMenuOpen])

  const fetchSnapshot = useCallback(
    async (dateArg: string, weekArg: string, withSettings: boolean, omitKnowledge = false) => {
      const seq = ++fetchSeqRef.current
      try {
        let root = snapshotRef.current?.vaultRoot ?? null
        if (withSettings) {
          const s = await api.getSettings()
          if (seq !== fetchSeqRef.current) return
          settingsLoadedRef.current = true
          root = s.dataDir
          setSettings(s)
          if (!s.dataDir) {
            bindDisplayedVault(null); knowledgeLoadedVaultRef.current = null
            setDrawerFile(null); setSnapshot(null); setError(null)
            return
          }
        }
        const prev = snapshotRef.current
        const keepKnown = omitKnowledge && prev?.vaultRoot === root && knowledgeLoadedVaultRef.current === root
        const snap = await api.getSnapshot(dateArg, weekArg, root, omitKnowledge)
        if (keepKnown && snap.vaultRoot === root) snap.knowledge = prev.knowledge
        if (seq !== fetchSeqRef.current) return
        if (!omitKnowledge) knowledgeLoadedVaultRef.current = snap.vaultRoot
        else if (prev?.vaultRoot !== snap.vaultRoot) knowledgeLoadedVaultRef.current = null
        if (prev?.vaultRoot !== snap.vaultRoot) {
          setDrawerFile(null); setInboxOpen(false); setSettingsOpen(false)
        }
        bindDisplayedVault(snap.vaultRoot)
        setSnapshot(snap)
        setError(null)
      } catch (err) {
        if (seq !== fetchSeqRef.current) return
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        if (seq === fetchSeqRef.current) setInitialLoading(false)
      }
    },
    [],
  )

  useEffect(() => {
    void fetchSnapshot(selectedDate, selectedWeek, !settingsLoadedRef.current, activeTab !== 'knowledge')
  }, [fetchSnapshot, selectedDate, selectedWeek])

  const runAction: RunActionFn = useCallback(
    async (action, opts) => {
      const prev = snapshotRef.current
      if (opts?.optimistic && prev) setSnapshot(opts.optimistic(prev))
      try {
        await action()
        await fetchSnapshot(selectedDate, selectedWeek, Boolean(opts?.reloadSettings), activeTab !== 'knowledge' && !opts?.reloadSettings)
        if (opts?.toast) showToast(opts.toast)
        return true
      } catch (err) {
        if (opts?.optimistic && prev) setSnapshot(prev)
        showToast(err instanceof Error ? err.message : String(err), true)
        return false
      }
    },
    [activeTab, fetchSnapshot, selectedDate, selectedWeek, showToast],
  )

  const pendingInboxCount = snapshot ? snapshot.inbox.items.filter((i) => !i.checked).length : 0
  const showOnboarding = !initialLoading && settings && (!settings.dataDir || switchingVault)
  const otherRecentDirs = settings && snapshot ? settings.recentDirs.filter((d) => d.toLowerCase() !== snapshot.vaultRoot.toLowerCase()) : []

  return (
    <div className="lw-root" data-lw-theme={theme}>
      <header className="lw-header">
        <div className="lw-brand">
          {snapshot && !showOnboarding ? (
            <div className="lw-menu-wrap" data-vault-menu>
              <button type="button" className={`lw-status-trigger ${vaultMenuOpen ? 'open' : ''}`}
                style={{ fontSize: 14.5, fontWeight: 600, color: 'var(--lw-text)', padding: '0 8px', height: 30 }}
                onClick={() => setVaultMenuOpen((v) => !v)}>
                <span className="lw-ellipsis" style={{ maxWidth: 180 }}>{snapshot.vaultName}</span>
                <IconChevronDown size={13} />
              </button>
              {vaultMenuOpen && (
                <div className="lw-menu" style={{ left: 0, right: 'auto', minWidth: 220, padding: 6 }}>
                  <div className="lw-mono lw-muted lw-ellipsis" style={{ padding: '4px 8px 6px', fontSize: 11.5 }} title={snapshot.vaultRoot}>{snapshot.vaultRoot}</div>
                  {otherRecentDirs.length > 0 && (
                    <>
                      <div className="lw-divider" style={{ margin: '4px 0' }} />
                      <div className="lw-muted" style={{ padding: '3px 8px', fontSize: 11.5 }}>切换知识库</div>
                      {otherRecentDirs.map((dir) => (
                        <button key={dir} type="button" className="lw-menu-item" onClick={() => { setVaultMenuOpen(false); void runAction(() => api.openVault(dir), { reloadSettings: true }) }}>
                          <span className="lw-ellipsis" style={{ flex: 1 }}>{folderBasename(dir)}</span>
                        </button>
                      ))}
                    </>
                  )}
                  <div className="lw-divider" style={{ margin: '4px 0' }} />
                  <button type="button" className="lw-menu-item" onClick={() => { setVaultMenuOpen(false); setSwitchingVault(true) }}>
                    <IconPlus size={13} /><span>新建 / 打开其他库</span>
                  </button>
                </div>
              )}
            </div>
          ) : <span className="lw-brand-name">Life Wiki</span>}
        </div>

        {snapshot && !showOnboarding ? (
          <nav className="lw-nav" aria-label="主导航">
            {NAV_ITEMS.map(([key, label]) => (
              <button key={key} type="button" className={`lw-nav-item ${activeTab === key ? 'active' : ''}`}
                onClick={() => {
                  if (key === 'projects' && activeTab === 'projects') setProjectsResetSignal((n) => n + 1)
                  else if (key === 'knowledge' && activeTab === 'knowledge') setKnowledgeResetSignal((n) => n + 1)
                  if (key === 'knowledge' && knowledgeLoadedVaultRef.current !== snapshot.vaultRoot) {
                    void fetchSnapshot(selectedDate, selectedWeek, false, false)
                  }
                  setActiveTab(key)
                }}>
                {label}
              </button>
            ))}
          </nav>
        ) : <div />}

        <div className="lw-header-right">
          {snapshot && !showOnboarding && (
            <>
              <button type="button" className="lw-icon-btn" title="收件箱" onClick={() => setInboxOpen(true)}>
                <IconInbox size={15} />{pendingInboxCount > 0 && <span className="lw-num">{pendingInboxCount}</span>}
              </button>
              {snapshot.git.isRepo && (
                <button type="button" className="lw-icon-btn"
                  title={snapshot.git.dirtyCount > 0 ? `提交 Git 快照（${snapshot.git.dirtyCount} 处改动）` : '本地 Git 已同步'}
                  onClick={() => void runAction(async () => { showToast((await api.commitSnapshot()).summary) })}>
                  <IconGit size={15} />{snapshot.git.dirtyCount > 0 && <span className="lw-dot" />}
                </button>
              )}
              <button type="button" className="lw-icon-btn" title="刷新本地文件" onClick={() => void fetchSnapshot(selectedDate, selectedWeek, false, false)}>
                <IconRefresh size={14} />
              </button>
              <button type="button" className="lw-icon-btn" title="设置" onClick={() => setSettingsOpen(true)}>
                <IconSettings size={15} />
              </button>
            </>
          )}
        </div>
      </header>

      {initialLoading && !snapshot ? (
        <div className="lw-onboard-wrap"><div className="lw-muted">加载中…</div></div>
      ) : showOnboarding && settings ? (
        <OnboardingView settings={settings} canCancel={Boolean(settings.dataDir)} onCancel={() => setSwitchingVault(false)}
          onVaultReady={async () => {
            const w = formatIsoWeek(new Date())
            setSwitchingVault(false); setSelectedWeek(w); knowledgeLoadedVaultRef.current = null
            await fetchSnapshot(selectedDate, w, true, activeTab !== 'knowledge')
          }} />
      ) : error && !snapshot ? (
        <div className="lw-onboard-wrap">
          <div className="lw-onboard-card">
            <div style={{ color: 'var(--lw-danger)', fontSize: 13.5 }}>{error}</div>
            <div className="lw-row">
              <button type="button" className="lw-btn lw-btn-primary" onClick={() => void fetchSnapshot(selectedDate, selectedWeek, true, false)}>重试</button>
              <button type="button" className="lw-btn" onClick={() => setSwitchingVault(true)}>切换目录</button>
            </div>
          </div>
        </div>
      ) : snapshot ? (
        <main key={snapshot.vaultRoot} className="lw-main">
          {activeTab === 'today' && <TodayView snapshot={snapshot} selectedDate={selectedDate} onDateChange={setSelectedDate} onOpenFile={(p) => setDrawerFile({ path: p })} onJumpToDiary={() => setActiveTab('diary')} onRunAction={runAction} />}
          {activeTab === 'projects' && <ProjectsView snapshot={snapshot} resetSignal={projectsResetSignal} onOpenFile={(p, o) => setDrawerFile({ path: p, edit: o?.edit })} onRunAction={runAction} />}
          {activeTab === 'diary' && <DiaryView snapshot={snapshot} defaultDate={selectedDate} onOpenFile={(p, o) => setDrawerFile({ path: p, edit: o?.edit })} onRunAction={runAction} />}
          {activeTab === 'review' && <ReviewView snapshot={snapshot} selectedWeek={selectedWeek} onWeekChange={setSelectedWeek} onOpenFile={(p, o) => setDrawerFile({ path: p, edit: o?.edit })} onRunAction={runAction} />}
          {activeTab === 'knowledge' && <KnowledgeView snapshot={snapshot} resetSignal={knowledgeResetSignal} onOpenFile={(p, o) => setDrawerFile({ path: p, edit: o?.edit })} onRunAction={runAction} />}
        </main>
      ) : null}

      {inboxOpen && snapshot && <InboxDrawer snapshot={snapshot} selectedDate={selectedDate} onClose={() => setInboxOpen(false)} onOpenFile={(p, o) => setDrawerFile({ path: p, edit: o?.edit })} onRunAction={runAction} />}
      {drawerFile && <FileDrawer relPath={drawerFile.path} initialEdit={Boolean(drawerFile.edit)} onClose={() => setDrawerFile(null)} onSaved={() => fetchSnapshot(selectedDate, selectedWeek, false, activeTab !== 'knowledge')} onToast={showToast} />}
      {settingsOpen && settings && snapshot && <SettingsModal settings={settings} snapshot={snapshot} onClose={() => setSettingsOpen(false)} onSwitchVault={() => setSwitchingVault(true)} onOpenFile={(p) => setDrawerFile({ path: p })} onRunAction={runAction} />}
      {toast && <div className={`lw-toast ${toast.isError ? 'lw-toast-err' : ''}`}>{toast.text}</div>}
    </div>
  )
}
