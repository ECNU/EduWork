// Render all three compiled clients together. Synthetic RPC responses only, no installed desktop or user profile.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdir } from 'node:fs/promises'

const runtime = process.env.EDUWORK_TEST_RUNTIME
const source = process.env.EDUWORK_TEST_CLIENTS || fileURLToPath(new URL('../../..', import.meta.url))
const out = process.env.EDUWORK_ABOUT_EVIDENCE
const { chromium } = createRequire(join(runtime, 'package.json'))('playwright-core')
const browser = await chromium.launch({ channel: 'msedge', headless: true })
const errors = []
if (out) await mkdir(out, { recursive: true })
async function fixture(options = {}) {
  const page = await browser.newPage({ viewport: { width: 830, height: 760 } })
  page.setDefaultTimeout(5000)
  page.on('pageerror', e => errors.push(e.message))
  await page.setContent(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><style>
    body{margin:0;font:14px "Microsoft YaHei UI",sans-serif;color:#20232a}
    button{font-family:inherit}main{padding:30px 36px}textarea{position:absolute;left:3px;top:4px;width:4px;height:24px;opacity:0}
  </style><body><textarea></textarea><div id="sidebar"></div><main></main><div id="login" role="dialog" aria-modal="true">登录</div></body></html>`)
  for (const lib of ['react', 'react-dom']) await page.addScriptTag({ path: join(runtime, 'node_modules', lib, 'umd', lib + '.production.min.js') })
  await page.evaluate(() => {
    window.clients = []
    window.__ModuleLoader__ = { load: entry => window.clients.push(entry.factory(name => {
      if (name === 'react') return React
      if (name === 'react-dom') return ReactDOM
      throw new Error(name)
    })) }
  })
  for (const folder of ['client-ui-component-inventory', 'workbench-native', 'user-guide']) {
    await page.addScriptTag({ path: join(source, 'dsh-plugins', folder, 'lib/client.js') })
  }
  await page.evaluate(async options => {
    window.fetch = async () => ({ ok: true, json: async () => ({ highlights: options.highlights }) })
    const h = React.createElement
    const registry = new Map()
    const slots = {
      inject: (_, register) => register(),
      register: (info, component) => {
        registry.set(info.id || info.name, { ...info, component })
        return () => registry.delete(info.id || info.name)
      },
    }
    const renderSlot = (name, props) => {
      if (name === 'settings.about.brand') return h('div', { 'aria-hidden': true, style: { width: 56, height: 56, borderRadius: 13, background: 'var(--accent)', color: '#fff', fontSize: 38, textAlign: 'center' } }, 'E')
      const entry = registry.get(name)
      return entry && h(entry.component, { renderSlot, t: key => dictionary[key], ...entry.inject?.(), ...props })
    }
    const version = options.version || '0.4.16'
    const value = { tourSeen: options.seen ?? true, lastHighlights: options.last }
    window.calls = []
    window.writes = []
    const form = { getSnapshot: () => ({ value }), subscribe: () => () => {}, set: async (key, next) => { window.writes.push([key, next]); value[key] = next } }
    const ok = value => ({ ok: true, value })
    const receipt = { available: true, sourceVersion: '0.4.15', createdAt: '2026-12-12', legacyExists: true, legacyDir: 'old-copy',
      programDir: 'new-program', dataDir: 'new-data', workspacesMissing: [], workspacesMoved: [],
      workspacesMissingTotal: options.missing || 0, showOnStartup: options.migrated || false }
    const update = { enabled: true, state: 'up_to_date', canToggle: true, policy: 'stable', ...options.update }
    const remote = {
      $mount: async () => () => {},
      productComponents: { list: async () => options.failed ? { ok: false } : ok({
        release: { productName: 'EduWork', productVersion: version, platform: 'win32-x64', dataLayout: 'installed', distributionMode: 'desktop-release' },
        components: [{ id: 'electron', category: 'runtime', status: 'ready', version: '44', source: 'release-bundled', metadata: [], dependencies: [], consumers: [] }],
      }) },
      workbench: {
        migrationNotice: async ({ action, target }) => {
          window.calls.push(target || action)
          if (action === 'dismiss-migration-notice') receipt.showOnStartup = false
          return ok({ ...receipt })
        },
        desktop: async action => {
          window.calls.push(action)
          if (action === 'use-development-updates') update.policy = 'development'
          if (action === 'disable-software-updates') update.enabled = false
          return ok({ shell: 'electron', version, update: { ...update }, contentUpdate: { enabled: true, state: 'current', configuration: true, skills: true, configurationRevision: 12 } })
        },
      },
    }
    let dictionary
    const ctx = { slots, remote, effect: fn => fn(), inject: (names, cb) => { if (names.length === 1 && names[0].startsWith('remote.')) cb(ctx) },
      locale: { register: (_, dict) => { dictionary = dict['zh-CN'] || dict.zh }, bind: () => key => dictionary[key] },
      configForms: { get: () => form } }
    for (const client of window.clients) await client.apply(ctx)
    await new Promise(r => setTimeout(r, 0))
    ReactDOM.createRoot(document.querySelector('#sidebar')).render(renderSlot('eduwork-updates'))
    const main = ReactDOM.createRoot(document.querySelector('main'))
    window.about = () => main.render(renderSlot('about'))
  }, options)
  return page
}
try {
  const page = await fixture()
  await page.waitForTimeout(1450)
  assert.equal(await page.locator('aside').count(), 0)
  await page.locator('#login').evaluate(el => el.remove())
  await page.locator('[data-upgrade-intro]').waitFor()
  await page.getByText('知道了').click()
  assert.deepEqual(await page.evaluate(() => window.writes), [['lastHighlights', '0.4.16']])
  await page.evaluate(() => window.about())
  await page.getByText(/Windows 安装版/).waitFor()
  if (out) await page.screenshot({ path: join(out, 'about.png') })
  await page.getByRole('button', { name: '体验新功能' }).click()
  await page.getByRole('dialog', { name: '更新入口搬到了「关于」' }).waitFor()
  await page.keyboard.press('ArrowRight')
  await page.getByText('按自己的节奏更新').waitFor()
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '检查更新', exact: true }).click()
  await page.getByRole('radio', { name: '开发版' }).click()
  await page.locator('[data-content-summary]').click()
  await page.getByText(/配置 r12/).waitFor()
  await page.locator('[data-about-migration] summary').click()
  await page.getByRole('button', { name: '打开旧版保留目录' }).click()
  await page.getByRole('switch', { name: '自动检查更新' }).click()
  const calls = await page.evaluate(() => window.calls)
  for (const name of ['check-updates', 'use-development-updates', 'legacy', 'disable-software-updates']) assert.ok(calls.includes(name), name)
  await page.setViewportSize({ width: 400, height: 720 })
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 400)
  await page.close()
  for (const missing of [0, 2]) {
    const migrated = await fixture({ migrated: true, missing })
    await migrated.waitForTimeout(1300)
    assert.equal(await migrated.locator('aside').count(), 0)
    await migrated.locator('#login').evaluate(el => el.remove())
    await migrated.getByText(missing ? /有 2 个工作区未找到/ : /旧版目录已保留/).waitFor()
    assert.equal(await migrated.getByText('old-copy').count(), 0)
    if (out && !missing) await migrated.screenshot({ path: join(out, 'migration.png') })
    await migrated.getByText('查看详情').click()
    await migrated.getByText('old-copy').waitFor()
    await migrated.getByText('知道了').click()
    assert.equal(await migrated.locator('aside').count(), 0)
    await migrated.close()
  }
  const failed = await fixture({ failed: true, update: { state: 'ready', latestVersion: '0.4.17' } })
  await failed.evaluate(() => window.about())
  await failed.getByRole('button', { name: '立即重启更新' }).waitFor()
  await failed.close()
  for (const options of [{ seen: false }, { last: '0.4.16' }, { version: '0.4.16-dev.20261210.1' }, { version: '0.4.17' }]) {
    const quiet = await fixture(options)
    await quiet.locator('#login').evaluate(el => el.remove())
    await quiet.waitForTimeout(1450)
    assert.equal(await quiet.locator('aside').count(), 0)
    assert.deepEqual(await quiet.evaluate(() => window.writes), options.seen === false ? [['lastHighlights', '0.4.16']] : [])
    await quiet.evaluate(() => window.about())
    await quiet.getByText(/Windows 安装版/).waitFor()
    assert.equal(await quiet.locator('[data-whats-new]').count(), options.version === '0.4.17' ? 0 : 1)
    await quiet.close()
  }
  const edition = await fixture({ highlights: { version: '0.4.16', releaseNotesUrl: 'javascript:void(0)', copy: { 'zh-CN': { steps: { check: { title: '发行版介绍' } } } } } })
  await edition.evaluate(() => window.about())
  assert.equal(await edition.locator('[data-whats-new] a').getAttribute('href'), 'https://github.com/ECNU/EduWork/releases')
  await edition.locator('[data-whats-new] button').click()
  await edition.getByRole('dialog', { name: '发行版介绍' }).waitFor()
  await edition.keyboard.press('ArrowRight')
  await edition.getByText('按自己的节奏更新').waitFor()
  await edition.close()
  assert.deepEqual(errors, [])
  console.log('PASS: About, shared updates, release tour, login deferral, migration and inventory failure')
} finally {
  await browser.close()
}
