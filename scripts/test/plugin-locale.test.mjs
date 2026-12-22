import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'

const runtime = process.env.EDUWORK_TEST_RUNTIME
const root = fileURLToPath(new URL('../../', import.meta.url))
function clientRequire() {
  const react = createRequire(join(process.env.EDUWORK_TEST_DEPENDENCIES ?? runtime, 'package.json'))
  const host = createRequire(join(runtime, 'package.json'))
  return name => /^react(?:-dom)?(?:\/|$)/.test(name) ? react(name) : host(name)
}
let dependencies
async function setup() {
  if (dependencies) return dependencies
  const require = clientRequire()
  const React = require('react'), { renderToStaticMarkup } = require('react-dom/server')
  let LocaleRuntime
  // Use the pinned upstream locale implementation, not a replacement translator.
  runInNewContext(await readFile(join(runtime, 'node_modules/@deepseek-ai/dsh-client-locale/lib/client.js'), 'utf8'), {
    console,
    window: { __ModuleLoader__: { load: definition => {
      LocaleRuntime = definition.factory(name => name.startsWith('react') ? require(name) : {}).LocaleRuntime
    } } },
  })
  async function load(relative, extraExports = '') {
    const path = join(root, relative)
    const { build } = createRequire(join(process.env.EDUWORK_TEST_COMPILER ?? runtime, 'package.json'))('esbuild')
    const { outputFiles } = await build({
      stdin: { contents: await readFile(path, 'utf8') + '\n' + extraExports, resolveDir: dirname(path), loader: path.endsWith('tsx') ? 'tsx' : 'ts' },
      bundle: true, write: false, format: 'cjs', platform: 'node', jsx: 'automatic',
      nodePaths: [process.env.EDUWORK_TEST_DEPENDENCIES, runtime].filter(Boolean).map(path => join(path, 'node_modules')),
      external: ['react', 'react-dom', '@deepseek-ai/*'],
      alias: { '@chatecnu-work/dsh-tool-browser/core': join(root, 'dsh-plugins/tool-browser/lib/core.js'), ...Object.fromEntries(['presentation-contract', 'office-preview-client'].map(name => [
        `@eduwork/dsh-artifact-services/${name}`,
        join(root, 'packages/dsh-knowledge-studio/packages/artifact-services/lib', `${name}.js`),
      ])) },
      plugins: [{ name: 'rpc-transport-fixture', setup(build) {
        // The parameter dialog never renders an artifact. Fail if it starts doing so.
        build.onResolve({ filter: /^react-markdown$/ }, () => ({ path: 'react-markdown', namespace: 'unused-preview' }))
        build.onLoad({ filter: /.*/, namespace: 'unused-preview' }, () => ({
          contents: 'export default function preview() { throw new Error("Unexpected artifact preview") }; export { preview as defaultUrlTransform }',
        }))
        build.onLoad({ filter: /[\\/]client[\\/]remote\.(?:js|ts)$/ }, () => ({ contents: 'export default {}; export const knowledgeStudioRemote = {}', loader: 'js' }))
      } }],
    })
    const module = { exports: {} }
    const requireRuntime = name => {
      assert.ok(!name.startsWith('@eduwork/'), 'render tests must bundle reviewed source, not an installed EduWork plugin')
      return require(name)
    }
    new Function('require', 'module', 'exports', outputFiles[0].text)(requireRuntime, module, module.exports)
    return module.exports
  }
  dependencies = { React, renderToStaticMarkup, load, LocaleRuntime }
  return dependencies
}

