import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { PluginInstallMode, PluginUpdateApplyResult, PluginUpdateInfo } from '../shared/types.ts'

const execFileAsync = promisify(execFile)

const DEFAULT_PACKAGE_NAME = 'dsh-life-wiki'
const DEFAULT_REPOSITORY = 'jiejie2023/dsh-life-wiki'
const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000
const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 30_000
const MAX_TARBALL_BYTES = 15 * 1024 * 1024
const MAX_REDIRECTS = 5
const MAX_RELEASE_NOTES_CHARS = 4000
const SEMVER_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/

interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

interface GithubReleaseAsset {
  name?: unknown
  browser_download_url?: unknown
  size?: unknown
  digest?: unknown
}

interface GithubRelease {
  tag_name?: unknown
  name?: unknown
  body?: unknown
  html_url?: unknown
  published_at?: unknown
  draft?: unknown
  prerelease?: unknown
  assets?: unknown
}

interface PackageManifest {
  name?: unknown
  version?: unknown
  repository?: unknown
  dependencies?: Record<string, unknown>
  dsh?: {
    bundle?: { patch?: unknown }
    profile?: { bundles?: unknown }
  }
}

export interface InstallEnv {
  packageName: string
  currentVersion: string
  repository: string
  packageDir: string
  profileDir: string | null
  installMode: PluginInstallMode
  bundleRegistered: boolean | null
}

export interface PluginUpdaterOptions {
  packageDir?: string
  profileDir?: string | null
  apiBase?: string
  allowedReleaseHosts?: string[]
  allowedDownloadHosts?: string[]
  allowInsecureHttp?: boolean
  cacheTtlMs?: number
  fetchImpl?: typeof fetch
  now?: () => Date
}

export interface PluginUpdater {
  checkUpdate(opts?: { force?: boolean; includePrerelease?: boolean }): Promise<PluginUpdateInfo>
  applyUpdate(opts?: { tagName?: string; includePrerelease?: boolean }): Promise<PluginUpdateApplyResult>
}

export function parseSemver(raw: string): ParsedSemver | null {
  const m = SEMVER_RE.exec(raw.trim())
  if (!m) return null
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
  }
}

export function isPrereleaseVersion(raw: string): boolean {
  const parsed = parseSemver(raw)
  return parsed ? parsed.prerelease.length > 0 : raw.includes('-')
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return 0
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0
  if (pa.prerelease.length === 0) return 1
  if (pb.prerelease.length === 0) return -1
  const len = Math.max(pa.prerelease.length, pb.prerelease.length)
  for (let i = 0; i < len; i += 1) {
    const ai = pa.prerelease[i]
    const bi = pb.prerelease[i]
    if (ai === undefined) return -1
    if (bi === undefined) return 1
    if (ai === bi) continue
    const aNum = /^\d+$/.test(ai)
    const bNum = /^\d+$/.test(bi)
    if (aNum && bNum) return Number(ai) < Number(bi) ? -1 : 1
    if (aNum !== bNum) return aNum ? -1 : 1
    return ai < bi ? -1 : 1
  }
  return 0
}

