import React, { useEffect, useMemo, useState } from 'react'
import type { DirectoryBrowseResult, DirectoryInspection, VaultSettings } from '../../shared/types.ts'
import { api, hasNativeDirectoryPicker, pickNativeDirectory } from '../api.ts'
import { IconFolder } from '../components/Icons.tsx'
import { folderBasename, Modal } from '../ui.tsx'

interface OnboardingViewProps {
  settings: VaultSettings; canCancel?: boolean; onCancel?: () => void; onVaultReady: () => Promise<void>
}

function joinClientPath(parent: string, child: string): string {
  const p = parent.trim().replace(/[\\/]+$/, ''), c = child.trim().replace(/[<>:"/\\|?*\x00-\x1F]/g, '').trim()
  if (!p || !c) return ''
  return `${p}${p.includes('\\') || /^[a-zA-Z]:/.test(p) ? '\\' : '/'}${c}`
}

export function OnboardingView({ settings, canCancel, onCancel, onVaultReady }: OnboardingViewProps) {
  const [mode, setMode] = useState<'create' | 'open'>('create')
  const [vaultName, setVaultName] = useState('')
  const [parentDir, setParentDir] = useState(settings.defaultParentDir)
  const [withSample, setWithSample] = useState(true)
  const [initGit, setInitGit] = useState(true)
  const [openDir, setOpenDir] = useState(settings.dataDir ?? '')
  const [inspection, setInspection] = useState<DirectoryInspection | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [browserOpen, setBrowserOpen] = useState(false)
  const [browseData, setBrowseData] = useState<DirectoryBrowseResult | null>(null)
  const [browsePathInput, setBrowsePathInput] = useState('')
  const [browsing, setBrowsing] = useState(false)
  const nativePicker = hasNativeDirectoryPicker()

  const computedTarget = useMemo(() => (mode === 'create' ? joinClientPath(parentDir, vaultName) : openDir.trim()), [mode, parentDir, vaultName, openDir])

  useEffect(() => {
    if (!computedTarget) { setInspection(null); return }
    const t = setTimeout(() => { api.inspectDirectory(computedTarget).then((r) => { setInspection(r); setError(null) }).catch(() => setInspection(null)) }, 200)
    return () => clearTimeout(t)
  }, [computedTarget])

  const navigateBrowser = async (target?: string) => {
    setBrowsing(true)
    try { const r = await api.browseDirectories(target); setBrowseData(r); setBrowsePathInput(r.currentPath) } finally { setBrowsing(false) }
  }

  const pickFolder = async () => {
    if (nativePicker) { const p = await pickNativeDirectory(); if (p) (mode === 'create' ? setParentDir : setOpenDir)(p); return }
    setBrowserOpen(true); void navigateBrowser(mode === 'create' ? parentDir : openDir || settings.defaultParentDir)
  }

  const runBusy = async (fn: () => Promise<void>) => {
    setBusy(true); setError(null)
    try { await fn(); await onVaultReady() }
    catch (err) { setError(err instanceof Error ? err.message : String(err)) }
    finally { setBusy(false) }
  }

  const handleCreate = (e: React.FormEvent) => {
    e.preventDefault()
    if (!vaultName.trim()) { setError('请先给知识库起个名字'); return }
    if (!parentDir.trim()) { setError('请选择要存放的位置'); return }
    void runBusy(async () => { await api.initVault({ parentDir: parentDir.trim(), vaultName: vaultName.trim(), withSample, initGit }) })
  }
  const handleOpenExisting = (dir: string) => { if (dir.trim()) void runBusy(async () => { await api.openVault(dir.trim()) }) }

  const conflictNonVault = mode === 'create' && Boolean(inspection?.exists && !inspection.isEmpty && !inspection.looksLikeVault)
  const conflictVault = mode === 'create' && Boolean(inspection?.exists && inspection.looksLikeVault)
  const setPicked = (p: string) => { (mode === 'create' ? setParentDir : setOpenDir)(p); setBrowserOpen(false) }

  return (
    <div className="lw-onboard-wrap">
      <div className="lw-onboard-card">
        <div className="lw-between">
          <div><h1 className="lw-h1">Life Wiki</h1><div className="lw-muted" style={{ marginTop: 4 }}>本地优先的 Markdown 个人项目与知识库</div></div>
          {canCancel && onCancel && <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" onClick={onCancel}>返回</button>}
        </div>

        <div className="lw-subtabs">
          {([['create', '新建知识库'], ['open', '打开已有库']] as const).map(([m, label]) => (
            <button key={m} type="button" className={`lw-subtab ${mode === m ? 'active' : ''}`} onClick={() => { setMode(m); setError(null) }}>{label}</button>
          ))}
        </div>

        {mode === 'create' ? (
          <form className="lw-stack" style={{ gap: 16 }} onSubmit={handleCreate}>
            <div>
              <label className="lw-field-label">知识库名称</label>
              <input className="lw-input" value={vaultName} onChange={(e) => { setVaultName(e.target.value); setError(null) }} placeholder="例如：我的知识库、Life Wiki" autoFocus />
            </div>
            <div>
              <label className="lw-field-label">存放位置（将在此目录下自动新建同名文件夹）</label>
              <div className="lw-row">
                <input className="lw-input lw-mono" style={{ flex: 1 }} value={parentDir} onChange={(e) => setParentDir(e.target.value)} placeholder={settings.defaultParentDir} />
                <button type="button" className="lw-btn" disabled={busy} onClick={() => void pickFolder()}>选择文件夹</button>
                {nativePicker && <button type="button" className="lw-btn lw-btn-ghost" disabled={busy} onClick={() => { setBrowserOpen(true); void navigateBrowser(parentDir) }}>浏览</button>}
              </div>
              {computedTarget && <div className="lw-muted lw-mono" style={{ marginTop: 6, wordBreak: 'break-all' }}>将创建在：{computedTarget}</div>}
            </div>
            {conflictVault && (
              <div className="lw-between" style={{ fontSize: 13 }}>
                <span style={{ color: 'var(--lw-accent-text)' }}>该位置已存在同名知识库，可以直接打开</span>
                <button type="button" className="lw-btn lw-btn-sm lw-btn-accent" disabled={busy} onClick={() => handleOpenExisting(computedTarget)}>直接打开</button>
              </div>
            )}
            {conflictNonVault && <div style={{ fontSize: 13, color: 'var(--lw-warn)' }}>该位置已存在同名非空文件夹，请换一个名称或存放位置。</div>}
            <div className="lw-row" style={{ gap: 18 }}>
              <label className="lw-row" style={{ fontSize: 13, color: 'var(--lw-text-2)', cursor: 'pointer', gap: 6 }}>
                <input type="checkbox" checked={withSample} onChange={(e) => setWithSample(e.target.checked)} style={{ accentColor: 'var(--lw-accent)' }} />带示例数据（可一键清空）
              </label>
              <label className="lw-row" style={{ fontSize: 13, color: 'var(--lw-text-2)', cursor: 'pointer', gap: 6 }}>
                <input type="checkbox" checked={initGit} onChange={(e) => setInitGit(e.target.checked)} style={{ accentColor: 'var(--lw-accent)' }} />初始化 Git
              </label>
            </div>
            {error && <div style={{ color: 'var(--lw-danger)', fontSize: 13 }}>{error}</div>}
            <div className="lw-row">
              <button type="submit" className="lw-btn lw-btn-primary" disabled={busy || !vaultName.trim() || !parentDir.trim() || conflictNonVault || conflictVault}>{busy ? '正在创建…' : '创建知识库'}</button>
            </div>
          </form>
        ) : (
          <div className="lw-stack" style={{ gap: 16 }}>
            <div>
              <label className="lw-field-label">选择已有的知识库文件夹</label>
              <div className="lw-row">
                <input className="lw-input lw-mono" style={{ flex: 1 }} value={openDir} onChange={(e) => setOpenDir(e.target.value)} placeholder={settings.defaultSuggestedDir} autoFocus />
                <button type="button" className="lw-btn" disabled={busy} onClick={() => void pickFolder()}>选择文件夹</button>
                {nativePicker && <button type="button" className="lw-btn lw-btn-ghost" disabled={busy} onClick={() => { setBrowserOpen(true); void navigateBrowser(openDir || settings.defaultParentDir) }}>浏览</button>}
              </div>
            </div>
            {inspection && <div className="lw-meta">{inspection.looksLikeVault ? '已识别为标准知识库，直接打开不会覆盖原文件。' : inspection.exists ? '未检测到标准目录，仍可直接打开或切换到「新建知识库」。' : '该目录不存在。'}</div>}
            {error && <div style={{ color: 'var(--lw-danger)', fontSize: 13 }}>{error}</div>}
            <div className="lw-row">
              <button type="button" className="lw-btn lw-btn-primary" disabled={busy || !openDir.trim() || (inspection !== null && !inspection.exists)} onClick={() => handleOpenExisting(openDir)}>{busy ? '正在打开…' : '打开知识库'}</button>
            </div>
          </div>
        )}

        {settings.recentDirs.length > 0 && (
          <div className="lw-stack" style={{ gap: 4, paddingTop: 12, borderTop: '1px solid var(--lw-border)' }}>
            <div className="lw-muted" style={{ marginBottom: 2 }}>最近打开</div>
            {settings.recentDirs.map((dir) => (
              <div key={dir} className="lw-item-row" style={{ cursor: 'pointer', alignItems: 'center', padding: '7px 10px' }} onClick={() => handleOpenExisting(dir)}>
                <IconFolder size={14} /><span style={{ fontWeight: 500, fontSize: 13.5 }}>{folderBasename(dir)}</span>
                <span className="lw-mono lw-muted lw-ellipsis" style={{ flex: 1, textAlign: 'right' }}>{dir}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      {browserOpen && (
        <Modal title={mode === 'create' ? '选择存放位置' : '选择知识库文件夹'} onClose={() => setBrowserOpen(false)}
          footer={<><button type="button" className="lw-btn lw-btn-ghost" onClick={() => setBrowserOpen(false)}>取消</button><button type="button" className="lw-btn lw-btn-primary" disabled={!browseData} onClick={() => browseData && setPicked(browseData.currentPath)}>选当前目录</button></>}>
          <form className="lw-row" onSubmit={(e) => { e.preventDefault(); void navigateBrowser(browsePathInput) }}>
            <input className="lw-input lw-mono" style={{ flex: 1 }} value={browsePathInput} onChange={(e) => setBrowsePathInput(e.target.value)} />
            {browseData?.parentPath && <button type="button" className="lw-btn lw-btn-sm" onClick={() => void navigateBrowser(browseData.parentPath!)}>上一级</button>}
          </form>
          <div className="lw-dir-list">
            {browsing ? <div style={{ padding: 14 }} className="lw-muted">读取中…</div>
              : !browseData || browseData.entries.length === 0 ? <div style={{ padding: 14 }} className="lw-muted">无子文件夹</div>
              : browseData.entries.map((entry) => (
                <div key={entry.path} className="lw-dir-row" onClick={() => void navigateBrowser(entry.path)}>
                  <span className="lw-row" style={{ gap: 8 }}><IconFolder size={14} />{entry.name}</span>
                  <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" onClick={(e) => { e.stopPropagation(); setPicked(entry.path) }}>选此目录</button>
                </div>
              ))}
          </div>
        </Modal>
      )}
    </div>
  )
}
