import { diaryTimeline } from '../src/shared/diaryTimeline.ts'
import { initialOrder, movePin, recordProgress, stableCards } from '../src/client/todayOrder.ts'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { clearSampleData, initializeVault, inspectDirectory } from '../src/core/scaffold.ts'
import { parseTaskFile } from '../src/core/markdown.ts'
import { createLifeWikiEngine } from '../src/core/vault.ts'
import { applyIdeaSections, parseIdeaSections } from '../src/client/ideaMarkdown.ts'
import { applyReviewSections, parseReviewSections } from '../src/client/reviewMarkdown.ts'
import { applyOptimisticTaskTextEdit, sortTasks } from '../src/shared/taskFormat.ts'
import type { TaskItem } from '../src/shared/types.ts'

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'life-wiki-test-'))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

describe('LifeWiki Onboarding & Sample Cleanup (Seam 1A)', () => {
  it('inspects empty folder, initializes sample vault, clears sample while preserving user items', async () => {
    await withTempDir(async (dir) => {
      const before = await inspectDirectory(dir)
      assert.equal(before.isEmpty, true)
      assert.equal(before.looksLikeVault, false)

      const now = new Date('2026-11-24T09:30:00+08:00')
      await initializeVault(dir, { withSample: true, initGit: false, now })

      const after = await inspectDirectory(dir)
      assert.equal(after.looksLikeVault, true)
      assert.equal(after.hasProjects, true)
      assert.equal(after.hasInbox, true)

      const engine = createLifeWikiEngine(dir, { now: () => now })
      let snap = await engine.getSnapshot('2026-11-24')
      assert.equal(snap.hasSampleData, true)
      assert.equal(snap.projects.length, 1)
      assert.equal(snap.ideas.length, 1)
      assert.equal(snap.knowledge.wikiPages.length, 1)
      assert.equal(snap.knowledge.rawEntries.length, 1)
      assert.equal(snap.diaries.length, 1)

      // Add a user-owned project and inbox item before clearing sample data
      await engine.createProject({
        name: '我的真实项目',
        area: '工作',
        timeframe: '本月',
        idea: '用户自己创建的项目',
        goal: '保留不被示例清理误删',
      })
      await engine.addInboxItem('用户自己的灵感', '2026-11-24')

      const cleared = await clearSampleData(dir)
      assert.ok(cleared.removedCount >= 5)

      snap = await engine.getSnapshot('2026-11-24')
      assert.equal(snap.hasSampleData, false)
      assert.equal(snap.projects.length, 1)
      assert.equal(snap.projects[0]?.name, '我的真实项目')
      assert.equal(snap.ideas.length, 0)
      assert.equal(snap.inbox.items.length, 1)
      assert.match(snap.inbox.items[0]!.text, /用户自己的灵感/)
    })
  })
})

