import { isDsh030Development, isDsh030NpmDesktop, isDsh030Runtime } from '../../dsh-host/dsh-compatibility.mjs'
import { productRuntimeLayout, RUNTIME_LAYOUT_ASAR_DSH, RUNTIME_LAYOUT_LOOSE } from '../../dsh-host/runtime-layout.mjs'
import { assertPreparedNode } from '../../scripts/lib/node-runtime-contract.mjs'
import { packWindowsProductAsar } from '../../scripts/lib/windows-asar-runtime.mjs'
// Assembles the independent Windows Electron candidate from the frozen desktop
// product, the shell build and the verified Electron runtime. Node.js port of
// assemble-windows.ps1.
import { rename, readdir, lstat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  capture, copyFileTo, copyTree, ensureDir, fullPath, isFile, isMainModule,
  pathExists, readJSON, run, runNode, sha256File, writeJSON, writeText,
} from '../../scripts/lib/build-util.mjs'
import { setDesktopIcon, setDesktopVersionInfo } from '../../scripts/set-desktop-icon.mjs'
import { setUpdaterManifest } from './set-updater-manifest.mjs'
import { installDesktopConfig } from '../../scripts/install-desktop-config.mjs'
import { desktopVersion } from '../../scripts/desktop-build-plan.mjs'
import { verifyPublicShell, verifyDesktopPlugins, finalizeDesktopPlugins as finalizeWindowsPlugins } from '../../scripts/dsh030/desktop-payload.mjs'
export { finalizeWindowsPlugins }
import { pruneRuntimeFiles } from '../../scripts/lib/runtime-file-policy.mjs'
import { pruneElectronLocales } from './electron-locales.mjs'
import { installFrameNatives } from './frame-natives.mjs'
import { loadUserConfig } from '../../dsh-host/user-config.mjs'

const scriptRoot = dirname(fileURLToPath(import.meta.url))

// robocopy /XF *.map *.pdb *.pyc default_app.asar /XD __pycache__ /XJ
const payloadFilters = {
  skipLinks: true,
  excludeFile: name => /\.(?:map|pdb|pyc)$/i.test(name) || name.toLowerCase() === 'default_app.asar',
  excludeDir: name => name === '__pycache__',
}

// Electron and the installer both read this manifest. Installed builds must
// declare the product version there, or the uninstall entry and app.getVersion()
// would report the DSH component version instead of EduWork's.
export async function installedManifestRows(root) {
  const rows = []
  const walk = async (directory, prefix) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name
      if (!prefix && (entry.name === 'config' || entry.name === 'data' || entry.name === 'RELEASE-MANIFEST.json')) continue
      const path = join(directory, entry.name)
      if (entry.isDirectory()) await walk(path, relative)
      else if (entry.isFile()) rows.push({ path: relative, bytes: (await lstat(path)).size, sha256: await sha256File(path) })
      else throw new Error(`Unsupported installed candidate entry: ${relative}`)
    }
  }
  await walk(root, '')
  return rows.sort((a, b) => a.path.localeCompare(b.path, 'en'))
}

export async function writeInstalledManifest({ output, version, distribution }) {
  const files = await installedManifestRows(output)
  await writeJSON(join(output, 'RELEASE-MANIFEST.json'), {
    schemaVersion: 1, kind: 'eduwork-portable-release', version, launcherVersion: version,
    flavor: 'offline', distribution, shell: 'electron', platform: 'windows-x64',
    launch: {
      protocol: 'eduwork-desktop/v1', shell: 'electron', executable: 'EduWork-Electron.exe',
      migration: 'wails-host-v1', distribution,
    },
    files,
  })
}