for (const [pkg, namespace, key, chinese, english] of [
  ['dsh-oidc', 'NS', 'account.login', '使用企业账号登录', 'Sign in with organization'],
  ['dsh-mail', 'LOCALE_NS', 'nav', '邮件助手', 'Mail assistant'],
  ['dsh-knowledge-studio', 'NS', 'generate', '开始生成', 'Generate'],
]) test(`${pkg} follows the shared locale, including fallback and disposal`, { skip: !runtime }, async () => {
  const { load, LocaleRuntime } = await setup()
  const data = await load(`packages/${pkg}/src/client/locale.ts`)
  const locale = new LocaleRuntime({ emit() {} }, undefined, { languages: ['en-US'], preference: 'zh' })
  let revisions = 0
  const unsubscribe = locale.subscribe(() => revisions++)
  const dispose = locale.register(data[namespace], data.dictionaries)
  const t = locale.bind(data[namespace])
  assert.equal(t(key), chinese, 'the saved DSH choice overrides the browser language')
  assert.deepEqual(Object.keys(data.dictionaries.zh).sort(), Object.keys(data.dictionaries.en).sort())
  for (const value of Object.values(data.dictionaries.en)) assert.equal(typeof value, 'string')
  locale.setLocale('en')
  assert.equal(t(key), english, 'an already-bound translator observes live changes')
  locale.addLanguage({ id: 'fr', label: 'Français', fallback: 'en' })
  locale.setLocale('fr')
  assert.equal(t(key), english)
  locale.setLocale('zh')
  assert.equal(t(key), chinese)
  assert.ok(revisions >= 4)
  dispose(); unsubscribe()
  assert.equal(t(key), key)
})

test('account, mail and nested Studio surfaces render the active DSH language', { skip: !runtime }, async () => {
  const { React: R, renderToStaticMarkup: render, load, LocaleRuntime } = await setup()
  const locale = new LocaleRuntime({ emit() {} }, undefined, { languages: ['en'], preference: 'zh' })
  const oidc = await load('packages/dsh-oidc/src/client/index.ts', 'export { EnterpriseAccountCard }')
  const mail = await load('packages/dsh-mail/src/client/index.tsx', 'export { MailSettings }')
  const studio = await load('packages/dsh-knowledge-studio/src/client/index.tsx', 'export { ParameterDialog, ArtifactPanel, StudioLocale }')
  const namespaces = {}
  for (const pkg of ['dsh-oidc', 'dsh-mail', 'dsh-knowledge-studio']) {
    const data = await load(`packages/${pkg}/src/client/locale.ts`)
    namespaces[pkg] = data.NS ?? data.LOCALE_NS
    locale.register(namespaces[pkg], data.dictionaries)
  }
  const state = { state: 'signed_out' }
  const service = { accountSnapshot: () => state, subscribeAccounts: () => () => {} }
  const scopeSnapshot = { status: 'ready', writable: true, value: {} }
  const mailService = { scope: { getSnapshot: () => scopeSnapshot, subscribe: () => () => {} } }
  const profile = { id: 'example', displayName: 'Example', brand: {}, provider: { displayName: 'Example models', models: [] } }
  const draw = () => ({
    account: render(R.createElement(oidc.EnterpriseAccountCard, { service, configuration: { profiles: [profile] }, t: locale.bind(namespaces['dsh-oidc']) })),
    mail: render(R.createElement(mail.MailSettings, { service: mailService, t: locale.bind(namespaces['dsh-mail']) })),
    studio: render(R.createElement(studio.StudioLocale.Provider, { value: locale.bind(namespaces['dsh-knowledge-studio']) }, R.createElement(studio.ParameterDialog, { capability: { title: 'Example', parameters: [] }, close() {}, submit() {} }))),
  })
  const chinese = draw()
  assert.match(chinese.account, /使用企业账号登录/)
  assert.match(chinese.mail, /正在读取配置/)
  assert.match(chinese.studio, /开始生成/)
  assert.match(chinese.studio, /aria-label="关闭 Studio"/)
  locale.setLocale('en')
  const english = draw()
  assert.match(english.account, /Sign in with organization/)
  assert.match(english.mail, /Loading configuration/)
  assert.match(english.studio, /Generate/)
  assert.match(english.studio, /aria-label="Close Studio"/)
  profile.brand.loginButtonLabel = 'Institution sign-in'
  locale.setLocale('zh')
  assert.match(draw().account, /Institution sign-in/, 'publisher-provided wording is retained')
})

