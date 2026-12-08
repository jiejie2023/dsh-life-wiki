import React, { useEffect, useRef, useState } from 'react'
import type { IdeaSummary } from '../../shared/types.ts'
import type { RunActionFn } from '../App.tsx'
import { api } from '../api.ts'
import { applyIdeaSections, parseIdeaSections, type IdeaEvaluation, type IdeaVerdict } from '../ideaMarkdown.ts'
import { AutoTextarea } from '../ui.tsx'
import { IconChevronLeft, IconFile } from './Icons.tsx'

interface IdeaDetailViewProps {
  idea: IdeaSummary; todayIso: string; onBack: () => void
  onPromote: (idea: IdeaSummary) => void; onCancel: (idea: IdeaSummary) => void
  onOpenFile: (relPath: string) => void; onRunAction: RunActionFn
}

const MOTIVATION_FIELDS: ReadonlyArray<[keyof Pick<IdeaEvaluation, 'why' | 'ifNot' | 'cost' | 'realChange'>, string, string]> = [
  ['why', '为什么想做', '是什么触动了你，想解决什么问题…'],
  ['ifNot', '不做会怎样', '放着不做会有真实损失，还是其实无所谓…'],
  ['cost', '要付出什么', '大概需要多少时间、精力或成本…'],
  ['realChange', '做完能带来什么真实变化', '做完后生活或工作里会多出什么可检验的变化…'],
]

export function IdeaDetailView({ idea, todayIso, onBack, onPromote, onCancel, onOpenFile, onRunAction }: IdeaDetailViewProps) {
  const [rawContent, setRawContent] = useState<string | null>(null)
  const [draft, setDraft] = useState<IdeaEvaluation | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const dirtyRef = useRef(false)
  const rawRef = useRef<string | null>(null)
  const draftRef = useRef<IdeaEvaluation | null>(null)

  useEffect(() => {
    let alive = true
    setLoading(true); dirtyRef.current = false
    api.readFile(idea.relPath)
      .then((res) => { if (!alive) return; const p = parseIdeaSections(res.content); setRawContent(res.content); rawRef.current = res.content; setDraft(p); draftRef.current = p })
      .catch(() => { if (!alive) return; const e = parseIdeaSections(''); setRawContent(''); rawRef.current = ''; setDraft(e); draftRef.current = e })
      .finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [idea.relPath])

  const updateDraft = (patch: Partial<IdeaEvaluation>) => setDraft((prev) => {
    if (!prev) return prev
    const next = { ...prev, ...patch }
    draftRef.current = next; dirtyRef.current = true
    return next
  })

  const flushSave = async (override?: IdeaEvaluation) => {
    const base = rawRef.current, cur = override ?? draftRef.current
    if (base === null || !cur || (!override && !dirtyRef.current)) return
    const nextContent = applyIdeaSections(base, cur, todayIso)
    if (nextContent === base) { dirtyRef.current = false; return }
    dirtyRef.current = false; setSaving(true)
    try {
      const ok = await onRunAction(async () => { await api.writeFile(idea.relPath, nextContent, base); rawRef.current = nextContent; setRawContent(nextContent) })
      if (!ok) dirtyRef.current = true
      return ok
    } finally { setSaving(false) }
  }

  const handleBack = async () => { if (await flushSave() !== false) onBack() }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('.lw-backdrop')) return
      e.preventDefault(); void handleBack()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  return (
    <div className="lw-canvas">
      <div className="lw-between">
        <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" style={{ marginLeft: -6, paddingLeft: 4, gap: 4 }} onClick={() => void handleBack()}>
          <IconChevronLeft size={15} />项目
        </button>
        <div className="lw-row" style={{ gap: 6 }}>
          {saving && <span className="lw-muted" style={{ marginRight: 4 }}>保存中…</span>}
          <button type="button" className="lw-btn lw-btn-sm lw-btn-ghost" onClick={async () => { await flushSave(); onCancel(idea) }}>放弃</button>
          <button type="button" className="lw-btn lw-btn-sm lw-btn-primary" onClick={async () => { await flushSave(); onPromote(idea) }}>立项</button>
          <button type="button" className="lw-icon-btn" title="打开 Markdown 原文" onClick={async () => { await flushSave(); onOpenFile(idea.relPath) }}><IconFile size={15} /></button>
        </div>
      </div>

      <div className="lw-row" style={{ gap: 11 }}>
        <span style={{ width: 20, height: 20, borderRadius: '50%', border: '1.6px dashed var(--lw-muted)', flexShrink: 0 }} />
        <h1 className="lw-h1">{idea.name}</h1>
      </div>

      {loading || !draft || rawContent === null ? <div className="lw-muted">读取中…</div> : (
        <div className="lw-stack" style={{ gap: 26 }}>
          <section className="lw-idea-section">
            <div className="lw-section-head"><h2 className="lw-section-title">想法</h2></div>
            <AutoTextarea value={draft.idea} onChange={(v) => updateDraft({ idea: v })} onBlur={() => void flushSave()} placeholder="一句话：我想做什么…" />
          </section>
          <section className="lw-idea-section">
            <div className="lw-section-head"><h2 className="lw-section-title">动机</h2></div>
            <div className="lw-stack" style={{ gap: 14 }}>
              {MOTIVATION_FIELDS.map(([key, label, ph]) => (
                <div key={key}>
                  <div className="lw-idea-q">{label}</div>
                  <AutoTextarea value={draft[key]} onChange={(v) => updateDraft({ [key]: v })} onBlur={() => void flushSave()} placeholder={ph} />
                </div>
              ))}
            </div>
          </section>
          <section className="lw-idea-section">
            <div className="lw-section-head"><h2 className="lw-section-title">认知</h2></div>
            <AutoTextarea value={draft.cognition} onChange={(v) => updateDraft({ cognition: v })} onBlur={() => void flushSave()} placeholder="这件事是什么、难在哪、大概要花多久…" />
          </section>
          <section className="lw-idea-section">
            <div className="lw-section-head">
              <h2 className="lw-section-title">判断</h2>
              <div className="lw-row" style={{ gap: 4 }}>
                {([['做', 'active-go'], ['再想想', 'active-think'], ['不做', 'active-no']] as Array<[IdeaVerdict, string]>).map(([v, cls]) => (
                  <button key={v} type="button" className={`lw-verdict-btn ${draft.verdict === v ? cls : ''}`} onClick={() => {
                    const next: IdeaEvaluation = { ...draft, verdict: v, judgmentDate: todayIso }
                    setDraft(next); draftRef.current = next; dirtyRef.current = true; void flushSave(next)
                  }}>{v}</button>
                ))}
              </div>
            </div>
            <AutoTextarea value={draft.judgmentReason} onChange={(v) => updateDraft({ judgmentReason: v })} onBlur={() => void flushSave()} placeholder="写下你的判断理由…" />
          </section>
        </div>
      )}
    </div>
  )
}
