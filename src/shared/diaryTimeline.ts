import type { DiaryEntrySummary } from './types.ts'

function parseDiarySegments(raw: string, entryDate: string): Array<{ time: string | null; body: string }> {
  let body = raw.replace(/\r\n/g, '\n')
  const fm = body.match(/^---\n[\s\S]*?\n---\n?([\s\S]*)$/)
  if (fm) body = fm[1] ?? ''
  const segs: Array<{ time: string | null; body: string }> = []
  let time: string | null = null, buf: string[] = []
  const flush = () => { const j = buf.join('\n').trim(); if (j) segs.push({ time, body: j }); buf = [] }
  let fence = ''
  for (const line of body.split('\n')) {
    const t = line.trim()
    const marker = /^(`{3,}|~{3,})/.exec(t)?.[1]
    if (fence || marker) {
      if (!fence) fence = marker!
      else if (marker && marker[0] === fence[0] && marker.length >= fence.length && marker === t) fence = ''
      buf.push(line)
      continue
    }
    if (!segs.length && buf.every((b) => !b.trim()) && t.startsWith('# ') && t.includes(entryDate)) continue
    const tm = /^##\s+((?:[01]?\d|2[0-3]):[0-5]\d)(?:\s+(.*))?$/.exec(t)
    if (tm) { flush(); time = tm[1]!.padStart(5, '0'); if (tm[2]?.trim()) buf.push(`**${tm[2].trim()}**`); continue }
    buf.push(line)
  }
  flush()
  return segs
}

type Day = Pick<DiaryEntrySummary, 'date' | 'parts' | 'content' | 'relPath'>

// Keep untimed prefaces first and ties in source order. Images resolve against their own file.
export function diaryTimeline(entry: Day, chronological = false) {
  return (entry.parts ?? [entry]).flatMap((part) =>
    parseDiarySegments(part.content, entry.date).map((seg) => ({ ...seg, path: part.relPath })),
  ).sort((a, b) => {
    if (!a.time || !b.time) return Number(!!a.time) - Number(!!b.time)
    return chronological ? a.time.localeCompare(b.time) : b.time.localeCompare(a.time)
  })
}

export function diarySummary(entry: Day) {
  const segments = diaryTimeline(entry)
  const timed = segments.filter((s) => s.time)
  const latest = timed[0] ?? segments.at(-1)
  const preview = latest?.body.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('!['))
    .slice(-2).join(' ').replace(/\*\*/g, '').slice(0, 160) ?? ''
  return { preview, previewPath: latest?.path, entryCount: timed.length || segments.length }
}
