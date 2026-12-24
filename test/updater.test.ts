import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { promisify } from 'node:util'
import { createHttpHandler } from '../src/host/http.ts'
import { createSettingsStore } from '../src/host/settings.ts'
import { compareSemver, createPluginUpdater, isPrereleaseVersion } from '../src/host/updater.ts'

const execFileAsync = promisify(execFile)

async function makeTestTarball(root: string, manifest: Record<string, unknown>, extraFiles: Record<string, string> = {}): Promise<{ bytes: Buffer; sha256: string }> {
  const pkgRoot = join(root, 'pkg-src', 'package')
  await mkdir(join(pkgRoot, 'lib'), { recursive: true })
  await writeFile(join(pkgRoot, 'package.json'), JSON.stringify(manifest, null, 2), 'utf8')
  await writeFile(join(pkgRoot, 'cordis.patch.yml'), '- insert:\n    - id: life-wiki\n      name: dsh-life-wiki\n', 'utf8')
  await writeFile(join(pkgRoot, 'lib', 'index.js'), 'export const name = "life-wiki";\n', 'utf8')
  await writeFile(join(pkgRoot, 'lib', 'client.js'), '// client\n', 'utf8')
  for (const [rel, content] of Object.entries(extraFiles)) {
    const full = join(pkgRoot, rel)
    await mkdir(join(full, '..'), { recursive: true })
    await writeFile(full, content, 'utf8')
  }
  const tgzPath = join(root, `pkg-${String(manifest.version)}.tgz`)
  await execFileAsync('tar', ['-czf', tgzPath, '-C', join(root, 'pkg-src'), 'package'])
  const bytes = await readFile(tgzPath)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  return { bytes, sha256 }
}

async function setupFakeProfile(root: string, version: string, depSpec: string, bundles: string[] = ['dsh-life-wiki']) {
  const profileDir = join(root, 'profile')
  const pkgDir = join(profileDir, 'node_modules', 'dsh-life-wiki')
  await mkdir(join(pkgDir, 'lib'), { recursive: true })
  await writeFile(join(pkgDir, 'package.json'), JSON.stringify({
    name: 'dsh-life-wiki',
    version,
    repository: { type: 'git', url: 'https://github.com/jiejie2023/dsh-life-wiki.git' },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }, null, 2), 'utf8')
  await writeFile(join(pkgDir, 'cordis.patch.yml'), '- insert:\n    - id: life-wiki\n      name: dsh-life-wiki\n', 'utf8')
  await writeFile(join(pkgDir, 'lib', 'index.js'), '// old host\n', 'utf8')
  await writeFile(join(pkgDir, 'lib', 'client.js'), '// old client\n', 'utf8')
  await writeFile(join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-test',
    dependencies: {
      'other-plugin': '1.0.0',
      'dsh-life-wiki': depSpec,
    },
    dsh: { profile: { bundles } },
  }, null, 2), 'utf8')
  return { profileDir, pkgDir }
}

