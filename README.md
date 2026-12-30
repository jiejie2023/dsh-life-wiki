# Life Wiki（人生知识库）

面向 **DeepSeek Harness（DSH 0.2.x / 0.3.x / 0.4.x）** 的本地优先 Markdown 个人项目、日记、复盘与知识库插件。v0.1.2 已使用 DSH Desktop 0.4.0-rc.1 的运行时组件做集成测试。

所有项目、每日任务、日记、周复盘、收件箱和知识页都以纯文本 Markdown 保存在你选定的本地文件夹里——无隐藏数据库、不绑定云服务，随时可用 Obsidian、VS Code 或本地 Git 打开与版本回退。

## 核心设计

- **本地 Markdown 即唯一真源**：界面上所有勾选、优先级、耗时、状态和编辑都会直接无损写回对应 `.md` 文件。
- **Things 3 极简视觉**：自动跟随宿主亮色 / 暗色主题，无冗余弹窗与统计噪音。
- **先判断，再动手**：闪念进收件箱，值得做的进想法库写清动机与真实变化，拍板立项后再拆解到每日执行。

## 主要功能

- **引导与多库切换**：支持在任意目录下新建知识库（可选附带 1 个精简示例项目，熟悉后在设置里一键清空），或直接打开已有知识库；左上角始终与本地文件夹名同步。
- **今日（Today）**：按日期切换各活跃项目的当日任务、日志与反思；支持 `高 / 中 / 低` 优先级自动排序（`[高/中/低]`）、可点击修改任务用时（`（N min）`）、状态下拉（未开始 / 进行中 / 已完成）以及顶部快速追加日记。
- **项目（Projects）**：
  - 顶部快速记录新想法，按 `进行中 · 未开始 · 暂停 · 想法 · 归档` 管理完整生命周期，支持按领域筛选。
  - **想法评估页**：点击任意想法直接在线编辑「想法 / 动机四问 / 认知 / 判断（做 / 再想想 / 不做）」，失焦自动保存，右上角一键「立项」或「放弃」。
  - **全页项目详情**：一行紧凑元信息（状态、领域、`created`、`deadline`）、目标就地编辑，以及与本地五件套 1:1 对齐的 `Plan · Tasks · Resources · Reviews · Outputs` 五标签——计划可一键推入今日，任务与周复盘均支持按月/按周切换并原位直接编辑。
- **日记（Diary）**：杂志感双栏时间线，支持按年份/月份分组下拉导航、指定日期跳转、全文搜索、时间戳分段、图片灯箱预览与历史补记。
- **复盘（Review）**：按 ISO 周次横向汇总各活跃项目进展与本周日记，支持行内维护下周重点及 `待审核 / 已审核` 状态切换。
- **知识库（Knowledge）**：
  - 顶栏分 `Raw` / `Wiki` 两层；`Raw` 下方标签与本地 `raw/` 来源目录 1:1 动态映射（`web`、`GitHub`、`x`、`me`、`files`，以及你在本地随时新建的任意来源文件夹如 `bilibili/`），支持按月时间线折叠、仓库 `L1 / L2 / L3` 档位筛选、全库跨层搜索与 `Wiki ↔ Raw` 双向引用标记。
  - 点击任意条目进入全页阅读视图：单篇 `Wiki` 支持原地编辑与来源跳转；代码仓库支持顶部 Tab 切换 `README / SOURCE / docs`；旧笔记目录支持按子文件夹钻取浏览全部笔记。
- **全局收件箱（Inbox）**：任意页面随时记入 `inbox.md`，一键转为「想法」或分配为指定项目的今日任务。

## 本地目录结构与参考模板

仓库内置了完整的标准知识库参考模板：[`vault-template/`](./vault-template/)（可直接浏览全部目录、规则与模板文件，也可在插件首次引导页一键生成同款目录）。

```text
<你的知识库目录>/
├── AGENTS.md                     # AI Agent 入口规则（引导读取 design.md 与 schema.md）
├── inbox.md                      # 收件箱
├── projects/
│   ├── 00_ideas/                 # 待评估的想法
│   ├── <项目名>/
│   │   ├── <项目名>.md           # 主页（属性、想法、动机、认知、判断、目标、计划、总结）
│   │   ├── 01_tasks/YYYY-MM-DD.md
│   │   ├── 02_resources/resources.md
│   │   ├── 03_reviews/YYYY-Www.md
│   │   └── 04_outputs/outputs.md
│   └── 99_archives/              # 已完成或放弃的项目归档
├── raw/
│   └── me/diary/                 # 个人日记（YYYY-MM-DD.md 或 YYYY-MM-DD/日记.md + 配图）
├── wiki/                         # 可复用知识页（含 index.md 与 log.md）
└── system/                       # 设计说明、规则（schema.md）与标准模板
```

## 安装到 DSH Desktop

### 方式 1：直接安装 GitHub Release 正式包（推荐，支持页内检测更新）

1. 在 DSH Desktop → **插件 → 添加插件** 中直接输入 GitHub Release 安装包地址（也可从 [GitHub Releases](https://github.com/jiejie2023/dsh-life-wiki/releases) 下载 `.tgz` 后用 `file:` 安装）：
   ```text
   https://github.com/jiejie2023/dsh-life-wiki/releases/download/v0.1.2/dsh-life-wiki-0.1.2.tgz
   ```
2. 重启或刷新 DSH 后，点击左侧栏 **Life Wiki**，新建或打开本地目录即可使用。
3. 后续有新版本发布到 GitHub Releases 时，顶栏右上角会自动出现更新提示按钮，**设置 → 插件版本** 中也可随时手动检查并一键更新（校验包名、版本与 SHA-256，更新后从系统托盘彻底退出并重启 DSH 生效）。

### 发布新版本（维护者）

仓库内置 `.github/workflows/release.yml`。更新 `package.json` 版本号并提交后，推送对应 `v*` 标签即可自动运行 `test:all`、`npm pack` 并发布 Release 资产：

```bash
git tag v0.1.2
git push origin main --tags
```

### 方式 2：从源码构建 / 本地热开发

需要 **Node.js >= 22**。

```bash
git clone https://github.com/jiejie2023/dsh-life-wiki.git
cd dsh-life-wiki
npm install
npm run test:all
npm pack
```

- 打包安装：在 DSH 添加 `file:/path/to/dsh-life-wiki/dsh-life-wiki-0.1.2.tgz`。
- 本地联动开发：在 DSH 添加 `link:/path/to/dsh-life-wiki`，修改前端后运行 `npm run build` 即可热重载（修改后端 `src/host` 或 `src/core` 后需从系统托盘彻底退出并重开 DSH）。

## DSH Desktop 运行时测试

构建后将 `DSH_RUNTIME_ROOT` 指向包含 `package.json` 和 `node_modules` 的桌面端运行时目录。如果安装目录中只有 `resources/app.asar`，请先把它解包到临时目录，使用其中的 `dsh` 子目录。可选设置 `DSH_PLUGIN_ROOT` 指向已安装的插件目录，验证实际安装包。以下是未封装运行时的 PowerShell 示例。

```powershell
$env:DSH_RUNTIME_ROOT = 'C:\path\to\DeepSeek Harness\resources\app\dsh'
npm run test:dsh
```

测试加载本机的 Cordis、WebServer 和界面注册组件，在临时用户目录中检查版本范围、路由鉴权与卸载、面板延迟注册、布局重载及深浅色首次渲染。测试使用模拟的身份和主题标记，不启动桌面窗口。

## 独立浏览器预览

```bash
npm run build
npm run preview
# 打开 http://127.0.0.1:4318
```

## License

[MIT](./LICENSE)
