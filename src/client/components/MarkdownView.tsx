import React from 'react'
import { rawFileUrl } from '../api.ts'

interface MarkdownViewProps {
  content: string; baseRelPath?: string; hideFrontmatter?: boolean
  onOpenImage?: (src: string) => void; onOpenFile?: (relPath: string) => void
}

function resolveVaultRelPath(baseRelPath: string | undefined, target: string): string | null {
  const clean = target.trim().replace(/^<|>$/g, '').split('#')[0]?.trim() ?? ''
  if (!clean || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(clean)) return null
  const norm = clean.replace(/\\/g, '/')
  if (/^(?:raw|projects|wiki|system)\//.test(norm)) return norm
  const segs = baseRelPath ? baseRelPath.replace(/\\/g, '/').split('/').slice(0, -1) : []
  for (const p of norm.split('/')) {
    if (!p || p === '.') continue
    if (p === '..') { if (!segs.length) return null; segs.pop() } else segs.push(p)
  }
  return segs.length ? segs.join('/') : null
}

function resolveAsset(baseRelPath: string | undefined, target: string): string {
  const c = target.trim().replace(/^<|>$/g, '')
  if (/^https?:\/\//i.test(c) || c.startsWith('data:')) return c
  const r = resolveVaultRelPath(baseRelPath, c)
  return r ? rawFileUrl(r) : c
}

function renderInline(
  rawText: string, baseRelPath?: string,
  opts?: { compact?: boolean; onOpenImage?: (src: string) => void; onOpenFile?: (rel: string) => void },
): React.ReactNode[] {
  const text = rawText.replace(/<\/?font\b[^>]*>/gi, '')
  const nodes: React.ReactNode[] = []
  const re = opts?.compact
    ? /\[([^\]]+)\]\(([^)]+)\)|`([^`]+)`|\*\*([^*]+)\*\*/g
    : /!\[([^\]]*)\]\(([^)]+)\)|\[([^\]]+)\]\(([^)]+)\)|`([^`]+)`|\*\*([^*]+)\*\*|\*([^*]+)\*/g
  let last = 0, m: RegExpExecArray | null, k = 0
  const codeCls = opts?.compact ? 'lw-inline-code' : undefined
  const linkCls = opts?.compact ? 'lw-inline-link' : undefined
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) nodes.push(text.slice(last, m.index))
    const imgAlt = opts?.compact ? undefined : m[1], imgSrc = opts?.compact ? undefined : m[2]
    const lnkLabel = opts?.compact ? m[1] : m[3], lnkHref = opts?.compact ? m[2] : m[4]
    const code = opts?.compact ? m[3] : m[5], bold = opts?.compact ? m[4] : m[6], italic = opts?.compact ? undefined : m[7]
    if (imgAlt !== undefined && imgSrc !== undefined) {
      const src = resolveAsset(baseRelPath, imgSrc)
      nodes.push(<img key={k++} src={src} alt={imgAlt} onClick={() => opts?.onOpenImage?.(src)} style={opts?.onOpenImage ? { cursor: 'zoom-in' } : undefined} />)
    } else if (lnkLabel !== undefined && lnkHref !== undefined) {
      const href = lnkHref.trim().replace(/^<|>$/g, '')
      if (/^https?:\/\//i.test(href)) {
        nodes.push(<a key={k++} href={href} target="_blank" rel="noreferrer" className={linkCls} onClick={(e) => e.stopPropagation()}>{lnkLabel}</a>)
      } else {
        const res = resolveVaultRelPath(baseRelPath, href)
        if (opts?.onOpenFile && res && /\.(md|txt|json|yml|yaml)$/i.test(res)) {
          nodes.push(<button key={k++} type="button" className="lw-md-link" title={res} onClick={(e) => { e.stopPropagation(); opts.onOpenFile!(res) }}>{lnkLabel}</button>)
        } else nodes.push(<code key={k++} className={codeCls}>{lnkLabel}</code>)
      }
    } else if (code !== undefined) nodes.push(<code key={k++} className={codeCls}>{code}</code>)
    else if (bold !== undefined) nodes.push(<strong key={k++}>{bold}</strong>)
    else if (italic !== undefined) nodes.push(<em key={k++}>{italic}</em>)
    last = re.lastIndex
  }
  if (last < text.length) nodes.push(text.slice(last))
  return nodes
}

export const InlineText = ({ text, baseRelPath, onOpenFile }: { text: string; baseRelPath?: string; onOpenFile?: (relPath: string) => void }) =>
  <>{renderInline(text, baseRelPath, { compact: true, onOpenFile })}</>

const isTableSep = (l: string) => l.includes('-') && /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?$/.test(l.trim())
const splitRow = (l: string) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim())

