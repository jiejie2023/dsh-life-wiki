import {
  findAnySection,
  findSection,
  getSectionText,
  parseFrontmatter,
  replaceSectionBody,
  splitLines,
  updateFrontmatterFields,
} from '../shared/mdSections.ts'
import type { ReviewStatus } from '../shared/types.ts'

export interface ReviewWeekItem {
  done: boolean | null
  text: string
}

export interface ReviewDraft {
  status: ReviewStatus
  thisWeekItems: ReviewWeekItem[]
  totalHoursLine: string
  reflections: string[]
  nextWeekItems: string[]
}

const PROGRESS_HEADINGS = ['本周进展', '本周'] as const
const REFLECTION_HEADINGS = ['问题与反思', '反思'] as const
const LEGACY_REFLECTION_HEADINGS = ['没做的', '原因', '经验'] as const
const NEXT_WEEK_HEADINGS = ['下周重点', '下周'] as const

const stripListPrefix = (line: string) => line.trim().replace(/^(?:\d+(?:\.(?!\d)|、)\s*|[-*•·]\s+)/, '').trim()

export function parseReviewWeekLine(raw: string): ReviewWeekItem | null {
  const cleaned = stripListPrefix(raw)
  if (!cleaned) return null
  if (/^(?:✅|\[x\]|✓|✔)\s*/i.test(cleaned)) {
    const text = cleaned.replace(/^(?:✅|\[x\]|✓|✔)\s*/i, '').trim()
    return text ? { done: true, text } : null
  }
  if (/^(?:❌|\[ \]|✗|×)\s*/i.test(cleaned)) {
    const text = cleaned.replace(/^(?:❌|\[ \]|✗|×)\s*/i, '').trim()
    return text ? { done: false, text } : null
  }
  return { done: null, text: cleaned }
}

const parsePlainList = (body: string) => body.split('\n').map(stripListPrefix).filter(Boolean)

function extractReflections(lines: string[]): string[] {
  const cur = findAnySection(lines, REFLECTION_HEADINGS)
  if (cur) return parsePlainList(lines.slice(cur.startLine, cur.endLine).join('\n').trim())
  const groups = [
    { label: '**未完成**', items: parsePlainList(getSectionText(lines, '没做的')) },
    { label: '**原因**', items: parsePlainList(getSectionText(lines, '原因')) },
    { label: '**经验**', items: parsePlainList(getSectionText(lines, '经验')) },
  ].filter((g) => g.items.length > 0)
  if (groups.length <= 1) return groups[0]?.items ?? []
  return groups.flatMap((g) => [g.label, ...g.items])
}

function migrateLegacyReflections(text: string, bodyLines: string[]): string {
  const { lines, eol } = splitLines(text)
  const cleanBody = [...bodyLines]
  while (cleanBody.length > 0 && cleanBody[cleanBody.length - 1] === '') cleanBody.pop()
  const replacement = cleanBody.length > 0 ? ['', ...cleanBody, ''] : ['']
  const found = LEGACY_REFLECTION_HEADINGS
    .map((h) => findSection(lines, h))
    .filter((s): s is NonNullable<typeof s> => s !== null)
    .sort((a, b) => a.headingLine - b.headingLine)

  if (found.length === 0) {
    const nextSec = findAnySection(lines, NEXT_WEEK_HEADINGS)
    if (nextSec) {
      return [
        ...lines.slice(0, nextSec.headingLine),
        '## 问题与反思',
        ...replacement,
        ...lines.slice(nextSec.headingLine),
      ].join(eol)
    }
    const next = [...lines]
    if (next.length > 0 && next[next.length - 1]?.trim() !== '') next.push('')
    next.push('## 问题与反思', ...replacement)
    return next.join(eol)
  }

  const [primary, ...dropRanges] = found
  const out: string[] = []
  for (let i = 0; i < lines.length; ) {
    if (i === primary!.headingLine) {
      out.push('## 问题与反思', ...replacement)
      i = primary!.endLine
      continue
    }
    const drop = dropRanges.find((r) => r.headingLine === i)
    if (drop) { i = drop.endLine; continue }
    out.push(lines[i]!)
    i += 1
  }
  return out.join(eol)
}

export function parseReviewSections(markdown: string): ReviewDraft {
  const fm = parseFrontmatter(markdown)
  const status: ReviewStatus = fm.fields.status === 'final' ? 'final' : 'draft'
  const rawThisWeek = getSectionText(fm.lines, PROGRESS_HEADINGS)
  let totalHoursLine = ''
  const thisWeekItems: ReviewWeekItem[] = []
  for (const line of rawThisWeek.split('\n')) {
    const t = line.trim()
    if (!t) continue
    if (/^本周投入[：:]/.test(t)) { totalHoursLine = t; continue }
    const item = parseReviewWeekLine(t)
    if (item) thisWeekItems.push(item)
  }
  return {
    status,
    thisWeekItems,
    totalHoursLine,
    reflections: extractReflections(fm.lines),
    nextWeekItems: parsePlainList(getSectionText(fm.lines, NEXT_WEEK_HEADINGS)),
  }
}

export function applyReviewSections(originalMarkdown: string, draft: ReviewDraft): string {
  const orig = parseReviewSections(originalMarkdown)
  const origLines = splitLines(originalMarkdown).lines
  const hasNewReflectionHeading = Boolean(findAnySection(origLines, REFLECTION_HEADINGS))
  const origReflections = orig.reflections

  let next = updateFrontmatterFields(originalMarkdown, { status: draft.status })
  let num = 0
  const twLines = draft.thisWeekItems
    .map((it) => ({ ...it, text: it.text.trim() }))
    .filter((it) => it.text.length > 0)
    .map((it) =>
      it.done === null
        ? /^\*\*[^*]+\*\*$/.test(it.text) ? it.text : `- ${it.text}`
        : `${++num}. ${it.done ? '✅' : '❌'} ${it.text}`,
    )
  if (draft.totalHoursLine) {
    if (twLines.length > 0) twLines.push('')
    twLines.push(draft.totalHoursLine)
  }
  const progressChanged = draft.totalHoursLine !== orig.totalHoursLine ||
    draft.thisWeekItems.length !== orig.thisWeekItems.length ||
    draft.thisWeekItems.some((item, i) => item.done !== orig.thisWeekItems[i]?.done || item.text !== orig.thisWeekItems[i]?.text)
  if (progressChanged) next = replaceSectionBody(next, '本周进展', twLines, ['本周'])

  const cleanedReflections = draft.reflections.map((s) => s.trim()).filter(Boolean)
  const reflectionLines = cleanedReflections.map((s) => (/^\*\*[^*]+\*\*$/.test(s) ? s : `- ${s}`))
  if (cleanedReflections.length !== origReflections.length ||
      cleanedReflections.some((s, i) => s !== origReflections[i])) {
    next = hasNewReflectionHeading
      ? replaceSectionBody(next, '问题与反思', reflectionLines, ['反思'])
      : migrateLegacyReflections(next, reflectionLines)
  }

  if (draft.nextWeekItems.length === orig.nextWeekItems.length &&
      draft.nextWeekItems.every((s, i) => s === orig.nextWeekItems[i])) return next
  const nextWeekLines = draft.nextWeekItems.map((s) => s.trim()).filter(Boolean).map((s, i) => `${i + 1}. ${s}`)
  return replaceSectionBody(next, '下周重点', nextWeekLines, ['下周'])
}
