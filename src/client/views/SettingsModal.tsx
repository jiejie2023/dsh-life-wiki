import React, { useState } from 'react'
import type { BoardSnapshot, PluginUpdateInfo, VaultSettings } from '../../shared/types.ts'
import type { RunActionFn } from '../App.tsx'
import { api } from '../api.ts'
import { Modal } from '../ui.tsx'

interface SettingsModalProps {
  settings: VaultSettings; snapshot: BoardSnapshot
  updateInfo?: PluginUpdateInfo | null; checkingUpdate?: boolean
  onClose: () => void; onSwitchVault: () => void; onOpenFile: (relPath: string) => void
  onOpenUpdate?: () => void; onCheckUpdate?: () => void; onRunAction: RunActionFn
}

export function SettingsModal({
  settings, snapshot, updateInfo, checkingUpdate, onClose, onSwitchVault, onOpenFile, onOpenUpdate, onCheckUpdate, onRunAction,
}: SettingsModalProps) {
  const [areas, setAreas] = useState<string[]>(snapshot.areas)
  const [newArea, setNewArea] = useState('')
  const [cleanupMessage, setCleanupMessage] = useState('')
  const [confirmClear, setConfirmClear] = useState(false)

  const areasChanged = JSON.stringify(areas) !== JSON.stringify(snapshot.areas)
  const otherRecent = settings.recentDirs.filter((d) => d.toLowerCase() !== snapshot.vaultRoot.toLowerCase())

  return (
    <Modal title="设置" onClose={onClose}>
      <div className="lw-stack" style={{ gap: 20 }}>
        <div className="lw-stack" style={{ gap: 8 }}>
          <div className="lw-between">
            <span className="lw-field-label" style={{ margin: 0 }}>本地知识库</span>
            <button type="button" className="lw-btn lw-btn-sm" onClick={() => { onClose(); onSwitchVault() }}>新建 / 切换</button>
          </div>
          <div className="lw-mono" style={{ fontSize: 12.5, color: 'var(--lw-text-2)', padding: '7px 10px', borderRadius: 7, background: 'var(--lw-subtle)', wordBreak: 'break-all' }}>{snapshot.vaultRoot}</div>
          <div className="lw-row" style={{ gap: 4 }}>
            {(['system/schema.md', 'system/design.md'] as const).map((rel) => (
              <button key={rel} type="button" className="lw-btn lw-btn-sm lw-btn-ghost" onClick={() => { onClose(); onOpenFile(rel) }}>{rel.split('/')[1]}</button>
            ))}
          </div>
        </div>

        {otherRecent.length > 0 && (
          <div className="lw-stack" style={{ gap: 6 }}>
            <span className="lw-field-label" style={{ margin: 0 }}>最近打开</span>
            {otherRecent.map((dir) => (
              <div key={dir} className="lw-between">
                <span className="lw-mono lw-muted" style={{ wordBreak: 'break-all' }}>{dir}</span>
                <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost"
                  onClick={() => void onRunAction(async () => { await api.openVault(dir); onClose() }, { reloadSettings: true })}>切换</button>
              </div>
            ))}
          </div>
        )}

        {cleanupMessage && <p role="status">{cleanupMessage}</p>}
        {snapshot.hasSampleData && (
          <div className="lw-between" style={{ padding: '10px 12px', borderRadius: 8, background: 'var(--lw-subtle)' }}>
            <span style={{ fontSize: 13 }}>示例数据</span>
            {!confirmClear ? (
              <button type="button" className="lw-btn lw-btn-sm lw-btn-danger" onClick={() => setConfirmClear(true)}>清空示例</button>
            ) : (
              <div className="lw-row" style={{ gap: 6 }}>
                <button type="button" className="lw-btn lw-btn-sm lw-btn-danger" onClick={() => void onRunAction(async () => {
                  const res = await api.clearSampleData()
                  setCleanupMessage(`已清理 ${res.removedCount} 个示例文件，保留 ${res.skippedCount} 个文件。`)
                  setConfirmClear(false)
                })}>确认清空</button>
                <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" onClick={() => setConfirmClear(false)}>取消</button>
              </div>
            )}
          </div>
        )}

        <div className="lw-stack" style={{ gap: 8 }}>
          <span className="lw-field-label" style={{ margin: 0 }}>领域</span>
          <div className="lw-row" style={{ gap: 6 }}>
            {areas.map((a) => (
              <span key={a} className="lw-tag" style={{ padding: '3px 8px', fontSize: 12.5 }}>
                {a}
                {areas.length > 1 && <button type="button" style={{ border: 'none', background: 'transparent', color: 'var(--lw-muted)', cursor: 'pointer', padding: '0 0 0 3px', lineHeight: 1 }} onClick={() => setAreas(areas.filter((x) => x !== a))}>×</button>}
              </span>
            ))}
          </div>
          <form className="lw-row" onSubmit={(e) => { e.preventDefault(); const c = newArea.trim(); if (c && !areas.includes(c)) { setAreas([...areas, c]); setNewArea('') } }}>
            <input className="lw-input" style={{ flex: 1 }} value={newArea} onChange={(e) => setNewArea(e.target.value)} placeholder="新增领域…" />
            <button type="submit" className="lw-btn lw-btn-sm" disabled={!newArea.trim()}>添加</button>
          </form>
          {areasChanged && (
            <div className="lw-row">
              <button type="button" className="lw-btn lw-btn-sm lw-btn-primary" onClick={() => void onRunAction(() => api.updateAreas(areas), { toast: '已保存' })}>保存领域</button>
            </div>
          )}
        </div>

        <div className="lw-divider" />
        <div className="lw-between" style={{ gap: 10 }}>
          <div className="lw-stack" style={{ gap: 2 }}>
            <div className="lw-row" style={{ gap: 6 }}>
              <span className="lw-field-label" style={{ margin: 0 }}>插件版本</span>
              {updateInfo && (
                <span className="lw-mono" style={{ fontSize: 12.5, color: 'var(--lw-text)' }}>v{updateInfo.currentVersion}</span>
              )}
              {updateInfo && (
                <span className="lw-tag">{updateInfo.installMode === 'package' ? '正式包' : updateInfo.installMode === 'linked' ? '开发软链' : '未识别'}</span>
              )}
            </div>
            <span className="lw-muted" style={{ fontSize: 12 }}>
              {checkingUpdate
                ? '正在检查 GitHub Releases…'
                : updateInfo?.pendingRestartVersion
                  ? `已更新至 v${updateInfo.pendingRestartVersion}，重启 DSH 后生效`
                  : updateInfo?.checkError
                    ? updateInfo.checkError
                    : updateInfo?.updateAvailable && updateInfo.latestVersion
                      ? `发现新版本 v${updateInfo.latestVersion}`
                      : updateInfo
                        ? '当前已是最新版本'
                        : '可从 GitHub Releases 检查更新'}
            </span>
          </div>
          <div className="lw-row" style={{ gap: 6 }}>
            {onCheckUpdate && (
              <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" disabled={checkingUpdate} onClick={onCheckUpdate}>
                {checkingUpdate ? '检查中…' : '检查更新'}
              </button>
            )}
            {onOpenUpdate && (
              <button
                type="button"
                className={`lw-btn lw-btn-sm ${updateInfo?.updateAvailable && !updateInfo.pendingRestartVersion ? 'lw-btn-primary' : ''}`}
                onClick={onOpenUpdate}
              >
                {updateInfo?.pendingRestartVersion ? '查看' : updateInfo?.updateAvailable ? '更新' : '详情'}
              </button>
            )}
          </div>
        </div>
      </div>
    </Modal>
  )
}