describe('LifeWiki Full Manual Closed-Loop (Seam 1B)', () => {
  it('runs complete loop: inbox -> idea -> promote -> task -> weekly review -> archive -> wiki -> areas', async () => {
    await withTempDir(async (dir) => {
      const now = new Date('2026-11-24T10:00:00+08:00') // 2026-W48
      await initializeVault(dir, { withSample: false, initGit: false, now })
      const engine = createLifeWikiEngine(dir, { now: () => now })

      // 1. Customize areas and verify persistence in system/schema.md
      await engine.updateAreas(['工作', '学习', '健康', '副业'])
      let snap = await engine.getSnapshot('2026-11-24')
      assert.deepEqual(snap.areas, ['工作', '学习', '健康', '副业'])

      // 2. Inbox -> Idea -> Promote to full 5-piece project
      await engine.addInboxItem('做一款播客剪辑小工具', '2026-11-24')
      snap = await engine.getSnapshot('2026-11-24')
      const inboxLine = snap.inbox.items[0]!.lineIndex
      const ideaPath = await engine.inboxToIdea(inboxLine, '播客剪辑工具')
      assert.equal(ideaPath, 'projects/00_ideas/播客剪辑工具.md')

      const projHome = await engine.promoteIdeaToProject('播客剪辑工具', {
        area: '副业',
        created: '2026-11-24',
        deadline: '2026-12-31',
        goal: '完成音频去静音脚本并发布首版',
      })
      assert.equal(projHome, 'projects/播客剪辑工具/播客剪辑工具.md')
      snap = await engine.getSnapshot('2026-11-24')
      assert.equal(snap.projects[0]?.created, '2026-11-24')
      assert.equal(snap.projects[0]?.deadline, '2026-12-31')

      // 2b. Inline update project goal & verify plan ignores empty placeholder items
      await engine.updateProjectMeta('播客剪辑工具', {
        goal: '完成音频去静音脚本、补齐测试并发布首版',
      })
      snap = await engine.getSnapshot('2026-11-24')
      assert.equal(snap.projects[0]?.goal, '完成音频去静音脚本、补齐测试并发布首版')
      assert.equal(snap.projects[0]?.plan.length, 0)
      await engine.addPlanItem('播客剪辑工具', '设计 CLI 参数与去静音阈值')
      snap = await engine.getSnapshot('2026-11-24')
      assert.equal(snap.projects[0]?.plan.length, 1)
      assert.match(snap.projects[0]!.plan[0]!.text, /设计 CLI 参数与去静音阈值/)

      // 3. Add and complete tasks with priority & minutes + append diary
      const taskFile = await engine.addTask(
        '播客剪辑工具',
        '调研 ffmpeg 静音检测参数',
        '2026-11-24',
        'high',
      )
      snap = await engine.getSnapshot('2026-11-24')
      const grp = snap.today.groups.find((g) => g.projectName === '播客剪辑工具')!
      assert.equal(grp.tasks[0]?.priority, 'high')
      await engine.setTaskPriority(taskFile, grp.tasks[0]!.lineIndex, 'low')
      await engine.toggleTask(taskFile, grp.tasks[0]!.lineIndex, 45)
      await engine.setTaskMinutes(taskFile, grp.tasks[0]!.lineIndex, 60)
      const taskRaw60 = await readFile(join(dir, taskFile), 'utf8')
      assert.match(taskRaw60, /\[低\].*（60 min）/)
      snap = await engine.getSnapshot('2026-11-24')
      assert.equal(snap.today.groups.find((g) => g.projectName === '播客剪辑工具')?.totalMinutes, 60)
      assert.equal(snap.today.groups.find((g) => g.projectName === '播客剪辑工具')?.tasks[0]?.priority, 'low')
      await engine.setTaskMinutes(taskFile, grp.tasks[0]!.lineIndex, 45)
      await engine.appendDiary('今天推进了播客工具调研，效率不错。', '2026-11-24', '21:10')

      // 4. Auto-generate weekly review draft from this week's tasks & finalize it
      const reviewPath = await engine.generateWeeklyReviewDraft('播客剪辑工具', '2026-W48')
      assert.equal(reviewPath, 'projects/播客剪辑工具/03_reviews/2026-W48.md')
      const reviewRaw = await readFile(join(dir, reviewPath), 'utf8')
      assert.match(reviewRaw, /调研 ffmpeg 静音检测参数/)
      assert.match(reviewRaw, /0\.8 小时|45 分钟/)

      await engine.updateReview(reviewPath, { status: 'final', nextWeek: ['写出第一版 CLI'] })

      // 5. Create wiki page and verify index.md & log.md updated
      const wikiPath = await engine.createWikiPage('ffmpeg 静音检测笔记', '使用 silencedetect 滤镜。', [
        'projects/播客剪辑工具/01_tasks/2026-11-24.md',
      ])
      assert.equal(wikiPath, 'wiki/ffmpeg 静音检测笔记.md')
      const idxRaw = await readFile(join(dir, 'wiki/index.md'), 'utf8')
      assert.match(idxRaw, /ffmpeg 静音检测笔记/)

      // 6. Archive project -> moves into 99_archives/ -> restore back
      await engine.archiveProject('播客剪辑工具', 'done')
      snap = await engine.getSnapshot('2026-11-24')
      assert.equal(snap.projects.length, 0)
      assert.equal(snap.archivedProjects.length, 1)
      assert.equal(snap.archivedProjects[0]?.status, 'done')

      await engine.restoreProject('播客剪辑工具')
      snap = await engine.getSnapshot('2026-11-24')
      assert.equal(snap.projects.length, 1)
      assert.equal(snap.projects[0]?.status, 'doing')
      assert.equal(snap.reviewCenter.weekDiaries.length, 1)
      assert.equal(snap.knowledge.wikiPages.length, 1)
    })
  })

  it('parses and updates idea evaluation sections losslessly while preserving frontmatter and other sections', () => {
    const sample = [
      '---',
      'status: idea',
      'area: ',
      'created: 2026-11-24',
      'deadline: ',
      '---',
      '',
      '## 想法',
      '',
      '整理年底复盘清单',
      '',
      '## 动机',
      '',
      '**为什么想做：** 每年年底容易一晃而过',
      '**不做会怎样：** 重复踩坑',
      '**要付出什么：** 2 小时',
      '**做完能带来什么真实变化：** 带着清晰方向进入下一年',
      '',
      '## 认知',
      '',
      '先翻过去三个月日记',
      '',
      '## 判断',
      '',
      '再想想：周末再确认。（2026-11-20）',
      '',
      '## 目标',
      '',
      '保留原目标',
      '',
    ].join('\n')

    const parsed = parseIdeaSections(sample)
    assert.equal(parsed.idea, '整理年底复盘清单')
    assert.equal(parsed.why, '每年年底容易一晃而过')
    assert.equal(parsed.realChange, '带着清晰方向进入下一年')
    assert.equal(parsed.verdict, '再想想')
    assert.equal(parsed.judgmentReason, '周末再确认')

    const updated = applyIdeaSections(
      sample,
      { ...parsed, cost: '半天安静时间', verdict: '做', judgmentReason: '投入小回报高' },
      '2026-11-24',
    )
    assert.match(updated, /created: 2026-11-24/)
    assert.match(updated, /\*\*要付出什么：\*\* 半天安静时间/)
    assert.match(updated, /做：投入小回报高。（2026-11-20）/)
    assert.match(updated, /## 目标\n\n保留原目标/)
  })

  it('parses and updates weekly review sections (3-section + legacy 4-section compat)', () => {
    // 1. New 3-section review (本周进展 / 问题与反思 / 下周重点)
    const modern = [
      '---',
      'status: draft',
      '---',
      '',
      '## 本周进展（11-23 ~ 11-29）',
      '',
      '1. ✅ 完成主页结构',
      '',
      '本周投入：1.5 小时',
      '',
      '## 问题与反思',
      '',
      '- 先写纯文本再排版效率高一倍',
      '',
      '## 下周重点',
      '',
      '1. 补齐 3 个项目截图',
      '',
    ].join('\n')

    const parsedModern = parseReviewSections(modern)
    assert.equal(parsedModern.status, 'draft')
    assert.equal(parsedModern.totalHoursLine, '本周投入：1.5 小时')
    assert.deepEqual(parsedModern.thisWeekItems, [{ done: true, text: '完成主页结构' }])
    assert.deepEqual(parsedModern.reflections, ['先写纯文本再排版效率高一倍'])
    assert.deepEqual(parsedModern.nextWeekItems, ['补齐 3 个项目截图'])

    const updatedModern = applyReviewSections(modern, {
      ...parsedModern,
      status: 'final',
      thisWeekItems: [
        ...parsedModern.thisWeekItems,
        { done: false, text: '3 个项目截图尚未收齐' },
      ],
      reflections: [...parsedModern.reflections, '每次改动做视觉验收'],
    })
    assert.match(updatedModern, /status: final/)
    assert.match(updatedModern, /## 本周进展（11-23 ~ 11-29）/)
    assert.match(updatedModern, /1\. ✅ 完成主页结构/)
    assert.match(updatedModern, /2\. ❌ 3 个项目截图尚未收齐/)
    assert.match(updatedModern, /本周投入：1\.5 小时/)
    assert.match(updatedModern, /## 问题与反思[\s\S]*- 每次改动做视觉验收/)
    assert.match(updatedModern, /## 下周重点/)

    // 2. Legacy 4-section (+ 没做的 + custom section) read compat & lossless non-reflection edits
    const legacy = [
      '---',
      'status: draft',
      '---',
      '',
      '## 本周（11-10 ~ 11-15）',
      '',
      '**阶段主题**',
      '- 普通进展说明',
      '1. ✅ 明确完成项',
      '',
      '## 原因',
      '',
      '- 花了些时间打磨文案',
      '',
      '## 经验',
      '',
      '- 先写纯文本再排版',
      '',
      '## 下周',
      '',
      '1. 补齐截图',
      '',
      '## 没做的',
      '',
      '- ❌ 排版还停着',
      '',
      '## 飞书同步',
      '',
      '已同步 12 条',
      '',
    ].join('\n')

    const parsedLegacy = parseReviewSections(legacy)
    assert.deepEqual(parsedLegacy.thisWeekItems, [
      { done: null, text: '**阶段主题**' },
      { done: null, text: '普通进展说明' },
      { done: true, text: '明确完成项' },
    ])
    assert.deepEqual(parsedLegacy.reflections, [
      '**未完成**',
      '❌ 排版还停着',
      '**原因**',
      '花了些时间打磨文案',
      '**经验**',
      '先写纯文本再排版',
    ])

    // Editing only status / progress keeps legacy sections & custom sections byte-intact
    const legacyStatusOnly = applyReviewSections(legacy, { ...parsedLegacy, status: 'final' })
    assert.match(legacyStatusOnly, /status: final/)
    assert.match(legacyStatusOnly, /## 原因/)
    assert.match(legacyStatusOnly, /## 经验/)
    assert.match(legacyStatusOnly, /## 没做的/)
    assert.match(legacyStatusOnly, /## 飞书同步\n\n已同步 12 条/)

    // Editing reflections cleanly migrates legacy reflection blocks into ## 问题与反思 while keeping custom sections
    const legacyMigrated = applyReviewSections(legacy, {
      ...parsedLegacy,
      reflections: [...parsedLegacy.reflections, '新加一条反思'],
    })
    assert.match(legacyMigrated, /## 问题与反思/)
    assert.match(legacyMigrated, /- 新加一条反思/)
    assert.doesNotMatch(legacyMigrated, /^## 原因$/m)
    assert.doesNotMatch(legacyMigrated, /^## 经验$/m)
    assert.doesNotMatch(legacyMigrated, /^## 没做的$/m)
    assert.match(legacyMigrated, /## 飞书同步\n\n已同步 12 条/)
  })

  it('sorts projects, today groups, and review metrics consistently by most recent activity', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'life-wiki-sort-'))
    try {
      await initializeVault(dir, {
        withSample: false,
        initGit: false,
        now: new Date('2026-11-24T09:00:00'),
      })
      const engine = createLifeWikiEngine(dir, { now: () => new Date('2026-11-24T09:00:00') })

      await engine.createProject({ name: '海晞项目', area: '工作', created: '2026-10-01' })
      await engine.createProject({ name: 'AlphaPlugin', area: '工作', created: '2026-11-01' })
      await engine.createProject({ name: '长期记录', area: '生活', created: '2026-10-05' })

      // Make all three 'doing'
      await engine.updateProjectMeta('海晞项目', { status: 'doing' })
      await engine.updateProjectMeta('AlphaPlugin', { status: 'doing' })
      await engine.updateProjectMeta('长期记录', { status: 'doing' })

      // Give distinct latest activity dates: AlphaPlugin (11-24) > 海晞项目 (11-22) > 长期记录 (11-10)
      // First clear the auto-created 2026-11-24 task & W48 review stubs on older ones
      const { rm } = await import('node:fs/promises')
      await rm(join(dir, 'projects/海晞项目/01_tasks/2026-11-24.md'), { force: true })
      await rm(join(dir, 'projects/海晞项目/03_reviews/2026-W48.md'), { force: true })
      await rm(join(dir, 'projects/长期记录/01_tasks/2026-11-24.md'), { force: true })
      await rm(join(dir, 'projects/长期记录/03_reviews/2026-W48.md'), { force: true })

      await engine.addTask('AlphaPlugin', '今天推进插件', '2026-11-24', 'high')
      await engine.addTask('海晞项目', '前天做的任务', '2026-11-22', 'medium')
      await engine.addTask('长期记录', '两周前的记录', '2026-11-10', 'low')

      const snap = await engine.getSnapshot('2026-11-24', '2026-W48')
      assert.deepEqual(
        snap.projects.map((p) => p.name),
        ['AlphaPlugin', '海晞项目', '长期记录'],
      )
      assert.deepEqual(
        snap.reviewCenter.projectMetrics.map((m) => m.projectName),
        ['AlphaPlugin', '海晞项目', '长期记录'],
      )
      assert.deepEqual(
        snap.today.groups.map((g) => g.projectName),
        ['AlphaPlugin', '海晞项目', '长期记录'],
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('sorts unchecked tasks before checked tasks then by priority, and supports editing and deleting tasks losslessly', async () => {
    const sampleItems: TaskItem[] = [
      {
        lineIndex: 5,
        checked: true,
        text: '[高] 已完成高优',
        priority: 'high',
        minutes: 30,
        fromDate: null,
        rawLine: '- [x] [高] 已完成高优（30 min）',
      },
      {
        lineIndex: 6,
        checked: true,
        text: '[中] 已完成中优',
        priority: 'medium',
        minutes: null,
        fromDate: null,
        rawLine: '- [x] [中] 已完成中优',
      },
      {
        lineIndex: 7,
        checked: false,
        text: '[低] 未完成低优',
        priority: 'low',
        minutes: null,
        fromDate: null,
        rawLine: '- [ ] [低] 未完成低优',
      },
      {
        lineIndex: 8,
        checked: false,
        text: '[高] 未完成高优',
        priority: 'high',
        minutes: null,
        fromDate: null,
        rawLine: '- [ ] [高] 未完成高优',
      },
      {
        lineIndex: 9,
        checked: false,
        text: '[中] 未完成中优',
        priority: 'medium',
        minutes: null,
        fromDate: null,
        rawLine: '- [ ] [中] 未完成中优',
      },
    ]

    assert.deepEqual(
      sortTasks(sampleItems).map((t) => t.lineIndex),
      [8, 9, 7, 5, 6],
    )

    // Optimistic text edit preserves priority & trailing duration
    const optEdited = applyOptimisticTaskTextEdit(sampleItems[0]!, '已完成高优-改名')
    assert.equal(optEdited.priority, 'high')
    assert.equal(optEdited.text, '[高] 已完成高优-改名')

    await withTempDir(async (dir) => {
      const now = new Date('2026-11-24T10:00:00+08:00')
      await initializeVault(dir, { withSample: false, initGit: false, now })
      const engine = createLifeWikiEngine(dir, { now: () => now })
      await engine.createProject({ name: '效率优化', area: '工作' })

      const relPath = await engine.addTask('效率优化', '旧任务标题', '2026-11-24', 'high')
      await engine.addTask('效率优化', '待删除任务', '2026-11-24', 'low')

      let snap = await engine.getSnapshot('2026-11-24')
      let tasks = snap.today.groups.find((g) => g.projectName === '效率优化')!.tasks
      assert.equal(tasks.length, 2)

      // Add duration + toggle first task, then edit text -> priority & minutes & checkbox stay intact
      await engine.toggleTask(relPath, tasks[0]!.lineIndex, 45)
      await engine.updateTaskText(relPath, tasks[0]!.lineIndex, '新任务标题\n补充说明')

      let raw = await readFile(join(dir, relPath), 'utf8')
      assert.match(raw, /- \[x\] \[高\] 新任务标题 补充说明（45 min）/)

      // Reject blank text
      await assert.rejects(() => engine.updateTaskText(relPath, tasks[0]!.lineIndex, '   '))
      await assert.rejects(() => engine.updateTaskText(relPath, tasks[0]!.lineIndex, '[高]   '))

      // Delete second task
      snap = await engine.getSnapshot('2026-11-24')
      tasks = snap.today.groups.find((g) => g.projectName === '效率优化')!.tasks
      assert.equal(tasks.length, 2)
      assert.equal(tasks[0]?.minutes, 45)
      assert.equal(tasks[0]?.priority, 'high')

      await engine.deleteTask(relPath, tasks[1]!.lineIndex)
      raw = await readFile(join(dir, relPath), 'utf8')
      assert.doesNotMatch(raw, /待删除任务/)
      assert.match(raw, /新任务标题 补充说明/)

      snap = await engine.getSnapshot('2026-11-24')
      assert.equal(snap.today.groups.find((g) => g.projectName === '效率优化')!.tasks.length, 1)
    })
  })

  it('parses legacy task/log aliases (待办/记录) and freeform fallback task files gracefully', () => {
    const aliasDoc = [
      '---',
      'status: doing',
      '---',
      '',
      '## 待办',
      '',
      '- [x] 跑通对标流程',
      '- [ ] 明天继续拆爆款',
      '',
      '## 记录',
      '',
      '- 11:30 完成了第一批整理',
      '',
    ].join('\n')

    const parsedAlias = parseTaskFile(aliasDoc)
    assert.equal(parsedAlias.valid, true)
    assert.equal(parsedAlias.tasks.length, 2)
    assert.equal(parsedAlias.tasks[0]?.checked, true)
    assert.equal(parsedAlias.logs.length, 1)
    assert.match(parsedAlias.logs[0]!, /完成了第一批整理/)

    const freeformDoc = [
      '# 2026-11-24 任务记录',
      '',
      '## 1. 定时任务执行',
      '',
      '- [x] 自动精选 10 条',
      '- 已私信通知确认',
      '',
    ].join('\n')

    const parsedFreeform = parseTaskFile(freeformDoc)
    assert.equal(parsedFreeform.valid, false)
    assert.ok(parsedFreeform.formatIssues.length >= 2)
    assert.equal(parsedFreeform.tasks.length, 1)
    assert.equal(parsedFreeform.tasks[0]?.text, '自动精选 10 条')
    assert.equal(parsedFreeform.logs.length, 2)
    assert.equal(parsedFreeform.logs[0], '## 1. 定时任务执行')
  })

  it('scans raw/ dynamically by local source folders, expands multi-article dirs, extracts repo files/tiers, and links wiki citations', async () => {
    await withTempDir(async (dir) => {
      const now = new Date('2026-11-25T09:00:00+08:00')
      await initializeVault(dir, { withSample: false, initGit: false, now })

      // 1. Multi-article web source directory (should expand to 2 independent entries with real titles)
      await mkdir(join(dir, 'raw/web/anthropic'), { recursive: true })
      await writeFile(
        join(dir, 'raw/web/anthropic/building-effective-agents.md'),
        [
          '---',
          'source: https://www.anthropic.com/research/building-effective-agents',
          'fetched: 2026-10-12',
          '---',
          '',
          'Title: Building effective agents',
          '',
          'Core guidance on agent workflows.',
        ].join('\n'),
        'utf8',
      )
      await writeFile(
        join(dir, 'raw/web/anthropic/context-engineering.md'),
        [
          '---',
          'source: https://www.anthropic.com/engineering/context',
          'fetched: 2026-11-20',
          '---',
          '',
          'Title: Effective context engineering',
          '',
          'Context is a finite resource.',
        ].join('\n'),
        'utf8',
      )

      // 2. User-created dynamic source folder (raw/bilibili/) -> automatically becomes 'bilibili' bucket
      await mkdir(join(dir, 'raw/bilibili/up主'), { recursive: true })
      await writeFile(
        join(dir, 'raw/bilibili/up主/2026-11-24_剪辑流程拆解.md'),
        [
          '---',
          'source: https://www.bilibili.com/video/BV123456',
          'fetched: 2026-11-24',
          '---',
          '',
          '# 剪辑流程拆解',
          '',
          '完整步骤记录。',
        ].join('\n'),
        'utf8',
      )

      // 3. GitHub repo L2 (mentions English "fork" in description + has repository.zip -> must be L2, not L3!)
      await mkdir(join(dir, 'raw/cool-plugin/docs'), { recursive: true })
      await writeFile(join(dir, 'raw/cool-plugin/README.md'), '# Cool Plugin\n', 'utf8')
      await writeFile(join(dir, 'raw/cool-plugin/README.zh-CN.md'), '# 酷炫插件\n', 'utf8')
      await writeFile(join(dir, 'raw/cool-plugin/docs/API.md'), '# API Docs\n', 'utf8')
      await writeFile(join(dir, 'raw/cool-plugin/repository.zip'), 'PK', 'utf8')
      await writeFile(
        join(dir, 'raw/cool-plugin/SOURCE.md'),
        [
          '# 来源记录｜cool-plugin',
          '',
          '- 原始地址：https://github.com/example/cool-plugin',
          '- 获取日期：2026-11-22',
          '- 收藏档位：**L2 防闭源冷备**',
          '',
          '## 说明',
          '',
          '**简介**——这是一个增强版 fork 插件，用于演示冷备与多文档切换。',
        ].join('\n'),
        'utf8',
      )

      // 4. Nested personal archive under raw/me/notion/
      await mkdir(join(dir, 'raw/me/notion/goals'), { recursive: true })
      await writeFile(join(dir, 'raw/me/notion/SOURCE.md'), '# 来源记录｜notion\n', 'utf8')
      await writeFile(join(dir, 'raw/me/notion/goals/年度目标.md'), '# 年度目标\n', 'utf8')

      const engine = createLifeWikiEngine(dir, { now: () => now })
      await engine.createWikiPage('Agent 架构笔记', '结合两篇来源总结。', [
        'raw/web/anthropic/building-effective-agents.md',
        'raw/cool-plugin/docs/API.md',
      ])

      const snap = await engine.getSnapshot('2026-11-25')
      const raw = snap.knowledge.rawEntries

      // Both Anthropic articles expanded cleanly under 'web' with real titles
      const webItems = raw.filter((r) => r.category === 'web')
      assert.equal(webItems.length, 2)
      assert.equal(webItems[0]?.name, 'Effective context engineering')
      assert.equal(webItems[1]?.name, 'Building effective agents')
      assert.equal(webItems[1]?.sourceGroup, 'anthropic')
      assert.deepEqual(webItems[1]?.citedByWiki, ['Agent 架构笔记'])

      // Custom bilibili folder automatically surfaced as 'bilibili' bucket
      const biliItems = raw.filter((r) => r.category === 'bilibili')
      assert.equal(biliItems.length, 1)
      assert.equal(biliItems[0]?.name, '剪辑流程拆解')
      assert.equal(biliItems[0]?.sourceGroup, 'up主')

      // GitHub repo accurately classified as L2, prefers Chinese README, exposes all docs, links Wiki citation
      const repo = raw.find((r) => r.category === 'GitHub' && r.name === 'cool-plugin')!
      assert.ok(repo)
      assert.equal(repo.tier, 'L2')
      assert.equal(repo.openRelPath, 'raw/cool-plugin/README.zh-CN.md')
      assert.equal(repo.files.length, 4)
      assert.match(repo.excerpt, /这是一个增强版 fork 插件/)
      assert.deepEqual(repo.citedByWiki, ['Agent 架构笔记'])

      // Nested raw/me/notion/ files exposed inside folder entry
      const notion = raw.find((r) => r.category === 'me' && r.name === 'notion')!
      assert.ok(notion)
      assert.equal(notion.kind, 'folder')
      assert.equal(notion.fileCount, 1)
      assert.ok(notion.files.some((f) => f.relPath === 'raw/me/notion/goals/年度目标.md'))
    })
  })

  it('supports daily recurring tasks in project homepage and non-destructive carry-over from prior day', async () => {
    await withTempDir(async (dir) => {
      const day1 = new Date('2026-11-25T10:00:00+08:00')
      await initializeVault(dir, { withSample: false, initGit: false, now: day1 })
      const engine = createLifeWikiEngine(dir, { now: () => day1 })
      await engine.createProject({ name: '内容运营', area: '工作' })

      // Day 1: set 2 recurring tasks -> stored cleanly under ## 每日重复 before ## 总结
      await engine.setRecurringTask('内容运营', '发布朋友圈', 'medium', true)
      await engine.setRecurringTask('内容运营', '剪辑短视频', 'high', true)
      // Update priority of existing recurring task
      await engine.setRecurringTask('内容运营', '发布朋友圈', 'high', true)

      let homeRaw = await readFile(join(dir, 'projects/内容运营/内容运营.md'), 'utf8')
      assert.match(homeRaw, /## 每日重复[\s\S]*- \[高\] 发布朋友圈[\s\S]*- \[高\] 剪辑短视频[\s\S]*## 总结/)

      // On Day 1 (11-25), add an unfinished normal task + an already-completed recurring task + an already-carried task
      await engine.addTask('内容运营', '选题脚本制作', '2026-11-25', 'high')
      await engine.addTask('内容运营', '已经完成的普通任务', '2026-11-25', 'low')
      await engine.addTask('内容运营', '发布朋友圈', '2026-11-25', 'high')
      const day1Snap = await engine.getSnapshot('2026-11-25')
      const d1Tasks = day1Snap.today.groups.find((g) => g.projectName === '内容运营')!.tasks
      const doneNormal = d1Tasks.find((t) => t.text.includes('已经完成的普通任务'))!
      await engine.toggleTask('projects/内容运营/01_tasks/2026-11-25.md', doneNormal.lineIndex, 20)

      // Older task (> 7 days ago) should NOT trigger carry-over when a prior day within 7 days exists or on day 9
      await engine.addTask('内容运营', '很久以前的旧任务', '2026-11-10', 'low')

      // Check Day 2 (2026-11-26): today file does NOT exist yet!
      const day2Snap = await engine.getSnapshot('2026-11-26')
      const d2Grp = day2Snap.today.groups.find((g) => g.projectName === '内容运营')!
      assert.equal(d2Grp.exists, false)
      assert.equal(d2Grp.recurringTasks.length, 2)
      // Carry-over excludes completed tasks and recurring tasks ('发布朋友圈')
      assert.equal(d2Grp.carryOverTasks.length, 1)
      assert.equal(d2Grp.carryOverTasks[0]?.text, '选题脚本制作')
      assert.equal(d2Grp.carryOverTasks[0]?.fromLabel, '11-25')

      // Snapshot read must NOT materialize 2026-11-26.md on disk
      await assert.rejects(() => readFile(join(dir, 'projects/内容运营/01_tasks/2026-11-26.md'), 'utf8'))

      // Verify Day 1 file stayed untouched even after carrying over to Day 2
      const d1Before = await readFile(join(dir, 'projects/内容运营/01_tasks/2026-11-25.md'), 'utf8')
      const d2Rel = await engine.carryOverTasks('内容运营', '2026-11-26', [
        d2Grp.carryOverTasks[0]!,
      ])
      assert.equal(d2Rel, 'projects/内容运营/01_tasks/2026-11-26.md')
      const d1After = await readFile(join(dir, 'projects/内容运营/01_tasks/2026-11-25.md'), 'utf8')
      assert.equal(d1After, d1Before)

      // Materialize one recurring task as checked with 30 min
      await engine.materializeRecurringTask('内容运营', '剪辑短视频', 'high', '2026-11-26', {
        checked: true,
        minutes: 30,
      })

      const d2Raw = await readFile(join(dir, d2Rel), 'utf8')
      assert.equal(parseTaskFile(d2Raw).valid, true)
      assert.match(d2Raw, /- \[ \] \[高\] 选题脚本制作（来自 11-25）/)
      assert.match(d2Raw, /- \[x\] \[高\] 剪辑短视频（30 min）/)

      // Editing carried-over task preserves （来自 11-25） tag
      const afterSnap = await engine.getSnapshot('2026-11-26')
      const afterGrp = afterSnap.today.groups.find((g) => g.projectName === '内容运营')!
      assert.equal(afterGrp.carryOverTasks.length, 0)
      const carriedTask = afterGrp.tasks.find((t) => t.text.includes('选题脚本制作'))!
      await engine.updateTaskText(d2Rel, carriedTask.lineIndex, '选题脚本制作-定稿')
      const d2EditedRaw = await readFile(join(dir, d2Rel), 'utf8')
      assert.match(d2EditedRaw, /- \[ \] \[高\] 选题脚本制作-定稿（来自 11-25）/)

      // Removing all recurring tasks cleanly removes the ## 每日重复 section
      await engine.setRecurringTask('内容运营', '发布朋友圈', 'high', false)
      await engine.setRecurringTask('内容运营', '剪辑短视频', 'high', false)
      homeRaw = await readFile(join(dir, 'projects/内容运营/内容运营.md'), 'utf8')
      assert.doesNotMatch(homeRaw, /## 每日重复/)
    })
  })
})

describe('Life Wiki data preservation', () => {
  const day = '2026-11-26'
  const now = new Date(2026, 10, 26, 12)
  it('preserves user additions in sample projects and edited sample diaries', async () => {
    await withTempDir(async dir => {
      await initializeVault(dir, { withSample: true, initGit: false, now })
      const engine = createLifeWikiEngine(dir)
      const project = (await engine.getSnapshot(day)).projects[0]!
      const task = await engine.addTask(project.name, '自己的任务', day)
      const diary = await engine.appendDiary('自己的内容', '2026-11-25')
      const cleared = await clearSampleData(dir)
      assert.ok(cleared.skippedCount > 0)
      assert.match((await engine.readFile(diary)).content, /自己的内容/)
      assert.match((await engine.readFile(task)).content, /自己的任务/)
      assert.equal((await engine.getSnapshot(day)).projects[0]!.name, project.name)
    })
  })

  it('reads all legacy and canonical sections after appending tasks and notes', async () => {
    await withTempDir(async dir => {
      const engine = createLifeWikiEngine(dir)
      await engine.createProject({ name: '示例', area: '工作' })
      const path = await engine.createTaskFile('示例', day)
      await engine.writeFile(path, '## 待办\n- [ ] 历史\n## 记录\n旧日志\n## 反思\n')
      await engine.addTask('示例', '新增', day)
      await engine.appendTaskEntry(path, 'log', '新日志')
      const { content } = await engine.readFile(path)
      assert.doesNotMatch(content, /^## 任务$/m)
      assert.equal(parseTaskFile(content + '\n## 任务\n- [ ] 另一个已有任务\n').tasks.length, 3)
      assert.deepEqual(parseTaskFile(content).logs, ['旧日志', '- 新日志'])
    })
  })

  it('keeps homonymous archived ideas and finalized weekly reviews', async () => {
    await withTempDir(async dir => {
      await initializeVault(dir, { withSample: false, initGit: false })
      const engine = createLifeWikiEngine(dir, { now: () => now })
      await engine.createProject({ name: '课程', area: '工作' })
      const review = await engine.generateWeeklyReviewDraft('课程', '2026-W48')
      const final = '---\nstatus: final\n---\n## 反思\n用户定稿\n'
      await engine.writeFile(review, final)
      await engine.generateWeeklyReviewDraft('课程', '2026-W48')
      assert.equal((await engine.readFile(review)).content, final)
      await engine.createIdea('课程升级', '第一稿')
      const first = await engine.cancelIdea('课程升级', '理由一')
      await engine.createIdea('课程升级', '第二稿')
      const second = await engine.cancelIdea('课程升级', '理由二')
      assert.notEqual(first, second)
      assert.match((await engine.readFile(first)).content, /理由一/)
      assert.match((await engine.readFile(second)).content, /理由二/)
    })
  })

  it('rechecks carry-over sources and limits recurring renames to the chosen day', async () => {
    await withTempDir(async dir => {
      await initializeVault(dir, { withSample: false, initGit: false })
      const engine = createLifeWikiEngine(dir, { now: () => now })
      await engine.createProject({ name: '课程', area: '工作' })
      const source = await engine.addTask('课程', '备课', '2026-11-25')
      const item = (await engine.getSnapshot(day)).today.groups[0]!.carryOverTasks[0]!
      await engine.toggleTask(source, item.sourceLineIndex)
      await assert.rejects(engine.carryOverTasks('课程', day, [item]), /来源任务/)
      await engine.setRecurringTask('课程', '临帖', 'high', true)
      await engine.materializeRecurringTask('课程', '临颜帖', 'high', day, { originalText: '临帖' })
      const group = (await engine.getSnapshot(day)).today.groups[0]!
      assert.equal(group.recurringTasks.length, 0)
      assert.equal(group.tasks.filter(t => t.text.includes('临颜帖')).length, 1)
      assert.equal((await engine.getSnapshot('2026-11-27')).today.groups[0]!.recurringTasks[0]!.text, '临帖')
    })
  })

  it('creates missing archive and weekly review directories on demand', async () => {
    await withTempDir(async (dir) => {
      const engine = createLifeWikiEngine(dir, { now: () => now })
      await mkdir(join(dir, 'projects/00_ideas'), { recursive: true })
      await writeFile(join(dir, 'projects/00_ideas/极简测试.md'), '---\nstatus: idea\n---\n\n## 判断\n\n待定\n', 'utf8')
      const archived = await engine.cancelIdea('极简测试', '目录尚未创建')
      assert.equal(archived, 'projects/99_archives/极简测试.md')
      assert.match((await engine.readFile(archived)).content, /目录尚未创建/)

      await mkdir(join(dir, 'projects/极简项目'), { recursive: true })
      await writeFile(join(dir, 'projects/极简项目/极简项目.md'), '---\nstatus: doing\narea: 工作\n---\n', 'utf8')
      const review = await engine.generateWeeklyReviewDraft('极简项目', '2026-W48')
      assert.equal(review, 'projects/极简项目/03_reviews/2026-W48.md')
      assert.match((await engine.readFile(review)).content, /本周进展/)
    })
  })

  it('renames projects safely with homepage, wiki links, case-only rename, and conflict guards', async () => {
    await withTempDir(async (dir) => {
      await initializeVault(dir, { withSample: false, initGit: false, now })
      const engine = createLifeWikiEngine(dir, { now: () => now })
      await engine.createProject({ name: 'AI-Native建造者', area: '人生方向' })
      await engine.createProject({ name: '已有项目', area: '工作' })
      await engine.addTask('AI-Native建造者', '解剖一个 Skill', day, 'high')
      await engine.createWikiPage(
        'AI学习笔记',
        '见 [项目主页](../projects/AI-Native建造者/AI-Native建造者.md) 与 [任务](../projects/AI-Native建造者/01_tasks/2026-11-26.md)',
        ['projects/AI-Native建造者/AI-Native建造者.md'],
      )

      // Rejects reserved names, illegal characters, and duplicate project names
      await assert.rejects(engine.renameProject('AI-Native建造者', '00_ideas'), /保留目录/)
      await assert.rejects(engine.renameProject('AI-Native建造者', '99_archives'), /保留目录/)
      await assert.rejects(engine.renameProject('AI-Native建造者', 'bad/name'), /特殊字符/)
      await assert.rejects(engine.renameProject('AI-Native建造者', '已有项目'), /项目已存在/)

      // Standard rename updates folder, homepage file, tasks, and wiki references
      const renamed = await engine.renameProject('AI-Native建造者', 'ai-native')
      assert.equal(renamed.name, 'ai-native')
      assert.equal(renamed.relPath, 'projects/ai-native/ai-native.md')
      assert.match((await engine.readFile('projects/ai-native/ai-native.md')).content, /人生方向/)
      assert.match((await engine.readFile(`projects/ai-native/01_tasks/${day}.md`)).content, /解剖一个 Skill/)
      const wikiText = (await engine.readFile('wiki/AI学习笔记.md')).content
      assert.match(wikiText, /projects\/ai-native\/ai-native\.md/)
      assert.match(wikiText, /projects\/ai-native\/01_tasks\/2026-11-26\.md/)
      assert.doesNotMatch(wikiText, /AI-Native建造者/)

      // Case-only rename works reliably even on Windows/macOS case-insensitive filesystems
      const cased = await engine.renameProject('ai-native', 'AI-Native')
      assert.equal(cased.name, 'AI-Native')
      const snap = await engine.getSnapshot(day)
      assert.ok(snap.projects.some((p) => p.name === 'AI-Native'))
      assert.ok(!snap.projects.some((p) => p.name === 'ai-native'))
    })
  })
})

describe('Life Wiki reliability fixes', () => {
  const day = '2026-11-26'
  const week = '2026-W48'
  const now = () => new Date(2026, 10, 26, 12)

  it('changes only the review status, including decimals, custom headings and nested lists', () => {
    const raw = [
      '---', 'status: draft', 'author: me', '---', '', '## 本周进展', '', '### 课程',
      '  - 复盘', '    - 补充说明', '', '## 问题与反思', '', '3.5 小时用在改作业',
      '', '## 下周重点', '', '1. 带课', '',
    ].join('\r\n')
    const draft = parseReviewSections(raw)
    assert.deepEqual(draft.reflections, ['3.5 小时用在改作业'])
    assert.equal(applyReviewSections(raw, { ...draft, status: 'final' }), raw.replace('status: draft', 'status: final'))
    const edited = applyReviewSections(raw, { ...draft, nextWeekItems: ['备课'] })
    assert.equal(edited, raw.replace('1. 带课', '1. 备课'))
  })

  it('keeps the inbox item when a stale window targets an archived or renamed project', async () => {
    await withTempDir(async (dir) => {
      const engine = createLifeWikiEngine(dir, { now })
      await engine.createProject({ name: '课程', area: '工作' })
      await engine.addInboxItem('联系家长')
      const item = (await engine.getSnapshot()).inbox.items[0]!
      await engine.archiveProject('课程', 'done')
      await assert.rejects(engine.inboxToTask(item.lineIndex, '课程', day), { statusCode: 409 })
      assert.deepEqual((await engine.getSnapshot()).inbox.items, [item])
      await engine.restoreProject('课程')
      await engine.renameProject('课程', '课程二')
      await assert.rejects(engine.addTask('课程', '旧页面', day), { statusCode: 409 })
      await assert.rejects(engine.generateWeeklyReviewDraft('课程', week), { statusCode: 409 })
      await engine.renameProject('课程二', '课程')
      await engine.inboxToTask(item.lineIndex, '课程', day)
      const snapshot = await engine.getSnapshot()
      assert.equal(snapshot.inbox.items.length, 0)
      assert.equal(snapshot.today.groups[0]!.tasks.length, 1)
    })
  })

  it('keeps both standalone and illustrated diary sources visible after photos and appends', async () => {
    await withTempDir(async (dir) => {
      const engine = createLifeWikiEngine(dir, { now })
      const standalone = await engine.appendDiary('早上的内容', day, '08:00')
      const original = (await engine.readFile(standalone)).content
      const folder = join(dir, 'raw/me/diary', day)
      await mkdir(folder)
      await writeFile(join(folder, 'photo.jpg'), 'photo')
      const before = (await engine.getSnapshot()).today.diary
      assert.equal(before.content, original)
      assert.equal(before.relPath, standalone)
      assert.equal(before.images.length, 1)
      const illustrated = await engine.appendDiary('下午的内容', day, '14:00')
      const snap = await engine.getSnapshot()
      const entry = snap.today.diary
      assert.equal(snap.diaries.length, 1)
      assert.equal(entry.entryCount, 2)
      assert.match(entry.content, /早上的内容[\s\S]*下午的内容/)
      assert.deepEqual(entry.parts?.map((p) => p.relPath), [standalone, illustrated])
      assert.equal((await engine.readFile(standalone)).content, original)
      assert.deepEqual(snap.reviewCenter.weekDiaries, [entry])
      assert.deepEqual((await engine.getSnapshot()).today.diary, entry)
    })
  })

  it('round-trips archive links, encoded paths and sources without changing external links or siblings', async () => {
    await withTempDir(async (dir) => {
      const engine = createLifeWikiEngine(dir, { now })
      const name = '课程 A'
      const encoded = encodeURIComponent(name)
      const home = await engine.createProject({ name, area: '工作' })
      const page = await engine.createWikiPage('笔记', [
        '[主页](../projects/课程 A/课程 A.md#目标)',
        '[资料](../projects/' + encoded + '/02_resources/resources.md)',
        '[其他](../projects/课程 AB/课程 AB.md)',
        '[外部](https://example.org/projects/课程 A/doc.md)',
      ].join('\n'), [home])
      const original = (await engine.readFile(page)).content
      await engine.archiveProject(name, 'done')
      const archived = (await engine.readFile(page)).content
      assert.ok(archived.includes('  - projects/99_archives/课程 A/课程 A.md'))
      assert.ok(archived.includes('../projects/99_archives/课程 A/课程 A.md#目标'))
      assert.ok(archived.includes('../projects/99_archives/' + encoded + '/02_resources/resources.md'))
      assert.ok(archived.includes('../projects/课程 AB/课程 AB.md'))
      assert.ok(archived.includes('https://example.org/projects/课程 A/doc.md'))
      await engine.restoreProject(name)
      assert.equal((await engine.readFile(page)).content, original)
      assert.match((await engine.readFile(home)).content, /status: doing/)
    })
  })

  it('offers generation for an untouched first-week review and protects user edits', async () => {
    await withTempDir(async (dir) => {
      const engine = createLifeWikiEngine(dir, { now })
      await engine.createProject({ name: '课程', area: '工作' })
      await engine.addTask('课程', '备课（35 min）', day)
      const before = await engine.getSnapshot()
      assert.equal(before.projects[0]!.reviewFiles[0]!.isPlaceholder, true)
      assert.equal(before.reviewCenter.projectMetrics[0]!.review?.isPlaceholder, true)
      const path = await engine.generateWeeklyReviewDraft('课程', week)
      assert.match((await engine.readFile(path)).content, /备课[\s\S]*本周投入：35 分钟/)
      assert.equal((await engine.getSnapshot()).projects[0]!.reviewFiles[0]!.isPlaceholder, false)
      const custom = '---\nstatus: draft\n---\n\n## 本周进展\n\n本周投入：0 小时\n\n## 问题与反思\n\n自己写的\n\n## 下周重点\n'
      await engine.writeFile(path, custom)
      assert.equal((await engine.getSnapshot()).reviewCenter.projectMetrics[0]!.review?.isPlaceholder, false)
      await engine.generateWeeklyReviewDraft('课程', week)
      assert.equal((await engine.readFile(path)).content, custom)
    })
  })
})

describe('Diary reading and stable Today order', () => {
  const day = '2026-11-24'
  it('sorts both diary sources, preserves equal times, untimed text, fenced samples and image paths', () => {
    const parts = [
      { relPath: 'text.md', content: '# 2026-11-24\n开头\n## 9:05 上午\n早\n```md\n## 23:59\n```\n## 19:30\n晚上' },
      { relPath: 'photos/日记.md', content: '## 12:00\n![图](photo.jpg)\n## 19:30\n后来\n## 25:00\n无效时间' },
    ]
    const entry = { date: day, ...parts[0]!, parts }
    const list = diaryTimeline(entry)
    assert.deepEqual(list.map((s) => s.time), [null, '19:30', '19:30', '12:00', '09:05'])
    assert.equal(list[1]!.body, '晚上')
    assert.match(list[2]!.body, /25:00/)
    assert.equal(list[3]!.path, 'photos/日记.md')
    assert.match(list[4]!.body, /23:59/)
    assert.deepEqual(diaryTimeline(entry, true).map((s) => s.time), [null, '09:05', '12:00', '19:30', '19:30'])
  })

  it('keeps latest preview and append-only files when backfilling an earlier time', async () => {
    await withTempDir(async (dir) => {
      const eng = createLifeWikiEngine(dir)
      const original = await eng.appendDiary('晚上', day, '21:00')
      await mkdir(join(dir, 'raw/me/diary', day))
      const extra = await eng.appendDiary('早上', day, '08:30')
      await eng.appendDiary('清晨', day, '06:00')
      await assert.rejects(eng.appendDiary('无效', day, '24:00'), /HH:mm/)
      const { diary } = (await eng.getSnapshot(day)).today
      assert.equal(diary.preview, '晚上')
      assert.equal(diary.previewPath, original)
      assert.equal(diary.entryCount, 3)
      assert.match((await eng.readFile(extra)).content, /早上[\s\S]*清晨/)
    })
  })

  it('keeps ranks while working and applies recent activity on re-entry, scoped by date and vault', async () => {
    const data = new Map<string, string>()
    const old = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, val: string) => data.set(key, val),
    } })
    try {
      await withTempDir(async (dir) => {
        const eng = createLifeWikiEngine(dir)
        for (const name of ['高', '低', '完成']) {
          await eng.createProject({ name, area: '工作', created: day })
          await eng.addTask(name, '测试', day, name === '高' ? 'high' : 'low')
        }
        const { groups } = (await eng.getSnapshot(day)).today
        const done = groups.find((g) => g.projectName === '完成')!
        done.tasks[0]!.checked = true
        const captured = initialOrder(groups, dir, day, true)
        const names = (order = initialOrder(groups, dir, day, true), pins: string[] = []) =>
          stableCards([...groups].reverse(), order, pins).map((g) => g.projectName)
        recordProgress(dir + '2', day, '低')
        recordProgress(dir, '2026-11-25', '低')
        assert.deepEqual(names(), ['高', '低', '完成'])
        recordProgress(dir, day, '低')
        recordProgress(dir, day, '完成')
        assert.deepEqual(names(captured), ['高', '低', '完成'])
        assert.deepEqual(names(), ['低', '高', '完成'])
        assert.deepEqual(names(captured, movePin(['高', '低'], '低', '高')), ['低', '高', '完成'])
        done.recurringTasks = [{ text: '未办', priority: 'high' }]
        assert.equal(names()[0], '完成')
        assert.equal(names(initialOrder(groups, dir, day, false))[2], '完成')
      })
    } finally {
      if (old) Object.defineProperty(globalThis, 'localStorage', old)
      else Reflect.deleteProperty(globalThis, 'localStorage')
    }
  })
})
