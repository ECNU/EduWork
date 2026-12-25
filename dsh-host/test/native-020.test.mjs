import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripTypeScriptTypes } from 'node:module'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'
import { EventEmitter } from 'node:events'
import { execFileSync } from 'node:child_process'
import { adaptNativeDesktopSource } from '../../dsh-electron/scripts/native-desktop-source.mjs'
import { adaptNativeHostEntry, adaptNativeQuitInspection, adaptNativeHostProcess } from '../prepare-native.mjs'
import { distributionPolicy, disabledDistributionEntries } from '../distribution-policy.mjs'
import { writeNativeProfile, rewriteLiteraturePatchNames } from '../native-profile.mjs'

const upstream = process.env.EDUWORK_TEST_UPSTREAM
const source = file => readFile(join(upstream, file), 'utf8')
const code = ts => stripTypeScriptTypes(ts, { mode: 'transform' })

// Cordis in DSH 0.3 includes ownership metadata alongside the cloned entries.
async function loadEntryPatchFunction(require) {
  const { applyEntryPatches } = await import(pathToFileURL(require.resolve('@deepseek-ai/cordis-plugin-include')).href)
  return (...args) => {
    const result = applyEntryPatches(...args)
    return Array.isArray(result) ? result : result.data
  }
}

test('literature migrates guarded profile/home patches using official YAML and entry patch semantics', { skip: !process.env.EDUWORK_TEST_RUNTIME }, async t => {
  const require = createRequire(join(process.env.EDUWORK_TEST_RUNTIME, 'package.json'))
  const yaml = await import(pathToFileURL(require.resolve('yaml')).href)
  const applyEntryPatches = await loadEntryPatchFunction(require)
  const home = await mkdtemp(join(tmpdir(), 'literature-guarded-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const profile = join(home, 'profiles/desktop-017')
  await mkdir(profile, { recursive: true })
  const before = '# preserve this comment\n- id: tool-literature\n  name: "@shlv/dsh-literature-tool"\n  disabled: true\n  config:\n    subagentProvider: custom\n    name: "@shlv/dsh-literature-core"\n- id: another\n  config: !!js "ctx.custom"\n'
  for (const folder of [home, profile]) await writeFile(join(folder, 'cordis.patch.yml'), before)
  const options = { profile, home, bundles: ['@eduwork/dsh-literature'], patches: [], yaml, parse: yaml.parse }
  await writeNativeProfile(options)
  for (const folder of [home, profile]) {
    const after = await readFile(join(folder, 'cordis.patch.yml'), 'utf8')
    assert.match(after, /# preserve this comment/)
    assert.match(after, /!!js/)
    const rows = yaml.parse(after, { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: value => value }] })
    assert.equal(rows[0].name, '@eduwork/dsh-literature/tool')
    assert.equal(rows[0].config.name, '@shlv/dsh-literature-core', 'business configuration is not a module selector')
    assert.equal(rows[1].config, 'ctx.custom')
    const effective = applyEntryPatches([{ id: 'tool-literature', name: '@eduwork/dsh-literature/tool' }], [rows[0]], assert.fail)
    assert.equal(effective[0].disabled, true)
    assert.equal(effective[0].config.subagentProvider, 'custom')
    const backups = (await readdir(folder)).filter(name => name.startsWith('cordis.patch.yml.before-literature-fork-'))
    assert.equal(backups.length, 1)
    assert.equal(await readFile(join(folder, backups[0]), 'utf8'), before)
    assert.equal(rewriteLiteraturePatchNames(after, yaml), after)
  }
  const nested = '- insert:\n    - id: custom\n      group: true\n      config:\n        - id: source\n          name: "@shlv/dsh-literature-arxiv"\n        - id: mine\n          name: "@other/literature"\n'
  const groups = yaml.parse(rewriteLiteraturePatchNames(nested, yaml))
  assert.equal(groups[0].insert[0].config[0].name, '@eduwork/dsh-literature/arxiv')
  assert.equal(groups[0].insert[0].config[1].name, '@other/literature')
  await writeNativeProfile(options)
})
test('official patch implementation keeps distribution policy above user enable/reload', { skip: !upstream || !process.env.EDUWORK_TEST_RUNTIME }, async () => {
  const require = createRequire(join(process.env.EDUWORK_TEST_RUNTIME, 'package.json'))
  const apply = await loadEntryPatchFunction(require)
  const rows = disabledDistributionEntries.map(id => ({ id, disabled: false }))
  for (let reload = 0; reload < 3; reload++) {
    const user = apply(rows, rows.map(row => ({ ...row, disabled: false })), assert.fail)
    const effective = apply(user, distributionPolicy(), assert.fail)
    assert.ok(effective.every(row => row.disabled))
    assert.ok(rows.every(row => !row.disabled), 'patching must not mutate source')
  }
  const entry = adaptNativeHostEntry(await source('apps/desktop-host/src/index.ts'))
  assert.match(entry, /patchFiles: \[join\(import.meta.dirname, 'distribution-policy.patch.json'\)\]/)
})
test('adapted official window still publishes fullscreen on Windows and macOS', { skip: !upstream }, async () => {
  const text = code(adaptNativeDesktopSource('apps/desktop/src/main.ts', await source('apps/desktop/src/main.ts')))
    .replace(/^import .*$/gm, '').replace('export function', 'function')
  for (const platform of ['win32', 'darwin']) {
    const messages = []
    class Window extends EventEmitter {
      webContents = Object.assign(new EventEmitter(), { send: (...args) => messages.push(args) })
      isDestroyed = () => false
      isFullScreen = () => true
    }
    const create = runInNewContext(text + '\ncreateWindow', { BrowserWindow: Window,
      app: { getLocale: () => 'zh-CN' }, resolveDesktopLocale: () => ({}), nativeTheme: Object.assign(new EventEmitter(), { shouldUseDarkColors: false }),
      process: { platform }, WINDOWS_TITLEBAR_HEIGHT: 40, DESKTOP_IPC: { windowFullscreen: 'fullscreen' },
    })
    const window = create('preload', true, true)
    window.emit('enter-full-screen'); window.emit('leave-full-screen'); window.webContents.emit('did-finish-load')
    assert.deepEqual(messages, [['fullscreen', true], ['fullscreen', true], ['fullscreen', true]])
  }
})
test('adapted Windows context menus follow the application locale after startup and language changes', { skip: !upstream }, async () => {
  const text = code(adaptNativeDesktopSource('apps/desktop/src/main.ts', await source('apps/desktop/src/main.ts')))
    .replace(/^import .*$/gm, '').replace('export function', 'function')
  let language = 'zh', menu
  class Window extends EventEmitter { webContents = new EventEmitter() }
  const create = runInNewContext(text + '\ncreateWindow', { BrowserWindow: Window,
    app: { getLocale: () => 'en' }, resolveDesktopLocale: () => ({ messages: { copy: 'System copy' } }),
    Menu: { buildFromTemplate: items => { menu = items; return { popup() {} } } },
    nativeTheme: Object.assign(new EventEmitter(), { shouldUseDarkColors: false }), process: { platform: 'win32' }, WINDOWS_TITLEBAR_HEIGHT: 40,
  })
  const window = create('preload', false, true, () => ({ messages: { copy: language === 'zh' ? '复制' : 'Copy' } }))
  const open = () => window.webContents.emit('context-menu', {}, { isEditable: false, selectionText: 'selected', editFlags: { canCopy: true } })
  open(); assert.equal(menu[0].label, '复制')
  language = 'en'; open(); assert.equal(menu[0].label, 'Copy')
})
test('quit inspector sees official persisted schedules without a loaded Agent', { skip: !upstream || !process.env.EDUWORK_TEST_RUNTIME }, async () => {
  const text = code(adaptNativeQuitInspection(await source('apps/desktop-host/src/quit-inspection.ts')))
    .replace(/^import .*$/gm, '').replace('export function', 'function')
  const install = runInNewContext(text + '\ninstallDesktopQuitInspection', { hasDesktopActiveTasks: () => false })
  let dispose
  const require = createRequire(join(process.env.EDUWORK_TEST_RUNTIME, 'package.json'))
  const { ScheduleService } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-schedule')).href)
  const tasks = new Map([['cold', { sessionId: 'cold-session', target: { kind: 'session', sessionId: 'cold-session' }, involvedSessionIds: ['cold-session'], status: 'active', record: { id: 'cold', scheduledAt: '2026-01-01' } }]])
  // Exercise the installed official catalog, including its newer entries/entry
  // helpers, against a synthetic persisted domain with no live Agent.
  const store = Object.assign(Object.create(ScheduleService.prototype), { getDomain: async () => ({ table: () => tasks }) })
  const services = { agents: { list: () => [] }, jobs: {}, schedule: { catalog: () => ScheduleService.prototype.catalog.call(store) } }
  const inspect = install({ get: name => services[name], effect: setup => { dispose = setup() } })
  assert.equal((await inspect()).scheduledTasks, true)
  tasks.get('cold').status = 'inactive'
  assert.equal((await inspect()).scheduledTasks, false)
  delete services.schedule
  assert.equal((await inspect()).scheduledTasks, false)
  dispose(); await assert.rejects(inspect(), /stopping/)
})


test('Host env strips Electron Node mode for standalone Node and enables it for built-in Electron Node', {skip: !upstream}, async () => {
  const adapted = adaptNativeHostProcess(await source('apps/desktop/src/host-process.ts'), true)
  const expression = adapted.match(/env: (this\.product\.electronNode \? desktopNodeEnvironment\(this\.node, undefined, environment\) : \(\(\) => \{ const env = \{ \.\.\.environment \}; delete env\.ELECTRON_RUN_AS_NODE; return env \}\)\(\)),/)?.[1]
  assert.ok(expression)
  const nodeEnvCode = code(await source('apps/desktop/src/node-environment.ts')).replace(/^import .*$/gm, '').replace('export function', 'function')
  const desktopNodeEnvironment = runInNewContext(nodeEnvCode + '\ndesktopNodeEnvironment', { delimiter: ';' })
  const original = {ELECTRON_RUN_AS_NODE: '1', PATH: '/synthetic/bin', LANG: 'zh_CN.UTF-8'}
  const standalone = runInNewContext(expression.replaceAll('this.', 'self.').replaceAll('environment', 'parent'), {
    self: { node: '/synthetic/node', product: { electronNode: false } },
    desktopNodeEnvironment,
    parent: original,
  })
  assert.equal(standalone.ELECTRON_RUN_AS_NODE, undefined)
  assert.equal(standalone.PATH, original.PATH)
  assert.equal(standalone.LANG, original.LANG)
  assert.equal(original.ELECTRON_RUN_AS_NODE, '1')
  const child = execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.env.ELECTRON_RUN_AS_NODE))'], { env: standalone, encoding: 'utf8' })
  assert.equal(child, 'undefined')

  const builtin = runInNewContext(expression.replaceAll('this.', 'self.').replaceAll('environment', 'parent'), {
    self: { node: '/synthetic/EduWork-Electron.exe', product: { electronNode: true } },
    desktopNodeEnvironment,
    parent: { PATH: '/synthetic/bin', LANG: 'zh_CN.UTF-8' },
  })
  assert.equal(builtin.ELECTRON_RUN_AS_NODE, '1')
  assert.equal(builtin.PATH, '/synthetic/bin')
  assert.equal(builtin.DSH_DESKTOP_NODE_EXECUTABLE, undefined)
})

