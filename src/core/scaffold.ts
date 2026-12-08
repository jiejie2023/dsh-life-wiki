import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { access, lstat, mkdir, readdir, readFile, realpath, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import type { DirectoryInspection } from '../shared/types.ts'
import { formatIsoWeek, formatLocalDate } from './markdown.ts'

const execFileAsync = promisify(execFile)
export const DEFAULT_AREAS = ['工作', '学习', '生活', '人生方向'] as const
export const SAMPLE_MARKER_FILE = 'system/.life-wiki-sample.json'

interface SampleManifest { files: Record<string, string>; lines: Record<string, string[]> }
const pathExists = (p: string) => access(p).then(() => true, () => false)
const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')

async function writeIfMissing(absPath: string, content: string): Promise<boolean> {
  await mkdir(dirname(absPath), { recursive: true })
  try { await writeFile(absPath, content, { flag: 'wx', encoding: 'utf8' }); return true }
  catch (err) { if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false; throw err }
}

export async function inspectDirectory(dirInput: string): Promise<DirectoryInspection> {
  const path = resolve(dirInput.trim())
  const st = await stat(path).catch(() => null)
  if (!st || !st.isDirectory()) {
    return { path, exists: !!st, isDirectory: false, isEmpty: !st, looksLikeVault: false, hasProjects: false, hasInbox: false, hasSystem: false, entryCount: 0 }
  }
  const [entries, hasProjects, hasInbox, hasSystem] = await Promise.all([
    readdir(path).then((l) => l.filter((n) => n !== '.DS_Store' && n !== 'Thumbs.db' && n !== 'desktop.ini')),
    pathExists(join(path, 'projects')), pathExists(join(path, 'inbox.md')), pathExists(join(path, 'system')),
  ])
  return { path, exists: true, isDirectory: true, isEmpty: entries.length === 0, looksLikeVault: hasProjects || hasInbox || hasSystem, hasProjects, hasInbox, hasSystem, entryCount: entries.length }
}

const STATIC_FILES: Record<string, string> = {
  'projects/00_ideas/.gitkeep': '',
  'projects/99_archives/.gitkeep': '',
  'raw/me/diary/.gitkeep': '',
  '.gitignore': '.obsidian/workspace*.json\n.obsidian/cache\n.trash/\n.agent/\n.DS_Store\nThumbs.db\ndesktop.ini\nraw/**/repository.zip\n',
  'AGENTS.md': `# 知识库入口规则\n\n进入本目录后，先读 [设计说明](system/design.md) 和 [规则](system/schema.md)。\n\n根目录四个文件夹：\`projects/\` 放项目（\`00_ideas/\` 放待立项的想法，\`99_archives/\` 放归档），\`raw/\` 放原件，\`wiki/\` 放从原件编译的知识页，\`system/\` 放设计说明、规则和标准模板；根目录另放 \`inbox.md\` 作收件箱。\n\n本知识库以 \`raw/\` 中的原始资料为事实依据。新建或整理文件时遵守 \`system/schema.md\` 与 \`system/templates/\` 的约定；不要修改已有原件，不要把未核对的推测写成已确认知识；要改 \`system/schema.md\` 先征得用户同意。\n`,
  'system/design.md': `# 设计说明\n\n这套 **Life Wiki（人生知识库）** 帮你**少做不值得做的事**，并把做过的事、写下的日记和读过的资料**沉淀成越用越厚的本地知识**。\n\n## 三条原则\n\n1. **先判断，再动手**：想法先进 \`projects/00_ideas/\`，想清楚动机、认知和真实变化，判断“做”再立项。\n2. **少即是多**：根目录只有四个文件夹（\`projects/\`、\`raw/\`、\`wiki/\`、\`system/\`）外加 \`inbox.md\`；领域不建文件夹，只作项目属性。\n3. **本地 Markdown 优先**：纯文本文件，不依赖任何云服务或黑盒数据库，用任何编辑器、Obsidian 或本地 Git 都能打开和回退。\n`,
  'system/schema.md': `# 知识库规则\n\n## 目录职责\n\n- \`inbox.md\`：暂存随手记下的灵感与待分流事项。\n- \`projects/\`：项目目录；主页 \`<项目名>.md\` 的 YAML 属性写 \`status\`（\`idea / cancel / todo / doing / pause / done\`）、\`area\`、\`created\`（\`YYYY-MM-DD\`）、\`deadline\`（可选），正文记录想法、动机、认知、判断、目标、计划、总结；同级放四个留档子目录：\n  - \`01_tasks/YYYY-MM-DD.md\`：当天任务（\`- [ ] [高/中/低] 事情（N min）\`）、日志（重要决定以“决定：”开头）、反思；\`status\` 取 \`todo / doing / done\`。\n  - \`02_resources/resources.md\`：本项目用到的规范、依据与参考资料登记。\n  - \`03_reviews/YYYY-Www.md\`：周复盘（\`## 本周进展\` / \`## 问题与反思\` / \`## 下周重点\`），审核后 \`status\` 从 \`draft\`（待审核）改为 \`final\`（已审核）。\n  - \`04_outputs/outputs.md\`：对外交付成品登记。\n- \`projects/00_ideas/\`：还没决定做不做的想法，一个想法一个 \`.md\`。\n- \`projects/99_archives/\`：已完成（\`done\`）、决定不做（\`cancel\`）或长期暂停的项目归档。\n- \`raw/\`：不可变原件层。个人日记放在 \`raw/me/diary/\`（单文件 \`YYYY-MM-DD.md\` 或图文文件夹 \`YYYY-MM-DD/日记.md\`，原话照录、按时间往后追加）；外部 GitHub 仓库按 L1 轻收藏 / L2 防闭源冷备（\`repository.zip\` 留本地不进 Git） / L3 实战二开分级收藏。\n- \`wiki/\`：从原件和实践经验整理出的长期复用知识页，配套维护 \`wiki/index.md\` 与 \`wiki/log.md\`。\n- \`system/\`：设计说明、规则与标准模板（\`system/templates/\`）。\n\n## 领域清单\n\n领域清单：\n${DEFAULT_AREAS.map((a) => `- ${a}`).join('\n')}\n\n## 写入原则\n\n- 保持普通 Markdown 可读，不依赖专用软件才能理解内容。\n- 不修改 \`raw/\` 中已有原件；日记只保留用户原话。\n- 用户的决定（想法、动机、判断、目标、计划、下周重点、状态变更）只按用户的话写，AI 的建议不直接写成用户的决定。\n`,
  'system/templates/project/project-name.md': `---\nstatus: idea\narea: \ncreated: \ndeadline: \n---\n\n## 想法\n\n一句话：我想做什么。\n\n## 动机\n\n**为什么想做：** \n**不做会怎样：** \n**要付出什么：** \n**做完能带来什么真实变化：** \n\n## 认知\n\n这件事是什么、难在哪、大概要花多久。\n\n## 判断\n\n做 / 不做 / 再想想：理由。（YYYY-MM-DD）\n\n## 目标\n\n一句话，写做完时能检查的结果。\n\n## 计划\n\n## 总结\n\n**结果：** \n**动机回看：** \n**经验：** \n`,
  'system/templates/project/01_tasks/YYYY-MM-DD.md': `---\nstatus: todo\n---\n\n## 任务\n\n- [ ] [高] 事情（N min）\n\n## 日志\n\n- 随手一行记一件进展（重要决定以「决定：」开头）\n\n## 反思\n\n- 只写原因、经验或下次调整（不重复日志里写过的事）\n`,
  'system/templates/project/02_resources/resources.md': `# 资料登记\n\n- [资料名](https://example.com)：用途说明\n`,
  'system/templates/project/03_reviews/YYYY-Www.md': `---\nstatus: draft\n---\n\n## 本周进展\n\n1. ✅/❌ 这件事：一句话说明\n\n本周投入：0 小时\n\n## 问题与反思\n\n## 下周重点\n`,
  'system/templates/project/04_outputs/outputs.md': `# 交付物登记\n\n- [成品名](成品.md)：交给谁 · YYYY-MM-DD · doing\n`,
  'system/templates/SOURCE.md': `# 来源记录｜名称\n\n- 原始地址：—\n- 获取日期：YYYY-MM-DD\n- 版本：—\n- 说明：—\n\n## 文件清单\n\n- \`README.md\`\n`,
}

export async function initializeVault(
  dirInput: string,
  options: { withSample: boolean; initGit: boolean; now?: Date },
): Promise<{ rootDir: string; gitInitialized: boolean }> {
  const rootDir = resolve(dirInput.trim()), now = options.now ?? new Date()
  const today = formatLocalDate(now), yesterday = formatLocalDate(new Date(now.getTime() - 86_400_000)), week = formatIsoWeek(now)
  const deadline = formatLocalDate(new Date(now.getTime() + 14 * 86_400_000))

  await Promise.all([
    'projects/00_ideas', 'projects/99_archives', 'raw/me/diary', 'wiki',
    'system/templates/project/01_tasks', 'system/templates/project/02_resources',
    'system/templates/project/03_reviews', 'system/templates/project/04_outputs',
  ].map((d) => mkdir(join(rootDir, d), { recursive: true })))

  await Promise.all(Object.entries(STATIC_FILES).map(([rel, body]) => writeIfMissing(join(rootDir, rel), body)))

  const inboxDefault = options.withSample
    ? `# Inbox\n\n还没想好放哪的东西，先在这里记一行。随时点「转为想法」或「转到今日任务」。\n\n## 待处理\n\n- [ ] ${today} [示例] 试试点右侧按钮，把这条转成想法或今日任务\n- [ ] ${yesterday} [示例] 收集两篇本周想精读的长文章放进 raw/\n\n## 提议\n`
    : `# Inbox\n\n还没想好放哪的东西，先在这里记一行。值得认真想的转为想法进 \`projects/00_ideas/\`；处理完的直接删掉。\n\n## 待处理\n\n## 提议\n`
  const wikiIndexDefault = options.withSample
    ? `# Wiki 目录\n\n- [如何开始使用 Life Wiki](如何开始使用 Life Wiki.md)：3 分钟了解先判断再动手、每日任务、日记与周复盘如何串联\n`
    : `# Wiki 目录\n\n此目录记录所有可复用的长期知识页。\n`
  const [createdInbox, createdIndex] = await Promise.all([
    writeIfMissing(join(rootDir, 'inbox.md'), inboxDefault),
    writeIfMissing(join(rootDir, 'wiki/index.md'), wikiIndexDefault),
    writeIfMissing(join(rootDir, 'wiki/log.md'), `# Wiki 处理记录\n\n## ${today} setup | 初始化 Life Wiki 人生知识库\n\n建立标准四目录结构（projects / raw / wiki / system）与收件箱。\n`),
  ])

  if (options.withSample && !(await hasSampleDataMarker(rootDir))) {
    const manifest: SampleManifest = { files: {}, lines: {} }
    if (createdInbox) manifest.lines['inbox.md'] = inboxDefault.split('\n').filter((l) => l.includes('[示例]'))
    if (createdIndex) manifest.lines['wiki/index.md'] = wikiIndexDefault.split('\n').filter((l) => l.startsWith('- ['))
    const p1 = 'projects/示例-搭建个人主页'
    const sampleDocs: Record<string, string> = {
      [`${p1}/示例-搭建个人主页.md`]: `---\nstatus: doing\narea: 工作\ncreated: ${today}\ndeadline: ${deadline}\n---\n\n## 想法\n\n做一个极简个人主页，集中展示自己的代表作品、公开文章和联系方式。\n\n## 动机\n\n**为什么想做：** 每次向别人介绍自己都要东拼西凑发一堆链接。\n**不做会怎样：** 作品散落各处，缺少一个长期沉淀的窗口。\n**要付出什么：** 3~4 个晚上的设计与文案整理时间。\n**做完能带来什么真实变化：** 发一个链接就能把自己的能力、思考和作品交代清楚。\n\n## 认知\n\n用静态页面部署最轻，重点不在炫酷特效，而在文字表达和 3 个代表案例。\n\n## 判断\n\n做：投入小、长期复利高。（${yesterday}）\n\n## 目标\n\n上线可访问的个人主页，包含个人简介、3 个代表项目和联系方式。\n\n## 计划\n\n- [x] 1. 确定主页的 3 个核心板块和整体文案大纲\n- [ ] 2. 挑选并整理 3 个代表项目的截图与一句话介绍\n- [ ] 3. 完成页面部署并绑定域名\n\n## 总结\n\n**结果：** \n**动机回看：** \n**经验：** \n`,
      [`${p1}/01_tasks/${today}.md`]: `---\nstatus: doing\n---\n\n## 任务\n\n- [x] [高] 写完主页第一屏的一句话个人介绍（20 min）\n- [ ] [中] 挑选 3 个代表项目并整理截图\n- [ ] [低] 核对社交媒体与邮箱联系方式\n\n## 日志\n\n- 决定：第一版只放 3 个最拿得出手的项目，不做博客归档页。\n\n## 反思\n`,
      [`${p1}/02_resources/resources.md`]: `# 资料登记\n\n- [设计说明](../../../system/design.md)：参考“少即是多”原则精简首页内容\n`,
      [`${p1}/03_reviews/${week}.md`]: `---\nstatus: draft\n---\n\n## 本周进展\n\n1. ✅ 完成主页结构与首屏简介定稿\n2. ❌ 3 个代表项目素材尚未全部收齐\n\n本周投入：1.5 小时\n\n## 问题与反思\n\n- 把较多时间花在反复打磨第一屏文案上；先用纯文本把内容写顺再排版效率高一倍。\n\n## 下周重点\n\n1. 补齐 3 个项目截图并完成首版上线\n`,
      [`${p1}/04_outputs/outputs.md`]: `# 交付物登记\n\n- 个人主页首版：公开访问 · ${today} · doing\n`,
      'projects/00_ideas/示例-整理年度复盘清单.md': `---\nstatus: idea\narea: \ncreated: ${today}\ndeadline: \n---\n\n## 想法\n\n整理一份年底复盘问题清单，回顾今年做对和做错的 5 个关键决定。\n\n## 动机\n\n**为什么想做：** 每年年底一晃就过，不记下来明年容易踩同样的坑。\n**不做会怎样：** 重复犯错，看不到自己这一年的真实成长。\n**要付出什么：** 约 2 小时安静梳理。\n**做完能带来什么真实变化：** 带着清晰的方向和边界进入下一年。\n\n## 认知\n\n可以先翻一遍过去几个月的日记和项目归档，按事实回顾。\n\n## 判断\n\n再想想：等到 12 月中旬再点「立项」。（${today}）\n\n## 目标\n\n## 计划\n\n## 总结\n\n**结果：** \n**动机回看：** \n**经验：** \n`,
      [`raw/me/diary/${yesterday}.md`]: `---\ndate: ${yesterday}\n---\n\n## 21:40\n\n建好了自己的 Life Wiki（人生知识库）。所有文件都是普通的本地 Markdown，打开文件夹清清楚楚，不用怕被某个软件绑死。先从最简单的每天记两句话、推进一个核心项目开始。\n`,
      'wiki/如何开始使用 Life Wiki.md': `---\ntitle: 如何开始使用 Life Wiki\nupdated: ${today}\nsources:\n  - system/design.md\n  - system/schema.md\n---\n\n# 如何开始使用 Life Wiki\n\nLife Wiki 把日常做事与长期知识沉淀放在同一个本地文件夹里，核心只有 5 个日常动作：\n\n1. **随手记（右上角收件箱）**：闪念先丢 \`inbox.md\`，不打断正在做的事。\n2. **先判断（项目 → 想法）**：值得认真做的念头放进 \`00_ideas/\`，写清真实变化后再点「立项」。\n3. **每日推进（今日）**：打勾完成具体动作、顺手记下用时与关键决定。\n4. **记下生活（日记）**：每天几句话原话记录，留住真实的自己。\n5. **每周校准（复盘）**：周日一边看本周项目投入，一边翻本周日记，定好下周重点；值得留下的经验整理进 \`wiki/\`。\n\n> 随时可以点击顶部「设置 → 清空示例数据」，把这些示例项目和文档一键清掉，开始你自己的真实记录。\n`,
      'raw/example-markdown-guide/README.md': `# 示例原件｜Markdown 收藏说明\n\n\`raw/\` 用来存放不可变的原始资料（网页文章、PDF、开源仓库 README 等）。\n\n代码仓库支持按 **L1 轻收藏 / L2 防闭源冷备 / L3 实战二开** 三档记录在 \`SOURCE.md\` 中。\n`,
      'raw/example-markdown-guide/SOURCE.md': `# 来源记录｜example-markdown-guide\n\n- 原始地址：https://github.com/example/markdown-guide\n- 获取日期：${today}\n- 版本：main\n- 说明：L1 轻收藏示例：仅留 README 与来源说明，不占本地体积。\n\n## 文件清单\n\n- \`README.md\`\n`,
    }
    await Promise.all(Object.entries(sampleDocs).map(async ([rel, content]) => {
      const abs = join(rootDir, rel)
      if (await writeIfMissing(abs, content)) manifest.files[relative(rootDir, abs).split(sep).join('/')] = sha256(content)
    }))
    await writeFile(join(rootDir, SAMPLE_MARKER_FILE), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  }

  let gitInitialized = false
  if (options.initGit && !(await pathExists(join(rootDir, '.git')))) {
    try {
      await execFileAsync('git', ['init'], { cwd: rootDir, windowsHide: true })
      await execFileAsync('git', ['add', '-A', '--', '.', ':(exclude,icase,glob)[.]agent/**'], { cwd: rootDir, windowsHide: true })
      await execFileAsync('git', ['commit', '-m', '[Life Wiki] 初始化人生知识库'], { cwd: rootDir, windowsHide: true })
      gitInitialized = true
    } catch { /* Git unavailable or user identity not set */ }
  }
  return { rootDir, gitInitialized }
}

export const hasSampleDataMarker = (rootDir: string) => pathExists(join(rootDir, SAMPLE_MARKER_FILE))

export async function clearSampleData(rootDirInput: string): Promise<{ removedCount: number; skippedCount: number }> {
  const rootDir = await realpath(rootDirInput), markerPath = join(rootDir, SAMPLE_MARKER_FILE)
  if (!(await pathExists(markerPath))) return { removedCount: 0, skippedCount: 0 }
  const manifest = JSON.parse(await readFile(markerPath, 'utf8')) as SampleManifest
  if (!manifest.files || !manifest.lines) throw new Error('此旧版示例没有原始文件校验记录。为保留个人内容，请手动整理示例。')

  let removedCount = 0, skippedCount = 0
  const dirs = new Set<string>(), protectedGroups = new Set<string>()
  const groups = ['projects/示例-搭建个人主页', 'raw/example-markdown-guide']

  async function unchangedTree(group: string, rel = group): Promise<boolean> {
    for (const entry of await readdir(join(rootDir, rel), { withFileTypes: true })) {
      const child = `${rel}/${entry.name}`
      if (entry.isSymbolicLink()) return false
      if (entry.isDirectory()) { if (!(await unchangedTree(group, child))) return false }
      else if (!entry.isFile() || !manifest.files[child] || sha256(await readFile(join(rootDir, child))) !== manifest.files[child]) return false
    }
    return true
  }

  for (const g of groups) {
    const p = join(rootDir, g)
    if (await pathExists(p) && ((await realpath(p)) !== p || !(await unchangedTree(g)))) protectedGroups.add(g)
  }

  for (const [rel, digest] of Object.entries(manifest.files)) {
    const group = groups.find((prefix) => rel.startsWith(`${prefix}/`))
    const single = rel === 'projects/00_ideas/示例-整理年度复盘清单.md' || rel === 'wiki/如何开始使用 Life Wiki.md' || /^raw\/me\/diary\/\d{4}-\d{2}-\d{2}\.md$/.test(rel)
    if ((!group && !single) || rel.split('/').some((part) => !part || part === '.' || part === '..' || /[\\:]/.test(part))) continue
    const p = join(rootDir, rel)
    if (!(await pathExists(p))) continue
    if ((group && protectedGroups.has(group)) || (await realpath(p)) !== p || !(await lstat(p)).isFile() || sha256(await readFile(p)) !== digest) {
      skippedCount += 1; continue
    }
    await rm(p)
    removedCount += 1
    if (group) {
      for (let d = dirname(p); d === join(rootDir, group) || d.startsWith(join(rootDir, group) + sep); d = dirname(d)) dirs.add(d)
    }
  }
  for (const d of [...dirs].sort((a, b) => b.length - a.length)) {
    try { await rmdir(d) } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw err }
  }
  for (const rel of ['inbox.md', 'wiki/index.md']) {
    if (rel === 'wiki/index.md' && await pathExists(join(rootDir, 'wiki/如何开始使用 Life Wiki.md'))) continue
    const p = join(rootDir, rel)
    if (!manifest.lines[rel]?.length || !(await pathExists(p)) || (await realpath(p)) !== p) continue
    const content = await readFile(p, 'utf8'), lines = content.split(/\r?\n/)
    for (const sample of manifest.lines[rel]!) { const idx = lines.indexOf(sample); if (idx >= 0) lines.splice(idx, 1) }
    const next = lines.join(content.includes('\r\n') ? '\r\n' : '\n')
    if (next !== content) await writeFile(p, next, 'utf8')
  }
  await rm(markerPath)
  return { removedCount, skippedCount }
}