function parseRepository(raw: unknown): string {
  const val = typeof raw === 'string'
    ? raw
    : raw && typeof raw === 'object' && typeof (raw as { url?: unknown }).url === 'string'
      ? (raw as { url: string }).url
      : ''
  const m = /github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?(?:[/?#]|$)/i.exec(val)
  return m?.[1] ?? DEFAULT_REPOSITORY
}

function isPlainLocalDirectorySpec(spec: unknown): boolean {
  if (typeof spec !== 'string') return false
  const trimmed = spec.trim()
  if (/^link:/i.test(trimmed)) return true
  if (/^file:/i.test(trimmed) && !/\.(?:tgz|tar\.gz)$/i.test(trimmed)) return true
  return false
}

function readJsonSync<T>(filePath: string): T | null {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T
  } catch {
    return null
  }
}

function pathsEqual(a: string, b: string): boolean {
  const ra = resolve(a)
  const rb = resolve(b)
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb
}

function isLinkPath(target: string): boolean {
  try {
    if (lstatSync(target).isSymbolicLink()) return true
    const real = realpathSync(target)
    return !pathsEqual(target, real)
  } catch {
    return false
  }
}

function detectInstallEnv(options: PluginUpdaterOptions): InstallEnv {
  const defaultPkgDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const packageDir = resolve(options.packageDir ?? defaultPkgDir)
  const manifest = readJsonSync<PackageManifest>(join(packageDir, 'package.json'))
  const packageName = typeof manifest?.name === 'string' && manifest.name.trim() ? manifest.name.trim() : DEFAULT_PACKAGE_NAME
  const currentVersion = typeof manifest?.version === 'string' && manifest.version.trim() ? manifest.version.trim() : '0.0.0'
  const repository = parseRepository(manifest?.repository)

  let profileDir: string | null = null
  if (options.profileDir !== undefined) {
    profileDir = options.profileDir ? resolve(options.profileDir) : null
  } else {
    const parent = dirname(packageDir)
    if (basename(parent).toLowerCase() === 'node_modules') {
      const candidateProfile = dirname(parent)
      if (readJsonSync<PackageManifest>(join(candidateProfile, 'package.json'))) {
        profileDir = candidateProfile
      }
    }
  }

  let installMode: PluginInstallMode = 'unknown'
  let bundleRegistered: boolean | null = null
  const linked = isLinkPath(packageDir)

  if (profileDir) {
    const profilePkg = readJsonSync<PackageManifest>(join(profileDir, 'package.json'))
    const depSpec = profilePkg?.dependencies?.[packageName]
    const bundles = profilePkg?.dsh?.profile?.bundles
    bundleRegistered = Array.isArray(bundles) ? bundles.includes(packageName) : false
    if (linked || isPlainLocalDirectorySpec(depSpec)) {
      installMode = 'linked'
    } else if (typeof depSpec === 'string') {
      installMode = 'package'
    }
  } else if (linked) {
    installMode = 'linked'
  }

  return { packageName, currentVersion, repository, packageDir, profileDir, installMode, bundleRegistered }
}

function isAllowedHost(hostname: string, allowList: string[]): boolean {
  const h = hostname.toLowerCase()
  return allowList.some((rule) => {
    const r = rule.toLowerCase()
    if (r.startsWith('*.')) {
      const suffix = r.slice(1)
      return h.endsWith(suffix) && h.length > suffix.length
    }
    return h === r
  })
}

function validateReleaseAssetUrl(
  rawUrl: string,
  repo: string,
  allowedHosts: string[],
  allowInsecureHttp: boolean,
): string | null {
  try {
    const u = new URL(rawUrl)
    if (u.protocol !== 'https:' && !(allowInsecureHttp && u.protocol === 'http:')) return null
    if (u.username || u.password) return null
    if (!isAllowedHost(u.hostname, allowedHosts)) return null
    if (!u.pathname.toLowerCase().endsWith('.tgz')) return null
    if (!allowInsecureHttp && !u.pathname.toLowerCase().startsWith(`/${repo.toLowerCase()}/releases/download/`)) {
      return null
    }
    return u.toString()
  } catch {
    return null
  }
}

function validateReleasePageUrl(rawUrl: string, repo: string, allowInsecureHttp: boolean): string | null {
  try {
    const u = new URL(rawUrl)
    if (u.protocol !== 'https:' && !(allowInsecureHttp && u.protocol === 'http:')) return null
    if (!allowInsecureHttp && (u.hostname.toLowerCase() !== 'github.com' || !u.pathname.toLowerCase().startsWith(`/${repo.toLowerCase()}/releases/`))) {
      return null
    }
    return u.toString()
  } catch {
    return null
  }
}

function extractDigest(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const m = /^sha256:([0-9a-f]{64})$/i.exec(raw.trim())
  return m ? `sha256:${m[1]!.toLowerCase()}` : null
}

function pickReleaseAsset(
  release: GithubRelease,
  packageName: string,
  repo: string,
  allowedReleaseHosts: string[],
  allowInsecureHttp: boolean,
): { name: string; url: string; size: number | null; digest: string | null } | null {
  const assets = Array.isArray(release.assets) ? (release.assets as GithubReleaseAsset[]) : []
  const prefix = `${packageName}-`
  for (const a of assets) {
    const name = typeof a.name === 'string' ? a.name.trim() : ''
    const rawUrl = typeof a.browser_download_url === 'string' ? a.browser_download_url.trim() : ''
    if (!name.startsWith(prefix) || !name.toLowerCase().endsWith('.tgz')) continue
    const safeUrl = validateReleaseAssetUrl(rawUrl, repo, allowedReleaseHosts, allowInsecureHttp)
    if (!safeUrl) continue
    return {
      name,
      url: safeUrl,
      size: typeof a.size === 'number' && Number.isFinite(a.size) && a.size >= 0 ? a.size : null,
      digest: extractDigest(a.digest),
    }
  }
  return null
}

interface CandidateRelease {
  version: string
  tagName: string
  releaseName: string | null
  releaseUrl: string | null
  releaseNotes: string | null
  publishedAt: string | null
  prerelease: boolean
  assetName: string
  assetUrl: string
  assetSize: number | null
  assetDigest: string | null
}

function extractCandidateReleases(
  payload: unknown,
  env: InstallEnv,
  includePrerelease: boolean,
  allowedReleaseHosts: string[],
  allowInsecureHttp: boolean,
): CandidateRelease[] {
  if (!Array.isArray(payload)) return []
  const out: CandidateRelease[] = []
  for (const item of payload as GithubRelease[]) {
    if (!item || typeof item !== 'object' || item.draft === true) continue
    const tagName = typeof item.tag_name === 'string' ? item.tag_name.trim() : ''
    if (!parseSemver(tagName)) continue
    const version = tagName.replace(/^v/i, '')
    const prerelease = item.prerelease === true || isPrereleaseVersion(version)
    if (prerelease && !includePrerelease) continue
    const asset = pickReleaseAsset(item, env.packageName, env.repository, allowedReleaseHosts, allowInsecureHttp)
    if (!asset) continue
    const rawNotes = typeof item.body === 'string' ? item.body.trim() : ''
    out.push({
      version,
      tagName,
      releaseName: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : null,
      releaseUrl: typeof item.html_url === 'string' ? validateReleasePageUrl(item.html_url, env.repository, allowInsecureHttp) : null,
      releaseNotes: rawNotes ? rawNotes.slice(0, MAX_RELEASE_NOTES_CHARS) : null,
      publishedAt: typeof item.published_at === 'string' ? item.published_at : null,
      prerelease,
      assetName: asset.name,
      assetUrl: asset.url,
      assetSize: asset.size,
      assetDigest: asset.digest,
    })
  }
  out.sort((a, b) => compareSemver(b.version, a.version))
  return out
}

function formatFetchError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err)
  if (/abort|timeout/i.test(msg)) return '连接 GitHub 超时，请稍后重试'
  return `检查更新失败：${msg}`
}

