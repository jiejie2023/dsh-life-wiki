import { findSection, getSectionText, replaceSectionBody, splitLines } from '../shared/mdSections.ts'

export type IdeaVerdict = '做' | '再想想' | '不做' | ''

export interface IdeaEvaluation {
  idea: string
  why: string
  ifNot: string
  cost: string
  realChange: string
  extraMotivationLines: string[]
  cognition: string
  verdict: IdeaVerdict
  judgmentReason: string
  judgmentDate: string
}

const MOTIVATION_FIELDS = [
  ['why', '为什么想做'],
  ['ifNot', '不做会怎样'],
  ['cost', '要付出什么'],
  ['realChange', '做完能带来什么真实变化'],
] as const

export function parseIdeaSections(markdown: string): IdeaEvaluation {
  const { lines } = splitLines(markdown)
  const out: IdeaEvaluation = {
    idea: getSectionText(lines, '想法'),
    why: '',
    ifNot: '',
    cost: '',
    realChange: '',
    extraMotivationLines: [],
    cognition: getSectionText(lines, '认知'),
    verdict: '',
    judgmentReason: '',
    judgmentDate: '',
  }

  const motSec = findSection(lines, '动机')
  if (motSec) {
    for (let i = motSec.startLine; i < motSec.endLine; i += 1) {
      const raw = lines[i] ?? ''
      const t = raw.trim()
      if (!t) continue
      let matched = false
      for (const [key, label] of MOTIVATION_FIELDS) {
        const m = new RegExp(`^\\*\\*${label}[：:]?\\*\\*[：:]?\\s*(.*)$`).exec(t)
        if (m) { out[key] = m[1]!.trim(); matched = true; break }
      }
      if (!matched) out.extraMotivationLines.push(raw)
    }
  }

  const rawJudgment = getSectionText(lines, '判断')
  if (rawJudgment) {
    let working = rawJudgment
    const dateMatch = /[（(]\s*(\d{4}-\d{2}-\d{2})\s*[）)]\s*$/.exec(working)
    if (dateMatch) {
      out.judgmentDate = dateMatch[1]!
      working = working.slice(0, dateMatch.index).trim()
    }
    const vm = /^(做|不做|再想想)\s*[：:]\s*(.*)$/.exec(working)
    if (vm) {
      out.verdict = vm[1] as IdeaVerdict
      out.judgmentReason = vm[2]!.replace(/[。.]$/, '').trim()
    } else if (working === '做' || working === '不做' || working === '再想想') {
      out.verdict = working
    } else if (!/^做\s*\/\s*不做\s*\/\s*再想想/.test(working)) {
      out.judgmentReason = working
    }
  }
  return out
}

export function applyIdeaSections(
  originalMarkdown: string,
  draft: IdeaEvaluation,
  todayIso: string,
): string {
  let next = replaceSectionBody(originalMarkdown, '想法', draft.idea.trim() ? draft.idea.trim().split('\n') : [])
  next = replaceSectionBody(next, '动机', [
    ...MOTIVATION_FIELDS.map(([key, label]) => `**${label}：** ${draft[key].trim()}`),
    ...draft.extraMotivationLines,
  ])
  next = replaceSectionBody(next, '认知', draft.cognition.trim() ? draft.cognition.trim().split('\n') : [])
  const v = draft.verdict || '再想想'
  const r = draft.judgmentReason.trim()
  const d = draft.judgmentDate || todayIso
  const line = draft.verdict || r ? `${v}：${r ? `${r.replace(/[。.]$/, '')}。` : ''}（${d}）` : ''
  return replaceSectionBody(next, '判断', line ? [line] : [])
}
