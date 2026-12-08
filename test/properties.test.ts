import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import {
  diffDays, diffDaysSigned, formatIsoWeek, isoWeekDateRange, isoWeekToUtcMondayMs,
  parseStrictYmd, shiftDate, shiftIsoWeek,
} from '../src/shared/dateUtils.ts'
import {
  appendLineToSection, findSection, parseFrontmatter, parseFrontmatterList,
  replaceSectionBody, splitLines, updateFrontmatterFields,
} from '../src/shared/mdSections.ts'
import {
  applyOptimisticTaskTextEdit, cleanTaskDisplayText, parseFromDate,
  parseTaskDuration, parseTaskPriority, sortTasks, taskMatchKey,
} from '../src/shared/taskFormat.ts'
import type { TaskItem, TaskPriority } from '../src/shared/types.ts'
import { applyIdeaSections, parseIdeaSections, type IdeaEvaluation } from '../src/client/ideaMarkdown.ts'
import { applyReviewSections, parseReviewSections, type ReviewDraft } from '../src/client/reviewMarkdown.ts'
import {
  parseTaskFile, resolveVaultPath, setCheckboxMinutes, setCheckboxPriority,
  setCheckboxText, toggleCheckboxLine,
} from '../src/core/markdown.ts'
import { clearSampleData, hasSampleDataMarker, initializeVault } from '../src/core/scaffold.ts'
import { createLifeWikiEngine, sanitizeSegment } from '../src/core/vault.ts'
import { createHttpHandler } from '../src/host/http.ts'
import { createSettingsStore } from '../src/host/settings.ts'

/** Deterministic Mulberry32 PRNG for reproducible property-based tests (zero external deps). */
function createRng(seed: number) {
  let a = seed >>> 0
  const next = () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1))
  const pick = <T,>(arr: readonly T[]): T => arr[int(0, arr.length - 1)]!
  const bool = (p = 0.5) => next() < p
  return { next, int, pick, bool }
}

async function withTmpDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'life-wiki-prop-'))
  try { await fn(dir) } finally { await rm(dir, { recursive: true, force: true }) }
}

const PRIOS: readonly TaskPriority[] = ['high', 'medium', 'low']
const TASK_WORDS = ['写接口', '看论文', '准备（30 分钟）演讲', '开会(15min)同步', '修复 [bug]', '整理 raw/web', 'Review PR #42', '背 20 个单词', '补充（约 45 min）材料']

// P1: Path containment & .agent/.git isolation (I1)
test('P1 [I1]: resolveVaultPath blocks all traversal, .agent/.git variants, UNC, drive letters, and NUL', () => {
  const root = process.platform === 'win32' ? 'C:\\tmp\\vault-root' : '/tmp/vault-root'
  const forbidden = [
    '', '.', './', '..', '../outside.md', 'projects/../../outside.md', 'a\\..\\..\\b.md',
    '.agent', '.agent/state.json', '.AGENT/state.json', '.Agent/sub/file.md', '.agent./x.md', ' .agent /x.md',
    'projects/.agent/x.md', '.git', '.Git/HEAD', '.GIT/config', '.git./config', 'wiki/.git/x',
    'C:relative.md', 'D:/abs.md', '\\\\server\\share\\file.md', 'ok\0bad.md', '/etc/passwd', '\\windows\\win.ini',
  ]
  for (const bad of forbidden) {
    assert.throws(() => resolveVaultPath(root, bad), `Expected rejection for: ${JSON.stringify(bad)}`)
  }
  const rng = createRng(101)
  const segs = ['projects', 'wiki', 'raw', 'system', '笔记', '2026-12-09.md', 'my_doc.md', 'a-b']
  for (let i = 0; i < 200; i += 1) {
    const rel = Array.from({ length: rng.int(1, 4) }, () => rng.pick(segs)).join(rng.bool() ? '/' : '\\')
    const r1 = resolveVaultPath(root, rel)
    assert.ok(r1.absPath.toLowerCase().startsWith(root.toLowerCase() + sep))
    assert.ok(!r1.normalizedRel.includes('\\') && !r1.normalizedRel.includes('..'))
    assert.equal(resolveVaultPath(root, r1.normalizedRel).absPath, r1.absPath)
  }
})

