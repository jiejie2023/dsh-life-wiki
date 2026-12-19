import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { createHttpHandler } from '../src/host/http.ts'
import { createSettingsStore } from '../src/host/settings.ts'

describe('Life Wiki Host HTTP Seam (/api/life-wiki/*)', () => {
  it('supports uninitialized onboarding -> inspect -> init vault -> snapshot -> mutations -> clear sample', async () => {
    const tmpRoot = await mkdtemp(join(tmpdir(), 'life-wiki-http-'))
    const vaultDir = join(tmpRoot, 'my-life-wiki')
    const settingsFile = join(tmpRoot, 'settings.json')

    const settings = await createSettingsStore({ settingsFile })
    const handler = createHttpHandler({
      settings,
      now: () => new Date('2026-11-24T11:00:00+08:00'),
    })

    const server: Server = createServer((req, res) => {
      void handler(req, res)
    })
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', res))
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    try {
      // 1. Fresh install has dataDir === null
      const s0 = (await (await fetch(`${baseUrl}/api/life-wiki/settings`)).json()) as {
        ok: boolean
        data: { dataDir: string | null }
      }
      assert.equal(s0.ok, true)
      assert.equal(s0.data.dataDir, null)

      // 2. Inspect target directory before creation
      const insp = (await (
        await fetch(`${baseUrl}/api/life-wiki/fs/inspect?path=${encodeURIComponent(vaultDir)}`)
      ).json()) as { ok: boolean; data: { exists: boolean; isEmpty: boolean } }
      assert.equal(insp.ok, true)
      assert.equal(insp.data.exists, false)
      assert.equal(insp.data.isEmpty, true)

      // 3. Reject POST without x-life-wiki header
      const unauth = await fetch(`${baseUrl}/api/life-wiki/vault/init`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dir: vaultDir, withSample: true, initGit: false }),
      })
      assert.equal(unauth.status, 403)

      // 4. Initialize vault inside parentDir using vaultName + sample data
      const initRes = (await (
        await fetch(`${baseUrl}/api/life-wiki/vault/init`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-life-wiki': '1', 'x-life-wiki-vault': encodeURIComponent(vaultDir) },
          body: JSON.stringify({
            parentDir: tmpRoot,
            vaultName: 'my-life-wiki',
            withSample: true,
            initGit: false,
          }),
        })
      ).json()) as { ok: boolean; data: { settings: { dataDir: string } } }
      assert.equal(initRes.ok, true)
      assert.equal(initRes.data.settings.dataDir, vaultDir)

      // 5. Fetch snapshot & test task edit/delete routes
      const snapRes = (await (
        await fetch(`${baseUrl}/api/life-wiki/snapshot?date=2026-11-24`)
      ).json()) as {
        ok: boolean
        data: {
          projects: Array<{ name: string }>
          hasSampleData: boolean
          knowledge: { wikiPages: unknown[] }
        }
      }
      assert.equal(snapRes.ok, true)
      assert.equal(snapRes.data.hasSampleData, true)
      assert.equal(snapRes.data.projects.length, 1)
      assert.equal(snapRes.data.knowledge.wikiPages.length, 1)

      const sampleProject = snapRes.data.projects[0]!.name
      const addTaskRes = (await (
        await fetch(`${baseUrl}/api/life-wiki/tasks/add`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-life-wiki': '1', 'x-life-wiki-vault': encodeURIComponent(vaultDir) },
          body: JSON.stringify({
            projectName: sampleProject,
            text: '临时测试任务',
            date: '2026-11-24',
            priority: 'high',
          }),
        })
      ).json()) as { ok: boolean; data: { relPath: string } }
      assert.equal(addTaskRes.ok, true)

      const snapAfterAdd = (await (
        await fetch(`${baseUrl}/api/life-wiki/snapshot?date=2026-11-24`)
      ).json()) as {
        ok: boolean
        data: {
          today: {
            groups: Array<{
              projectName: string
              tasks: Array<{ lineIndex: number; rawLine: string; text: string; priority: string }>
            }>
          }
        }
      }
      const addedTask = snapAfterAdd.data.today.groups
        .find((g) => g.projectName === sampleProject)!
        .tasks.find((t) => t.text.includes('临时测试任务'))!
      assert.ok(addedTask)

      const editRes = (await (
        await fetch(`${baseUrl}/api/life-wiki/tasks/text`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-life-wiki': '1', 'x-life-wiki-vault': encodeURIComponent(vaultDir) },
          body: JSON.stringify({
            relPath: addTaskRes.data.relPath,
            lineIndex: addedTask.lineIndex, expectedLine: addedTask.rawLine,
            text: '已修改测试任务',
          }),
        })
      ).json()) as { ok: boolean; data: { updated: boolean } }
      assert.equal(editRes.ok, true)

      const snapAfterEdit = (await (
        await fetch(`${baseUrl}/api/life-wiki/snapshot?date=2026-11-24`)
      ).json()) as {
        ok: boolean
        data: {
          today: {
            groups: Array<{
              projectName: string
              tasks: Array<{ lineIndex: number; rawLine: string; text: string; priority: string }>
            }>
          }
        }
      }
      const editedTask = snapAfterEdit.data.today.groups
        .find((g) => g.projectName === sampleProject)!
        .tasks.find((t) => t.text.includes('已修改测试任务'))!
      assert.ok(editedTask)
      assert.equal(editedTask.priority, 'high')

      const delRes = (await (
        await fetch(`${baseUrl}/api/life-wiki/tasks/delete`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-life-wiki': '1', 'x-life-wiki-vault': encodeURIComponent(vaultDir) },
          body: JSON.stringify({
            relPath: addTaskRes.data.relPath,
            lineIndex: editedTask.lineIndex, expectedLine: editedTask.rawLine,
          }),
        })
      ).json()) as { ok: boolean; data: { updated: boolean } }
      assert.equal(delRes.ok, true)

      const snapAfterDel = (await (
        await fetch(`${baseUrl}/api/life-wiki/snapshot?date=2026-11-24`)
      ).json()) as {
        ok: boolean
        data: {
          today: {
            groups: Array<{
              projectName: string
              tasks: Array<{ text: string }>
            }>
          }
        }
      }
      assert.equal(
        snapAfterDel.data.today.groups
          .find((g) => g.projectName === sampleProject)!
          .tasks.some((t) => t.text.includes('已修改测试任务')),
        false,
      )

      // 5b. Test recurring & carry-over HTTP routes
      const recRes = (await (
        await fetch(`${baseUrl}/api/life-wiki/tasks/recurring`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-life-wiki': '1', 'x-life-wiki-vault': encodeURIComponent(vaultDir) },
          body: JSON.stringify({
            projectName: sampleProject,
            text: '每天整理收件箱',
            priority: 'high',
            enabled: true,
          }),
        })
      ).json()) as { ok: boolean; data: { updated: boolean } }
      assert.equal(recRes.ok, true)

      const matRes = (await (
        await fetch(`${baseUrl}/api/life-wiki/tasks/materialize-recurring`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-life-wiki': '1', 'x-life-wiki-vault': encodeURIComponent(vaultDir) },
          body: JSON.stringify({
            projectName: sampleProject,
            text: '每天整理收件箱',
            priority: 'high',
            date: '2026-11-24',
            checked: true,
            minutes: 15,
          }),
        })
      ).json()) as { ok: boolean; data: { relPath: string } }
      assert.equal(matRes.ok, true)

      const source = join(vaultDir, 'projects', sampleProject, '01_tasks', '2026-11-23.md')
      await writeFile(source, '## 任务\n- [ ] [中] 昨日遗留事项\n')
      const carryRes = (await (
        await fetch(`${baseUrl}/api/life-wiki/tasks/carry-over`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-life-wiki': '1', 'x-life-wiki-vault': encodeURIComponent(vaultDir) },
          body: JSON.stringify({
            projectName: sampleProject,
            date: '2026-11-24',
            items: [{ text: '昨日遗留事项', priority: 'medium', fromLabel: '11-23', sourceDate: '2026-11-23', sourceLineIndex: 1 }],
          }),
        })
      ).json()) as { ok: boolean; data: { relPath: string } }
      assert.equal(carryRes.ok, true)

      const snapAfterRec = (await (
        await fetch(`${baseUrl}/api/life-wiki/snapshot?date=2026-11-24`)
      ).json()) as {
        ok: boolean
        data: {
          today: {
            groups: Array<{
              projectName: string
              recurringTasks: Array<{ text: string }>
              tasks: Array<{ text: string; checked: boolean; fromDate: string | null }>
            }>
          }
        }
      }
      const grpRec = snapAfterRec.data.today.groups.find((g) => g.projectName === sampleProject)!
      assert.equal(grpRec.recurringTasks[0]?.text, '每天整理收件箱')
      assert.ok(grpRec.tasks.some((t) => t.text.includes('每天整理收件箱') && t.checked))
      assert.ok(grpRec.tasks.some((t) => t.text.includes('昨日遗留事项') && t.fromDate === '11-23'))

      // 6. Browse directories and serve binary image via /file/raw with dsh-app:// origin
      const browseRes = (await (
        await fetch(`${baseUrl}/api/life-wiki/fs/browse?path=${encodeURIComponent(tmpRoot)}`, {
          headers: { origin: 'dsh-app://app' },
        })
      ).json()) as { ok: boolean; data: { currentPath: string; entries: Array<{ name: string }> } }
      assert.equal(browseRes.ok, true)
      assert.ok(browseRes.data.entries.some((e) => e.name === 'my-life-wiki'))

      const imgDir = join(vaultDir, 'raw', 'me', 'diary', '2026-11-24')
      await mkdir(imgDir, { recursive: true })
      const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      await writeFile(join(imgDir, 'photo.png'), fakePng)
      const rawRes = await fetch(
        `${baseUrl}/api/life-wiki/file/raw?path=${encodeURIComponent('raw/me/diary/2026-11-24/photo.png')}`,
        { headers: { origin: 'dsh-app://app' } },
      )
      assert.equal(rawRes.status, 200)
      assert.equal(rawRes.headers.get('content-type'), 'image/png')
      assert.equal(Buffer.from(await rawRes.arrayBuffer()).equals(fakePng), true)

      // 7. Clear sample data
      const clearRes = (await (
        await fetch(`${baseUrl}/api/life-wiki/vault/clear-sample`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-life-wiki': '1', 'x-life-wiki-vault': encodeURIComponent(vaultDir),
            origin: 'dsh-app://app',
          },
          body: JSON.stringify({}),
        })
      ).json()) as { ok: boolean; data: { removedCount: number } }
      assert.equal(clearRes.ok, true)
      assert.ok(clearRes.data.removedCount > 0)
    } finally {
      await new Promise<void>((res, rej) => server.close((err) => (err ? rej(err) : res())))
      await rm(tmpRoot, { recursive: true, force: true })
    }
  })
})

