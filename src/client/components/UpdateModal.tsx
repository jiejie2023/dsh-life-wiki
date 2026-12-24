import React, { useState } from 'react'
import type { PluginUpdateApplyResult, PluginUpdateInfo } from '../../shared/types.ts'
import { api } from '../api.ts'
import { IconExternal, IconRefresh } from './Icons.tsx'
import { Modal } from '../ui.tsx'

interface UpdateModalProps {
  info: PluginUpdateInfo | null
  checking: boolean
  onClose: () => void
  onCheck: (opts?: { force?: boolean; includePrerelease?: boolean }) => Promise<void>
  onUpdated: (result: PluginUpdateApplyResult) => void
  onToast: (text: string, isError?: boolean) => void
}

function formatBytes(size: number | null): string {
  if (!size || size <= 0) return ''
  if (size < 1024 * 1024) return `${Math.max(1, Math.round(size / 1024))} KB`
  return `${(size / (1024 * 1024)).toFixed(1)} MB`
}

function formatDate(iso: string | null): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function installModeLabel(mode: PluginUpdateInfo['installMode']): string {
  if (mode === 'package') return '正式包'
  if (mode === 'linked') return '开发软链'
  return '未知'
}

export function UpdateModal({ info, checking, onClose, onCheck, onUpdated, onToast }: UpdateModalProps) {
  const [updating, setUpdating] = useState(false)
  const [applyError, setApplyError] = useState<string | null>(null)
  const [applied, setApplied] = useState<PluginUpdateApplyResult | null>(null)

  const handleApply = async () => {
    if (!info?.tagName || updating) return
    setUpdating(true)
    setApplyError(null)
    try {
      const res = await api.applyUpdate({
        tagName: info.tagName,
        includePrerelease: info.includePrerelease,
      })
      setApplied(res)
      onUpdated(res)
      onToast(`已更新至 v${res.installedVersion}，重启 DSH 后生效`)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setApplyError(msg)
      onToast(msg, true)
    } finally {
      setUpdating(false)
    }
  }

  const pendingVer = applied?.installedVersion ?? info?.pendingRestartVersion ?? null
  const releaseUrl = applied?.releaseUrl ?? info?.releaseUrl ?? (info ? `https://github.com/${info.repository}/releases` : null)

  return (
    <Modal title="插件更新" onClose={onClose}>
      <div className="lw-stack" style={{ gap: 16 }}>
        {!info ? (
          <div className="lw-muted">{checking ? '正在检查 GitHub Releases…' : '暂无版本信息'}</div>
        ) : (
          <>
            <div className="lw-update-meta-box">
              <div className="lw-between">
                <div className="lw-stack" style={{ gap: 2 }}>
                  <span className="lw-muted">当前版本</span>
                  <div className="lw-row" style={{ gap: 6 }}>
                    <span className="lw-mono" style={{ fontSize: 14, fontWeight: 600 }}>v{info.currentVersion}</span>
                    <span className="lw-tag">{installModeLabel(info.installMode)}</span>
                  </div>
                </div>
                {pendingVer ? (
                  <div className="lw-stack" style={{ gap: 2, alignItems: 'flex-end' }}>
                    <span className="lw-muted">待重启生效</span>
                    <span className="lw-mono" style={{ fontSize: 14, fontWeight: 600, color: 'var(--lw-success)' }}>v{pendingVer}</span>
                  </div>
                ) : info.latestVersion ? (
                  <div className="lw-stack" style={{ gap: 2, alignItems: 'flex-end' }}>
                    <span className="lw-muted">{info.updateAvailable ? '发现新版本' : '最新 Release'}</span>
                    <span className="lw-mono" style={{ fontSize: 14, fontWeight: 600, color: info.updateAvailable ? 'var(--lw-accent-text)' : 'var(--lw-text-2)' }}>
                      v{info.latestVersion}{info.prerelease ? ' (预发布)' : ''}
                    </span>
                  </div>
                ) : null}
              </div>

              {(info.publishedAt || info.assetSize) && (
                <div className="lw-row lw-muted" style={{ gap: 10, fontSize: 12 }}>
                  {info.publishedAt && <span>发布于 {formatDate(info.publishedAt)}</span>}
                  {info.assetSize && <span>安装包 {formatBytes(info.assetSize)}</span>}
                </div>
              )}
            </div>

            {pendingVer ? (
              <div className="lw-update-banner lw-update-banner-ok" role="status">
                已安装 <strong>v{pendingVer}</strong>。请从系统托盘彻底退出并重启 DSH，让前后端新版本完整生效。
              </div>
            ) : info.checkError ? (
              <div className="lw-update-banner lw-update-banner-err" role="alert">{info.checkError}</div>
            ) : info.updateAvailable ? (
              <>
                {info.installMode === 'linked' && (
                  <div className="lw-update-banner lw-update-banner-warn">
                    当前插件通过本地开发软链加载，为避免覆盖源码，暂不支持在线覆盖更新；请拉取代码构建，或切换为 GitHub 正式包安装。
                  </div>
                )}
                {info.bundleRegistered === false && (
                  <div className="lw-update-banner lw-update-banner-warn">
                    当前 DSH profile 的启用列表尚未包含 <span className="lw-mono">dsh-life-wiki</span>，更新后需在插件管理中启用。
                  </div>
                )}
                {info.releaseNotes && (
                  <div className="lw-stack" style={{ gap: 6 }}>
                    <span className="lw-field-label" style={{ margin: 0 }}>更新说明</span>
                    <div className="lw-release-notes">{info.releaseNotes}</div>
                  </div>
                )}
              </>
            ) : (
              <div className="lw-muted" style={{ fontSize: 13 }}>当前已是最新版本，暂无需更新。</div>
            )}

            {applyError && (
              <div className="lw-update-banner lw-update-banner-err" role="alert">{applyError}</div>
            )}

            <label className="lw-row" style={{ fontSize: 12.5, color: 'var(--lw-text-2)', cursor: 'pointer', gap: 6 }}>
              <input
                type="checkbox"
                checked={info.includePrerelease}
                disabled={checking || updating}
                onChange={(e) => void onCheck({ force: true, includePrerelease: e.target.checked })}
                style={{ accentColor: 'var(--lw-accent)' }}
              />
              包含预发布版本（rc / beta）
            </label>
          </>
        )}

        <div className="lw-between" style={{ gap: 8 }}>
          <div className="lw-row" style={{ gap: 6 }}>
            <button
              type="button"
              className="lw-btn lw-btn-sm"
              disabled={checking || updating}
              onClick={() => { setApplyError(null); void onCheck({ force: true, includePrerelease: info?.includePrerelease }) }}
            >
              <IconRefresh size={13} />
              <span>{checking ? '检查中…' : '重新检查'}</span>
            </button>
            {releaseUrl && (
              <a className="lw-btn lw-btn-sm lw-btn-ghost" href={releaseUrl} target="_blank" rel="noreferrer" style={{ textDecoration: 'none' }}>
                <IconExternal size={13} />
                <span>查看 Release</span>
              </a>
            )}
          </div>

          <div className="lw-row" style={{ gap: 6 }}>
            <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" onClick={onClose}>关闭</button>
            {info?.updateAvailable && !pendingVer && (
              <button
                type="button"
                className="lw-btn lw-btn-sm lw-btn-primary"
                disabled={!info.canAutoUpdate || updating || checking}
                onClick={() => void handleApply()}
              >
                {updating ? '正在下载更新…' : `立即更新至 v${info.latestVersion}`}
              </button>
            )}
          </div>
        </div>
      </div>
    </Modal>
  )
}
