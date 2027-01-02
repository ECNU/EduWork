import { readFile, writeFile, mkdir, copyFile, readdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { resolve, join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { adaptNativeDesktopSource } from './native-desktop-source.mjs'
import { adaptHostExit } from './host-quit-adaptation.mjs'
import { buildFrameNatives } from './frame-natives.mjs'
import { pinnedDshContract, pinnedDshDirectory } from '../../scripts/pinned-dsh-contract.mjs'
import { candidate as candidate030, verifyRuntime } from '../../scripts/dsh030/check.mjs'
import { candidate040, desktop040, verifyDesktopRuntime040 } from '../../scripts/dsh040/desktop-inputs.mjs'

const { values } = parseArgs({ options: { dsh030: { type: 'boolean' }, dsh040: { type: 'boolean' }, upstream: { type: 'string' }, host: { type: 'string' }, output: { type: 'string' }, runtime: { type: 'string' }, 'desktop-tools': { type: 'string' }, 'pinned-dsh-source': { type: 'boolean' } } })
if (!values['pinned-dsh-source']) throw new Error('The legacy Electron shell build is retired. Use --pinned-dsh-source with --runtime, or scripts/local-desktop-pipeline.mjs. See docs/BUILD.md.')
if (!values.upstream || !values.host || !values.output) throw new Error('Use --upstream <pinned source> --host <prepared host> --output <new directory> --pinned-dsh-source --runtime <pinned npm Runtime>')
const upstream = resolve(values.upstream), output = resolve(values.output), host = resolve(values.host)
const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
if (!values.runtime) throw new Error('The native shell requires --runtime <pinned npm Runtime>')
if (!values['desktop-tools']) throw new Error('The native shell requires --desktop-tools <prepared apps/desktop>')
const desktopTools = resolve(values['desktop-tools'])
const desktopToolsManifest = join(desktopTools, 'package.json')
const desktopRequire = createRequire(desktopToolsManifest)
if (values.dsh040 && values.dsh030) throw new Error('Select a single DSH desktop version')
const candidate = values.dsh040 ? candidate040 : candidate030
const parentAuth = values.dsh040 || values.dsh030 || pinnedDshContract.packageVersion === '0.3.0-rc.5'
const lock = values.dsh040 ? desktop040 : parentAuth ? JSON.parse(await readFile(join(candidate, 'LOCK.json'), 'utf8')) : pinnedDshContract
const transport = parentAuth ? 'host-transport-030.mjs' : 'host-transport-022.mjs'
if (values.dsh040) await verifyDesktopRuntime040(resolve(values.runtime))
else if (parentAuth) await verifyRuntime(resolve(values.runtime), { desktop: true })
const coreLock = lock
const digest = data => createHash('sha256').update(data).digest('hex')
const inputs = JSON.parse(await readFile(parentAuth ? join(candidate, 'upstream-electron.json') : join(repository, 'dsh-electron/upstream-inputs-pinned-source.json'), 'utf8'))
const hostReceipt = JSON.parse(await readFile(join(host, 'receipt.json'), 'utf8'))
if (hostReceipt.upstreamCommit !== coreLock.commit || hostReceipt.upstreamVersion !== coreLock.packageVersion) throw new Error('Host and selected core commits differ')
const hostModules = ['node-environment.mjs', 'web-document.mjs', 'redacted-log.mjs', 'host-health.mjs']
if (parentAuth) hostModules.push('parent-authentication.mjs')
for (const name of ['host-process.mjs', ...hostModules]) {
  if (digest(await readFile(join(host, name))) !== hostReceipt.outputs[name]) throw new Error('Prepared Host bytes differ from receipt')
}
const source = async path => {
  const bytes = await readFile(join(upstream, path))
  if (digest(bytes) !== inputs[path]) throw new Error('Pinned Electron source hash mismatch: ' + path)
  return bytes
}
const files = Object.keys(inputs).filter(path => path !== 'apps/desktop/package.json')
const manifest = JSON.parse(await source('apps/desktop/package.json'))
const desktopLockBytes = await readFile(join(parentAuth ? candidate : pinnedDshDirectory, 'desktop-probe/package-lock.json'))
const desktopLock = JSON.parse(desktopLockBytes)
if (parentAuth) {
  if (digest(await readFile(join(desktopTools, 'package-lock.json'))) !== digest(desktopLockBytes)) {
    throw new Error('Desktop tools lock differs from the candidate')
  }
  for (const name of Object.keys(desktopLock.packages[''].dependencies)) {
    const installed = desktopRequire(name + '/package.json').version
    if (installed !== desktopLock.packages['node_modules/' + name].version) throw new Error('Unexpected desktop tool: ' + name)
  }
}
const lockedUpdater = desktopLock.packages['node_modules/electron-updater']?.version
const { version: installedUpdater } = desktopRequire('electron-updater/package.json')
if (installedUpdater !== lockedUpdater || !desktopRequire('semver').satisfies(lockedUpdater, manifest.dependencies?.['electron-updater'])) {
  throw new Error(`Locked electron-updater ${lockedUpdater} does not match the installed dependency and upstream range ${manifest.dependencies?.['electron-updater']}`)
}
await mkdir(output, { recursive: false })
const rows = []
const migrationStyles = []
for (const file of files) {
  const before = await source(file)
  let text = before.toString('utf8')
  // The bootstrap profile has no workbench or renderer asset server yet.
  if (file.endsWith('.css')) {
    migrationStyles.push(text)
    rows.push({ path: file, originalSHA256: inputs[file], derivedSHA256: inputs[file], changed: false })
    continue
  }
  text = adaptNativeDesktopSource(file, text)
  if (file === 'apps/desktop/src/preload-app.ts') { text += '\n' + await readFile(join(repository, 'dsh-electron/src/dock-theme-preload.cjs'), 'utf8') + '\n' + await readFile(join(repository, 'dsh-electron/src/boot-motion-preload.cjs'), 'utf8'); text += '\n' + await readFile(join(repository, 'dsh-electron/src/boot-brand-preload.cjs'), 'utf8'); text += '\n' + await readFile(join(repository, 'dsh-electron/src/boot-hint-preload.cjs'), 'utf8'); text += '\n' + await readFile(join(repository, 'dsh-electron/src/sidebar-browser-preload.cjs'), 'utf8') }
  const target = join(output, file.slice('apps/desktop/'.length))
  await mkdir(dirname(target), { recursive: true }); await writeFile(target, text)
  rows.push({ path: file, originalSHA256: digest(before), derivedSHA256: digest(text), changed: !before.equals(Buffer.from(text)) })
}
const electronAdapters = ['runtime-access.mjs', 'workspace-access.mjs', 'update-channel-migration.mjs', 'alpha-update-migration.mjs', 'desktop-brand.mjs', 'desktop-locale.mjs', 'desktop-exit.mjs', 'task-notifications.mjs', 'taskbar-indicator.mjs', 'update-coordinator.mjs', 'update-presentation.mjs', 'update-observer.mjs', 'update-workbench.mjs', 'mac-sparkle-updates.mjs', 'portable-updates.mjs', 'portable-source-hint.mjs', 'software-update-control.mjs', 'linux-updates.mjs', 'software-update-scheduler.mjs', 'startup-failure.mjs', 'desktop-web-paths.mjs', 'startup-presentation.mjs', 'native-vault.mjs', 'product.mjs', 'window-visibility.mjs', 'desktop-menu.mjs', 'installer-cleanup.mjs', 'desktop-restart.mjs', 'settings-open-request.mjs', 'lifecycle.mjs', 'media-transport.mjs', 'configuration-files.mjs', 'configuration-policy.mjs', 'desktop-paths.mjs', 'initialize-user-config.mjs', 'legacy-migration.mjs', 'external-navigation.mjs', 'directory-picker.mjs', 'host-git-identity.mjs', 'desktop-pet.mjs', 'desktop-pet-core.mjs', 'startup-hint.mjs', 'startup-files.mjs', 'first-run.mjs', 'portable-import.mjs', 'session-header-remap.mjs']
const migrationAdapters = ['portable-installer-feed.mjs', 'portable-migration-upgrade.mjs', 'portable-migrated-redirect.mjs', 'first-run-migration-intent.mjs', 'first-run-migration.mjs', 'first-run-progress.mjs', 'portable-import-shortcuts.mjs', 'migration-notice.mjs', 'legacy-program-cleanup.mjs', 'bootstrap-profile.mjs', 'migration-files.mjs', 'upgrade-recovery.mjs']
electronAdapters.push('linux-appimage-entry.mjs', 'linux-appimage-updates.mjs')
electronAdapters.push('desktop-frames.mjs')
electronAdapters.push('upgrade-preflight.mjs')
if (values.dsh040) electronAdapters.push('upgrade-session.mjs')
electronAdapters.push(...migrationAdapters)
for (const name of electronAdapters) await copyFile(join(repository, 'dsh-electron/src', name), join(output, 'src', name))
for (const name of ['embedded-views.mjs', 'embedded-policy.mjs']) {
  electronAdapters.push(name)
  await copyFile(join(repository, 'dsh-electron/src', name), join(output, 'src', name))
}
await copyFile(join(repository, 'dsh-electron/src/installed-updates.mjs'), join(output, 'src/installed-updates.mjs'))
await copyFile(join(repository, 'dsh-host/product-profile.mjs'), join(output, 'src/product-profile.mjs'))
const sessionFramesSource = 'dsh-plugins/workbench-native/lib/import-zstd.js'
await copyFile(join(repository, sessionFramesSource), join(output, 'src/import-zstd.mjs'))
// Copied adapters sit flat in src/, so repo-relative imports must be rewritten before esbuild.
for (const [name, rewrites] of [
  ['session-header-remap.mjs', [['../../' + sessionFramesSource, './import-zstd.mjs']]],
  ['alpha-update-migration.mjs', [['../../dsh-host/configuration-file.mjs','./configuration-file.mjs'], ['../../dsh-host/dsh-compatibility.mjs','./dsh-compatibility.mjs']]],
  ['upgrade-recovery.mjs', [['../../dsh-host/product-profile.mjs','./product-profile.mjs']]],
  ['portable-import.mjs', [['../../dsh-host/vendor/jsonc-parser/parser.js','./vendor/jsonc-parser/parser.js']]],
]) {
  let text = await readFile(join(output, 'src', name), 'utf8')
  for (const [from, to] of rewrites) {
    if (!text.includes(from)) throw new Error(`Native shell rewrite target missing in ${name}: ${from}`)
    text = text.replace(from, to)
  }
  await writeFile(join(output, 'src', name), text)
}
for (const name of ['native-profile.mjs', 'settings-migration.mjs']) await copyFile(join(repository, 'dsh-host', name), join(output, 'src', name))
await copyFile(join(repository, 'dsh-host/product-presets.mjs'), join(output, 'src/product-presets.mjs'))
await copyFile(join(repository, 'dsh-host/native-resources.mjs'), join(output, 'src/native-resources.mjs'))
for (const name of ['user-config.mjs', 'configuration-file.mjs', 'configuration-documentation.mjs', 'configuration-reference.mjs', 'configuration-plugin-options.mjs', 'content-updates.mjs', 'content-update-protocol.mjs', 'publisher-bootstrap.mjs', 'dsh-compatibility.mjs', 'runtime-layout.mjs']) await copyFile(join(repository, 'dsh-host', name), join(output, 'src', name))
await copyFile(join(repository, 'dsh-plugins/media-openai/lib/config.js'), join(output, 'src/media-config.mjs'))
await copyFile(join(repository, 'packages/dsh-academic-calendar/lib/model.js'), join(output, 'src/academic-calendar-model.mjs'))
await copyFile(join(repository, 'dsh-host/enterprise-model-updates.mjs'), join(output, 'src/enterprise-model-updates.mjs'))
await copyFile(join(repository, 'dsh-host/desktop-updates.mjs'), join(output, 'src/desktop-updates.mjs'))
await copyFile(join(repository, 'dsh-host/release-policy.mjs'), join(output, 'src/release-policy.mjs'))
await copyFile(join(repository, 'dsh-host/workbench-support.mjs'), join(output, 'src/workbench-support.mjs'))
await copyFile(join(repository, 'dsh-host/diagnostics.mjs'), join(output, 'src/diagnostics.mjs'))
await copyFile(join(repository, 'dsh-host/desktop-log.mjs'), join(output, 'src/desktop-log.mjs'))
const vendor = 'vendor/jsonc-parser'
await mkdir(join(output, 'src', vendor), { recursive: true })
for (const name of ['parser.js', 'scanner.js', 'string-intern.js', 'package.json', 'LICENSE.md', 'README.md']) await copyFile(join(repository, 'dsh-host', vendor, name), join(output, 'src', vendor, name))
{
  // Since 0.2.2 the official Host exits after acknowledging cleanup. Keep its
  // graceful update admission; no product-side shutdown polling is necessary.
  await writeFile(join(output, 'src/eduwork-native-host-process.mjs'), adaptHostExit(await readFile(join(host, 'host-process.mjs'), 'utf8')))
  await copyFile(join(repository, 'dsh-electron/src', transport), join(output, 'src/host-transport.mjs'))
  for (const name of hostModules) await copyFile(join(host, name), join(output, 'src', name))
  await copyFile(join(repository, 'dsh-electron/src/native-web-host.mjs'), join(output, 'src/eduwork-host-process.mjs'))
  for (const name of ['desktop-main.mjs', 'automation-browser.mjs', 'sidebar-browser.mjs', 'sidebar-browser-data.mjs', 'sidebar-browser-menu.mjs', 'native-desktop.mjs', 'native-desktop-bridge.mjs']) await copyFile(join(repository, 'dsh-electron/src', name), join(output, 'src', name))
}
await copyFile(join(host, 'LICENSE-DeepSeek'), join(output, 'LICENSE-DeepSeek'))
await writeFile(join(output, 'package.json'), JSON.stringify({ ...manifest, name: '@eduwork/desktop-electron', scripts: {}, devDependencies: {} }, null, 2))
{
  const runtime = resolve(values.runtime)
  const runtimeReceipt = JSON.parse(await readFile(join(runtime, '.chatecnu-dsh-runtime.json'), 'utf8'))
  if (runtimeReceipt.dshCommit !== lock.commit || runtimeReceipt.dshVersion !== lock.packageVersion) throw new Error('Native shell compiler Runtime differs from the core lock')
  const runtimeRequire = createRequire(join(runtime, 'package.json'))
  const { build } = (parentAuth ? desktopRequire : runtimeRequire)('esbuild')
  const common = { bundle: true, platform: 'node', target: 'es2024', nodePaths: [join(desktopTools, 'node_modules'), join(runtime, 'node_modules')], external: ['electron'], logLevel: 'warning' }
  await build({ ...common, define: { 'import.meta.migrationStyles': JSON.stringify(migrationStyles.join('\n')),
    'import.meta.eduworkDshVersion': JSON.stringify(coreLock.packageVersion) },
    entryPoints: [join(output, 'src/desktop-main.mjs')], outfile: join(output, 'lib/main.js'), format: 'esm', banner: { js: "import { createRequire as __eduworkRequire } from 'node:module'; const require = __eduworkRequire(import.meta.url);" } })
  await build({ ...common, entryPoints: [join(output, 'src/preload-app.ts')], outfile: join(output, 'lib/preload-app.cjs'), format: 'cjs' })
}
// The pet preload requires only electron; the sandbox loads it as written.
await copyFile(join(repository, 'dsh-electron/src/preload-pet.cjs'), join(output, 'lib/preload-pet.cjs'))
await copyFile(join(repository, 'dsh-electron/src/preload-embedded.cjs'), join(output, 'lib/preload-embedded.cjs'))
await copyFile(join(repository, 'dsh-electron/src/taskbar-badges.png'), join(output, 'lib/taskbar-badges.png'))
const adapters = {}
adapters['dsh-electron/src/' + transport] = digest(await readFile(join(repository, 'dsh-electron/src', transport)))
adapters['dsh-electron/src/preload-embedded.cjs'] = digest(await readFile(join(repository, 'dsh-electron/src/preload-embedded.cjs')))
adapters['dsh-electron/src/taskbar-badges.png'] = digest(await readFile(join(repository, 'dsh-electron/src/taskbar-badges.png')))
for (const name of ['dock-theme-preload.cjs', 'boot-motion-preload.cjs', 'preload-pet.cjs']) adapters['dsh-electron/src/' + name] = digest(await readFile(join(repository, 'dsh-electron/src', name)))
for (const name of ['boot-brand-preload.cjs', 'boot-hint-preload.cjs', 'sidebar-browser-preload.cjs']) adapters['dsh-electron/src/' + name] = digest(await readFile(join(repository, 'dsh-electron/src', name)))
for (const name of ['native-profile.mjs', 'settings-migration.mjs']) adapters['dsh-host/' + name] = digest(await readFile(join(repository, 'dsh-host', name)))
{
  for (const name of ['native-web-host.mjs', 'desktop-main.mjs', 'automation-browser.mjs', 'sidebar-browser.mjs', 'sidebar-browser-data.mjs', 'sidebar-browser-menu.mjs', 'native-desktop.mjs', 'native-desktop-bridge.mjs']) adapters['dsh-electron/src/' + name] = digest(await readFile(join(repository, 'dsh-electron/src', name)))
  adapters['dsh-electron/scripts/native-desktop-source.mjs'] = digest(await readFile(join(repository, 'dsh-electron/scripts/native-desktop-source.mjs')))
}
adapters['dsh-host/publisher-bootstrap.mjs'] = digest(await readFile(join(repository, 'dsh-host/publisher-bootstrap.mjs')))
for (const name of ['configuration-documentation.mjs', 'configuration-reference.mjs', 'configuration-plugin-options.mjs', 'dsh-compatibility.mjs', 'runtime-layout.mjs']) adapters['dsh-host/' + name] = digest(await readFile(join(repository, 'dsh-host', name)))
adapters[sessionFramesSource] = digest(await readFile(join(repository, sessionFramesSource)))
adapters['dsh-host/configuration-file.mjs'] = digest(await readFile(join(repository, 'dsh-host/configuration-file.mjs')))
for (const name of electronAdapters) adapters['dsh-electron/src/' + name] = digest(await readFile(join(repository, 'dsh-electron/src', name)))
adapters['dsh-electron/src/installed-updates.mjs'] = digest(await readFile(join(repository, 'dsh-electron/src/installed-updates.mjs')))
for (const file of ['dsh-electron/native/sparkle-addon.mm', 'dsh-electron/scripts/build-shell.mjs', 'dsh-electron/src/portable-updates.mjs', 'dsh-electron/src/product.mjs', 'dsh-electron/src/native-vault.mjs', 'dsh-electron/src/configuration-files.mjs', 'dsh-electron/src/lifecycle.mjs', 'dsh-electron/src/media-transport.mjs', 'dsh-electron/src/legacy-migration.mjs', 'dsh-electron/src/external-navigation.mjs', 'dsh-host/release-policy.mjs', 'dsh-host/desktop-updates.mjs', 'dsh-host/workbench-support.mjs', 'dsh-host/diagnostics.mjs', 'dsh-host/desktop-log.mjs', 'dsh-host/product-profile.mjs', 'dsh-host/product-presets.mjs', 'dsh-host/native-resources.mjs', ...migrationAdapters.map(name => `dsh-electron/src/${name}`)]) adapters[file] = digest(await readFile(join(repository, file)))
const notices = [], visited = new Set()
async function collectNotice(name, from) {
  let manifestPath
  const req = createRequire(from)
  try { manifestPath = req.resolve(name + '/package.json') }
  catch {
    let folder = dirname(req.resolve(name))
    for (;;) {
      const candidate = join(folder, 'package.json')
      const data = await readFile(candidate, 'utf8').then(JSON.parse).catch(() => null)
      if (data?.name === name) { manifestPath = candidate; break }
      if (dirname(folder) === folder) throw new Error('Cannot locate bundled dependency manifest: ' + name)
      folder = dirname(folder)
    }
  }
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  const key = manifest.name + '@' + manifest.version
  if (visited.has(key)) return
  visited.add(key)
  const folder = dirname(manifestPath), outputFolder = key.replaceAll('/', '__')
  const licenseFiles = (await readdir(folder)).filter(name => /^(license|licence|notice|copyright)(\.|$)/iu.test(name))
  const copies = []
  for (const name of licenseFiles) {
    const bytes = await readFile(join(folder, name)).catch(() => null)
    if (!bytes) continue
    const destination = join(output, 'third-party', outputFolder, name)
    await mkdir(dirname(destination), { recursive: true }); await writeFile(destination, bytes)
    copies.push({ file: outputFolder + '/' + name, sha256: digest(bytes) })
  }
  notices.push({ name: manifest.name, version: manifest.version, license: manifest.license, files: copies })
  for (const dependency of Object.keys(manifest.dependencies ?? {})) await collectNotice(dependency, manifestPath)
}
for (const name of ['@deepseek-ai/dsh-client-shortcuts', '@deepseek-ai/dsh-atomic-write', 'ws']) await collectNotice(name, join(resolve(values.runtime), 'package.json'))
for (const name of ['electron-updater', 'semver']) await collectNotice(name, desktopToolsManifest)
if (parentAuth) {
  await collectNotice('@deepseek-ai/dsh-util-file-drag', desktopToolsManifest)
  for (const name of ['@deepseek-ai/dsh-util-values', 'zod']) await collectNotice(name, join(resolve(values.runtime), 'package.json'))
}
await mkdir(join(output, 'third-party/jsonc-parser@3.3.1'), { recursive: true })
await copyFile(join(repository, 'dsh-host', vendor, 'LICENSE.md'), join(output, 'third-party/jsonc-parser@3.3.1/LICENSE.md'))
notices.push({ name: 'jsonc-parser', version: '3.3.1', license: 'MIT', source: 'dsh-host/vendor/jsonc-parser' })
for (const file of ['dsh-electron/src/update-coordinator.mjs', 'dsh-host/content-updates.mjs', 'dsh-host/content-update-protocol.mjs', 'dsh-electron/src/configuration-policy.mjs', 'dsh-host/user-config.mjs', 'dsh-plugins/media-openai/lib/config.js', 'dsh-host/enterprise-model-updates.mjs', ...['parser.js', 'scanner.js', 'string-intern.js'].map(name => 'dsh-host/' + vendor + '/' + name)]) adapters[file] = digest(await readFile(join(repository, file)))
await writeFile(join(output, 'third-party/notices.json'), JSON.stringify(notices, null, 2) + '\n')
adapters['packages/dsh-academic-calendar/lib/model.js'] = digest(await readFile(join(repository, 'packages/dsh-academic-calendar/lib/model.js')))
const frameNatives = parentAuth ? await buildFrameNatives({ upstream, desktopTools, runtime: resolve(values.runtime), output }) : undefined
if (frameNatives && frameNatives.commit !== coreLock.commit) throw new Error('Native frame inputs differ from the selected core')
adapters['dsh-electron/scripts/frame-natives.mjs'] = digest(await readFile(join(repository, 'dsh-electron/scripts/frame-natives.mjs')))
await writeFile(join(output, 'source-receipt.json'), JSON.stringify({ schemaVersion: 1, dshCommit: coreLock.commit,
  ...(frameNatives ? { frameNatives } : {}),
  dshVersion: coreLock.packageVersion, shellCommit: lock.commit, kind: 'official-desktop-with-product-adapters',
  ...(parentAuth ? { ...(values.dsh030 || values.dsh040 ? { developmentOnly: true } : {}), desktopToolsLockSHA256: digest(desktopLockBytes) } : {}),
  files: rows, adapters, host: hostReceipt }, null, 2) + '\n')
console.log('Built official Electron shell with recorded product adapters: ' + output)