export function MarkdownView({ content, baseRelPath, hideFrontmatter, onOpenImage, onOpenFile }: MarkdownViewProps) {
  const norm = content.replace(/\r\n/g, '\n')
  let body = norm
  const meta: Array<[string, string]> = []
  const fm = norm.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/)
  if (fm) {
    for (const l of fm[1]!.split('\n')) { const i = l.indexOf(':'); if (i > 0 && l.slice(i + 1).trim()) meta.push([l.slice(0, i).trim(), l.slice(i + 1).trim()]) }
    body = fm[2] ?? ''
  }
  const inl = (s: string) => renderInline(s, baseRelPath, { onOpenImage, onOpenFile })
  const lines = body.split('\n'), blocks: React.ReactNode[] = []
  let i = 0, bk = 0
  while (i < lines.length) {
    const t = lines[i]!.trim()
    if (!t) { i += 1; continue }
    if (t.startsWith('```')) {
      const code: string[] = []; i += 1
      while (i < lines.length && !lines[i]!.trim().startsWith('```')) { code.push(lines[i]!); i += 1 }
      i += 1; blocks.push(<pre key={bk++}><code>{code.join('\n')}</code></pre>); continue
    }
    if (t.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1]!)) {
      const hdrs = splitRow(t), rows: string[][] = []; i += 2
      while (i < lines.length && lines[i]!.trim() && lines[i]!.includes('|')) { rows.push(splitRow(lines[i]!)); i += 1 }
      blocks.push(<div key={bk++} className="lw-md-table-wrap"><table><thead><tr>{hdrs.map((h, ci) => <th key={ci}>{inl(h)}</th>)}</tr></thead><tbody>{rows.map((r, ri) => <tr key={ri}>{hdrs.map((_, ci) => <td key={ci}>{inl(r[ci] ?? '')}</td>)}</tr>)}</tbody></table></div>)
      continue
    }
    const hm = t.match(/^(#{1,4})\s+(.+)$/)
    if (hm) {
      const lvl = hm[1]!.length, c = inl(hm[2]!)
      blocks.push(lvl === 1 ? <h1 key={bk++}>{c}</h1> : lvl === 2 ? <h2 key={bk++}>{c}</h2> : <h3 key={bk++}>{c}</h3>)
      i += 1; continue
    }
    if (/^---+$/.test(t)) { blocks.push(<div key={bk++} className="lw-divider" style={{ margin: '12px 0' }} />); i += 1; continue }
    if (t.startsWith('>')) {
      const q: string[] = []
      while (i < lines.length && lines[i]!.trim().startsWith('>')) { q.push(lines[i]!.trim().replace(/^>\s?/, '').replace(/^\[![a-zA-Z0-9_-]+\][+-]?\s*/, '')); i += 1 }
      blocks.push(<blockquote key={bk++}>{q.map((ql, idx) => <div key={idx} style={idx === 0 && ql.trim() ? { fontWeight: 500, color: 'var(--lw-text)' } : undefined}>{inl(ql)}</div>)}</blockquote>)
      continue
    }
    if (/^[-*]\s+/.test(t)) {
      const items: React.ReactNode[] = []
      while (i < lines.length && /^[-*]\s+/.test(lines[i]!.trim())) {
        const raw = lines[i]!.trim().replace(/^[-*]\s+/, ''), chk = raw.match(/^\[([ xX])\]\s*(.*)$/)
        items.push(chk
          ? <li key={i} style={{ listStyle: 'none', marginLeft: -16 }}><span className="lw-muted" style={{ marginRight: 6 }}>{chk[1]!.toLowerCase() === 'x' ? '✓' : '○'}</span><span className={chk[1]!.toLowerCase() === 'x' ? 'lw-item-done' : undefined}>{inl(chk[2]!)}</span></li>
          : <li key={i}>{inl(raw)}</li>)
        i += 1
      }
      blocks.push(<ul key={bk++}>{items}</ul>); continue
    }
    if (/^\d+\.\s+/.test(t)) {
      const items: React.ReactNode[] = []
      while (i < lines.length && /^\d+\.\s+/.test(lines[i]!.trim())) { items.push(<li key={i}>{inl(lines[i]!.trim().replace(/^\d+\.\s+/, ''))}</li>); i += 1 }
      blocks.push(<ol key={bk++}>{items}</ol>); continue
    }
    const para: string[] = []
    while (i < lines.length && lines[i]!.trim() && !/^(#{1,4}\s|[-*]\s|\d+\.\s|>|```|---+$)/.test(lines[i]!.trim()) && !(lines[i]!.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1]!))) {
      para.push(lines[i]!); i += 1
    }
    blocks.push(<p key={bk++}>{para.map((pl, idx) => <React.Fragment key={idx}>{idx > 0 && <br />}{inl(pl)}</React.Fragment>)}</p>)
  }
  return (
    <div className="lw-md">
      {!hideFrontmatter && meta.length > 0 && <div className="lw-row" style={{ marginBottom: 14, gap: 6 }}>{meta.map(([k, v]) => <span key={k} className="lw-tag">{k}: {v}</span>)}</div>}
      {blocks}
    </div>
  )
}
