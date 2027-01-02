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
  page.on('console', msg => { if (msg.text().includes('same key')) errors.push(msg.text()) })
  const darkTokens = options.dark ? `:root{--dsw-alias-bg-layer-1:#232324;--dsw-alias-bg-layer-2:#1d1d1f;--dsw-alias-bg-layer-3:#2a2a2c;--dsw-alias-border-l2:#ffffff1f;--dsw-alias-label-primary:#f5f5f5;--dsw-alias-label-secondary:#cfd3d6;--dsw-alias-label-tertiary:#9ea3a8;--dsw-alias-state-business-primary:#7aaaff;--dsw-alias-label-primary-foreground:#0f1115;--dsw-alias-state-success-primary:#22c55e;--dsw-alias-state-error-primary:#f25a5a;}body{background:#18181a;color:#f5f5f5}` : ''
  await page.setContent(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><style>
    body{margin:0;font:14px "Microsoft YaHei UI",sans-serif;color:#20232a}
    button{font-family:inherit}main{padding:30px 36px}textarea{position:absolute;left:3px;top:4px;width:4px;height:24px;opacity:0}
    ${darkTokens}
  </style><body><textarea></textarea><div id="sidebar"></div><main></main><div id="login" role="dialog" aria-modal="true">登录</div></body></html>`)
  const build = options.missing ? '.development.js' : '.production.min.js'
  for (const lib of ['react', 'react-dom']) await page.addScriptTag({ path: join(runtime, 'node_modules', lib, 'umd', lib + build) })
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
    window.fetch = async () => ({ ok: true, json: async () => ({ highlights: options.highlights, releaseNotesPage: options.releaseNotesPage }) })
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
    if (options.desktopBridge) window.dshDesktop = { protocolVersion:1, updates:{} }
    const receipt = { dataLayout: options.dataLayout || 'installed', available: options.dataLayout !== 'portable', sourceVersion: '0.4.15', createdAt: '2026-12-12', legacyExists: true, legacyDir: 'old-copy',
      programDir: 'new-program', dataDir: 'new-data', workspacesMissing: [], workspacesMoved: [],
      workspacesMissingTotal: options.missing || 0, showOnStartup: options.migrated || false, ...options.receipt }
    let job = { state: 'idle' }
    const update = { enabled: true, state: 'up_to_date', canToggle: true, policy: 'stable', ...options.update }
    let portableMigration = options.portableMigration ? { ...options.portableMigration } : undefined
    let openedAboutCount = 0
    const settingsStore = { create: () => ({ actions: { openSection: section => {
      if (section === 'about') {
        openedAboutCount++
        document.querySelector('[data-about-migration]')?.closest('div')?.setAttribute('data-eduwork-about', 'true')
        window.about()
      }
    } } }) }
    slots.entries = name => name === 'sidebar.settings' && options.withSettingsNav ? [{ store: settingsStore }] : []
    const remote = {
      $mount: async () => () => {},
      productComponents: { list: async () => options.failed ? { ok: false } : ok({
        release: { productName: 'EduWork', productVersion: version, platform: 'win32-x64', dataLayout: options.dataLayout || 'installed', distributionMode: 'desktop-release' },
        components: [{ id: 'electron', category: 'runtime', status: 'ready', version: '44', source: 'release-bundled', metadata: [], dependencies: [], consumers: [] }],
      }) },
      workbench: {
        importStatus: async () => { window.calls.push('import-status'); return ok(job) },
        inspectImport: async source => {
          window.calls.push('inspect')
          job = { id:'sample', state:'ready', total:2, source }
          return ok(job)
        },
        importData: async () => { window.calls.push('import'); return ok({ state:'complete' }) },
        migrationNotice: async ({ action, target }) => {
          window.calls.push(target || action)
          if (options.web) return ok({ available:false })
          if (action === 'dismiss-migration-notice') receipt.showOnStartup = false
          if (action === 'preview-legacy-cleanup' || action === 'confirm-legacy-cleanup') {
            const result = options.cleanupResponses.shift()
            if (result.wait) await new Promise(resolve => { window.finishCheck = resolve })
            if (result.error) return ok({ ...receipt, error: result.error })
            return ok({ ...receipt, cleanup: result.cleanup, canCleanLegacy: !result.cleanup.completed })
          }
          return ok({ ...receipt })
        },
        desktop: async action => {
          window.calls.push(action)
          if (action === 'status' && options.statusFailure) throw new Error('status temporarily unavailable')
          if (options.web) return ok({ shell:'web' })
          if (action === 'diagnostics') return ok({filename:'EduWork-diagnostics-test.zip',archive:'UEsDBA=='})
          if (action === 'use-development-updates') update.policy = 'development'
          if (action === 'disable-software-updates') update.enabled = false
          if (action === 'download-portable-migration' && portableMigration) {
            portableMigration = { ...portableMigration, state: 'downloading', busy: true, downloadedBytes: 44564480, totalBytes: 178257920, cancellable: true }
          }
          if (action === 'cancel-portable-migration' && portableMigration) {
            portableMigration = { ...portableMigration, state: 'available', busy: false, cancellable: false }
          }
          return ok({ shell: 'electron', version, update: { ...update }, portableMigrationHint:options.hint, portableMigration: portableMigration ? { ...portableMigration } : undefined,
            contentUpdate: { enabled: true, state: 'current', configuration: true, skills: true, configurationRevision: 12 } })
        },
      },
    }
    window.setPortableMigration = next => { portableMigration = next ? { ...next } : undefined }
    window.openedAboutCount = () => openedAboutCount
    let dictionary
    window.pickPath = 'old-copy'
    const ctx = { slots, remote, effect: fn => fn(), uiWorkspace:{ pickDirectory:async () => window.pickPath },
      inject: (names, cb) => { if (names.length === 1 && (names[0].startsWith('remote.') || names[0] === 'uiWorkspace')) cb(ctx) },
      locale: { register: (_, dict) => { dictionary = dict['zh-CN'] || dict.zh }, bind: () => key => dictionary[key] },
      configForms: { get: () => form } }
    for (const client of window.clients) await client.apply(ctx)
    if (options.diagnosticsAction) {
      const name = 'settings.about.diagnostics.actions'
      const slot = registry.get('settings.about.diagnostics')?.children?.[name]
      if (slot?.kind !== 'single' || slot.scope !== 'root') throw new Error('Missing diagnostics action slot')
      slots.register({ name }, () => h('button', {
        type: 'button', onClick: () => window.calls.push('extra-action'),
      }, '扩展操作'))
    }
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
  if (out) await page.screenshot({ path: join(out, 'about.png'), fullPage:true })
  await page.getByRole('button', { name: '体验新功能' }).click()
  await page.getByRole('dialog', { name: '更新入口搬到了「关于」' }).waitFor()
  await page.keyboard.press('ArrowRight')
  await page.getByText('按自己的节奏更新').waitFor()
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '检查更新', exact: true }).click()
  await page.getByRole('radio', { name: '开发预览版' }).click()
  const confirmation = page.getByRole('alertdialog', { name: '切换到开发预览版？' })
  await confirmation.waitFor()
  const channelCalls = () => page.evaluate(() => window.calls.filter(n => n === 'check-updates' || n.startsWith('use-')))
  assert.deepEqual(await channelCalls(), ['check-updates'])
  if (out) await page.screenshot({ path: join(out, 'about-preview-confirmation.png') })
  await confirmation.getByRole('button', { name: '切换到开发预览版', exact: true }).click()
  await confirmation.waitFor({ state: 'detached' })
  const selectedPreview = page.getByRole('radio', { name: '开发预览版', checked: true, disabled: false })
  await selectedPreview.waitFor()
  assert.equal(await selectedPreview.evaluate(el => document.activeElement === el), true)
  await page.keyboard.press('Enter')
  assert.deepEqual(await channelCalls(), ['check-updates', 'use-development-updates', 'check-updates'])
  await page.locator('[data-content-summary]').click()
  await page.getByText(/配置 r12/).waitFor()
  await page.locator('[data-about-migration] summary').click()
  await page.getByRole('button', { name: '打开旧版保留目录' }).click()
  await page.locator('[data-about-migration] summary').click()
  await page.locator('[data-content-summary]').click()
  await page.waitForFunction(() => !document.querySelector('button[role="radio"][aria-disabled="true"]') &&
    !document.querySelector('[role="switch"]:disabled'))
  assert.equal(await page.evaluate(() => window.calls.includes('import-status')), false)
  await page.getByText('导入历史数据', {exact:true}).click()
  await page.getByRole('button', { name:'选择旧客户端目录并检查' }).click()
  await page.getByText(/无需再次导入/).waitFor()
  assert.equal(await page.evaluate(() => window.calls.includes('import')), false)
  if (out) await page.screenshot({ path: join(out, 'about-import-review.png'), fullPage:true })
  await page.evaluate(() => { window.pickPath = 'other/old-copy' })
  await page.getByRole('button', { name:'重新选择' }).click()
  await page.getByText(/无需再次导入/).waitFor({state:'detached'})
  await page.getByRole('button', { name:'导入 2 个可读会话' }).click()
  assert.equal(await page.evaluate(() => window.calls.filter(n => n === 'import').length), 1)
  assert.deepEqual(await page.getByRole('region', { name: '故障诊断' }).getByRole('button').allTextContents(), ['导出诊断包'])
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name:'导出诊断包' }).click()
  assert.equal((await download).suggestedFilename(), 'EduWork-diagnostics-test.zip')
  await page.getByRole('switch', { name: '自动检查更新' }).click()
  const calls = await page.evaluate(() => window.calls)
  for (const name of ['check-updates', 'use-development-updates', 'legacy', 'disable-software-updates']) assert.ok(calls.includes(name), name)
  await page.setViewportSize({ width: 400, height: 720 })
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 400)
  await page.close()
  for (const missing of [0, 2]) {
    const migrated = await fixture({ migrated: true, missing, receipt: {
      canCleanLegacy: true, workspacesMovedTotal: 2,
      workspacesMoved: ['main', 'extra'].map(from => ({ id: 'project', from, to: 'new/' + from })),
      workspacesMissing: missing ? ['absent-a', 'absent-b'].map(path => ({ id: 'project', path })) : [],
    } })
    await migrated.waitForTimeout(1300)
    assert.equal(await migrated.locator('aside').count(), 0)
    await migrated.locator('#login').evaluate(el => el.remove())
    await migrated.getByText(missing ? /有 2 个工作目录未找到/ : /旧版目录已保留/).waitFor()
    await migrated.getByText(missing ? '请核对迁移的工作目录' : /今后请从桌面或开始菜单/).waitFor()
    assert.equal(await migrated.getByText('已升级至标准安装版').count(), missing ? 0 : 1)
    assert.equal(await migrated.getByText('old-copy').count(), 0)
    if (out && !missing) await migrated.screenshot({ path: join(out, 'migration.png') })
    await migrated.getByText('查看详情').click()
    await migrated.getByText('old-copy').waitFor()
    for (const path of ['main → new/main', 'extra → new/extra', ...(missing ? ['absent-a', 'absent-b'] : [])])
      await migrated.getByText(path, { exact: true }).waitFor()
    assert.deepEqual(errors, [])
    if (out && missing) await migrated.screenshot({ path: join(out, 'migration-directories.png') })
    assert.equal(await migrated.getByText('检查可清理文件').count(), 0)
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
  const archive = 'https://example.org/changes?lang=en&version=old'
  for (const version of ['0.4.16', '0.4.16-dev.20261217.1', '0.4.17']) {
    const page = await fixture({ version, releaseNotesPage: archive, update: { policy: version.includes('-') ? 'stable' : 'development' } })
    await page.evaluate(() => window.about())
    await page.locator('[data-eduwork-about] header p').filter({ hasText: version }).waitFor()
    const link = page.getByRole('link', { name: /更新日志/ })
    assert.equal(await link.getAttribute('href'), 'https://example.org/changes?lang=en&version=' + version)
    await page.close()
  }
  const fixed = await fixture({ releaseNotesPage: archive, highlights: { version: '0.4.16', releaseNotesUrl: 'https://example.org/fixed' } })
  await fixed.evaluate(() => window.about())
  assert.equal(await fixed.locator('[data-whats-new] a').getAttribute('href'), 'https://example.org/fixed')
  await fixed.close()
  const edition = await fixture({ releaseNotesPage: 'https://user:pass@example.org', highlights: { version: '0.4.16', releaseNotesUrl: 'javascript:void(0)', copy: { 'zh-CN': { steps: { check: { title: '发行版介绍' } } } } } })
  await edition.evaluate(() => window.about())
  assert.equal(await edition.locator('[data-whats-new] a').getAttribute('href'), 'https://github.com/ECNU/EduWork/releases')
  await edition.locator('[data-whats-new] button').click()
  await edition.getByRole('dialog', { name: '发行版介绍' }).waitFor()
  await edition.keyboard.press('ArrowRight')
  await edition.getByText('按自己的节奏更新').waitFor()
  await edition.close()

  // Portable same-version migration states in About + narrow viewport (downloading & error) check.
  const portable = await fixture({
    dataLayout: 'portable',
    portableMigration: { mode: 'same-version', version: '0.4.16', state: 'available' },
  })
  await portable.locator('#login').evaluate(el => el.remove())
  await portable.evaluate(() => window.about())
  await portable.getByText(/Windows 便携版/).waitFor()
  await portable.getByText('切换到标准安装版').waitFor()
  if (out) await portable.screenshot({ path: join(out, 'about-portable-available.png') })
  await portable.getByRole('button', { name: '下载安装器' }).click()
  await portable.getByText(/42\.5 MB \/ 170\.0 MB · 25%/).waitFor()
  assert.equal(await portable.getByRole('button', { name: '检查更新', exact: true }).evaluate(el => getComputedStyle(el).opacity), '0.5')
  if (out) await portable.screenshot({ path: join(out, 'about-portable-downloading.png') })
  await portable.setViewportSize({ width: 400, height: 720 })
  assert.equal(await portable.evaluate(() => document.documentElement.scrollWidth), 400)
  if (out) await portable.screenshot({ path: join(out, 'about-portable-400-downloading.png') })
  await portable.setViewportSize({ width: 830, height: 760 })
  await portable.getByRole('button', { name: '取消下载' }).click()
  await portable.getByRole('button', { name: '下载安装器' }).waitFor()
  await portable.evaluate(() => window.setPortableMigration({ mode: 'same-version', version: '0.4.16', state: 'ready', busy: false }))
  await portable.getByText(/版本 0\.4\.16 标准安装版已下载并校验/).waitFor()
  await portable.getByRole('button', { name: '重启并切换' }).waitFor()
  if (out) await portable.screenshot({ path: join(out, 'about-portable-ready.png') })
  await portable.evaluate(() => window.setPortableMigration({ mode: 'same-version', version: '0.4.16', state: 'error', busy: false, failedOperation: 'download', error: '下载连接中断，请重试。' }))
  await portable.getByText('下载连接中断，请重试。').waitFor()
  if (out) await portable.screenshot({ path: join(out, 'about-portable-error.png') })
  await portable.setViewportSize({ width: 400, height: 720 })
  assert.equal(await portable.evaluate(() => document.documentElement.scrollWidth), 400)
  await portable.close()

  // Dark theme contrast verification using real DSH dark tokens.
  const darkPortable = await fixture({
    dark: true,
    dataLayout: 'portable',
    portableMigration: { mode: 'same-version', version: '0.4.16', state: 'downloading', busy: true, downloadedBytes: 44564480, totalBytes: 178257920, cancellable: true },
  })
  await darkPortable.locator('#login').evaluate(el => el.remove())
  await darkPortable.evaluate(() => window.about())
  await darkPortable.getByText(/42\.5 MB \/ 170\.0 MB · 25%/).waitFor()
  const darkCheckStyle = await darkPortable.getByRole('button', { name: '检查更新', exact: true }).evaluate(el => ({
    color: getComputedStyle(el).color, opacity: getComputedStyle(el).opacity,
  }))
  assert.equal(darkCheckStyle.color, 'rgb(245, 245, 245)')
  assert.equal(darkCheckStyle.opacity, '0.5')
  if (out) await darkPortable.screenshot({ path: join(out, 'about-portable-dark-downloading.png') })
  await darkPortable.evaluate(() => window.setPortableMigration({ mode: 'same-version', version: '0.4.16', state: 'ready', busy: false }))
  const darkInstallBtn = darkPortable.getByRole('button', { name: '重启并切换' })
  await darkInstallBtn.waitFor()
  assert.equal(await darkInstallBtn.evaluate(el => getComputedStyle(el).color), 'rgb(15, 17, 21)')
  if (out) await darkPortable.screenshot({ path: join(out, 'about-portable-dark-ready.png'), fullPage:true })
  await darkPortable.close()

  // Clicking "查看详情" opens About, expands the mounted receipt and shows highlight feedback.
  const revealPage = await fixture({ migrated: true, withSettingsNav: true })
  await revealPage.locator('#login').evaluate(el => el.remove())
  await revealPage.getByText('已升级至标准安装版').waitFor()
  await revealPage.evaluate(() => window.about())
  await revealPage.locator('[data-about-migration]').waitFor()
  assert.equal(await revealPage.locator('[data-about-migration]').evaluate(el => el.open), false)
  // Hide About temporarily (without unmounting it) so the startup toast reappears, then verify openReceipt still expands the mounted details.
  await revealPage.evaluate(() => {
    document.querySelector('[data-eduwork-about]').removeAttribute('data-eduwork-about')
    const ping = document.createElement('span')
    document.body.appendChild(ping)
    ping.remove()
  })
  await revealPage.getByRole('button', { name: '查看详情' }).click()
  assert.equal(await revealPage.evaluate(() => window.openedAboutCount()), 1)
  await revealPage.locator('[data-about-migration][open][data-highlighted="true"]').waitFor()
  assert.equal(await revealPage.locator('[data-about-migration]').getAttribute('data-highlighted'), 'true')
  if (out) await revealPage.screenshot({ path: join(out, 'about-migration-revealed.png') })
  await revealPage.close()

  // Only an explicit preview in About can offer the action that opens native confirmation.
  const count = { files: 42, bytes: 1.5 * 1024 ** 3 }
  const cleanup = await fixture({ dark: true, receipt: { canCleanLegacy: true }, cleanupResponses: [
    { wait: true, cleanup: count }, { cleanup: { ...count, cancelled: true } },
    { cleanup: { files: 0, bytes: 0 } }, { cleanup: count }, { error: '文件发生变化，请重新检查。' },
    { cleanup: count }, { cleanup: { ...count, completed: true } },
  ] })
  await cleanup.locator('#login').evaluate(el => el.remove())
  await cleanup.setViewportSize({ width: 400, height: 720 })
  await cleanup.evaluate(() => window.about())
  await cleanup.locator('[data-about-migration] summary').click()
  const section = cleanup.getByRole('region', { name: '清理旧版程序' })
  const check = section.getByRole('button', { name: /检查/ })
  const confirm = section.getByRole('button', { name: '清理旧版程序' })
  const cleanupCalls = () => cleanup.evaluate(() => window.calls.filter(n => n.endsWith('-legacy-cleanup')))
  await section.getByText(/指向旧程序的快捷方式将失效/).waitFor()
  assert.deepEqual(await cleanupCalls(), [])
  assert.equal(await confirm.count(), 0)
  await check.click()
  await section.getByText(/正在检查旧版程序/).waitFor()
  assert.equal(await check.isDisabled(), true)
  await cleanup.evaluate(() => window.finishCheck())
  await section.getByText('可清理 42 个文件，共 1.5 GB。').waitFor()
  assert.deepEqual(await cleanupCalls(), ['preview-legacy-cleanup'])
  assert.equal(await cleanup.evaluate(() => document.documentElement.scrollWidth), 400)
  if (out) await cleanup.screenshot({ path: join(out, 'about-cleanup-preview.png'), fullPage: true })
  await confirm.click()
  await section.getByText(/已取消清理/).waitFor()
  assert.equal(await confirm.count(), 0)
  await check.click()
  await section.getByText(/没有可清理/).waitFor()
  assert.equal(await confirm.count(), 0)
  await check.click()
  await confirm.click()
  await cleanup.getByText('文件发生变化，请重新检查。').waitFor()
  assert.equal(await confirm.count(), 0)
  await check.click()
  await confirm.click()
  await section.getByText('已清理 42 个文件，共 1.5 GB。').waitFor()
  assert.equal(await section.getByRole('button').count(), 0)
  assert.equal((await cleanupCalls()).filter(n => n === 'confirm-legacy-cleanup').length, 3)
  await cleanup.close()

  for (const dataLayout of ['portable','installed']) {
    const clean = await fixture({ dataLayout, hint: dataLayout === 'portable' ? 'restart' : undefined,
      receipt:{ available:false, dataLayout, programDir:'demo-app', dataDir:'demo-data' } })
    await clean.locator('#login').evaluate(el => el.remove())
    await clean.evaluate(() => window.about())
    await clean.getByText('当前安装位置').click()
    await clean.locator('[data-about-migration]').getByText(dataLayout === 'portable' ? '便携版' : '标准安装版', { exact: true }).waitFor()
    assert.equal(await clean.getByText('检查可清理文件').count(), 0)
    await clean.getByRole('button', {name:'打开程序目录'}).click()
    await clean.getByRole('button', {name:'打开数据目录'}).click()
    assert.deepEqual(await clean.evaluate(() => window.calls.filter(n => ['data','program'].includes(n))), ['program','data'])
    assert.equal(await clean.getByText('旧版保留目录').count(), 0)
    assert.equal(await clean.locator('[data-portable-migration-hint]').count(), dataLayout === 'portable' ? 1 : 0)
    assert.equal(await clean.getByRole('button', {name:'下载安装器'}).count(), 0)
    if (out) await clean.screenshot({path:join(out,'about-'+dataLayout+'-locations.png'),fullPage:true})
    await clean.close()
  }
  const extended = await fixture({ diagnosticsAction: true })
  await extended.locator('#login').evaluate(el => el.remove())
  await extended.setViewportSize({ width: 400, height: 720 })
  await extended.evaluate(() => window.about())
  const row = extended.getByRole('region', { name: '故障诊断' })
  await row.getByRole('button', { name: '扩展操作' }).click()
  const diagnosticCalls = () => extended.evaluate(() => window.calls.filter(n => n === 'diagnostics' || n === 'extra-action'))
  assert.deepEqual(await diagnosticCalls(), ['extra-action'])
  const localFile = extended.waitForEvent('download')
  await row.getByRole('button', { name: '导出诊断包' }).click()
  assert.equal((await localFile).suggestedFilename(), 'EduWork-diagnostics-test.zip')
  assert.deepEqual(await diagnosticCalls(), ['extra-action', 'diagnostics'])
  assert.equal(await extended.evaluate(() => document.documentElement.scrollWidth), 400)
  await extended.close()

  const web = await fixture({web:true, diagnosticsAction:true})
  await web.evaluate(() => window.about())
  await web.locator('[data-about-components]').waitFor()
  assert.equal(await web.locator('[data-about-import],[data-about-migration],[aria-label="故障诊断"]').count(),0)
  assert.equal(await web.getByRole('button', { name: '扩展操作' }).count(), 0)
  await web.close()
  for (const desktopBridge of [true, false]) {
    const offline = await fixture({statusFailure:true, desktopBridge, web:!desktopBridge})
    await offline.locator('#login').evaluate(el => el.remove())
    await offline.evaluate(() => window.about())
    await offline.getByRole('button', {name:'重试读取状态'}).waitFor()
    assert.equal(await offline.locator('[data-about-import]').count(), desktopBridge ? 1 : 0)
    const diagnostics = offline.getByRole('button', {name:'导出诊断包'})
    assert.equal(await diagnostics.count(), desktopBridge ? 1 : 0)
    if (desktopBridge) {
      const file = offline.waitForEvent('download')
      await diagnostics.click()
      assert.equal((await file).suggestedFilename(), 'EduWork-diagnostics-test.zip')
    }
    await offline.close()
  }
  const switched = await fixture({migrated:true,receipt:{sameVersion:true,sourceVersion:'0.4.16'}})
  await switched.locator('#login').evaluate(el => el.remove())
  await switched.getByText('已切换到标准安装版').waitFor()
  assert.equal(await switched.locator('[data-upgrade-intro]').count(),0)
  await switched.close()
  assert.deepEqual(errors, [])
  console.log('PASS: About, shared updates, release tour, login deferral, migration and inventory failure')
} finally {
  await browser.close()
}