// P2: sanitizeSegment safety & idempotence (I2)
test('P2 [I2]: sanitizeSegment rejects Windows reserved names/dots/empty and is idempotent on valid names', () => {
  const badNames = [
    '', '   ', '.', '..', '...', 'CON', 'con', 'Con.txt', 'PRN', 'AUX', 'NUL', 'nul.md',
    'COM1', 'com9', 'LPT1', 'lpt4.doc', '<>:"/\\|?*', '   ...   ',
  ]
  for (const bad of badNames) {
    assert.throws(() => sanitizeSegment(bad), `Expected sanitizeSegment rejection for: ${JSON.stringify(bad)}`)
  }
  const rng = createRng(202)
  const parts = ['个人主页', 'AI-Native', '学习 2026', 'Project_X', '测试.v2', '笔记 (1)']
  for (let i = 0; i < 150; i += 1) {
    const raw = `  ${rng.pick(parts)}${rng.bool(0.3) ? '...' : ''}${rng.bool(0.3) ? '?*' : ''}  `
    const clean = sanitizeSegment(raw)
    assert.ok(clean.length > 0 && !clean.endsWith('.') && !/[<>:"/\\|?*\x00-\x1F]/.test(clean))
    assert.equal(sanitizeSegment(clean), clean)
  }
})

// P3: Strict calendar dates & ISO week math invariants (I4)
test('P3 [I4]: strict calendar parser rejects rollovers and date/week arithmetic satisfies group laws', () => {
  for (const bad of ['2026-02-29', '2026-02-31', '2026-04-31', '2026-13-01', '2026-00-10', '2026-01-00', 'not-a-date', '2026-2-1']) {
    assert.equal(parseStrictYmd(bad), null, `Should reject ${bad}`)
    assert.equal(diffDaysSigned(bad, '2026-05-01'), null)
  }
  assert.notEqual(parseStrictYmd('2024-02-29'), null)
  assert.equal(isoWeekToUtcMondayMs('2025-W53'), null) // 2025 has 52 ISO weeks
  assert.notEqual(isoWeekToUtcMondayMs('2026-W53'), null) // 2026 starts Thu -> 53 ISO weeks
  assert.equal(isoWeekToUtcMondayMs('2026-W00'), null)
  assert.equal(isoWeekToUtcMondayMs('2026-W54'), null)

  const rng = createRng(303)
  const baseMs = Date.UTC(2020, 0, 1)
  for (let i = 0; i < 250; i += 1) {
    const a = new Date(baseMs + rng.int(0, 3650) * 86_400_000).toISOString().slice(0, 10)
    const b = new Date(baseMs + rng.int(0, 3650) * 86_400_000).toISOString().slice(0, 10)
    const d = diffDaysSigned(a, b)!
    assert.equal(diffDaysSigned(b, a), -d)
    assert.equal(shiftDate(a, d), b)
    assert.equal(diffDays(a, b), Math.max(0, d))
    const k = rng.int(-400, 400)
    assert.equal(shiftDate(shiftDate(a, k), -k), a)

    const dt = new Date(`${a}T12:00:00`)
    const w = formatIsoWeek(dt)
    const range = isoWeekDateRange(w)
    assert.equal(diffDaysSigned(range.start, range.end), 6)
    assert.equal(new Date(parseStrictYmd(range.start)!).getUTCDay(), 1)
    assert.equal(new Date(parseStrictYmd(range.end)!).getUTCDay(), 0)
    assert.ok(a >= range.start && a <= range.end)
    const wk = rng.int(-60, 60)
    assert.equal(shiftIsoWeek(shiftIsoWeek(w, wk), -wk), w)
  }
})

// P4: Task line metadata orthogonality & mid-sentence duration safety (I5)
test('P4 [I5]: task line transforms preserve orthogonal metadata and never corrupt mid-sentence durations', () => {
  const rng = createRng(404)
  for (let i = 0; i < 250; i += 1) {
    const core = `${rng.pick(TASK_WORDS)} ${rng.int(1, 99)}`
    const prio = rng.pick(PRIOS)
    const prioLabel = prio === 'high' ? '高' : prio === 'low' ? '低' : '中'
    const fromDate = rng.bool(0.5) ? `${String(rng.int(1, 12)).padStart(2, '0')}-${String(rng.int(1, 28)).padStart(2, '0')}` : null
    const mins = rng.bool(0.5) ? rng.int(5, 240) : null
    const checked = rng.bool()
    const reversedOrder = rng.bool(0.3) // test both canonical and reversed suffix order
    const suffix = reversedOrder
      ? `${mins !== null ? `（${mins} min）` : ''}${fromDate ? `（来自 ${fromDate}）` : ''}`
      : `${fromDate ? `（来自 ${fromDate}）` : ''}${mins !== null ? `（${mins} min）` : ''}`
    const line = `- [${checked ? 'x' : ' '}] [${prioLabel}] ${core}${suffix}`

    const body = line.replace(/^- \[[ xX]\] /, '')
    assert.equal(parseTaskPriority(body), prio)
    assert.equal(parseTaskDuration(body), mins, `Duration mismatch on: ${line}`)
    assert.equal(parseFromDate(body), fromDate)
    assert.equal(cleanTaskDisplayText(body, mins !== null), core)

    // Priority change preserves checked, minutes, fromDate, core
    const nextPrio = rng.pick(PRIOS)
    const pLine = setCheckboxPriority(line, nextPrio)
    const pBody = pLine.replace(/^- \[[ xX]\] /, '')
    assert.equal(pLine.startsWith(checked ? '- [x] ' : '- [ ] '), true)
    assert.equal(parseTaskPriority(pBody), nextPrio)
    assert.equal(parseTaskDuration(pBody), mins)
    assert.equal(parseFromDate(pBody), fromDate)
    assert.equal(cleanTaskDisplayText(pBody, mins !== null), core)

    // Minutes change preserves checked, priority, fromDate, core (even from reversed suffix order!)
    const nextMins = rng.bool(0.7) ? rng.int(10, 180) : null
    const mLine = setCheckboxMinutes(line, nextMins)
    const mBody = mLine.replace(/^- \[[ xX]\] /, '')
    assert.equal(parseTaskPriority(mBody), prio)
    assert.equal(parseTaskDuration(mBody), nextMins)
    assert.equal(parseFromDate(mBody), fromDate)
    assert.equal(cleanTaskDisplayText(mBody, nextMins !== null), core)

    // Double toggle restores checked & preserves core/priority/fromDate
    const t2 = toggleCheckboxLine(toggleCheckboxLine(line))
    assert.equal(t2.startsWith(checked ? '- [x] ' : '- [ ] '), true)
    assert.equal(cleanTaskDisplayText(t2.replace(/^- \[[ xX]\] /, ''), parseTaskDuration(t2) !== null), core)

    // Text edit preserves checked & fromDate; optimistic client preview matches server parse
    const nextCore = `${rng.pick(TASK_WORDS)} v${rng.int(1, 9)}`
    const eLine = setCheckboxText(line, nextCore)
    const parsedServer = parseTaskFile(`---\nstatus: doing\n---\n\n## 任务\n\n${eLine}\n`).tasks[0]!
    const optimistic = applyOptimisticTaskTextEdit(
      { lineIndex: 0, checked, text: body, priority: prio, minutes: mins, fromDate, rawLine: line },
      nextCore,
    )
    assert.equal(parsedServer.checked, checked)
    assert.equal(parsedServer.fromDate, fromDate)
    assert.equal(parsedServer.priority, optimistic.priority)
    assert.equal(parsedServer.minutes, optimistic.minutes)
    assert.equal(taskMatchKey(parsedServer.text), taskMatchKey(nextCore))
  }
})

// P5: sortTasks strict weak order & idempotence (I8)
test('P5 [I8]: sortTasks is a deterministic total order, permutation-preserving, and idempotent', () => {
  const rng = createRng(505)
  const prioRank: Record<TaskPriority, number> = { high: 0, medium: 1, low: 2 }
  for (let trial = 0; trial < 150; trial += 1) {
    const n = rng.int(0, 25)
    const items: TaskItem[] = Array.from({ length: n }, (_, i) => ({
      lineIndex: rng.int(0, 1000) * 30 + i,
      checked: rng.bool(),
      text: `task-${i}`,
      priority: rng.pick(PRIOS),
      minutes: rng.bool() ? rng.int(5, 90) : null,
      fromDate: null,
      rawLine: `- [ ] task-${i}`,
    }))
    const s1 = sortTasks(items)
    const s2 = sortTasks(s1)
    assert.deepEqual(s1, s2)
    assert.deepEqual(s1.map((x) => x.lineIndex).sort((a, b) => a - b), items.map((x) => x.lineIndex).sort((a, b) => a - b))
    for (let i = 1; i < s1.length; i += 1) {
      const a = s1[i - 1]!, b = s1[i]!
      assert.ok(
        (!a.checked && b.checked) ||
        (a.checked === b.checked && prioRank[a.priority] < prioRank[b.priority]) ||
        (a.checked === b.checked && prioRank[a.priority] === prioRank[b.priority] && a.lineIndex <= b.lineIndex),
      )
    }
  }
})

// P6: Fence-aware mdSections + frontmatter losslessness & CRLF preservation (I7)
test('P6 [I7]: mdSections ignores headings inside code fences, prevents YAML newline injection, and preserves EOL/siblings', () => {
  const rng = createRng(606)
  for (let i = 0; i < 120; i += 1) {
    const eol = rng.bool() ? '\r\n' : '\n'
    const fence = rng.bool() ? '```' : '~~~'
    const doc = [
      '---',
      'status: doing',
      'sources: [raw/a.md, "raw/b.md"]',
      '---',
      '',
      '## 笔记',
      '',
      `${fence}markdown`,
      '## 任务',
      '- [ ] fake task inside code fence',
      fence,
      '',
      '## 任务',
      '',
      '- [ ] [中] 真实任务',
      '',
      '## 日志',
      '',
      '- 保留日志',
      '',
    ].join(eol)

    assert.deepEqual(parseFrontmatterList(doc, 'sources'), ['raw/a.md', 'raw/b.md'])

    const sec = findSection(splitLines(doc).lines, '任务')
    assert.ok(sec && sec.headingLine > 10, 'Must skip ## 任务 inside fenced code block')

    const appended = appendLineToSection(doc, '任务', '- [ ] [高] 新任务')
    assert.equal(appended.includes('\r\n'), eol === '\r\n')
    assert.ok(appended.includes('- [ ] fake task inside code fence'))
    assert.ok(appended.includes('- 保留日志'))
    const parsed = parseTaskFile(appended)
    assert.equal(parsed.tasks.length, 2) // fence item is NOT counted

    const replaced = replaceSectionBody(doc, '任务', ['- [ ] [低] 替换后'])
    assert.ok(replaced.includes('- [ ] fake task inside code fence'))
    assert.ok(replaced.includes('- 保留日志'))

    // Newline injection attempt in frontmatter must be flattened to single line
    const updatedFm = updateFrontmatterFields(doc, { area: '工作\nevil: injected' })
    const fm = parseFrontmatter(updatedFm)
    assert.equal(fm.fields.evil, undefined)
    assert.ok(fm.fields.area?.includes('工作'))
    assert.equal(updatedFm.includes('\r\n'), eol === '\r\n')
  }
})

// P7: Weekly review & Idea section round-trip + legacy compat + non-overwriting draft & homonymous cancelIdea
test('P7: Idea/Review section round-trip, legacy 4-section compat, non-overwriting drafts & homonymous cancelIdea', async () => {
  const rng = createRng(707)
  const verdicts = ['做', '再想想', '不做'] as const
  for (let i = 0; i < 60; i += 1) {
    const baseIdea = '---\nstatus: idea\ncustom: keep-me\n---\n\n## 想法\n\nold\n\n## 动机\n\nold\n\n## 认知\n\nold\n\n## 判断\n\nold\n\n## 目标\n\n保持不变的目标\n'
    const ev: IdeaEvaluation = {
      idea: `想法内容 ${i}`, why: `原因 ${i}`, ifNot: `后果 ${i}`, cost: `代价 ${i}`, realChange: `变化 ${i}`,
      extraMotivationLines: [], cognition: `认知 ${i}`, verdict: rng.pick(verdicts), judgmentReason: `理由 ${i}`, judgmentDate: '2026-12-09',
    }
    const nextIdea = applyIdeaSections(baseIdea, ev, '2026-12-09')
    assert.ok(nextIdea.includes('custom: keep-me') && nextIdea.includes('保持不变的目标'))
    assert.deepEqual(parseIdeaSections(nextIdea), ev)

    // Both canonical 3-section and legacy 4-section review formats
    const isLegacy = rng.bool()
    const baseRev = isLegacy
      ? '---\nstatus: draft\n---\n\n## 本周\n\n1. ✅ 旧\n\n## 问题\n\n旧问题\n\n## 反思\n\n旧反思\n\n## 下周\n\n1. 旧下周\n'
      : '---\nstatus: draft\n---\n\n## 本周进展\n\n1. ✅ 旧\n\n## 问题与反思\n\n- 旧\n\n## 下周重点\n\n1. 旧\n'
    const draft: ReviewDraft = {
      status: rng.bool() ? 'final' : 'draft',
      thisWeekItems: [{ done: true, text: `完成 ${i}` }, { done: false, text: `未完 ${i}` }],
      totalHoursLine: `本周投入：${rng.int(1, 20)} 小时`,
      reflections: [`反思 A${i}`, `反思 B${i}`],
      nextWeekItems: [`计划 1-${i}`, `计划 2-${i}`],
    }
    const nextRev = applyReviewSections(baseRev, draft)
    const reparsed = parseReviewSections(nextRev)
    assert.equal(reparsed.status, draft.status)
    assert.deepEqual(reparsed.thisWeekItems, draft.thisWeekItems)
    assert.equal(reparsed.totalHoursLine, draft.totalHoursLine)
    assert.deepEqual(reparsed.reflections, draft.reflections)
    assert.deepEqual(reparsed.nextWeekItems, draft.nextWeekItems)
  }

  // Non-overwriting draft & homonymous cancelIdea
  await withTmpDir(async (dir) => {
    await initializeVault(dir, { withSample: false, initGit: false })
    const eng = createLifeWikiEngine(dir, { now: () => new Date('2026-12-09T10:00:00') })
    await eng.createProject({ name: 'Alpha', area: '工作' })
    const revRel = 'projects/Alpha/03_reviews/2026-W50.md'
    const customRev = '---\nstatus: final\n---\n\n## 本周进展\n\n1. ✅ 手动定稿\n\n## 问题与反思\n\n## 下周重点\n\n1. 保持\n'
    await eng.writeFile(revRel, customRev)
    await eng.generateWeeklyReviewDraft('Alpha', '2026-W50')
    assert.equal((await eng.readFile(revRel)).content, customRev)

    const archived: string[] = []
    for (let k = 1; k <= 4; k += 1) {
      await eng.createIdea('同名想法', `第 ${k} 次`)
      archived.push(await eng.cancelIdea('同名想法', `原因 ${k}`))
    }
    assert.equal(new Set(archived).size, 4)
    for (let k = 0; k < 4; k += 1) {
      assert.ok((await eng.readFile(archived[k]!)).content.includes(`第 ${k + 1} 次`))
    }
  })
})

// P8: Legacy task/log alias preservation
test('P8: legacy task/log aliases (待办/记录) retain all entries after appends without losing legacy sections', async () => {
  await withTmpDir(async (dir) => {
    await initializeVault(dir, { withSample: false, initGit: false })
    const eng = createLifeWikiEngine(dir, { now: () => new Date('2026-12-09T10:00:00') })
    await eng.createProject({ name: 'Legacy', area: '工作' })
    const rel = 'projects/Legacy/01_tasks/2026-12-09.md'
    await eng.writeFile(rel, '---\nstatus: doing\n---\n\n## 待办\n\n- [ ] [高] 旧任务\n\n## 记录\n\n- 旧日志\n\n## 反思\n\n- 旧反思\n')
    await eng.addTask('Legacy', '新任务', '2026-12-09', 'medium')
    await eng.appendTaskEntry(rel, 'log', '新日志')
    await eng.appendTaskEntry(rel, 'reflection', '新反思')
    const parsed = parseTaskFile((await eng.readFile(rel)).content)
    assert.equal(parsed.tasks.length, 2)
    assert.ok(parsed.logs.some((l) => l.includes('旧日志')) && parsed.logs.some((l) => l.includes('新日志')))
    assert.ok(parsed.reflections.some((r) => r.includes('旧反思')) && parsed.reflections.some((r) => r.includes('新反思')))
  })
})

// P9: Carry-over non-destructiveness, freshness, idempotence & recurring single-day isolation (I6)
test('P9 [I6]: carry-over is non-destructive/idempotent, rejects stale/future/modified sources, and recurring rename is single-day', async () => {
  await withTmpDir(async (dir) => {
    await initializeVault(dir, { withSample: false, initGit: false })
    const eng = createLifeWikiEngine(dir, { now: () => new Date('2026-12-09T10:00:00') })
    await eng.createProject({ name: 'Flow', area: '工作' })
    await eng.addTask('Flow', '未完成甲', '2026-12-08', 'high')
    const srcRel = 'projects/Flow/01_tasks/2026-12-08.md'
    const srcBefore = (await eng.readFile(srcRel)).content
    const snap = await eng.getSnapshot('2026-12-09', undefined, false)
    const carry = snap.today.groups.find((g) => g.projectName === 'Flow')!.carryOverTasks!
    assert.equal(carry.length, 1)

    const payload = [{ text: carry[0]!.text, priority: carry[0]!.priority, fromLabel: carry[0]!.fromLabel, sourceDate: carry[0]!.sourceDate, sourceLineIndex: carry[0]!.sourceLineIndex }]
    await eng.carryOverTasks('Flow', '2026-12-09', payload)
    await eng.carryOverTasks('Flow', '2026-12-09', payload) // idempotent!
    assert.equal((await eng.readFile(srcRel)).content, srcBefore) // non-destructive!
    const snap2 = await eng.getSnapshot('2026-12-09', undefined, false)
    assert.equal(snap2.today.groups.find((g) => g.projectName === 'Flow')!.tasks.filter((t) => t.text.includes('未完成甲')).length, 1)

    // Reject >7 days old and future/same-day sources
    await assert.rejects(() => eng.carryOverTasks('Flow', '2026-12-20', payload))
    await assert.rejects(() => eng.carryOverTasks('Flow', '2026-12-08', payload))
    await assert.rejects(() => eng.carryOverTasks('Flow', '2026-12-07', payload))

    // Reject if source was checked in the meantime
    await eng.toggleTask(srcRel, carry[0]!.sourceLineIndex)
    await assert.rejects(() => eng.carryOverTasks('Flow', '2026-12-10', payload))

    // Recurring single-day rename isolation
    await eng.setRecurringTask('Flow', '每日站会', 'medium', true)
    await eng.materializeRecurringTask('Flow', '每日站会（调整版）', 'medium', '2026-12-09', { originalText: '每日站会' })
    const sToday = await eng.getSnapshot('2026-12-09', undefined, false)
    const sTomorrow = await eng.getSnapshot('2026-12-10', undefined, false)
    assert.equal(sToday.today.groups.find((g) => g.projectName === 'Flow')!.recurringTasks!.some((r) => r.text === '每日站会'), false)
    assert.equal(sTomorrow.today.groups.find((g) => g.projectName === 'Flow')!.recurringTasks!.some((r) => r.text === '每日站会'), true)
  })
})

// P10: Optimistic concurrency (I3) & HTTP vault/header guards (I11)
test('P10 [I3/I11]: HTTP seam enforces vault isolation, normalizes slash/case, rejects malformed % encoding, and guards stale writes', async () => {
  await withTmpDir(async (dir) => {
    const vaultA = join(dir, 'VaultA'), vaultB = join(dir, 'VaultB'), cfg = join(dir, 'settings.json')
    await initializeVault(vaultA, { withSample: false, initGit: false })
    await initializeVault(vaultB, { withSample: false, initGit: false })
    const settings = await createSettingsStore({ settingsFile: cfg })
    const handler = createHttpHandler({ settings })

    const call = async (method: string, url: string, headers: Record<string, string> = {}, body?: unknown) => {
      let status = 200, out = ''
      const req = Object.assign(
        Readable.from(body !== undefined ? [Buffer.from(JSON.stringify(body))] : []),
        {
          method, url,
          headers: {
            host: '127.0.0.1:4190',
            origin: 'dsh-app://local',
            ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
            ...headers,
          },
        },
      )
      const res = {
        setHeader() {},
        writeHead(code: number) { status = code; return this },
        end(chunk?: string | Buffer) { out = chunk ? chunk.toString() : '' },
        get statusCode() { return status }, set statusCode(v: number) { status = v },
      }
      await handler(req as never, res as never)
      return { status, body: out ? JSON.parse(out) : null }
    }

    assert.equal((await call('POST', '/api/life-wiki/vault/open', { 'x-life-wiki': '1' }, { dir: vaultA })).status, 200)
    // Wrong vault header -> 409
    assert.equal((await call('GET', '/api/life-wiki/snapshot', { 'x-life-wiki-vault': encodeURIComponent(vaultB) })).status, 409)
    // Malformed percent encoding -> 400 (never 500)
    assert.equal((await call('GET', '/api/life-wiki/snapshot', { 'x-life-wiki-vault': '%E0%A4%A' })).status, 400)
    // Equivalent slash/case variant on same vault -> 200
    const altVaultA = process.platform === 'win32' ? vaultA.replace(/\\/g, '/').toUpperCase() : vaultA
    assert.equal((await call('GET', '/api/life-wiki/snapshot?knowledge=omit', { 'x-life-wiki-vault': encodeURIComponent(altVaultA) })).status, 200)
    // Missing CSRF header on POST -> 403
    assert.equal((await call('POST', '/api/life-wiki/inbox/add', { 'x-life-wiki-vault': encodeURIComponent(vaultA) }, { text: 'x' })).status, 403)
    // Stale expectedContent on file/write -> 409
    assert.equal((await call('POST', '/api/life-wiki/file/write', { 'x-life-wiki': '1', 'x-life-wiki-vault': encodeURIComponent(vaultA) }, { path: 'inbox.md', content: 'new', expectedContent: 'stale' })).status, 409)
  })
})

// P11: Project rename atomicity, prefix isolation, case-only rename, and URL-encoded wiki links (I9)
test('P11 [I9]: renameProject isolates sibling prefixes, updates URL-encoded wiki links, supports case-only rename, and rejects reserved names', async () => {
  await withTmpDir(async (dir) => {
    await initializeVault(dir, { withSample: false, initGit: false })
    const eng = createLifeWikiEngine(dir, { now: () => new Date('2026-12-09T10:00:00') })
    await eng.createProject({ name: 'AI Core', area: '工作' })
    await eng.createProject({ name: 'AI Core Pro', area: '工作' })
    await eng.createWikiPage('总览', '[A](projects/AI Core/AI Core.md) [Enc](projects/AI%20Core/AI%20Core.md) [B](projects/AI Core Pro/AI Core Pro.md)', ['projects/AI Core/AI Core.md'])

    await assert.rejects(() => eng.renameProject('AI Core', 'CON'))
    await assert.rejects(() => eng.renameProject('AI Core', '00_ideas'))
    await assert.rejects(() => eng.renameProject('AI Core', 'AI Core Pro'))
    await assert.rejects(() => eng.renameProject('AI Core', 'bad.'))

    await eng.renameProject('AI Core', 'AI V2')
    const wiki = (await eng.readFile('wiki/总览.md')).content
    assert.ok(wiki.includes('projects/AI V2/AI V2.md'))
    assert.ok(wiki.includes('projects/AI%20V2/AI%20V2.md'))
    assert.ok(wiki.includes('projects/AI Core Pro/AI Core Pro.md')) // sibling prefix untouched!

    // Case-only rename
    await eng.renameProject('AI V2', 'ai v2')
    const snap = await eng.getSnapshot('2026-12-09', undefined, false)
    assert.ok(snap.projects.some((p) => p.name === 'ai v2'))
  })
})

// P12: clearSampleData preserves user edits and deletes untouched samples (I10)
test('P12 [I10]: clearSampleData preserves every user-edited sample file and removes untouched ones', async () => {
  await withTmpDir(async (dir) => {
    await initializeVault(dir, { withSample: true, initGit: false, now: new Date('2026-12-09T10:00:00') })
    const editedIdea = join(dir, 'projects/00_ideas/示例-整理年度复盘清单.md')
    const customText = (await readFile(editedIdea, 'utf8')) + '\n我的补充内容\n'
    await writeFile(editedIdea, customText, 'utf8')
    await mkdir(join(dir, 'projects/示例-搭建个人主页/01_tasks'), { recursive: true })
    await writeFile(join(dir, 'projects/示例-搭建个人主页/01_tasks/2026-12-09-note.md'), '个人文件', 'utf8')

    const res = await clearSampleData(dir)
    assert.ok(res.removedCount > 0 && res.skippedCount > 0)
    assert.equal(await hasSampleDataMarker(dir), false)
    assert.equal(await readFile(editedIdea, 'utf8'), customText)
    assert.equal(await readFile(join(dir, 'projects/示例-搭建个人主页/01_tasks/2026-12-09-note.md'), 'utf8'), '个人文件')
  })
})

// P13: Cache coherence equivalence under interleaved engine mutations & same-size external writes (I12)
test('P13 [I12]: cached engine snapshot strictly equals fresh uncached engine after every random internal & external mutation', async () => {
  await withTmpDir(async (dir) => {
    const fixedNow = () => new Date('2026-12-09T10:00:00')
    await initializeVault(dir, { withSample: true, initGit: false, now: fixedNow() })
    const cached = createLifeWikiEngine(dir, { now: fixedNow })
    const rng = createRng(1313)

    const stripGit = (s: Awaited<ReturnType<typeof cached.getSnapshot>>) => ({ ...s, git: { isRepo: s.git.isRepo, dirtyCount: 0 } })
    const assertCoherent = async (stepLabel: string) => {
      for (const inc of [false, true]) {
        const a = stripGit(await cached.getSnapshot('2026-12-09', '2026-W50', inc))
        const b = stripGit(await createLifeWikiEngine(dir, { now: fixedNow }).getSnapshot('2026-12-09', '2026-W50', inc))
        assert.deepEqual(a, b, `Cache divergence at step [${stepLabel}] (includeKnowledge=${inc})`)
      }
    }

    await assertCoherent('init')
    await cached.createProject({ name: 'Coherence', area: '工作' })
    await assertCoherent('createProject')

    for (let step = 0; step < 20; step += 1) {
      const op = rng.int(0, 6)
      if (op === 0) {
        await cached.addTask('Coherence', `随机任务-${step}`, '2026-12-09', rng.pick(PRIOS))
        await assertCoherent(`addTask-${step}`)
      } else if (op === 1) {
        const snap = await cached.getSnapshot('2026-12-09', '2026-W50', false)
        const grp = snap.today.groups.find((g) => g.projectName === 'Coherence')
        if (grp && grp.tasks.length > 0) {
          const t = rng.pick(grp.tasks)
          await cached.toggleTask(grp.fileRelPath, t.lineIndex)
          await assertCoherent(`toggleTask-${step}`)
        }
      } else if (op === 2) {
        // Adversarial same-tick, EXACT SAME BYTE-SIZE external fs.writeFile overwrite (racy-mtime test!)
        const p = join(dir, 'projects/Coherence/01_tasks/2026-12-09.md')
        const raw = await readFile(p, 'utf8')
        const flipped = raw.includes('- [ ] ') ? raw.replace('- [ ] ', '- [x] ') : raw.replace('- [x] ', '- [ ] ')
        assert.equal(Buffer.byteLength(flipped), Buffer.byteLength(raw))
        await writeFile(p, flipped, 'utf8')
        await assertCoherent(`external-same-size-${step}`)
      } else if (op === 3) {
        await cached.appendDiary(`外部与内部混写日记 ${step}`, '2026-12-09', `10:${String(step).padStart(2, '0')}`)
        await assertCoherent(`diary-${step}`)
      } else if (op === 4) {
        await cached.addInboxItem(`灵感 ${step}`, '2026-12-09')
        await assertCoherent(`inbox-${step}`)
      } else if (op === 5) {
        await cached.createWikiPage(`知识页-${step}`, `内容 ${step}`, ['projects/Coherence/Coherence.md'])
        await assertCoherent(`wiki-${step}`)
      } else {
        await writeFile(join(dir, `raw/ext-${step}.md`), `---\ntitle: 外部文章 ${step}\nfetched: 2026-12-09\n---\n\n正文内容不少于六个字符 ${step}\n`, 'utf8')
        await assertCoherent(`external-raw-${step}`)
      }
    }
  })
})