async function downloadTarball(
  url: string,
  fetchImpl: typeof fetch,
  allowedHosts: string[],
  allowInsecureHttp: boolean,
  userAgent: string,
): Promise<Buffer> {
  let current = url
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const parsed = new URL(current)
    if (parsed.protocol !== 'https:' && !(allowInsecureHttp && parsed.protocol === 'http:')) {
      throw new Error(`拒绝不安全的下载协议：${parsed.protocol}`)
    }
    if (!isAllowedHost(parsed.hostname, allowedHosts)) {
      throw new Error(`拒绝不受信任的下载域名：${parsed.hostname}`)
    }
    const res = await fetchImpl(current, {
      method: 'GET',
      redirect: 'manual',
      headers: { 'user-agent': userAgent, accept: 'application/octet-stream' },
      signal: AbortSignal.timeout(DEFAULT_DOWNLOAD_TIMEOUT_MS),
    })
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location')
      if (!loc) throw new Error('下载重定向缺少目标地址')
      current = new URL(loc, current).toString()
      await res.body?.cancel().catch(() => undefined)
      continue
    }
    if (!res.ok) throw new Error(`下载更新包失败 (HTTP ${res.status})`)
    const lenHeader = Number(res.headers.get('content-length') ?? 0)
    if (Number.isFinite(lenHeader) && lenHeader > MAX_TARBALL_BYTES) {
      await res.body?.cancel().catch(() => undefined)
      throw new Error('更新包体积超过安全上限')
    }
    const chunks: Buffer[] = []
    let total = 0
    if (res.body) {
      const reader = res.body.getReader()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > MAX_TARBALL_BYTES) {
          await reader.cancel().catch(() => undefined)
          throw new Error('更新包体积超过安全上限')
        }
        chunks.push(Buffer.from(value))
      }
    } else {
      const arr = Buffer.from(await res.arrayBuffer())
      if (arr.byteLength > MAX_TARBALL_BYTES) throw new Error('更新包体积超过安全上限')
      total = arr.byteLength
      chunks.push(arr)
    }
    if (total === 0) throw new Error('下载到的更新包为空')
    return Buffer.concat(chunks)
  }
  throw new Error('下载更新包重定向次数过多')
}