it('rejects stale vault, document and checkbox writes through the actual handler', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'life-wiki-conflict-'))
  try {
    const a = join(tmp, '库A')
    const b = join(tmp, '库B')
    await Promise.all([mkdir(a), mkdir(b)])
    const settings = await createSettingsStore({ settingsFile: join(tmp, 'settings.json'), initialDataDir: a })
    const handler = createHttpHandler({ settings })
    async function post(path: string, root: string, body: Record<string, unknown>) {
      const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
        method: 'POST', url: '/api/life-wiki/' + path, headers: {
          host: 'localhost', 'content-type': 'application/json', 'x-life-wiki': '1',
          'x-life-wiki-vault': encodeURIComponent(root),
        },
      })
      let status = 0
      const res = { writeHead(code: number) { status = code }, end() {} }
      await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse)
      return status
    }
    const rel = 'tasks.md'
    const initial = '## 任务\n- [ ] 批改作业\n'
    const changed = '## 任务\n- [ ] 备课\n- [ ] 批改作业\n'
    await writeFile(join(a, rel), changed)
    assert.equal(await post('file/write', a, { path: rel, content: 'older draft', expectedContent: initial }), 409)
    assert.equal(await post('tasks/toggle', a, { relPath: rel, lineIndex: 1, expectedLine: '- [ ] 批改作业' }), 409)
    assert.equal(await readFile(join(a, rel), 'utf8'), changed)
    assert.equal(await post('tasks/toggle', a, { relPath: rel, lineIndex: 2, expectedLine: '- [ ] 批改作业' }), 200)
    await settings.setDataDir(b)
    await writeFile(join(b, rel), initial)
    assert.equal(await post('file/write', a, { path: rel, content: 'wrong vault', expectedContent: initial }), 409)
    assert.equal(await readFile(join(b, rel), 'utf8'), initial)

    // Verify /project/rename route works and rejects duplicate target with 409
    await mkdir(join(b, 'projects', '旧项目'), { recursive: true })
    await writeFile(join(b, 'projects', '旧项目', '旧项目.md'), '---\nstatus: doing\narea: 工作\n---\n')
    await mkdir(join(b, 'projects', '占用名'), { recursive: true })
    assert.equal(await post('project/rename', b, { projectName: '旧项目', newName: '占用名' }), 409)
    assert.equal(await post('project/rename', b, { projectName: '旧项目', newName: '新项目' }), 200)
    assert.match(await readFile(join(b, 'projects', '新项目', '新项目.md'), 'utf8'), /status: doing/)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