describe('Life Wiki Plugin Updater', () => {
  it('compares semver and prerelease versions accurately', () => {
    assert.equal(compareSemver('0.1.1-rc.4', '0.1.1'), -1)
    assert.equal(compareSemver('0.1.1-rc.4', '0.1.1-rc.5'), -1)
    assert.equal(compareSemver('0.1.1-rc.9', '0.1.1-rc.10'), -1)
    assert.equal(compareSemver('0.1.1', '0.1.2-rc.1'), -1)
    assert.equal(compareSemver('v0.1.2', '0.1.2'), 0)
    assert.equal(compareSemver('0.2.0', '0.1.9'), 1)
    assert.equal(isPrereleaseVersion('0.1.1-rc.4'), true)
    assert.equal(isPrereleaseVersion('0.1.1'), false)
  })

  it('checks GitHub releases with prerelease filtering, caching, and applies verified updates atomically', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'life-wiki-updater-'))
    const server: Server = createServer()
    try {
      const { profileDir, pkgDir } = await setupFakeProfile(tmp, '0.1.1', 'https://github.com/jiejie2023/dsh-life-wiki/releases/download/v0.1.1/dsh-life-wiki-0.1.1.tgz', ['other-plugin'])
      const stableTgz = await makeTestTarball(tmp, {
        name: 'dsh-life-wiki',
        version: '0.1.2',
        repository: { type: 'git', url: 'https://github.com/jiejie2023/dsh-life-wiki.git' },
        dsh: { bundle: { patch: './cordis.patch.yml' } },
      }, { 'lib/index.js': 'export const name = "life-wiki"; export const v = "0.1.2";\n' })

      let apiHits = 0
      let baseUrl = ''
      server.on('request', (req, res) => {
        if (req.url?.startsWith('/repos/jiejie2023/dsh-life-wiki/releases')) {
          apiHits += 1
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify([
            {
              tag_name: 'v0.1.3-rc.1',
              name: 'v0.1.3-rc.1',
              body: '预发布说明',
              html_url: `${baseUrl}/jiejie2023/dsh-life-wiki/releases/tag/v0.1.3-rc.1`,
              published_at: '2026-12-24T05:00:00Z',
              draft: false,
              prerelease: true,
              assets: [{
                name: 'dsh-life-wiki-0.1.3-rc.1.tgz',
                browser_download_url: `${baseUrl}/jiejie2023/dsh-life-wiki/releases/download/v0.1.3-rc.1/dsh-life-wiki-0.1.3-rc.1.tgz`,
                size: 100,
              }],
            },
            {
              tag_name: 'v0.1.2',
              name: 'v0.1.2 正式版',
              body: '新增自动更新按钮',
              html_url: `${baseUrl}/jiejie2023/dsh-life-wiki/releases/tag/v0.1.2`,
              published_at: '2026-12-24T04:00:00Z',
              draft: false,
              prerelease: false,
              assets: [{
                name: 'dsh-life-wiki-0.1.2.tgz',
                browser_download_url: `${baseUrl}/jiejie2023/dsh-life-wiki/releases/download/v0.1.2/dsh-life-wiki-0.1.2.tgz`,
                size: stableTgz.bytes.byteLength,
                digest: `sha256:${stableTgz.sha256}`,
              }],
            },
          ]))
          return
        }
        if (req.url === '/jiejie2023/dsh-life-wiki/releases/download/v0.1.2/dsh-life-wiki-0.1.2.tgz') {
          res.writeHead(200, { 'content-type': 'application/octet-stream' })
          res.end(stableTgz.bytes)
          return
        }
        res.writeHead(404)
        res.end()
      })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

      const updater = createPluginUpdater({
        packageDir: pkgDir,
        profileDir,
        apiBase: baseUrl,
        allowedReleaseHosts: ['127.0.0.1'],
        allowedDownloadHosts: ['127.0.0.1'],
        allowInsecureHttp: true,
        cacheTtlMs: 60_000,
      })

      // Stable version ignores rc by default and caches results
      const stable1 = await updater.checkUpdate()
      assert.equal(stable1.latestVersion, '0.1.2')
      assert.equal(stable1.updateAvailable, true)
      assert.equal(stable1.canAutoUpdate, true)
      assert.equal(stable1.bundleRegistered, false)
      assert.equal(apiHits, 1)

      const stableCached = await updater.checkUpdate()
      assert.equal(stableCached.latestVersion, '0.1.2')
      assert.equal(apiHits, 1)

      // Opt-in prerelease sees v0.1.3-rc.1
      const pre = await updater.checkUpdate({ includePrerelease: true, force: true })
      assert.equal(pre.latestVersion, '0.1.3-rc.1')
      assert.equal(pre.prerelease, true)
      assert.equal(apiHits, 2)

      // Apply v0.1.2 update atomically
      const res = await updater.applyUpdate({ tagName: 'v0.1.2', includePrerelease: false })
      assert.equal(res.updated, true)
      assert.equal(res.previousVersion, '0.1.1')
      assert.equal(res.installedVersion, '0.1.2')
      assert.equal(res.restartRequired, true)

      const updatedManifest = JSON.parse(await readFile(join(pkgDir, 'package.json'), 'utf8')) as { version: string }
      assert.equal(updatedManifest.version, '0.1.2')
      const updatedHost = await readFile(join(pkgDir, 'lib', 'index.js'), 'utf8')
      assert.match(updatedHost, /0\.1\.2/)

      const profilePkg = JSON.parse(await readFile(join(profileDir, 'package.json'), 'utf8')) as {
        dependencies: Record<string, string>
        dsh: { profile: { bundles: string[] } }
      }
      assert.equal(profilePkg.dependencies['dsh-life-wiki'], `${baseUrl}/jiejie2023/dsh-life-wiki/releases/download/v0.1.2/dsh-life-wiki-0.1.2.tgz`)
      assert.equal(profilePkg.dependencies['other-plugin'], '1.0.0')
      assert.deepEqual(profilePkg.dsh.profile.bundles, ['other-plugin'])

      // After update, pendingRestartVersion suppresses repeat update banner
      const after = await updater.checkUpdate({ force: true })
      assert.equal(after.pendingRestartVersion, '0.1.2')
      assert.equal(after.updateAvailable, false)
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('rejects tampered SHA-256 digests and leaves installed files untouched', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'life-wiki-updater-bad-'))
    const server: Server = createServer()
    try {
      const { profileDir, pkgDir } = await setupFakeProfile(tmp, '0.1.1', '0.1.1')
      const badTgz = await makeTestTarball(tmp, {
        name: 'dsh-life-wiki',
        version: '0.1.2',
        dsh: { bundle: { patch: './cordis.patch.yml' } },
      })
      let baseUrl = ''
      server.on('request', (req, res) => {
        if (req.url?.includes('/releases?')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify([{
            tag_name: 'v0.1.2',
            draft: false,
            prerelease: false,
            assets: [{
              name: 'dsh-life-wiki-0.1.2.tgz',
              browser_download_url: `${baseUrl}/jiejie2023/dsh-life-wiki/releases/download/v0.1.2/dsh-life-wiki-0.1.2.tgz`,
              size: badTgz.bytes.byteLength,
              digest: `sha256:${'0'.repeat(64)}`,
            }],
          }]))
          return
        }
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.end(badTgz.bytes)
      })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

      const updater = createPluginUpdater({
        packageDir: pkgDir,
        profileDir,
        apiBase: baseUrl,
        allowedReleaseHosts: ['127.0.0.1'],
        allowedDownloadHosts: ['127.0.0.1'],
        allowInsecureHttp: true,
      })
      await assert.rejects(() => updater.applyUpdate({ tagName: 'v0.1.2' }), /SHA-256/)
      assert.equal(await readFile(join(pkgDir, 'lib', 'index.js'), 'utf8'), '// old host\n')
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('refuses auto-update when installed as a linked directory or junction', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'life-wiki-updater-link-'))
    try {
      const targetDir = join(tmp, 'src-repo')
      const profileDir = join(tmp, 'profile')
      await mkdir(targetDir, { recursive: true })
      await mkdir(join(profileDir, 'node_modules'), { recursive: true })
      await writeFile(join(targetDir, 'package.json'), JSON.stringify({
        name: 'dsh-life-wiki',
        version: '0.1.1-rc.4',
        dsh: { bundle: { patch: './cordis.patch.yml' } },
      }), 'utf8')
      await writeFile(join(profileDir, 'package.json'), JSON.stringify({
        name: 'dsh-profile-test',
        dependencies: { 'dsh-life-wiki': `link:${targetDir}` },
        dsh: { profile: { bundles: ['dsh-life-wiki'] } },
      }), 'utf8')
      const linkPath = join(profileDir, 'node_modules', 'dsh-life-wiki')
      await symlink(targetDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir')

      const updater = createPluginUpdater({
        packageDir: linkPath,
        profileDir,
        fetchImpl: async () => new Response(JSON.stringify([{
          tag_name: 'v0.1.2',
          draft: false,
          prerelease: false,
          assets: [{
            name: 'dsh-life-wiki-0.1.2.tgz',
            browser_download_url: 'https://github.com/jiejie2023/dsh-life-wiki/releases/download/v0.1.2/dsh-life-wiki-0.1.2.tgz',
            size: 123,
          }],
        }]), { status: 200, headers: { 'content-type': 'application/json' } }),
      })

      const info = await updater.checkUpdate()
      assert.equal(info.installMode, 'linked')
      assert.equal(info.updateAvailable, true)
      assert.equal(info.canAutoUpdate, false)
      await assert.rejects(() => updater.applyUpdate({ tagName: 'v0.1.2' }), /软链/)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('refuses untrusted asset URLs and tarballs introducing runtime dependencies', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'life-wiki-updater-sec-'))
    const server: Server = createServer()
    try {
      const { profileDir, pkgDir } = await setupFakeProfile(tmp, '0.1.1', '0.1.1')
      const depTgz = await makeTestTarball(tmp, {
        name: 'dsh-life-wiki',
        version: '0.1.2',
        dependencies: { 'evil-pkg': '1.0.0' },
        dsh: { bundle: { patch: './cordis.patch.yml' } },
      })
      let baseUrl = ''
      server.on('request', (req, res) => {
        if (req.url?.includes('/releases?')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify([
            {
              tag_name: 'v0.9.9',
              draft: false,
              prerelease: false,
              assets: [{
                name: 'dsh-life-wiki-0.9.9.tgz',
                browser_download_url: 'https://evil.example.com/dsh-life-wiki-0.9.9.tgz',
              }],
            },
            {
              tag_name: 'v0.1.2',
              draft: false,
              prerelease: false,
              assets: [{
                name: 'dsh-life-wiki-0.1.2.tgz',
                browser_download_url: `${baseUrl}/jiejie2023/dsh-life-wiki/releases/download/v0.1.2/dsh-life-wiki-0.1.2.tgz`,
              }],
            },
          ]))
          return
        }
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.end(depTgz.bytes)
      })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

      const updater = createPluginUpdater({
        packageDir: pkgDir,
        profileDir,
        apiBase: baseUrl,
        allowedReleaseHosts: ['127.0.0.1'],
        allowedDownloadHosts: ['127.0.0.1'],
        allowInsecureHttp: true,
      })
      const info = await updater.checkUpdate()
      assert.equal(info.latestVersion, '0.1.2')
      await assert.rejects(() => updater.applyUpdate({ tagName: 'v0.1.2' }), /运行时依赖/)
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('serves /api/life-wiki/update/* without requiring an open vault and enforces x-life-wiki header', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'life-wiki-updater-http-'))
    const settings = await createSettingsStore({ settingsFile: join(tmp, 'settings.json') })
    const handler = createHttpHandler({
      settings,
      updater: {
        async checkUpdate(opts) {
          return {
            packageName: 'dsh-life-wiki',
            currentVersion: '0.1.1-rc.4',
            repository: 'jiejie2023/dsh-life-wiki',
            installMode: 'package',
            canAutoUpdate: true,
            bundleRegistered: true,
            includePrerelease: opts?.includePrerelease ?? true,
            latestVersion: '0.1.2',
            tagName: 'v0.1.2',
            releaseName: 'v0.1.2',
            releaseUrl: 'https://github.com/jiejie2023/dsh-life-wiki/releases/tag/v0.1.2',
            releaseNotes: 'test',
            publishedAt: '2026-12-24T06:00:00Z',
            prerelease: false,
            assetName: 'dsh-life-wiki-0.1.2.tgz',
            assetUrl: 'https://github.com/jiejie2023/dsh-life-wiki/releases/download/v0.1.2/dsh-life-wiki-0.1.2.tgz',
            assetSize: 1000,
            assetDigest: null,
            updateAvailable: true,
            pendingRestartVersion: null,
            checkedAt: '2026-12-24T06:00:00Z',
            checkError: null,
          }
        },
        async applyUpdate(opts) {
          return {
            updated: true,
            previousVersion: '0.1.1-rc.4',
            installedVersion: '0.1.2',
            tagName: opts?.tagName ?? 'v0.1.2',
            assetUrl: 'https://github.com/jiejie2023/dsh-life-wiki/releases/download/v0.1.2/dsh-life-wiki-0.1.2.tgz',
            releaseUrl: 'https://github.com/jiejie2023/dsh-life-wiki/releases/tag/v0.1.2',
            restartRequired: true,
            summary: 'updated',
          }
        },
      },
    })
    const server = createServer((req, res) => { void handler(req, res) })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    try {
      const checkRes = await fetch(`${baseUrl}/api/life-wiki/update/check?force=1&prerelease=0`)
      assert.equal(checkRes.status, 200)
      const checkJson = (await checkRes.json()) as { ok: boolean; data: { latestVersion: string; includePrerelease: boolean } }
      assert.equal(checkJson.ok, true)
      assert.equal(checkJson.data.latestVersion, '0.1.2')
      assert.equal(checkJson.data.includePrerelease, false)

      const unauth = await fetch(`${baseUrl}/api/life-wiki/update/apply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tagName: 'v0.1.2' }),
      })
      assert.equal(unauth.status, 403)

      const applyRes = await fetch(`${baseUrl}/api/life-wiki/update/apply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-life-wiki': '1' },
        body: JSON.stringify({ tagName: 'v0.1.2' }),
      })
      assert.equal(applyRes.status, 200)
      const applyJson = (await applyRes.json()) as { ok: boolean; data: { installedVersion: string; restartRequired: boolean } }
      assert.equal(applyJson.ok, true)
      assert.equal(applyJson.data.installedVersion, '0.1.2')
      assert.equal(applyJson.data.restartRequired, true)
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
      await rm(tmp, { recursive: true, force: true })
    }
  })
})
