// Run against an installed Desktop runtime without starting the user's profile.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import vm from 'node:vm'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const root = process.env.DSH_RUNTIME_ROOT
if (!root) throw new Error('Set DSH_RUNTIME_ROOT to the Desktop resources/app/dsh directory')
const runtime = createRequire(resolve(root, 'package.json'))
const local = createRequire(import.meta.url)
const cordis = runtime('@deepseek-ai/cordis')
const { version } = runtime('./package.json')
const pluginFiles = process.env.DSH_PLUGIN_ROOT
  ? createRequire(resolve(process.env.DSH_PLUGIN_ROOT, 'package.json'))
  : createRequire(local.resolve('../package.json'))
const manifest = pluginFiles('./package.json')

test(`DSH ${version} accepts the declared engine range`, () => {
  assert.ok(runtime('semver').satisfies(version, manifest.engines.dsh, { includePrerelease: true }))
  const { evaluatePluginCompatibility } = runtime('@deepseek-ai/dsh-app-boot')
  assert.equal(evaluatePluginCompatibility(manifest, {}, version), undefined)
})

test('Desktop registers and removes authenticated Life Wiki routes', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'life-wiki-desktop-'))
  // node:test runs this file in its own process.
  process.env.USERPROFILE = process.env.HOME = home
  const ctx = new cordis.Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await rm(home, { recursive: true, force: true })
  })
  await ctx.plugin(runtime('@deepseek-ai/dsh-host-webserver').default, { host: '127.0.0.1', port: 0 })
  const plugin = ctx.plugin(await import(pathToFileURL(pluginFiles.resolve(manifest.exports['.'])).href))
  await plugin
  const url = ctx.webServer.getOrigin() + '/api/life-wiki/settings'
  const request = () => fetch(url, { headers: { origin: 'dsh-app://app' } })
  assert.equal((await request()).status, 503) // no authentication provider
  ctx.on('webserver/authorize', () => ({ kind: 'allow', peer: { signal: new AbortController().signal } }))
  const res = await request()
  assert.equal(res.status, 200)
  assert.equal((await res.json()).data.dataDir, null)
  await plugin.dispose()
  assert.equal((await request()).status, 404)
})

test('Desktop handles late declarations, layout reload and plugin disposal', async (t) => {
  const modules = new Map([['@deepseek-ai/cordis', cordis]])
  let dark = true
  const document = {
    documentElement: { hasAttribute: name => name === 'data-ds-theme-source' },
    body: { hasAttribute: name => dark && name === 'data-ds-dark-theme' },
    getElementById: () => null,
    createElement: () => ({ setAttribute() {} }),
    head: { appendChild() {} },
  }
  const window = { __ModuleLoader__: { load({ id, factory }) {
    modules.set(id + '/client', factory(dep => modules.get(dep) ?? local(dep)))
  } } }
  for (const file of [
    runtime.resolve('@deepseek-ai/dsh-client-ui-slots/client'),
    runtime.resolve('@deepseek-ai/dsh-client-ui-renderer/client'),
    pluginFiles.resolve(manifest.exports['./client']),
  ]) {
    vm.runInNewContext(await readFile(file, 'utf8'), { window, console, queueMicrotask, document }, { filename: file })
  }
  const ctx = new cordis.Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(modules.get('@deepseek-ai/dsh-client-ui-renderer/client').SlotRegistry)
  const plugin = ctx.plugin(modules.get(manifest.name + '/client'))
  await plugin
  const mount = () => ctx.slots.register({
    name: 'root',
    children: {
      main: { kind: 'keyed', scope: 'root' },
      'sidebar.panellist': { kind: 'list', scope: 'root' },
    },
  }, () => null)
  const check = () => {
    const main = ctx.slots.entries('main')
    const sidebar = ctx.slots.entries('sidebar.panellist')
    assert.equal(main.length, 1)
    assert.equal(sidebar.length, 1)
    assert.equal(main[0].options.key, 'life-wiki')
    assert.equal(sidebar[0].options.id, main[0].options.key)
    assert.match(renderToStaticMarkup(createElement(sidebar[0].component, { size: 20 })), /<svg width="20"/)
    const html = renderToStaticMarkup(createElement(main[0].component))
    assert.ok(html.includes(`data-lw-theme="${dark ? 'dark' : 'light'}"`))
  }
  const unmount = mount()
  check()
  unmount()
  dark = false
  mount()
  check()
  await plugin.dispose()
  assert.equal(ctx.slots.entries('main').length, 0)
  assert.equal(ctx.slots.entries('sidebar.panellist').length, 0)
})
