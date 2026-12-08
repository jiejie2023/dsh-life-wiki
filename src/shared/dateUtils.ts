export const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const
const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const WEEK_RE = /^(\d{4})-W(\d{2})$/
const DAY_MS = 86_400_000

/** Strict calendar YYYY-MM-DD parser; rejects rollover dates like 2026-02-31. */
export function parseStrictYmd(ymd: string): number | null {
  const m = YMD_RE.exec(ymd)
  if (!m) return null
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3])
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null
  const ms = Date.UTC(y, mo - 1, d)
  const dt = new Date(ms)
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d ? ms : null
}

export function formatLocalDate(date = new Date()): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

export function formatLocalTime(date = new Date()): string {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

export function shiftDate(isoDate: string, deltaDays: number): string {
  const ms = parseStrictYmd(isoDate)
  if (ms === null) return isoDate
  return new Date(ms + deltaDays * DAY_MS).toISOString().slice(0, 10)
}

function utcMsToIsoWeek(utcMs: number): string {
  const d = new Date(utcMs)
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7))
  const yearStart = Date.UTC(d.getUTCFullYear(), 0, 1)
  const weekNo = Math.ceil(((d.getTime() - yearStart) / DAY_MS + 1) / 7)
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`
}

export function formatIsoWeek(date: Date): string {
  return utcMsToIsoWeek(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()))
}

export function isoWeekToUtcMondayMs(weekStr: string): number | null {
  const m = WEEK_RE.exec(weekStr)
  if (!m) return null
  const year = Number(m[1]), week = Number(m[2])
  if (week < 1 || week > 53) return null
  const jan4 = new Date(Date.UTC(year, 0, 4))
  const week1Mon = jan4.getTime() - ((jan4.getUTCDay() || 7) - 1) * DAY_MS
  const mondayMs = week1Mon + (week - 1) * 7 * DAY_MS
  // Verify the week actually belongs to `year` (guards W53 in 52-week years; UTC-safe across all timezones)
  return utcMsToIsoWeek(mondayMs) === weekStr ? mondayMs : null
}

export function isoWeekDateRange(weekStr: string): { start: string; end: string } {
  const mon = isoWeekToUtcMondayMs(weekStr)
  if (mon === null) {
    const today = formatLocalDate()
    return { start: today, end: today }
  }
  return {
    start: new Date(mon).toISOString().slice(0, 10),
    end: new Date(mon + 6 * DAY_MS).toISOString().slice(0, 10),
  }
}

export function shiftIsoWeek(weekStr: string, deltaWeeks: number): string {
  const mon = isoWeekToUtcMondayMs(weekStr)
  return mon === null ? weekStr : utcMsToIsoWeek(mon + deltaWeeks * 7 * DAY_MS)
}

/** Exact signed day delta (newer - older). Returns null if either date is invalid. */
export function diffDaysSigned(olderYmd: string, newerYmd: string): number | null {
  const a = parseStrictYmd(olderYmd), b = parseStrictYmd(newerYmd)
  return a === null || b === null ? null : Math.round((b - a) / DAY_MS)
}

/** Non-negative elapsed days (clamped at 0 for future dates, null for invalid dates). */
export function diffDays(olderYmd: string, newerYmd: string): number | null {
  const d = diffDaysSigned(olderYmd, newerYmd)
  return d === null ? null : Math.max(0, d)
}

export function formatShortDate(iso: string): string {
  const m = YMD_RE.exec(iso)
  return m ? `${Number(m[2])}月${Number(m[3])}日` : iso
}

export function formatPillDate(iso: string): string {
  const m = YMD_RE.exec(iso)
  return m ? `${m[2]}-${m[3]}` : iso
}

export function formatMonthLabel(ym: string): string {
  const m = /^(\d{4})-(\d{2})/.exec(ym)
  return m ? `${m[1]}年${Number(m[2])}月` : ym
}

export function formatReadableDate(iso: string): string {
  const m = YMD_RE.exec(iso)
  if (!m) return iso
  const wd = WEEKDAYS[new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getDay()] ?? ''
  return `${Number(m[2])}月${Number(m[3])}日 · ${wd}`
}