// Also used when deriving an installer from a copy of a signed portable
// payload. Seal only the installed copy, then inventory its final bytes.
export async function finalizeWindowsInstalledLayout({ output, upstream, version, distribution }) {
  const product = join(output, 'resources/product')
  const desktop = await readJSON(join(output, 'resources/app/eduwork.desktop.json'))
  const identity = await readJSON(join(product, 'assembly.json'))
  const releasePath = join(output, 'release.json')
  const release = await readJSON(releasePath)
  if (desktop.dataLayout !== 'installed' || desktop.productVersion !== version || desktop.distribution !== distribution ||
      release.version !== version || release.distribution !== distribution ||
      identity.version !== version || identity.distribution !== distribution ||
      identity.dshVersion !== release.dshVersion || identity.dshCommit !== release.dshCommit) {
    throw new Error('Windows installed candidate identity or layout mismatch')
  }
  if (productRuntimeLayout(identity) !== RUNTIME_LAYOUT_LOOSE || productRuntimeLayout(release) !== RUNTIME_LAYOUT_LOOSE) {
    throw new Error('Windows installed candidate requires an unpacked input')
  }
  if (identity.dshVersion.startsWith('0.3.')) {
    if (!isDsh030NpmDesktop(identity)) throw new Error('Expected a prepared desktop with locked npm plugins')
    const asar = await packWindowsProductAsar({ upstream, product, requireOfficeKit: true })
    await writeJSON(releasePath, { ...release, runtimeLayout: RUNTIME_LAYOUT_ASAR_DSH, asar })
  }
  await writeInstalledManifest({ output, version, distribution })
}

export function desktopAppPackage({ identity, version, dataLayout = 'portable' }) {
  const installed = dataLayout === 'installed'
  return {
    name: 'eduwork-desktop-electron',
    version: installed ? version : identity.dshVersion,
    ...(installed ? { dshVersion: identity.dshVersion } : {}),
    private: true,
    type: 'module',
    main: 'lib/main.js',
    description: 'EduWork official DSH Electron integration',
    license: 'MulanPSL-2.0 AND MIT',
  }
}

export function installedUpdateFeed(updates) {
  if (updates?.provider === 'generic') {
    const url = new URL(updates.url)
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Installed generic update URL must be HTTPS')
    return { provider: 'generic', url: url.href.replace(/\/$/, ''), useMultipleRangeRequest: false }
  }
  if (updates?.provider !== 'github') return null
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(updates.repository ?? '')) {
    throw new Error('Installed GitHub update repository must be owner/repo')
  }
  const [owner, repo] = updates.repository.split('/')
  return { provider: 'github', owner, repo }
}

export function installerPackageName(distribution) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(distribution ?? '')) throw new Error('Installed distribution identifier is invalid')
  return `eduwork-installer-${distribution}`
}

export function installedUpdateCacheDirName(distribution) {
  return `${installerPackageName(distribution)}-updater`
}

export function installedUpdateYAML(feed, distribution) {
  const cacheDirName = installedUpdateCacheDirName(distribution)
  // Static origins may serve single byte ranges but reject multipart ranges.
  if (feed.provider === 'generic') return `provider: generic\nurl: ${JSON.stringify(feed.url)}\nuseMultipleRangeRequest: false\nupdaterCacheDirName: ${JSON.stringify(cacheDirName)}\n`
  return `provider: github\nowner: ${JSON.stringify(feed.owner)}\nrepo: ${JSON.stringify(feed.repo)}\nupdaterCacheDirName: ${JSON.stringify(cacheDirName)}\n`
}

// Source builds that enable automatic updates are packaged as ordinary updatable builds.
export const effectiveSourceAlpha = identity => Boolean(identity.sourceAlpha) && identity.automaticUpdates !== true

export function portableMigrationConfiguration({ dataLayout, identity = {}, portableMigration = identity.distribution === 'eduwork' }) {
  return dataLayout === 'portable' && portableMigration === true && !effectiveSourceAlpha(identity) ? { portableMigration: true } : {}
}

export async function verifyWindowsNode({ dsh030, identity, nodeVersion, receipt, dataLayout, portableMigration, updateManifestURL, installedUpdateURL }) {
  if (!dsh030) {
    if (identity.developmentOnly || identity.pluginMode === 'development') throw Error('Development product requires --dsh030')
    assertPreparedNode(nodeVersion, receipt.host.nodeVersion)
    if (identity.dshVersion?.startsWith('0.3.') || receipt.dshVersion?.startsWith('0.3.')) await verifyPublicShell(identity, receipt)
    return
  }
  if (!isDsh030Development(identity) || dataLayout !== 'portable' || portableMigration || updateManifestURL || installedUpdateURL) {
    throw Error('Expected an isolated, non-updating DSH 0.3 portable development product')
  }
  const lock = await readJSON(join(scriptRoot, '../../third_party/dsh/candidate-v0.3.0-rc.5/LOCK.json'))
  if (lock.commit !== identity.dshCommit || lock.packageVersion !== identity.dshVersion ||
      receipt.host.upstreamCommit !== lock.commit || receipt.host.upstreamVersion !== lock.packageVersion ||
      nodeVersion !== 'v' + lock.node.version || nodeVersion !== receipt.host.nodeVersion) {
    throw Error('DSH 0.3 development Host and packaged Node.js must match the candidate lock')
  }
}

