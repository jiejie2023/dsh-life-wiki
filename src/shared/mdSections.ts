export interface FrontmatterResult {
  hasFrontmatter: boolean
  fields: Record<string, string>
  bodyStartLine: number
  lines: string[]
  eol: '\r\n' | '\n'
}

export interface SectionRange {
  headingLine: number
  startLine: number
  endLine: number
}

export function detectEol(text: string): '\r\n' | '\n' {
  return text.includes('\r\n') ? '\r\n' : '\n'
}

export function splitLines(text: string): { lines: string[]; eol: '\r\n' | '\n' } {
  return { lines: text.split(/\r?\n/), eol: detectEol(text) }
}

export function joinLines(lines: string[], eol: '\r\n' | '\n'): string {
  return lines.join(eol)
}

export function parseFrontmatter(text: string): FrontmatterResult {
  const { lines, eol } = splitLines(text)
  if (lines[0]?.trim() !== '---') {
    return { hasFrontmatter: false, fields: {}, bodyStartLine: 0, lines, eol }
  }
  let end = -1
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i]?.trim() === '---') { end = i; break }
  }
  if (end === -1) return { hasFrontmatter: false, fields: {}, bodyStartLine: 0, lines, eol }
  const fields: Record<string, string> = {}
  for (let i = 1; i < end; i += 1) {
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(lines[i] ?? '')
    if (m) fields[m[1]!] = m[2]!.trim().replace(/^['"]|['"]$/g, '')
  }
  return { hasFrontmatter: true, fields, bodyStartLine: end + 1, lines, eol }
}

export function parseFrontmatterList(text: string, fieldName: string): string[] {
  const fm = parseFrontmatter(text)
  if (!fm.hasFrontmatter) return []
  const end = fm.bodyStartLine - 1
  const out: string[] = []
  let active = false
  for (let i = 1; i < end; i += 1) {
    const raw = fm.lines[i] ?? ''
    const trimmed = raw.trim()
    if (!active) {
      const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed)
      if (!m || m[1] !== fieldName) continue
      const rest = m[2]!.trim()
      if (rest.startsWith('[') && rest.endsWith(']')) {
        return rest.slice(1, -1).split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
      }
      if (!rest) active = true
      continue
    }
    const item = /^\s*-\s+(.+)$/.exec(raw)
    if (item) out.push(item[1]!.trim().replace(/^['"]|['"]$/g, ''))
    else if (/^[A-Za-z0-9_-]+\s*:/.test(trimmed)) break
  }
  return out
}

function sanitizeYamlScalar(v: string): string {
  return v.replace(/[\r\n]+/g, ' ').trim()
}

export function updateFrontmatterFields(text: string, updates: Record<string, string>): string {
  const parsed = parseFrontmatter(text)
  const lines = [...parsed.lines]
  const cleanEntries = Object.entries(updates).map(([k, v]) => [k, sanitizeYamlScalar(v)] as const)
  if (!parsed.hasFrontmatter) {
    return joinLines(['---', ...cleanEntries.map(([k, v]) => `${k}: ${v}`), '---', '', ...lines], parsed.eol)
  }
  const endLine = parsed.bodyStartLine - 1
  const remaining = new Map(cleanEntries)
  for (let i = 1; i < endLine; i += 1) {
    const m = /^([A-Za-z0-9_-]+)\s*:/.exec(lines[i] ?? '')
    if (m && remaining.has(m[1]!)) {
      lines[i] = `${m[1]!}: ${remaining.get(m[1]!)!}`
      remaining.delete(m[1]!)
    }
  }
  if (remaining.size > 0) {
    lines.splice(endLine, 0, ...[...remaining.entries()].map(([k, v]) => `${k}: ${v}`))
  }
  return joinLines(lines, parsed.eol)
}

function matchesHeadingPrefix(heading: string, titlePrefix: string): boolean {
  return heading === titlePrefix || heading.startsWith(`${titlePrefix}（`) || heading.startsWith(`${titlePrefix}(`)
}

/** Fence-aware H2 section locator (never matches `## ` headings inside fenced code blocks). */
export function findSection(lines: string[], titlePrefix: string): SectionRange | null {
  let inFence = false
  let fenceChar = ''
  const toggleFence = (trimmed: string): boolean => {
    const m = /^(`{3,}|~{3,})/.exec(trimmed)
    if (!m) return false
    const ch = m[1]![0]!
    if (!inFence) { inFence = true; fenceChar = ch }
    else if (ch === fenceChar) { inFence = false; fenceChar = '' }
    return true
  }

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = (lines[i] ?? '').trim()
    if (toggleFence(trimmed) || inFence) continue
    const m = /^##\s+(.+)$/.exec(trimmed)
    if (!m || !matchesHeadingPrefix(m[1]!.trim(), titlePrefix)) continue
    let end = lines.length
    let subFence = false
    let subChar = ''
    for (let j = i + 1; j < lines.length; j += 1) {
      const jt = (lines[j] ?? '').trim()
      const fm = /^(`{3,}|~{3,})/.exec(jt)
      if (fm) {
        if (!subFence) { subFence = true; subChar = fm[1]![0]! }
        else if (fm[1]![0] === subChar) { subFence = false; subChar = '' }
        continue
      }
      if (!subFence && /^##\s+/.test(jt)) { end = j; break }
    }
    return { headingLine: i, startLine: i + 1, endLine: end }
  }
  return null
}

export function findAnySection(lines: string[], titlePrefixes: readonly string[]): SectionRange | null {
  for (const prefix of titlePrefixes) {
    const sec = findSection(lines, prefix)
    if (sec) return sec
  }
  return null
}

export function getSectionText(lines: string[], titlePrefix: string | readonly string[]): string {
  const sec = typeof titlePrefix === 'string' ? findSection(lines, titlePrefix) : findAnySection(lines, titlePrefix)
  return sec ? lines.slice(sec.startLine, sec.endLine).join('\n').trim() : ''
}

export function appendLineToSection(content: string, sectionTitle: string, newLine: string): string {
  const { lines, eol } = splitLines(content)
  const aliases: Record<string, string> = { 任务: '待办', 日志: '记录' }
  const alias = aliases[sectionTitle]
  const sec = alias ? findAnySection(lines, [sectionTitle, alias]) : findSection(lines, sectionTitle)
  if (!sec) {
    const next = [...lines]
    if (next.length > 0 && next[next.length - 1]?.trim() !== '') next.push('')
    next.push(`## ${sectionTitle}`, '', newLine, '')
    return joinLines(next, eol)
  }
  let insertAt = sec.endLine
  while (insertAt > sec.startLine && (lines[insertAt - 1] ?? '').trim() === '') insertAt -= 1
  lines.splice(insertAt, 0, ...(insertAt === sec.startLine ? ['', newLine] : [newLine]))
  return joinLines(lines, eol)
}

export function replaceSectionBody(
  content: string,
  sectionTitle: string,
  bodyLines: string[],
  aliases?: readonly string[],
): string {
  const { lines, eol } = splitLines(content)
  const sec = aliases ? findAnySection(lines, [sectionTitle, ...aliases]) : findSection(lines, sectionTitle)
  const cleanBody = [...bodyLines]
  while (cleanBody.length > 0 && cleanBody[cleanBody.length - 1] === '') cleanBody.pop()
  const replacement = cleanBody.length > 0 ? ['', ...cleanBody, ''] : ['']
  if (!sec) {
    const next = [...lines]
    if (next.length > 0 && next[next.length - 1]?.trim() !== '') next.push('')
    next.push(`## ${sectionTitle}`, ...replacement)
    return joinLines(next, eol)
  }
  lines.splice(sec.startLine, sec.endLine - sec.startLine, ...replacement)
  return joinLines(lines, eol)
}