test('Electron Node-mode Host strips ELECTRON_RUN_AS_NODE from terminals, external spawns, and Windows ACL runners', {skip: !upstream}, async () => {
  const entry = adaptNativeHostEntry(await source('apps/desktop-host/src/index.ts'), true)
  const block = entry.match(/if \(process\.versions\.electron\) \{\n([\s\S]*?)\n  \}\n  await importLegacySettings/)?.[1]
  assert.ok(block, 'expected Electron subprocess isolation block in adapted Host entry')
  const seen = { terminal: [], spawn: [] }
  const subprocess = {
    spawnTerminal(spec) { seen.terminal.push(spec); return 'terminal-ok' },
    spawn(spec) { seen.spawn.push(spec); return 'spawn-ok' },
  }
  const install = runInNewContext(`(function(ctx, process, isAbsolute, resolvePath) {\n${block}\n})`)
  install(
    { get: name => (name === 'subprocess' ? subprocess : undefined) },
    { versions: { electron: '44.11.5' }, execPath: process.execPath, platform: process.platform },
    value => /^[A-Za-z]:[\\/]|^\//.test(value),
    value => value,
  )

  const aclRunner = 'C:\\app\\node_modules\\@deepseek-ai\\dsh-sandbox-windows-acl\\lib\\runner.js'
  subprocess.spawnTerminal({ argv: ['powershell.exe'], env: { FOO: '1' } })
  subprocess.spawnTerminal({ argv: ['powershell.exe'], env: { ELECTRON_RUN_AS_NODE: '1' } })
  subprocess.spawn({ argv: ['code.exe', '.'], env: { FOO: '1' } })
  subprocess.spawn({ argv: [process.execPath, 'codex.js', 'login', 'status'], env: { FOO: '1' } })
  subprocess.spawn({ argv: ['other.exe'], env: { electron_run_as_node: '1' } })
  subprocess.spawn({ argv: [process.execPath, aclRunner, '--workspace', 'C:\\ws', '--', 'powershell.exe', '-NoProfile'], env: { FOO: '1' } })
  subprocess.spawn({ argv: [process.execPath, aclRunner, '--workspace', 'C:\\ws', '--', process.execPath, 'worker.js'], env: { FOO: '1' } })

  assert.equal('ELECTRON_RUN_AS_NODE' in seen.terminal[0].env, true)
  assert.equal(seen.terminal[0].env.ELECTRON_RUN_AS_NODE, undefined)
  assert.equal(seen.terminal[1].env.ELECTRON_RUN_AS_NODE, '1')
  assert.equal('ELECTRON_RUN_AS_NODE' in seen.spawn[0].env, true)
  assert.equal(seen.spawn[0].env.ELECTRON_RUN_AS_NODE, undefined)
  assert.equal('ELECTRON_RUN_AS_NODE' in seen.spawn[1].env, false)
  assert.equal(seen.spawn[2].env.electron_run_as_node, '1')
  const flag = '--import=data:text/javascript,delete%20process.env.ELECTRON_RUN_AS_NODE'
  assert.equal(seen.spawn[3].argv[1], flag)
  assert.equal(seen.spawn[3].argv[2], aclRunner)
  assert.equal(seen.spawn[4].argv[1], aclRunner)

  // Verify the --import preload actually strips ELECTRON_RUN_AS_NODE before child spawns.
  const child = execFileSync(process.execPath, [
    flag,
    '-e',
    'import("node:child_process").then(({ execFileSync }) => process.stdout.write(execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.env.ELECTRON_RUN_AS_NODE))"], { encoding: "utf8" })))',
  ], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8' })
  assert.equal(child, 'undefined')
})