function assertSafeTarEntry(entry: string): void {
  const clean = entry.replace(/\\/g, '/').trim()
  if (!clean) return
  if (clean.startsWith('/') || /^[a-zA-Z]:/.test(clean) || isAbsolute(clean)) {
    throw new Error(`更新包包含非法绝对路径：${entry}`)
  }
  const parts = clean.split('/')
  if (parts.some((p) => p === '..')) {
    throw new Error(`更新包包含非法路径穿越：${entry}`)
  }
}

async function moveDirectory(src: string, dest: string): Promise<void> {
  try {
    await rename(src, dest)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code !== 'EXDEV') throw err
    await cp(src, dest, { recursive: true, verbatimSymlinks: true })
    await rm(src, { recursive: true, force: true })
  }
}

async function writeFileAtomicSimple(filePath: string, content: string): Promise<void> {
  const tmpPath = `${filePath}.lw-tmp-${process.pid}-${Date.now()}`
  await writeFile(tmpPath, content, 'utf8')
  await rename(tmpPath, filePath)
}

export function createPluginUpdater(options: PluginUpdaterOptions = {}): PluginUpdater {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const now = options.now ?? (() => new Date())
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS
  const apiBase = (options.apiBase ?? 'https://api.github.com').replace(/\/+$/, '')
  const allowedReleaseHosts = options.allowedReleaseHosts ?? ['github.com']
  const allowedDownloadHosts = options.allowedDownloadHosts ?? ['github.com', '*.githubusercontent.com']
  const allowInsecureHttp = options.allowInsecureHttp === true

  const cache = new Map<string, { expiresAt: number; info: PluginUpdateInfo; candidates: CandidateRelease[] }>()
  let pendingRestartVersion: string | null = null
  let applying = false

  const baseInfo = (env: InstallEnv, includePrerelease: boolean): PluginUpdateInfo => ({
    packageName: env.packageName,
    currentVersion: env.currentVersion,
    repository: env.repository,
    installMode: env.installMode,
    canAutoUpdate: false,
    bundleRegistered: env.bundleRegistered,
    includePrerelease,
    latestVersion: null,
    tagName: null,
    releaseName: null,
    releaseUrl: null,
    releaseNotes: null,
    publishedAt: null,
    prerelease: false,
    assetName: null,
    assetUrl: null,
    assetSize: null,
    assetDigest: null,
    updateAvailable: false,
    pendingRestartVersion,
    checkedAt: now().toISOString(),
    checkError: null,
  })

  async function fetchReleases(
    env: InstallEnv,
    includePrerelease: boolean,
    force: boolean,
  ): Promise<{ info: PluginUpdateInfo; candidates: CandidateRelease[] }> {
    const cacheKey = includePrerelease ? 'pre' : 'stable'
    const cached = cache.get(cacheKey)
    const nowMs = now().getTime()
    if (!force && cached && cached.expiresAt > nowMs) {
      return {
        info: { ...cached.info, installMode: env.installMode, bundleRegistered: env.bundleRegistered, pendingRestartVersion },
        candidates: cached.candidates,
      }
    }

    const info = baseInfo(env, includePrerelease)
    try {
      const url = `${apiBase}/repos/${env.repository}/releases?per_page=20`
      const res = await fetchImpl(url, {
        method: 'GET',
        headers: {
          accept: 'application/vnd.github+json',
          'user-agent': `dsh-life-wiki/${env.currentVersion}`,
        },
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      })
      if (res.status === 403 || res.status === 429) {
        info.checkError = 'GitHub 接口请求受限，请稍后再试'
        return { info, candidates: [] }
      }
      if (res.status === 404) {
        info.checkError = '未找到 GitHub 仓库或 Release'
        return { info, candidates: [] }
      }
      if (!res.ok) {
        info.checkError = `GitHub 返回 HTTP ${res.status}`
        return { info, candidates: [] }
      }
      const payload = (await res.json()) as unknown
      const candidates = extractCandidateReleases(payload, env, includePrerelease, allowedReleaseHosts, allowInsecureHttp)
      const latest = candidates[0] ?? null
      if (latest) {
        const isNewer = compareSemver(latest.version, env.currentVersion) > 0
        info.latestVersion = latest.version
        info.tagName = latest.tagName
        info.releaseName = latest.releaseName
        info.releaseUrl = latest.releaseUrl
        info.releaseNotes = latest.releaseNotes
        info.publishedAt = latest.publishedAt
        info.prerelease = latest.prerelease
        info.assetName = latest.assetName
        info.assetUrl = latest.assetUrl
        info.assetSize = latest.assetSize
        info.assetDigest = latest.assetDigest
        info.updateAvailable = isNewer && latest.version !== pendingRestartVersion
        info.canAutoUpdate = info.updateAvailable && env.installMode === 'package' && Boolean(env.profileDir)
      }
      cache.set(cacheKey, { expiresAt: nowMs + cacheTtlMs, info, candidates })
      return { info, candidates }
    } catch (err) {
      info.checkError = formatFetchError(err)
      return { info, candidates: [] }
    }
  }

  return {
    async checkUpdate(opts = {}) {
      const env = detectInstallEnv(options)
      const includePrerelease = opts.includePrerelease ?? isPrereleaseVersion(env.currentVersion)
      const { info } = await fetchReleases(env, includePrerelease, Boolean(opts.force))
      return info
    },

    async applyUpdate(opts = {}) {
      if (applying) throw new Error('正在执行更新，请稍候')
      applying = true
      let stageDir: string | null = null
      let backupDir: string | null = null
      let replacedPkg = false
      let originalProfileRaw: string | null = null
      let profilePkgPath: string | null = null
      try {
        const env = detectInstallEnv(options)
        if (env.installMode !== 'package' || !env.profileDir) {
          throw new Error(
            env.installMode === 'linked'
              ? '当前插件通过本地开发软链加载，不支持在线覆盖更新；请先切回 GitHub 正式包安装'
              : '未检测到可写入的 DSH profile 安装目录，请手动通过 GitHub Release 更新',
          )
        }
        const includePrerelease = opts.includePrerelease ?? isPrereleaseVersion(env.currentVersion)
        const { info, candidates } = await fetchReleases(env, includePrerelease, true)
        if (info.checkError) throw new Error(info.checkError)

        const target = opts.tagName
          ? candidates.find((c) => c.tagName === opts.tagName)
          : candidates[0]
        if (!target) throw new Error('未找到对应的 GitHub Release 更新包')
        if (compareSemver(target.version, env.currentVersion) <= 0) {
          throw new Error(`当前已是最新版本（${env.currentVersion}）`)
        }

        const tarBytes = await downloadTarball(
          target.assetUrl,
          fetchImpl,
          allowedDownloadHosts,
          allowInsecureHttp,
          `dsh-life-wiki/${env.currentVersion}`,
        )

        if (target.assetDigest) {
          const actual = `sha256:${createHash('sha256').update(tarBytes).digest('hex')}`
          if (actual !== target.assetDigest) {
            throw new Error('更新包 SHA-256 校验失败，已中止安装')
          }
        }

        stageDir = await mkdtemp(join(tmpdir(), 'life-wiki-update-'))
        const tgzPath = join(stageDir, 'release.tgz')
        const extractDir = join(stageDir, 'extract')
        await mkdir(extractDir, { recursive: true })
        await writeFile(tgzPath, tarBytes)

        const { stdout: listOut } = await execFileAsync('tar', ['-tzf', 'release.tgz'], { cwd: stageDir })
        for (const line of listOut.split(/\r?\n/)) assertSafeTarEntry(line)

        const { stdout: verboseOut } = await execFileAsync('tar', ['-tvzf', 'release.tgz'], { cwd: stageDir })
        for (const line of verboseOut.split(/\r?\n/)) {
          const first = line.trim()[0]
          if (first === 'l' || first === 'h') {
            throw new Error('更新包包含不允许的符号链接或硬链接')
          }
        }

        await execFileAsync('tar', ['-xzf', 'release.tgz', '-C', 'extract'], { cwd: stageDir })

        const nextPkgDir = join(extractDir, 'package')
        const nextManifest = JSON.parse(await readFile(join(nextPkgDir, 'package.json'), 'utf8')) as PackageManifest
        if (nextManifest.name !== env.packageName) {
          throw new Error(`更新包包名不匹配：${String(nextManifest.name)}`)
        }
        if (nextManifest.version !== target.version) {
          throw new Error(`更新包版本不匹配：期望 ${target.version}，实际 ${String(nextManifest.version)}`)
        }
        if (nextManifest.dependencies && Object.keys(nextManifest.dependencies).length > 0) {
          throw new Error('新版本引入了运行时依赖，请通过 DSH 插件管理器执行更新')
        }
        if (typeof nextManifest.dsh?.bundle?.patch !== 'string') {
          throw new Error('更新包缺少 DSH bundle 声明')
        }
        for (const reqFile of ['lib/index.js', 'lib/client.js', nextManifest.dsh.bundle.patch.replace(/^\.\//, '')]) {
          const st = await stat(join(nextPkgDir, reqFile)).catch(() => null)
          if (!st || !st.isFile() || st.size === 0) {
            throw new Error(`更新包缺少关键文件：${reqFile}`)
          }
        }

        profilePkgPath = join(env.profileDir, 'package.json')
        originalProfileRaw = await readFile(profilePkgPath, 'utf8')
        const profilePkg = JSON.parse(originalProfileRaw) as Record<string, unknown>
        const deps = (profilePkg.dependencies && typeof profilePkg.dependencies === 'object'
          ? { ...(profilePkg.dependencies as Record<string, unknown>) }
          : {})
        deps[env.packageName] = target.assetUrl
        const nextProfilePkg = { ...profilePkg, dependencies: deps }

        backupDir = join(dirname(env.packageDir), `.${env.packageName}.bak-${Date.now()}`)
        await moveDirectory(env.packageDir, backupDir)
        try {
          await moveDirectory(nextPkgDir, env.packageDir)
          replacedPkg = true
          await writeFileAtomicSimple(profilePkgPath, `${JSON.stringify(nextProfilePkg, null, 2)}\n`)
        } catch (err) {
          if (replacedPkg) await rm(env.packageDir, { recursive: true, force: true }).catch(() => undefined)
          await moveDirectory(backupDir, env.packageDir).catch(() => undefined)
          backupDir = null
          if (originalProfileRaw !== null && profilePkgPath) {
            await writeFileAtomicSimple(profilePkgPath, originalProfileRaw).catch(() => undefined)
          }
          throw err
        }

        pendingRestartVersion = target.version
        cache.clear()
        return {
          updated: true,
          previousVersion: env.currentVersion,
          installedVersion: target.version,
          tagName: target.tagName,
          assetUrl: target.assetUrl,
          releaseUrl: target.releaseUrl ?? `https://github.com/${env.repository}/releases/tag/${target.tagName}`,
          restartRequired: true,
          summary: `已更新至 v${target.version}，请从系统托盘彻底退出并重启 DSH 生效。`,
        }
      } finally {
        applying = false
        if (backupDir) await rm(backupDir, { recursive: true, force: true }).catch(() => undefined)
        if (stageDir) await rm(stageDir, { recursive: true, force: true }).catch(() => undefined)
      }
    },
  }
}