it('guards project goals and stale task routing through the HTTP handler', async () => {
  const root = await mkdtemp(join(tmpdir(), 'life-wiki-goal-'))
  try {
    const settings = await createSettingsStore({ settingsFile: join(root, 'settings.json'), initialDataDir: root })
    const handler = createHttpHandler({ settings })
    const server = createServer(handler)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const addr = server.address()
      assert.ok(addr && typeof addr !== 'string')
      const url = 'http://127.0.0.1:' + addr.port + '/api/life-wiki/'
      const post = async (path: string, data: Record<string, unknown>) => {
        const response = await fetch(url + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-life-wiki': '1', 'x-life-wiki-vault': encodeURIComponent(root) },
          body: JSON.stringify({ projectName: '课程', ...data }),
        })
        await response.text()
        return response.status
      }
      assert.equal(await post('project/create', { name: '课程', area: '工作', goal: '原目标' }), 200)
      assert.equal(await post('project/meta', { area: '学习' }), 200)
      assert.equal(await post('project/meta', { expectedGoal: '原目标', goal: '新目标' }), 200)
      assert.equal(await post('project/meta', { expectedGoal: '原目标', goal: '旧页面提交' }), 409)
      assert.equal(await post('project/meta', { goal: '无原值' }), 409)
      const home = await readFile(join(root, 'projects/课程/课程.md'), 'utf8')
      assert.match(home, /area: 学习[\s\S]*新目标/)
      assert.equal(await post('project/archive', {}), 200)
      assert.equal(await post('tasks/add', { text: '旧窗口任务' }), 409)
      assert.equal(await post('project/restore', {}), 200)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