test('plugin approval reasons render through the official panel and follow locale changes', { skip: !runtime }, async () => {
  const { React: R, renderToStaticMarkup: render, load, LocaleRuntime } = await setup()
  const require = clientRequire()
  const locale = new LocaleRuntime({ emit() {} }, undefined, { languages: ['en'], preference: 'zh' })
  // A private-use language keeps the fallback probe independent of newly
  // translated upstream panels (rc.1 now provides French approval labels).
  locale.addLanguage({ id: 'qaa', label: 'Synthetic fallback', fallback: 'en' })
  let approval, Panel, onRequest, pending
  const factories = new Map()
  // Exercise the pinned upstream request consumer and panel. Only visual
  // primitives and the outer slot/transport plumbing are test fixtures.
  runInNewContext(await readFile(join(runtime, 'node_modules/@deepseek-ai/dsh-client-ui-approval/lib/client.js'), 'utf8'), {
    console,
    window: { __ModuleLoader__: { load: definition => {
      approval = definition.factory(name => name === '@deepseek-ai/dsh-client-ui-primitives/client' ? {
        Button: ({ children }) => R.createElement('button', null, children),
        StateDot: () => R.createElement('span'),
      } : require(name))
    } } },
  })
  const dispose = []
  approval.apply({
    locale, effect: fn => dispose.push(fn()), inject() {},
    sessions: { scopeOf: () => 'synthetic-session' },
    uiSession: { registerPendingInteraction: () => value => { pending = value; return () => { pending = undefined } } },
    slots: {
      inject: (_, fn) => fn(), register: (_, component) => { Panel = component },
      registerFactory: (options, component) => factories.set(options.name, component),
    },
    remote: { $on: (_, handler) => { onRequest = handler } },
  })
  const browser = await load('dsh-plugins/browser-upstream/lib/permission.js')
  const mail = await load('packages/dsh-mail/src/host/permission.js')
  const calendar = await load('dsh-plugins/calendar/lib/tool-permission.js')
  const agent = { session: { header: { cwd: '/synthetic' } } }
  const ctx = { sandboxPolicy: { resolve: () => ({ mode: 'read-only' }) }, permissionPresets: { current: () => 'read-only' } }
  const next = () => { throw new Error('these writes must still ask for approval') }
  const laterAllows = async () => ({ kind: 'allow' })
  const decisions = [
    await browser.browserPermission(ctx, { name: 'mcp__playwright-mcp__browser_evaluate', agent }, laterAllows),
    await mail.decideMailPermission(ctx, { name: 'mail_send', agent }, laterAllows),
    await mail.decideMailPermission(ctx, { name: 'mail_get_attachment', agent }, laterAllows),
    await calendar.decideCalendarPermission(ctx, { name: 'calendar_create_event', agent }, laterAllows),
    { kind: 'ask', reason: 'Legacy caller supplied this reason' },
  ]
  try {
    for (const decision of decisions) {
      assert.equal(decision.kind, 'ask')
      const wire = JSON.parse(JSON.stringify({ toolName: 'synthetic-tool', reason: decision.reason, displayReason: decision.displayReason }))
      const result = onRequest.call({}, wire, next)
      try {
        const original = pending.reason
        for (const language of ['zh', 'en', 'qaa', 'zh']) {
          locale.setLocale(language)
          const html = render(R.createElement(Panel, {
            matched: pending, renderSlot: () => null, useDocumentPortal: () => R.Fragment,
            renderFactorySlot: (name, props) => {
              assert.ok(factories.has(name), `official approval factory registered: ${name}`)
              return R.createElement(factories.get(name), { ...props, t: locale.bind('approval'), renderSlot: () => null, useDocumentPortal: () => R.Fragment })
            },
            resolveReason: value => locale.resolveText(value), t: locale.bind('approval'),
          }))
          const expected = decision.displayReason?.[language === 'zh' ? 'zh' : 'en'] ?? decision.reason
          assert.ok(html.includes(expected), `${language}: ${expected}`)
          assert.match(html, language === 'zh' ? /允许一次/ : /Allow once/)
          assert.equal(pending.reason, original, 'display language must not rewrite the audit reason')
        }
      } finally {
        await pending.answer('rejected')
        assert.equal(await result, 'rejected')
      }
    }
  } finally {
    for (const fn of dispose) fn?.()
  }
})