export async function assembleWindows({
  dsh030 = false,
  upstream,
  product,
  shellBuild,
  electronRuntime,
  output,
  version,
  node = process.execPath,
  updateManifestURL = '',
  installedUpdateURL = '',
  installedFeedLayout,
  updateDefaultPolicy = '',
  dataLayout = 'portable',
  portableMigration,
} = {}) {
  if (!updateDefaultPolicy) updateDefaultPolicy = desktopVersion(version).channel
  if (!['stable', 'development'].includes(updateDefaultPolicy)) throw new Error('Update policy must be stable or development')
  if (!['portable', 'installed'].includes(dataLayout)) throw new Error('Data layout must be portable or installed')
  if (installedUpdateURL) {
    let url
    try { url = new URL(installedUpdateURL) } catch { throw new Error('Installed update URL must be HTTPS') }
    if (dataLayout !== 'installed' || url.protocol !== 'https:' || url.username || url.password) throw new Error('Installed update URL must be HTTPS and use the installed layout')
    installedUpdateURL = url.href.replace(/\/$/, '')
  }
  if (!await isFile(join(electronRuntime, 'electron.exe'))) {
    throw new Error('ElectronRuntime must point to the extracted runtime containing electron.exe, not its cache parent')
  }
  output = fullPath(output)
  if (await pathExists(output)) throw new Error('Electron output must be a new directory')
  if (/(^|[\\/])current([\\/]|$)/i.test(output)) throw new Error('Electron cannot replace current')
  if (!/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(version ?? '')) throw new Error('An explicit product version is required')
  const identity = await readJSON(join(product, 'assembly.json'))
  await runNode(join(scriptRoot, '../../scripts/verify-product-release-identity.mjs'), [product, version])
    .catch(() => { throw new Error('Product release identity verification failed') })
  const receipt = await readJSON(join(shellBuild, 'source-receipt.json'))
  if (identity.dshCommit !== receipt.dshCommit) throw new Error('Electron and product DSH versions differ')
  const nodeVersion = (await capture(node, ['--version'])).trim()
  await verifyWindowsNode({ dsh030, identity, nodeVersion, receipt, dataLayout, portableMigration, updateManifestURL, installedUpdateURL })
  if (installedFeedLayout !== undefined && (installedFeedLayout !== 'v2' || !installedUpdateURL
      || !isDsh030Runtime(identity) || effectiveSourceAlpha(identity))) {
    throw new Error('Windows v2 feeds require an updatable DSH 0.3 installer with a static HTTPS root')
  }
  const expectedPlugins = dsh030 || identity.dshVersion?.startsWith('0.3.')
    ? await verifyDesktopPlugins(product, identity, 'win32-x64') : undefined
  const electronNodeVersion = (await capture(join(electronRuntime, 'electron.exe'), ['--version'], {
    env: { ELECTRON_RUN_AS_NODE: '1' },
  })).trim()
  if (electronNodeVersion !== nodeVersion) {
    throw new Error(`Electron built-in Node.js (${electronNodeVersion}) differs from pinned ${nodeVersion}`)
  }

  await copyTree(electronRuntime, output, payloadFilters)
  const electronLocales = await pruneElectronLocales(output, 'win32')
  const app = join(output, 'resources/app')
  await ensureDir(app)
  await copyTree(join(shellBuild, 'lib'), join(app, 'lib'), payloadFilters)
  if (await pathExists(join(shellBuild, 'renderer'))) {
    await copyTree(join(shellBuild, 'renderer'), join(app, 'renderer'), payloadFilters)
  }
  await copyTree(join(shellBuild, 'third-party'), join(app, 'third-party'), payloadFilters)
  await copyFileTo(join(shellBuild, 'LICENSE-DeepSeek'), join(app, 'LICENSE-DeepSeek'))
  await copyTree(product, join(output, 'resources/product'), { skipLinks: true })
  const runtimeFiles = await pruneRuntimeFiles(join(output, 'resources/product'), 'win32-x64')
  if (expectedPlugins) await finalizeWindowsPlugins(join(output, 'resources/product'), identity, expectedPlugins)
  if (identity.dshVersion?.startsWith('0.3.')) {
    await installFrameNatives({ shellBuild, app, runtime: join(output, 'resources/product/d'), platform: 'win32-x64', receipt })
  }
  await ensureDir(join(output, 'resources/runtime/bin'))
  await copyFileTo(join(scriptRoot, 'node-bin/node.cmd'), join(output, 'resources/runtime/bin/node.cmd'))
  await copyFileTo(join(shellBuild, 'source-receipt.json'), join(app, 'source-receipt.json'))
  const name = identity.brand.product.name
  await writeJSON(join(app, 'package.json'), desktopAppPackage({ identity, version, dataLayout }))
  const config = {
    schemaVersion: 1,
    shell: 'electron',
    appId: `org.eduwork.${identity.distribution}.electron`,
    distribution: identity.distribution,
    productName: name,
    productVersion: version,
    product: '../product',
    node: '../../EduWork-Electron.exe',
    nodeBin: '../runtime/bin',
    browser: '../runtime/EduWork-Browser.exe',
    updateChannel: 'disabled-candidate',
    configurationOwnership: 'user',
    ...portableMigrationConfiguration({ dataLayout, portableMigration, identity }),
  }
  const policyPath = join(product, 'resources/desktop/configuration-policy.json')
  if (await pathExists(policyPath)) {
    const policy = await readJSON(policyPath)
    if (policy.schemaVersion !== 1 || !['user', 'publisher'].includes(policy.ownership)) throw new Error('Invalid desktop configuration ownership policy')
    config.configurationOwnership = policy.ownership
  }
  config.updates = { defaultPolicy: updateDefaultPolicy }
  const releaseConfigurationPath = join(product, 'resources/desktop/eduwork.jsonc')
  const releaseUpdates = await isFile(releaseConfigurationPath) ? loadUserConfig(releaseConfigurationPath).updates : undefined
  if (releaseUpdates?.provider === 'github') {
    config.updates = { ...releaseUpdates, defaultPolicy: updateDefaultPolicy }
    config.updateChannel = 'github'
  }
  if (updateManifestURL && dataLayout === 'portable') {
    config.updates = { provider: 'static', manifestURL: updateManifestURL, defaultPolicy: updateDefaultPolicy }
    config.updateChannel = 'configured'
  }
  const bootstrap = JSON.parse(await capture(node, [join(scriptRoot, '../../scripts/check-publisher-bootstrap.mjs'), product, config.configurationOwnership])
    .catch(() => { throw new Error('Publisher bootstrap validation failed') }))
  if (bootstrap.enabled) config.updateChannel = bootstrap.softwareUpdates ? 'publisher-bootstrap' : 'disabled-candidate'
  if (effectiveSourceAlpha(identity)) {
    config.sourceAlpha = true
    config.appId += '.alpha'
    config.updates = { ...config.updates, defaultPolicy: 'development' }
    config.updateChannel = 'disabled-candidate'
  }
  if (dataLayout === 'installed') {
    const feed = config.sourceAlpha ? null : installedUpdateURL
      ? installedUpdateFeed({ provider: 'generic', url: installedUpdateURL })
      : installedUpdateFeed(config.updates)
    config.dataLayout = 'installed'
    if (installedFeedLayout) config.installedFeedLayout = installedFeedLayout
    if (feed?.provider === 'generic') config.updates = { ...feed, defaultPolicy: config.updates.defaultPolicy }
    else if (feed?.provider !== 'github') config.updates = { provider: 'disabled', defaultPolicy: config.updates.defaultPolicy }
    config.updateChannel = feed ? 'github' : 'disabled-candidate'
    if (feed) await writeText(join(output, 'resources/app-update.yml'), installedUpdateYAML(feed, identity.distribution), { trailingNewline: false })
  }
  await writeJSON(join(app, 'eduwork.desktop.json'), config)

  const updaterPath = join(output, 'resources/update/EduWork-Updater.exe')
  await ensureDir(dirname(updaterPath))
  await run('go', ['build', '-buildvcs=false', '-trimpath', '-ldflags', '-s -w -H windowsgui', '-o', updaterPath, './cmd/eduwork-updater'], { cwd: join(scriptRoot, '../../dsh-desktop') })
    .catch(() => { throw new Error('Windows desktop helper build failed') })
  await setUpdaterManifest({ executable: updaterPath })
  const browserPath = join(output, 'resources/runtime/EduWork-Browser.exe')
  await ensureDir(dirname(browserPath))
  await run('go', ['build', '-buildvcs=false', '-trimpath', '-ldflags', '-s -w -H windowsgui', '-o', browserPath, './cmd/eduwork-browser'], { cwd: join(scriptRoot, '../../dsh-desktop') })
    .catch(() => { throw new Error('Windows desktop browser launcher build failed') })
  await rename(join(output, 'electron.exe'), join(output, 'EduWork-Electron.exe'))
  const executable = join(output, 'EduWork-Electron.exe')
  await setDesktopIcon({ executable, shell: 'electron' })
  await setDesktopVersionInfo({ executable, productName: name, version })
  let defaultConfig = join(product, 'resources/desktop/eduwork.jsonc')
  if (!await isFile(defaultConfig)) defaultConfig = ''
  await installDesktopConfig({ output, defaultConfig })
  await writeJSON(join(output, 'release.json'), {
    schemaVersion: 1,
    shell: 'electron',
    version,
    dshVersion: identity.dshVersion,
    dshCommit: identity.dshCommit,
    distribution: identity.distribution,
    productName: name,
    electronLocales,
    nodeVersion: electronNodeVersion,
    nodeRuntime: 'electron',
    nodeSHA256: await sha256File(executable),
    runtimeLayout: RUNTIME_LAYOUT_LOOSE,
    published: false,
    automaticUpdates: config.updateChannel !== 'disabled-candidate',
    pluginPolicy: 'frozen-candidate',
    assembledAt: new Date().toISOString(),
    runtimeFiles,
  })
  await writeText(join(output, 'README.txt'), [
    `${name} — Electron candidate ${version}`,
    '',
    dataLayout === 'installed'
      ? `Run EduWork-Electron.exe. Personal data stays under %LOCALAPPDATA%\\EduWork\\${identity.distribution}.`
      : `Run EduWork-Electron.exe. Local data stays under data/${identity.distribution}-electron.`,
    ...(dsh030 ? [
      'Isolated DSH 0.3 development build. Use a new folder and test data only.',
      'Automatic updates and portable data migration are disabled.',
      'Close the application before moving the entire folder.',
    ] : [
      ...(dataLayout === 'installed'
        ? ['Personal data does not move with the program folder. Software updates require',
          'a packaged update source.']
        : ['Close the application before moving the entire folder. When an update feed is',
          'configured, use Settings to check/download updates and choose when to restart.']),
      'To merge history from another installation, select its program root under',
      'Settings > Import history. Existing credentials and settings remain unchanged.',
    ]),
  ].join('\n'))
  if (dataLayout === 'installed') await finalizeWindowsInstalledLayout({ output, upstream, version, distribution: identity.distribution })
  console.log(`Independent Electron candidate assembled: ${output}`)
  return output
}

if (isMainModule(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      upstream: { type: 'string' },
      product: { type: 'string' },
      'shell-build': { type: 'string' },
      'electron-runtime': { type: 'string' },
      output: { type: 'string' },
      version: { type: 'string' },
      dsh030: { type: 'boolean' },
      node: { type: 'string' },
      'update-manifest-url': { type: 'string' },
      'installed-update-url': { type: 'string' },
      'update-default-policy': { type: 'string' },
      'data-layout': { type: 'string' },
      'portable-migration': { type: 'boolean' },
      'no-portable-migration': { type: 'boolean' },
    },
  })
  if (!values.product || !values['shell-build'] || !values['electron-runtime'] || !values.output || !values.version) {
    throw new Error('Use --product <dir> --shell-build <dir> --electron-runtime <dir> --output <dir> --version <x.y.z> [--node <node.exe>] [--update-manifest-url <url>] [--update-default-policy stable|development] [--data-layout portable|installed] [--portable-migration | --no-portable-migration]')
  }
  await assembleWindows({
    upstream: values.upstream,
    product: values.product,
    shellBuild: values['shell-build'],
    electronRuntime: values['electron-runtime'],
    output: values.output,
    version: values.version,
    dsh030: values.dsh030,
    node: values.node ?? process.execPath,
    updateManifestURL: values['update-manifest-url'] ?? '',
    installedUpdateURL: values['installed-update-url'] ?? '',
    updateDefaultPolicy: values['update-default-policy'] ?? '',
    dataLayout: values['data-layout'] ?? 'portable',
    portableMigration: values['no-portable-migration'] ? false : values['portable-migration'],
  })
}
