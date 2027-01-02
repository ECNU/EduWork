import { app, BrowserWindow, safeStorage, shell, Tray, Menu, nativeImage, nativeTheme, dialog, Notification, clipboard, net, powerMonitor } from 'electron'
import { TaskNotifications, nativeNotificationAdapter } from './task-notifications.mjs'
import { createTaskbarIndicator } from './taskbar-indicator.mjs'
import { createDesktopPet } from './desktop-pet.mjs'
import { createEmbeddedViews } from './embedded-views.mjs'
import { applyDesktopBrand } from './desktop-brand.mjs'
import { readFileSync, mkdirSync, mkdtempSync, writeFileSync, renameSync, existsSync } from 'node:fs'
import { readFile, writeFile, access, mkdir, stat, unlink, rmdir } from 'node:fs/promises'
import { join, isAbsolute, dirname, basename } from 'node:path'
import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { EncryptedVault, startNativeBridge } from './native-vault.mjs'
import { WORKBENCH_IPC } from './native-desktop-bridge.mjs'
import { DesktopDirectoryPicker } from './directory-picker.mjs'
import { checkDesktopHomeOwner, prepareProductProfile } from './product-profile.mjs'
import { DesktopLifecycle } from './lifecycle.mjs'
import { DesktopExit } from './desktop-exit.mjs'
import { loadUserConfig } from './user-config.mjs'
import { isDsh030Development } from './dsh-compatibility.mjs'
import { productRuntimeRelativePath } from './runtime-layout.mjs'
import { warmStartupFiles } from './startup-files.mjs'
import { openConfigurationFile } from './configuration-files.mjs'
import { desktopPaths, sameExecutable } from './desktop-paths.mjs'
import { readUpgradeState } from './upgrade-recovery.mjs'
import { desktopUpgradeBlock, legacyDesktopEngine } from './upgrade-preflight.mjs'
import { firstRunPending, firstRunPendingSync, firstRunDialogs, resolveFirstRunData } from './first-run.mjs'
import { importOwnerExited, importPortableData, inspectPortableSource, windowsSourceProcessLister } from './portable-import.mjs'
import { bootstrapKey, markBootstrapProfile, reclaimBootstrapPaths, removeBootstrapLock, removeBootstrapProfile } from './bootstrap-profile.mjs'
import { portableInstallerSource, downloadPortableInstaller, verifyPortableInstaller, electronInstallerFetch } from './portable-installer-feed.mjs'
import { createPortableMigration, launchPortableMigrationHelper, locateInstalledEduwork, verifyInstalledSelfLocation, withdrawPendingMigration } from './portable-migration-upgrade.mjs'
import { writePortableSourceHint } from './portable-source-hint.mjs'
import { desktopMigrationNotice, migrationNoticeRelaunchArgs } from './migration-notice.mjs'
import { migrationIntentStore, readPortableMigrationReceipt } from './first-run-migration-intent.mjs'
import { installedMigrationIntent, installedMigrationDialogs, resolveInstalledMigration } from './first-run-migration.mjs'
import { withMigrationProgress } from './first-run-progress.mjs'
import { portableMigrationEnabled, portableRedirectGate, handlePortableRedirect, portableRedirectDialogs } from './portable-migrated-redirect.mjs'
import { refreshPortableShortcuts } from './portable-import-shortcuts.mjs'
import { portableSourceSuggestion } from './portable-source-hint.mjs'
import { initializeUserConfig } from './initialize-user-config.mjs'
import { readMigrationLaunch, importLegacyData, writeMigrationHealth } from './legacy-migration.mjs'
import { startupLaunchMessage } from './startup-presentation.mjs'
import { startPortableUpdates, portableStartupUpdateConfiguration, resolveUpdateConfiguration } from './portable-updates.mjs'
import { startMacSparkleUpdates, editableMacUpdateConfiguration } from './mac-sparkle-updates.mjs'
import { startInstalledUpdates } from './installed-updates.mjs'
import { githubAppImageProvider, linuxReleaseChecks, startLinuxUpdates } from './linux-updates.mjs'
import { installLinuxAppImageEntry } from './linux-appimage-entry.mjs'
import { runningAppImage } from './linux-appimage-updates.mjs'
import { softwareUpdateControl, updatesWhenEnabled } from './software-update-control.mjs'
import { exportDiagnostics, redactDiagnostic } from './diagnostics.mjs'
import { desktopLogger } from './desktop-log.mjs'
import { startupHintMessage } from './startup-hint.mjs'
import { attachExternalNavigation } from './external-navigation.mjs'
import { ContentUpdates } from './content-updates.mjs'
import { updateCoordinator } from './update-coordinator.mjs'
import { createProductUpdateObserver } from './update-observer.mjs'
import { createWorkbenchUpdateHandler } from './update-workbench.mjs'
import { desktopUpdateErrorSummary, presentDesktopUpdate } from './update-presentation.ts'
import { DesktopUpdatePreparationError } from './update-error.ts'
import { resolveDesktopLocale } from './locale.ts'
import { publisherBootstrap, readPublisherBootstrap, preparePublisherContent, retryPublisherContent } from './publisher-bootstrap.mjs'
import { configureDesktopRelaunch } from './desktop-restart.mjs'
import { attachAppActivation, attachTrayActivation, attachWindowVisibility, showDesktopWindows } from './window-visibility.mjs'
import { applyHostGitIdentity } from './host-git-identity.mjs'
import { installFromDmg } from './installer-cleanup.mjs'
import { crashReportVersion, requireCredentialStorage, startupDiagnostic, startupFailureDialog } from './startup-failure.mjs'
import { createSettingsOpenRequest } from './settings-open-request.mjs'
import { repairWorkspaceAccess } from './workspace-access.mjs'

export function configureWindowNavigation(window) {
  attachExternalNavigation(window.webContents, url => shell.openExternal(url), () => {
    void dialog.showMessageBox(window, { type: 'error', title: '无法打开链接', message: '系统浏览器未能打开链接，请检查默认浏览器设置后重试。' })
  })
}

const directoryPicker = new DesktopDirectoryPicker({ getWindow: () => mainWindow, showOpenDialog: (...args) => dialog.showOpenDialog(...args) })
export const pickDesktopDirectory = signal => directoryPicker.pick(signal)
app.on('will-quit', () => directoryPicker.dispose())
let settings, paths, bootstrap, nativeBridge, tray, mainWindow, user
let bootLogoPath, bootLogo = ''
let initialCloseAction = 'tray'
let migrationLaunch
let updateCompleted = false
let desktopFailureShown = false
let startupCancelled = false
let mainWindowPresented = false
let startupMessage = ''
let portableUpdates
let softwareUpdates
let flushPendingSettings = () => {}
let contentUpdates, managedContent = {}
export const productUpdateObserver = createProductUpdateObserver({
  getCoordinator: () => portableUpdates,
  presentError: presentDesktopUpdate,
  diagnose: message => desktopHostLog(`[desktop:updates] ${message}\n`),
})
let publisher
let taskNotifications, notificationAdapter
let packagedProductName
const taskbar = createTaskbarIndicator({
  platform: process.platform, nativeImage, getDock: () => app.dock,
  warn: error => desktopHostLog(`[taskbar] ${error.message}\n`),
})
let desktopPet, embeddedViews, petMenu = () => []
let refreshTray = () => {}
const lifecycle = new DesktopLifecycle()
const relaunchDesktop = configureDesktopRelaunch(app, process.platform === 'win32' && process.env.EDUWORK_LAUNCHER_RESTART === '1')
// Ownership applies only to this shell, not a detached updater's next launch.
delete process.env.EDUWORK_LAUNCHER_RESTART
let confirmQuit = async () => true
let reportUpdateStopFailure
let getDesktopLocale = () => resolveDesktopLocale(app.getLocale())
let workbenchHandler
let sparkleInstalling = false
const desktopExit = new DesktopExit({
  confirm: async () => {
    const approved = await confirmQuit()
    if (!approved) sparkleInstalling = false
    return approved
  },
  close: () => stopDesktopForExit(),
  relaunch: () => relaunchDesktop(migrationNoticeRelaunchArgs(process.argv.slice(1)), updateCompleted),
  quit: () => app.quit(), failed: error => desktopHostLog(`[desktop:quit] ${error.message}\n`),
})
export function setDesktopQuitGuard(guard, onUpdateStopFailure) { confirmQuit = guard; reportUpdateStopFailure = onUpdateStopFailure }
export function setDesktopLocale(resolver) { getDesktopLocale = resolver }
export function runDesktopWorkbench(action) {
  if (!workbenchHandler) throw new Error('桌面服务尚未就绪，请稍后重试。')
  return workbenchHandler(action)
}
export function restartDesktop(options) {
  return desktopExit.restart(options)
}
function showRecoveryProgress(message) {
  if (isQuitting() || !mainWindow || mainWindow.isDestroyed()) return
  startupMessage = message
  mainWindow.webContents.send('eduwork:boot-brand', { ...desktopBootBrand(), message })
  mainWindow.show()
  mainWindow.focus?.()
}
function hideRecoveryProgress() {
  startupMessage = ''
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide()
}
export function cancelDesktopStartup() {
  startupCancelled = true
  contentUpdates?.close()
}
const stoppingByWindow = new WeakMap()
function notifyHostStopping(reason) {
  // This must precede the Host admission lock. The workbench RPC cannot
  // deliver the transition once new requests are refused.
  if (!mainWindow || mainWindow.isDestroyed()) return
  // Installer handoff and before-quit can announce the same transition.
  if (stoppingByWindow.get(mainWindow) === reason) return
  try {
    mainWindow.webContents.send(WORKBENCH_IPC.hostStopping, reason)
    stoppingByWindow.set(mainWindow, reason)
  } catch { /* Window already closing. */ }
}
async function stopDesktopForExit(options) {
  const installing = options?.beforeInstall || desktopExit.installerOwnsQuit || sparkleInstalling
  notifyHostStopping(installing ? 'install' : desktopExit.relaunchRequested ? 'restart' : 'quit')
  try {
    if (!options?.beforeInstall && !options?.keepContentOpen) await directoryPicker.close()
    await stopDesktopServices(options)
  } catch (error) {
    if (!lifecycle.hostStop && !desktopExit.closing) {
      productUpdateObserver.invalidate()
      notifyHostStopping(null)
    }
    throw error
  }
}
export async function stopDesktopServices({ beforeInstall = false, requireGraceful = false, activeBeforeConfirmation = false, keepContentOpen = false, verifyPackage } = {}) {
  if (beforeInstall) {
    const beforeStop = async () => {
      verifyPackage?.()
      if (keepContentOpen) return
      await directoryPicker.close()
      await contentUpdates?.close()
    }
    if (requireGraceful) await lifecycle.prepareUpdateStop(activeBeforeConfirmation, beforeStop)
    else { await beforeStop(); await lifecycle.stopHosts() }
    return
  }
  if (!keepContentOpen) contentUpdates?.close()
  let serviceFailure
  try { productUpdateObserver.dispose() } catch (error) { serviceFailure = error }
  try { await lifecycle.close() } catch (error) { serviceFailure ??= error }
  // The lifecycle already reflects Host/bridge failures; pet/notification/tray
  // cleanup is cosmetic for process exit but must still be attempted and logged.
  const causes = [...lifecycle.failures, ...(serviceFailure === undefined ? [] : [serviceFailure])]
  for (const close of [() => desktopPet?.close(), () => taskNotifications?.close(), () => taskbar.update({ count: 0 }),
    () => { tray?.destroy(); tray = undefined }]) {
    try { close() } catch (error) { causes.push(error) }
  }
  if (!causes.length) return
  const critical = lifecycle.failures.length > 0 || serviceFailure !== undefined
  const error = new Error(critical
    ? 'Desktop services could not be stopped'
    : 'Desktop resources could not be cleaned up',
  { cause: causes.length === 1 ? causes[0] : new AggregateError(causes, 'Desktop shutdown failed') })
  error.critical = critical
  error.resourceOnly = !critical
  throw error
}
export function hasPendingContentTrial() { return Boolean(contentUpdates?.state?.trial) }
export async function recordStartupStopFailureHealth() {
  if (!migrationLaunch || hasPendingContentTrial()) return false
  await writeMigrationHealth(migrationLaunch, 'failed', '新版未完成启动，旧版数据仍保留')
  return true
}
export function trackHost(host) { lifecycle.trackHost(host) }
export function desktopHostLog(chunk) { desktopLogger(join(paths.logs, 'desktop-host.log'))(chunk) }
export function isQuitting() { return desktopExit.closing || lifecycle.closing }
export function isShutdownFailed() {
  return Boolean(desktopExit.failure) && desktopExit.pending === undefined
    && !desktopExit.closing && !desktopExit.complete
}
const activationWindows = () => [
  startupMessage || (updateCompleted && !desktopFailureShown) ? mainWindow : undefined,
  ...BrowserWindow.getAllWindows().filter(window => window !== mainWindow && !desktopPet?.owns(window)),
]
export const showDesktop = () => showDesktopWindows(activationWindows())
let pendingInstalledMigration, earlyPortableRedirect, upgradeBlock, firstRunInProgress = false
const readPortableRedirect = () => portableRedirectGate({ root: paths.root, settings,
  isolateInvalid: legacyDesktopEngine(),
  localAppData: process.env.LOCALAPPDATA, testRoot: process.env.EDUWORK_DESKTOP_TEST_DATA_ROOT })
export function configureEduworkPaths() {
  const appRoot = app.getAppPath()
  settings = JSON.parse(readFileSync(join(appRoot, 'eduwork.desktop.json'), 'utf8'))
  packagedProductName = settings.productName
  if (settings.schemaVersion !== 1 || settings.shell !== 'electron' || !/^[a-z0-9.-]+$/u.test(settings.appId)) throw new Error('Invalid EduWork desktop identity')
  paths = desktopPaths({ appRoot, settings, appData: ['darwin', 'linux'].includes(process.platform) ? app.getPath('appData') : process.env.LOCALAPPDATA,
    testRoot: process.env.EDUWORK_DESKTOP_TEST_DATA_ROOT, configOverride: process.env.EDUWORK_CONFIG_FILE })
  // Successful sandboxed startup is the capability check. Lack of WRITE_DAC
  // or one expected ACE does not prove Electron cannot run. Installation and
  // update still provision runtime access; ordinary startup never changes ACLs.
  applyDesktopBrand(app, process.platform, settings)
  // Startup/error recovery must take precedence over a partially loaded workbench.
  attachAppActivation({ app, windows: activationWindows })
  // Own the process tree from the beginning of startup, including when the
  // user quits while configuration is still being prepared.
  app.on('window-all-closed', () => { if (process.platform !== 'darwin' && !firstRunInProgress) app.quit() })
  app.on('before-quit', event => {
    if (desktopExit.complete) return
    event.preventDefault()
    void desktopExit.request()
  })
  pendingInstalledMigration = installedMigrationIntent({ dataLayout: settings.dataLayout,
    isolateInvalid: legacyDesktopEngine(),
    localAppData: process.env.LOCALAPPDATA, testRoot: process.env.EDUWORK_DESKTOP_TEST_DATA_ROOT, distribution: settings.distribution })
  if (pendingInstalledMigration && process.argv.includes('--updated')) {
    pendingInstalledMigration.approval = process.env.EDUWORK_APPROVED_MIGRATION_SHA256
  }
  delete process.env.EDUWORK_APPROVED_MIGRATION_SHA256
  earlyPortableRedirect = readPortableRedirect()
  // Check even an apparently empty target before the first-run chooser.
  upgradeBlock = desktopUpgradeBlock({ paths, distribution: settings.distribution, argv: process.argv,
    readUpgradeState: options => readUpgradeState(options),
    migrationPending: !!(pendingInstalledMigration || earlyPortableRedirect),
    testRoot: process.env.EDUWORK_DESKTOP_TEST_DATA_ROOT })
  if (upgradeBlock || pendingInstalledMigration || earlyPortableRedirect ||
    firstRunPendingSync({ userRoot: paths.userRoot, dataLayout: settings.dataLayout })) return activateBootstrapPaths()
  activateEduworkPaths()
}

function activateBootstrapPaths() {
  const temp = app.getPath('temp')
  // Electron scopes its singleton to userData. Claim a shared startup lock
  // before using a new Chromium profile for this process.
  const key = bootstrapKey(paths.userData)
  const distribution = settings.distribution
  const lockPath = join(temp, `eduwork-bootstrap-lock-${key}`)
  app.setPath('userData', lockPath)
  const locked = app.requestSingleInstanceLock()
  const profile = mkdtempSync(join(temp, `eduwork-bootstrap-${key}-`))
  app.once('quit', () => {
    removeBootstrapProfile(profile)
    if (locked) removeBootstrapLock(lockPath)
  })
  markBootstrapProfile(profile, distribution, key)
  reclaimBootstrapPaths({ temp, distribution, userDataKey: key, currentProfile: profile, activeLockPath: lockPath, isPidExited: importOwnerExited })
  app.setPath('userData', profile)
  app.setAppLogsPath(join(profile, 'logs'))
  if (upgradeBlock) paths.logs = join(profile, 'logs')
  return locked
}
const installedMigrationNotice = () => desktopMigrationNotice({ settings, paths,
  showMessageBox: options => mainWindow && !mainWindow.isDestroyed()
    ? dialog.showMessageBox(mainWindow, options) : { response: 0 },
  openPath: path => shell.openPath(path), startupArgs: process.argv.slice(1) })
let pathsActivated = false
export function activateEduworkPaths() {
  if (pathsActivated) return
  pathsActivated = true
  if (process.platform === 'win32') reclaimBootstrapPaths({ temp: app.getPath('temp'), distribution: settings.distribution,
    userDataKey: bootstrapKey(paths.userData), isPidExited: importOwnerExited })
  mkdirSync(paths.userData, { recursive: true })
  mkdirSync(paths.logs, { recursive: true })
  desktopHostLog(`\n[desktop] Starting ${settings.productVersion} (electron) ${new Date().toISOString()}\n`)
  app.setPath('userData', paths.userData)
  app.setAppLogsPath(paths.logs)
  process.env.DSH_HOME = paths.home
  process.env.DSH_DESKTOP_DIAGNOSTIC_FILE = join(paths.logs, 'startup-error.log')
}
function portableMigrationHelper(options) {
  return launchPortableMigrationHelper({ distribution: settings.distribution,
    helper: join(paths.root, 'resources/update/EduWork-Updater.exe'), ...options })
}

async function locateRegisteredInstalled({ allowCorrupt = false } = {}) {
  const located = await locateInstalledEduwork({
    helper: join(paths.root, 'resources/update/EduWork-Updater.exe'),
    distribution: settings.distribution,
  })
  if (located.status === 'corrupt' && !allowCorrupt) {
    throw Error(located.error || '现有安装版登记异常，请先修复或重新安装后再试')
  }
  return located
}

export async function resolvePortableRedirect() {
  if (upgradeBlock) return 'normal' // Show the stop reason in chooseInstalledData.
  const gate = readPortableRedirect()
  if (gate && !legacyDesktopEngine()) return 'exit'
  if (!gate) return earlyPortableRedirect ? 'relaunch' : 'normal'
  if (!earlyPortableRedirect && gate.intent) {
    desktopHostLog('[portable migration] Exiting duplicate portable startup during migration\n')
    return 'exit'
  }
  return handlePortableRedirect({ gate,
    launch: portableMigrationHelper,
    canResume: intentId => portableMigrationHelper({ mode: 'probe', intentId }).then(() => true, () => false),
    withdraw: async () => {
      const { store, intent } = gate
      await withdrawPendingMigration({
        claim: () => store.claim(intent.id),
        readReceipt: () => readPortableMigrationReceipt(join(store.directory, settings.distribution), {
          distribution: settings.distribution,
          sourceRoot: paths.root,
          strict: true,
        }),
        locate: () => locateRegisteredInstalled({ allowCorrupt: true }),
        statPath: candidate => stat(candidate),
        listProcesses: candidate => windowsSourceProcessLister(candidate)(),
        runWithdraw: () => portableMigrationHelper({ mode: 'withdraw', intentId: intent.id }),
      })
    }, ...portableRedirectDialogs(options => dialog.showMessageBox(options)) })
}

export async function recordPortableSource() {
  if (!portableMigrationEnabled({ settings, testRoot: process.env.EDUWORK_DESKTOP_TEST_DATA_ROOT })) return
  try {
    await writePortableSourceHint({ localAppData: process.env.LOCALAPPDATA, distribution: settings.distribution,
      root: paths.root, version: settings.productVersion })
  } catch (error) { desktopHostLog(`[portable migration] ${error.message}\n`) }
}

async function finishPortableImport(receipt) {
  if (process.platform !== 'win32' || process.env.EDUWORK_DESKTOP_TEST_DATA_ROOT || settings.dataLayout !== 'installed') return
  const executable = join(paths.root, 'EduWork-Electron.exe')
  const helper = join(paths.root, 'resources/update/EduWork-Updater.exe')
  if (!existsSync(executable) || !existsSync(helper)) return
  const warnings = []
  const warn = error => warnings.push(error.message)
  try {
    await verifyInstalledSelfLocation({ helper, distribution: settings.distribution, targetRoot: paths.root })
    await refreshPortableShortcuts({ desktop: app.getPath('desktop'), sourceRoot: receipt.sourceRoot,
      executable, productName: packagedProductName, appId: settings.appId,
      read: path => shell.readShortcutLink(path), write: (path, operation, options) => shell.writeShortcutLink(path, operation, options), warn })
  } catch (error) { warn(error) }
  if (warnings.length) await dialog.showMessageBox({ type: 'warning', title: '数据已导入',
    message: '部分桌面快捷方式未能创建或更新。可以从开始菜单打开安装版。', detail: warnings.join('\n') }).catch(() => {})
}

export async function resolveInstalledFirstRun() {
  // Closing the progress window must not quit Electron before the profile handoff.
  const useProgress = run => withMigrationProgress(BrowserWindow, run, nativeTheme.shouldUseDarkColors)
  firstRunInProgress = true
  try { return await chooseInstalledData(useProgress) }
  finally { firstRunInProgress = false }
}
async function chooseInstalledData(useProgress) {
  if (upgradeBlock) {
    // Exit before the old helper's health timeout. No profile handoff or
    // ready acknowledgement is safe on this path.
    if (process.argv.includes('--update-health-file')) return { action: 'cancel' }
    await dialog.showMessageBox({ type: 'warning', title: '启动已暂停', message: upgradeBlock,
      buttons: ['退出'], defaultId: 0, cancelId: 0, noLink: true })
    return { action: 'cancel' }
  }
  if (pendingInstalledMigration) {
    return resolveInstalledMigration({ ...pendingInstalledMigration, useProgress,
      targetRoot: paths.userRoot, version: settings.productVersion,
      ...installedMigrationDialogs(options => dialog.showMessageBox(options)),
      createTarget: () => mkdir(paths.userData, { recursive: true }), finish: finishPortableImport })
  }
  if (!await firstRunPending({ userRoot: paths.userRoot, dataLayout: settings.dataLayout })) return { action: 'reuse' }
  if (!legacyDesktopEngine()) {
    const { response } = await dialog.showMessageBox({ type: 'question', title: '全新开始',
      message: '当前测试版仅支持全新开始，暂不导入旧版数据。',
      buttons: ['全新开始', '退出'], defaultId: 1, cancelId: 1, noLink: true })
    if (response !== 0 || !await firstRunPending({ userRoot: paths.userRoot, dataLayout: settings.dataLayout }) ||
      desktopUpgradeBlock({ paths, distribution: settings.distribution, argv: process.argv, readUpgradeState,
        testRoot: process.env.EDUWORK_DESKTOP_TEST_DATA_ROOT })) return { action: 'cancel' }
    mkdirSync(paths.userData, { recursive: true })
    return { action: 'fresh' }
  }
  const suggestedSource = await portableSourceSuggestion({ localAppData: process.env.LOCALAPPDATA,
    distribution: settings.distribution, validate: root => inspectPortableSource({ sourceRoot: root, distribution: settings.distribution }) })
  const { action, receipt } = await resolveFirstRunData({
    ...firstRunDialogs({ productName: settings.productName,
      suggestedSource,
      showMessageBox: options => dialog.showMessageBox(options),
      showOpenDialog: options => dialog.showOpenDialog(options) }),
    importSource: sourceRoot => useProgress(onProgress => importPortableData({
      sourceRoot, targetRoot: paths.userRoot, distribution: settings.distribution, onProgress })),
    // Materialize the fresh root for the successor while Chromium still uses the bootstrap profile.
    createTarget: () => mkdirSync(paths.userData, { recursive: true }),
  })
  if (receipt) await finishPortableImport(receipt)
  return { action, receipt }
}
export function installEduworkFromDmg() {
  return installFromDmg({ app, shell, dialog, appPath: paths.root, warn: message => desktopHostLog(`[installer] ${message}\n`) })
}
export function prepareEduworkDesktop() { return lifecycle.prepare(prepareDesktop) }
// Use only data already read during startup. Recovery can precede the web root
// lookup or be reporting a failure reading that very manifest.
let packagedDshVersion
export function desktopCrashVersion() {
  return crashReportVersion(settings?.productVersion, packagedDshVersion)
}
export function desktopWebRoot() {
  let identity = null
  try { identity = JSON.parse(readFileSync(join(paths.product, 'assembly.json'), 'utf8')) }
  catch (error) { if (error?.code !== 'ENOENT') throw error }
  if (identity?.kind === 'eduwork-web' && identity.distribution === settings.distribution) packagedDshVersion = identity.dshVersion
  return join(paths.product, productRuntimeRelativePath(identity), 'node_modules/@deepseek-ai/dsh-web-frontend/dist')
}
export function desktopStartupWindowPresent() {
  return desktopFailureShown
}
export function desktopStartupHint(locale) { return startupHintMessage(paths.logs, locale) }
export function desktopBootBrand() {
  // Available before Host/plugins. Only a packaged image crosses the bridge;
  // cache a small PNG, and leave the ordinary wordmark if the asset is missing.
  try {
    const icon = startupAppearance().icon
    if (bootLogoPath !== icon) {
      bootLogoPath = icon
      bootLogo = ''
      const image = nativeImage.createFromPath(icon)
      if (!image.isEmpty()) bootLogo = image.resize({ width: 96, height: 96 }).toDataURL()
    }
  } catch { /* Cosmetic branding must never prevent startup or recovery. */ }
  return { name: app.getName(), logo: bootLogo, message: startupMessage }
}
function startupAppearance() {
  const blue = process.platform === 'darwin' && savedEduworkStyle() === 'dsh'
  return {
    icon: process.platform === 'darwin' ? join(app.getAppPath(), '../brand', blue ? 'icon-blue-1024.png' : 'icon-1024.png') : paths.icon,
    dock: process.platform === 'darwin' ? join(app.getAppPath(), '../brand', blue ? 'dock-blue-1024.png' : 'dock-red-1024.png') : undefined,
  }
}
function showStartupProgress(message, documentLoaded = false) {
  if (startupCancelled || desktopFailureShown) return
  startupMessage = message
  const window = mainWindow
  if (!window || window.isDestroyed() || isQuitting()) return
  window.webContents.send('eduwork:boot-brand', desktopBootBrand())
  const present = () => {
    if (startupCancelled || window.isDestroyed() || isQuitting() || desktopFailureShown || mainWindowPresented) return
    if (process.platform === 'darwin' && app.isHidden()) return
    mainWindowPresented = true
    window.show()
  }
  // A caller that already awaited loadURL must not wait for another finish
  // event: a following main-frame navigation can keep isLoadingMainFrame() true.
  if (!documentLoaded && window.webContents.isLoadingMainFrame()) window.webContents.once('did-finish-load', present)
  else present()
}
export function showHostStartupProgress() {
  // native-desktop calls this only after the BootPage document has loaded.
  // Download and migration hints must outrank the generic Host-start hint.
  showStartupProgress(startupMessage || '正在启动本地服务…', true)
}
function showDesktopMessageBox(options) {
  const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined
  return parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options)
}
async function prepareDesktop() {
  const check = () => {
    lifecycle.check()
    if (startupCancelled) throw new Error('Desktop preparation was cancelled')
  }
  check()
  migrationLaunch = settings.dataLayout === 'installed' ? null : await readMigrationLaunch({root:paths.root,settings,argv:process.argv})
  check()
  const appearance = startupAppearance()
  if (appearance.dock) app.dock.setIcon(appearance.dock)
  if (migrationLaunch) showStartupProgress(startupLaunchMessage(migrationLaunch))
  if (!isAbsolute(paths.config)) throw new Error('EDUWORK_CONFIG_FILE must be an absolute path')
  // Configuration startup may seed a file or rotate its backup. Check the
  // edition first and recheck it in prepareProductProfile after any import.
  const identity = JSON.parse(await readFile(join(paths.product, 'assembly.json'), 'utf8'))
  if (identity.distribution !== settings.distribution) throw new Error('Desktop and product editions do not match')
  await checkDesktopHomeOwner({ home: paths.home, shell: 'electron', distribution: identity.distribution })
  check()
  // Portable Windows keeps its editable config inside the program directory;
  // Linux, macOS and the installed layout need the user copy seeded before first use.
  if (settings.configurationOwnership === 'user' && (process.platform === 'darwin' || process.platform === 'linux' || settings.dataLayout === 'installed'))
    await initializeUserConfig({ product: paths.product, config: paths.config })
  if (isDsh030Development(identity)) {
    void warmStartupFiles({ product: paths.product, userData: paths.userData, version: identity.version,
      dataLayout: settings.dataLayout,
      cancelled: () => startupCancelled || isQuitting() }).catch(() => {})
  }
  publisher = await publisherBootstrap({ ownership: settings.configurationOwnership, product: paths.product,
    logs: paths.logs, launch: migrationLaunch,
    distribution: settings.distribution, version: settings.productVersion, configPath: paths.config, dataRoot: paths.updateDataRoot, identity,
    deferSkillsSource: Boolean(migrationLaunch?.healthFile),
    legacyConfigPath: paths.legacyConfig, migrateLegacy: !process.env.EDUWORK_CONFIG_FILE })
  if (publisher) paths.config = publisher.configPath
  if(settings.configurationOwnership==='publisher')await access(paths.config)
  user = loadUserConfig(paths.config)
  const { migrateUpdateChannel } = await import('./update-channel-migration.mjs')
  const updatePolicy = await migrateUpdateChannel({dataRoot:paths.updateDataRoot,version:settings.productVersion,
    fallback:user.updates.defaultPolicy ?? settings.updates?.defaultPolicy ?? (settings.productVersion.includes('-')?'development':'stable')})
  const { migrateAlphaUpdates } = await import('./alpha-update-migration.mjs')
  const priorUpdates = await readFile(join(paths.root,'config/update.bridge.json'),'utf8').then(JSON.parse).catch(()=>null)
  const trustedUpdates = await readPublisherBootstrap({ ownership: settings.configurationOwnership, product: paths.product })
  // A publisher seed may contain only a release preference. Keep its trusted
  // source as a fallback; explicit package and user choices still take priority.
  const updateSourceDefaults = resolveUpdateConfiguration(trustedUpdates?.updates, settings.updates)
  const migrationDefaults = trustedUpdates?.updates ?? settings.updates ?? {}
  const alphaDefaults = process.platform === 'darwin'
    ? { ...migrationDefaults, macFeeds: settings.macSparkle?.enabled === true
        ? { ...settings.macSparkle.feeds, ...migrationDefaults.macFeeds } : {} }
    : migrationDefaults
  await migrateAlphaUpdates({version:settings.productVersion,dataRoot:paths.updateDataRoot,config:paths.config,logs:paths.logs,
    defaults:alphaDefaults,priorUpdates,policy:updatePolicy,choose:async ({policy})=>{
      const result=await showDesktopMessageBox({type:'question',title:'更新设置',
        message:'旧测试版关闭了自动更新，是否启用？',
        detail:`当前更新渠道为${policy==='development'?'开发预览版':'公测稳定版'}。启用后会自动检查新版本；保留关闭也可以继续使用。`,
        buttons:['启用自动更新','保持关闭'],defaultId:0,cancelId:1,noLink:true})
      return result.response===0?'enable':'disabled'
    }})
  user=loadUserConfig(paths.config)
  // safeStorage must see the same application name as the vault. Signed
  // content cannot change the brand. Check before starting either trial.
  if (user.product.name) {
    settings.productName = user.product.name
    applyDesktopBrand(app, process.platform, settings)
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setTitle(user.product.name)
      try { mainWindow.webContents.send('eduwork:boot-brand', desktopBootBrand()) } catch { /* BootPage only */ }
    }
    refreshTray()
  }
  check()
  requireCredentialStorage(safeStorage)
  check()
  const updateDefaults = process.platform === 'win32'
    ? portableStartupUpdateConfiguration({platform:process.platform,dataLayout:settings.dataLayout,defaults:updateSourceDefaults,updates:user.updates,prior:priorUpdates,version:settings.productVersion,distribution:settings.distribution})
    : editableMacUpdateConfiguration({defaults:settings.updates,updates:user.updates,feeds:settings.macSparkle?.feeds,version:settings.productVersion})
  contentUpdates = await new ContentUpdates({root:paths.root,dataRoot:paths.updateDataRoot,skillsManifestPath:paths.skillsManifestPath,product:paths.product,configPath:paths.config,version:settings.productVersion,distribution:settings.distribution,identity,
    configurationDefaults:{updates:updateDefaults},
    policy: updatePolicy}).init({publisher})
  check()
  managedContent = await preparePublisherContent(contentUpdates, publisher, {
    onDownload: () => { if (!startupCancelled) showStartupProgress('首次启动，正在下载并校验发行配置…') },
    cancelled: () => startupCancelled,
  })
  check()
  try { await contentUpdates.configurationFile.document() }
  catch (error) { desktopHostLog(`[configuration] Could not refresh optional JSONC help: ${error.message}\n`) }
  user=loadUserConfig(paths.config)
  const effectiveUpdateDefaults = process.platform === 'win32'
    ? portableStartupUpdateConfiguration({platform:process.platform,dataLayout:settings.dataLayout,defaults:updateSourceDefaults,updates:user.updates,prior:priorUpdates,version:settings.productVersion,distribution:settings.distribution})
    : editableMacUpdateConfiguration({defaults:settings.updates,updates:user.updates,feeds:settings.macSparkle?.feeds,version:settings.productVersion})
  const saveUpdatePolicy = async policy=>{
    await mkdir(join(paths.updateDataRoot,'state'),{recursive:true})
    await writeFile(join(paths.updateDataRoot,'state/update-preferences.json'),JSON.stringify({schemaVersion:1,policy,source:'user'}))
  }
  // Static feeds name installers after the packaged product, independent of the display name.
  const installerSource = !process.env.EDUWORK_DESKTOP_TEST_DATA_ROOT && portableInstallerSource({
    settings: { ...settings, productName: packagedProductName },
    effective: portableStartupUpdateConfiguration({ dataLayout: settings.dataLayout, defaults: updateSourceDefaults,
      updates: updatesWhenEnabled(user.updates), prior: priorUpdates, version: settings.productVersion, distribution: settings.distribution }), bundled: settings.updates, publisher: trustedUpdates?.updates })
  let migration
  const publicLinux = process.platform === 'linux' && linuxReleaseChecks(settings, user.updates)
  let image = process.platform === 'linux' && (!settings.linuxReleaseChecks || publicLinux) &&
    runningAppImage({ settings, app, resources: process.resourcesPath,
      diagnose: reason => { if (settings.linuxAppImageUpdates) console.warn('AppImage eligibility:', reason) } })
  // The optional Linux updater must not prevent the workbench from opening.
  // Keep the public manual download path when the native integration is absent.
  let appImageUpdater
  if (image) {
    try {
      const lib = await import('electron-updater')
      const { autoUpdater, AppImageUpdater } = lib.default ?? lib
      if (!(autoUpdater instanceof AppImageUpdater)) throw Error('Unexpected Linux installer')
      appImageUpdater = autoUpdater
    } catch (error) {
      console.warn('AppImage updater initialization failed', error.name)
      image = undefined
    }
  }
  if (settings.linuxAppImageUpdates && !image) console.warn('AppImage update handoff unavailable')
  const manualLinux = !image && publicLinux
  const nativeInstaller = !!image || settings.dataLayout === 'installed'
  const toPreparationError = error => {
    if (error instanceof DesktopUpdatePreparationError) return error
    const kind = error?.preparationFailure
    if (!['tasks-unavailable', 'tasks-changed', 'stop-failed'].includes(kind)) return error
    const { messages } = getDesktopLocale()
    // DSH 0.4 removed the distinct tasks-changed message.
    const effectiveKind = kind === 'tasks-changed' && !messages.updateTasksChanged ? 'tasks-unavailable' : kind
    const copy = {
      'tasks-unavailable': messages.updateTasksUnavailable,
      'tasks-changed': messages.updateTasksChanged,
      'stop-failed': messages.updateStopFailed,
    }[effectiveKind]
    return new DesktopUpdatePreparationError(effectiveKind, copy, effectiveKind === 'stop-failed' ? redactDiagnostic(error.message) : undefined)
  }
  const inspectUpdateTasks = async () => {
    try { return await lifecycle.updateTasks('inspect') }
    catch (error) { throw toPreparationError(Object.assign(error, { preparationFailure: 'tasks-unavailable' })) }
  }
  const software = await softwareUpdateControl({dataRoot:paths.updateDataRoot,version:settings.productVersion,manualDownload:manualLinux,appImage:!!image,
    policy:contentUpdates.policy,defaultEnabled:user.updates.provider!=='disabled',
    supported:process.platform==='darwin'?settings.macSparkle?.enabled===true:manualLinux || !!image || process.platform==='win32' && (settings.dataLayout!=='installed' || existsSync(join(process.resourcesPath,'app-update.yml'))),onPolicy:saveUpdatePolicy,
    start:({policy,applyScheduled})=>manualLinux
      ? startLinuxUpdates({ version: settings.productVersion, policy, onPolicy: saveUpdatePolicy,
        fetcher: (url, options) => net.fetch(url, options), openExternal: url => shell.openExternal(url) })
      : process.platform==='darwin'
      ? startMacSparkleUpdates({appPath:app.getAppPath(),version:settings.productVersion,enabled:true,
        feeds:effectiveUpdateDefaults.macFeeds,policy,onPolicy:saveUpdatePolicy,onInstall:()=>{sparkleInstalling=true}})
      : nativeInstaller
        ? import('./update-coordinator.ts').then(async ({ DesktopUpdateCoordinator }) => startInstalledUpdates({
          image, appImageUpdater,
          appImageProvider: publicLinux ? githubAppImageProvider((url, options) => net.fetch(url, options), settings.productVersion) : undefined,
          app, resourcesPath:process.resourcesPath, version:settings.productVersion, policy, onPolicy:saveUpdatePolicy,
          locale: () => getDesktopLocale(),
          feedLayout: settings.installedFeedLayout,
          Coordinator:DesktopUpdateCoordinator,
          inspectTasks: inspectUpdateTasks,
          confirmInstall: () => confirmQuit(),
          onInstallFailure: state => {
            if (!desktopExit.installerOwnsQuit) return
            const { messages } = getDesktopLocale()
            desktopHostLog(`[desktop:updates] ${redactDiagnostic(state.message ?? 'install failed')}\n`)
            desktopExit.installFailed(Error(desktopUpdateErrorSummary(state, messages)), reportUpdateStopFailure)
          },
          stopBeforeInstall: (active, verifyPackage) => desktopExit.prepareInstaller(
            () => stopDesktopForExit({ beforeInstall: true, requireGraceful: true, activeBeforeConfirmation: active, verifyPackage }),
            reportUpdateStopFailure,
          ).catch(error => { throw toPreparationError(error) }),
        }))
      : startPortableUpdates({root:paths.root,updates:updatesWhenEnabled(user.updates),defaults:updateSourceDefaults,
        version:settings.productVersion,distribution:settings.distribution,productName:packagedProductName,
        applyScheduled,onQuit:()=>{notifyHostStopping('install');desktopExit.handoff()}})})
  softwareUpdates = software
  if (installerSource) {
    const localAppData = process.env.LOCALAPPDATA, distribution = settings.distribution
    const intents = migrationIntentStore({ localAppData, distribution })
    const cache = join(intents.directory, `${distribution}.portable-installers`)
    const requireOpenDesktop = () => {
      if (desktopExit.pending || desktopExit.closing || desktopExit.complete) throw Error('客户端已在退出')
    }
    migration = createPortableMigration({ source: installerSource, intents,
      version: settings.productVersion, justUpdated: Boolean(migrationLaunch), verify: verifyPortableInstaller,
      download: async (installer, { signal, onProgress }) => {
        await portableMigrationHelper({ mode: 'cleanup' }).catch(error => desktopHostLog(`[portable migration] ${error.message}\n`))
        return downloadPortableInstaller({ installer, cache, signal, onProgress, fetch: electronInstallerFetch(net) })
      },
      cleanup: async executable => { await unlink(executable).catch(() => {}); await rmdir(dirname(executable)).catch(() => {}) },
      reserve: (policy, contentIdle) => software.reserveIdle(policy, contentIdle),
      preflight: async () => {
        if (intents.read()) throw Error('已有待处理的迁移，请重新打开旧客户端继续或撤销')
        const located = await locateRegisteredInstalled()
        if (located.status === 'found' && (await windowsSourceProcessLister(located.root)()).length) throw Error('安装版正在运行，请先正常退出安装版')
        return inspectPortableSource({ sourceRoot: paths.root, distribution })
      },
      inspectTasks: inspectUpdateTasks, confirm: () => confirmQuit(),
      stop: async active => {
        requireOpenDesktop()
        try {
          await stopDesktopForExit({ beforeInstall: true, requireGraceful: true, activeBeforeConfirmation: active, keepContentOpen: true })
        } catch (error) { throw toPreparationError(error) }
        requireOpenDesktop()
      },
      launch: (installerPath, installer, intent) => {
        requireOpenDesktop()
        return portableMigrationHelper({ mode: 'install', installerPath, installer, intentId: intent.id })
      },
      quit: () => desktopExit.handoff(),
      report: error => {
        desktopHostLog(`[portable migration] ${error.message}\n`)
        if (lifecycle.hostStop) void showDesktopMessageBox({ type: 'error', title: '未启动迁移安装', message: error.message,
          detail: '旧数据仍保留。请退出并重新打开客户端后重试。' }).catch(() => {})
      },
    })
  }
  portableUpdates = updateCoordinator({software,content:contentUpdates,version:settings.productVersion,onRestart:restartDesktop,
    migration,
    beforeInstall: nativeInstaller || process.platform==='darwin' ? undefined : () => confirmQuit(),
    onPolicy:saveUpdatePolicy})
  if(portableUpdates)lifecycle.trackBridge(portableUpdates)
  await writeMigrationHealth(migrationLaunch,'starting',startupLaunchMessage(migrationLaunch))
  await importLegacyData({root:paths.root,targetHome:paths.home,launch:migrationLaunch,onProgress:progress=>
    writeMigrationHealth(migrationLaunch,'importing',`正在复制历史文件 ${progress.copied}/${progress.total}`)})
  let launch = {}
  // A private development profile is optional and never copied into a release.
  // Explicitly opt in at launch; do not discover account files elsewhere.
  if (process.env.EDUWORK_DESKTOP_PRIVATE_CONFIG) {
    const privatePath = process.env.EDUWORK_DESKTOP_PRIVATE_CONFIG
    if (!isAbsolute(privatePath)) throw new Error('Private desktop configuration must use an absolute path')
    launch = JSON.parse(await readFile(privatePath, 'utf8'))
  }
  const prepared = await prepareProductProfile({ product: paths.product, home: paths.home, shell: 'electron',
    pluginConfig: launch.pluginConfig, patches: launch.patches, enterpriseProfile: launch.enterpriseProfile, userConfig: paths.config, configurationOwnership:settings.configurationOwnership, managedContent })
  check()
  if (prepared.identity.distribution !== settings.distribution) throw new Error('Desktop and product editions do not match')
  for (const [key, value] of Object.entries({ ...prepared.environment, ...launch.environment })) if (typeof value === 'string') process.env[key] = value
  // Reassert the edition's immutable ownership after optional test settings.
  Object.assign(process.env, prepared.environment)
  // Search, the browser tool, Studio exports and video rendering all launch
  // this executable as their Chromium (automation-browser.mjs). When Windows
  // runs the Host in Electron's built-in Node mode, DSH_MEDIA_BROWSER points
  // to EduWork-Browser.exe so Chromium spawns never inherit ELECTRON_RUN_AS_NODE.
  process.env.DSH_MEDIA_BROWSER = paths.browser ?? process.execPath
  if (sameExecutable(paths.node, process.execPath)) {
    process.env.DSH_OFFICE_NODE = join(paths.nodeBin, process.platform === 'win32' ? 'node.cmd' : 'node')
  }
  const gitIdentity = applyHostGitIdentity(process.env)
  desktopHostLog(`[git] host identity ssh=${gitIdentity.ssh} home=${gitIdentity.home} systemGit=${gitIdentity.systemGitOnPath ? 'on-path' : 'missing'}\n`)
  // The Host runs in the bundled Node process, so it cannot read Electron's
  // process.versions directly. Report the version of this running shell.
  process.env.EDUWORK_ELECTRON_VERSION = process.versions.electron
  process.env.EDUWORK_DATA_LAYOUT = settings.dataLayout ?? ''
  process.env.EDUWORK_CHROMIUM_VERSION = process.versions.chrome
  process.env.EDUWORK_PRODUCT_NAME = settings.productName
  const vault = new EncryptedVault(join(paths.userData, 'credentials.encrypted'), safeStorage, {
    confirmReplacement: async () => {
      const zh = app.getLocale().toLowerCase().startsWith('zh')
      const { response } = await showDesktopMessageBox({ type: 'warning', title: settings.productName,
        message: zh ? '当前无法读取已保存的凭据。要备份原文件并写入新凭据吗？' : 'Saved credentials cannot be read. Back up the file and save new credentials?',
        detail: zh ? '如果系统钥匙串暂时锁定，请先取消并解锁后重试。继续后，其他已保存的账号和密钥可能需要重新配置。' : 'If the system keychain is locked, cancel, unlock it, and retry. Continuing may require you to set up other accounts and keys again.',
        buttons: zh ? ['取消', '备份并继续'] : ['Cancel', 'Back up and continue'], defaultId: 0, cancelId: 0 })
      return response === 1
    },
    onUnreadable: ({ aside }) => desktopHostLog(JSON.stringify({ component: 'credential-vault', event: 'unreadable-backup', kept: basename(aside) }) + '\n') })
  const showNotificationWindow = () => { if (updateCompleted && mainWindow && !mainWindow.isDestroyed()) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.show(); mainWindow.focus() } }
  notificationAdapter = nativeNotificationAdapter({ platform: process.platform, dataLayout: settings.dataLayout, Notification, getTray: () => tray, productName: settings.productName,
    hasStartMenuShortcut: process.platform === 'win32' && settings.dataLayout === 'installed'
      ? () => existsSync(join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', `${packagedProductName}.lnk`))
      : undefined,
    activate: key => taskNotifications.activate(key), show: showNotificationWindow, failed: () => { taskNotifications.delivery = 'unavailable' } })
  taskNotifications = new TaskNotifications({ foreground: () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && mainWindow.isFocused()),
    show: showNotificationWindow,
    publish: value => notificationAdapter.publish(value), dismiss: () => notificationAdapter.dismiss(),
    changed: status => { taskbar.update(status); refreshTray(); desktopPet.update(taskNotifications) } })
  // The pet page comes from the product's pet plugin; it never loads from a user plugin directory.
  let activation
  desktopPet = createDesktopPet({ packageRoot: join(paths.product, productRuntimeRelativePath(prepared.identity), 'node_modules/@eduwork/dsh-desktop-pet'),
    preload: fileURLToPath(new URL('./preload-pet.cjs', import.meta.url)), stateFile: join(paths.userData, 'desktop-pet.json'),
    locale: app.getLocale().toLowerCase().startsWith('zh') ? 'zh-CN' : 'en',
    // electron#53889: clicking a panel activates the app on macOS 27 with Electron 44.
    preventActivation: process.platform === 'darwin' ? window => {
      activation ??= createRequire(import.meta.url)(join(app.getAppPath(), 'native/prevent-activation.node'))
      if (!activation.preventActivation(window.getNativeWindowHandle())) desktopHostLog('[desktop-pet] macOS activation guard unavailable\n')
    } : undefined,
    open: key => taskNotifications.activate(key), contextMenu: () => petMenu(), changed: () => refreshTray(),
    log: message => desktopHostLog(`[desktop-pet] ${message}\n`) })
  const runWorkbench = (action, updateStatus) => {
    if (action !== 'diagnostics') throw new Error('Invalid desktop action')
    return exportDiagnostics({ config: paths.config, version: settings.productVersion, shell: 'electron', logs: paths.logs,
      root: paths.root, updateDataRoot: paths.updateDataRoot, product: paths.product, home: paths.home, updateStatus })
  }
  const workbench = createWorkbenchUpdateHandler({
    getCoordinator: () => portableUpdates,
    observer: productUpdateObserver,
    portable: !nativeInstaller,
    summarizeError: nativeInstaller || process.platform === 'win32' ? state => {
      const { messages } = getDesktopLocale()
      return state ? desktopUpdateErrorSummary(state, messages) : messages.updateFailedTitle
    } : undefined,
    runWorkbench,
  })
  workbenchHandler = workbench
  embeddedViews = createEmbeddedViews({ getWindow: () => mainWindow, openExternal: url => shell.openExternal(url), diagnose: event => desktopHostLog(`[embedded] ${JSON.stringify(event)}\n`) })
  lifecycle.trackBridge(embeddedViews)
  const bridge = await startNativeBridge({ vault, pickDirectory: pickDesktopDirectory, openExternal: url => shell.openExternal(url),
    embedded: body => embeddedViews.handle(body),
    attention: body => taskNotifications.handle(body), pet: body => desktopPet.handle(body),
    workspaceAccess: process.platform === 'win32' ? (path, signal) => repairWorkspaceAccess(path, { productName: settings.productName, root: paths.root,
      protectedRoots: [paths.home, paths.userData], out: join(paths.logs, 'workspace-access'), log: desktopHostLog, signal,
      showMessageBox: options => mainWindow && !mainWindow.isDestroyed() ? dialog.showMessageBox(mainWindow, options) : dialog.showMessageBox(options) }) : undefined,
    migrationNotice: installedMigrationNotice(),
    openConfiguration: target => openConfigurationFile(paths.config, target, path => shell.openPath(path),
      process.platform === 'darwin' ? path => new Promise((resolve, reject) => execFile('/usr/bin/open', ['-t', path], error => error ? reject(error) : resolve())) : undefined,
      process.platform === 'linux' ? path => shell.openPath(path) : undefined) })
  lifecycle.trackBridge(bridge)
  nativeBridge = bridge
  bootstrap = bridge.bootstrap
  await writeFile(join(paths.logs, 'desktop-start.json'), JSON.stringify({
    shell: 'electron', productVersion: settings.productVersion, dshVersion: prepared.identity.dshVersion,
    configurationRevision: managedContent.configurationRevision ?? 0, skillsRevision: managedContent.skillsRevision ?? 0,
    contentRetry: publisher?.contentRetry, pid: process.pid, startedAt: new Date().toISOString(),
  }, null, 2))
  check()
  return { profile: prepared.profile, node: paths.node, nodeBin: paths.nodeBin }
}
export function nativeBootstrap() { if (!bootstrap) throw new Error('Native desktop bridge is not ready'); return bootstrap }
export async function desktopReady(shouldContinue = () => true) {
  if (!shouldContinue()) return
  await contentUpdates?.ready()
  // Never commit a successful migration receipt after a failed, cancelled or
  // quitting Host launch.
  if (!shouldContinue()) return
  await writeMigrationHealth(migrationLaunch,'ready','',shouldContinue)
  if (!shouldContinue()) return
  updateCompleted = true
  migrationLaunch = null
  startupMessage = ''
  flushPendingSettings()
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('eduwork:boot-brand', desktopBootBrand())
  desktopPet?.start()
  if (process.platform === 'linux' && app.isPackaged && process.env.APPIMAGE) {
    void installLinuxAppImageEntry({ settings, resources: process.resourcesPath })
      .catch(error => console.warn('Could not register the AppImage desktop entry:', error.code ?? error.name))
  }
  softwareUpdates?.startBackground({ online: () => net.isOnline(), quitting: isQuitting, powerMonitor,
    diagnose: message => desktopHostLog(`[desktop:updates] ${message}\n`) })
  if (portableUpdates) void portableUpdates.action('check-updates-background')
    .then(status => productUpdateObserver.record(status)).catch(()=>{})
}

function savedEduworkStyle() {
  try {
    return JSON.parse(readFileSync(join(app.getPath('userData'), 'visual-style.json'), 'utf8')).style === 'dsh' ? 'dsh' : 'ecnu-liwa'
  } catch { return 'ecnu-liwa' }
}
function persistEduworkStyle(style) {
  const file = join(app.getPath('userData'), 'visual-style.json')
  try {
    writeFileSync(file + '.tmp', JSON.stringify({ style }), { mode: 0o600 })
    renameSync(file + '.tmp', file)
  } catch (error) { console.warn('Could not save desktop visual style:', error.message) }
}
export function attachDockTheme(window) {
  if (process.platform !== 'darwin') return
  let previous
  window.webContents.on('ipc-message', (event, channel, style) => {
    if (channel !== 'eduwork:visual-style' || event.senderFrame !== window.webContents.mainFrame ||
        !window.webContents.getURL().startsWith('dsh-app://app/') || !['dsh', 'ecnu-liwa'].includes(style) || style === previous) return
    const filename = style === 'dsh' ? 'dock-blue-1024.png' : 'dock-red-1024.png'
    const icon = nativeImage.createFromPath(join(app.getAppPath(), '../brand', filename))
    if (icon.isEmpty()) { console.warn('Dock theme icon unavailable: ' + filename); return }
    app.dock.setIcon(icon)
    persistEduworkStyle(style)
    previous = style
  })
}

// Read before the window can be closed; the prepared configuration replaces it.
export function readInitialCloseAction() {
  try { initialCloseAction = loadUserConfig(paths.config).closeAction }
  catch { initialCloseAction = 'tray' }
}
function shouldExitOnClose() { return (user?.closeAction ?? initialCloseAction) === 'exit' }

export async function attachDesktopWindow(window) {
  mainWindow = window
  taskbar.attach(window)
  mainWindowPresented = false
  window.on('show', () => { mainWindowPresented = true })
  window.setTitle(settings.productName)
  window.setIcon(paths.icon)
  attachDockTheme(window)
  window.on('page-title-updated', event => { event.preventDefault(); window.setTitle(settings.productName) })
  const showWindow = attachWindowVisibility({ app, window, isQuitting,
    shouldExit: () => desktopFailureShown || shouldExitOnClose(), hasTray: () => Boolean(tray) })
  const show = () => (updateCompleted || startupMessage) && showWindow()
  const action = value => {
    show()
    if (value !== 'new-session' || window.isDestroyed()) return
    // Only the trusted application renderer receives this fixed action.
    if (!window.webContents.getURL().startsWith('dsh-app://app/')) return
    void window.webContents.executeJavaScript(`(window.__eduworkTrayActions ??= []).push(${JSON.stringify(value)}); window.dispatchEvent(new Event('eduwork:tray-action'));`).catch(() => {})
  }
  const sendSettingsAction = async () => {
    if (window.isDestroyed() || !window.webContents.getURL().startsWith('dsh-app://app/')) return false
    try {
      await window.webContents.executeJavaScript(
        `(window.__eduworkTrayActions ??= []).includes('open-settings') || window.__eduworkTrayActions.push('open-settings'); window.dispatchEvent(new Event('eduwork:tray-action'));`)
      return true
    } catch {
      return false
    }
  }
  const settingsRequest = createSettingsOpenRequest({
    send: sendSettingsAction,
    ready: () => updateCompleted && !window.isDestroyed() && window.webContents.getURL().startsWith('dsh-app://app/'),
  })
  const requestSettings = () => {
    show()
    void settingsRequest.request()
  }
  flushPendingSettings = () => { void settingsRequest.flush() }
  window.webContents.on('did-finish-load', () => { void settingsRequest.flush() })
  // Fixed pet actions for the pet plugin's client in the application page: it
  // opens its settings page or saves the enabled setting, which the Host owns.
  const petAction = value => {
    if (window.isDestroyed() || !window.webContents.getURL().startsWith('dsh-app://app/')) return
    void window.webContents.executeJavaScript(`(window.__eduworkPetActions ??= []).push(${JSON.stringify(value)}); window.dispatchEvent(new Event('eduwork:pet-action'));`).catch(() => {})
  }
  window.on('closed', () => desktopPet?.close())
  const pending = () => taskNotifications?.menu() ?? []
  // Hiding the pet turns its setting off, so Settings always shows the same state.
  const petItem = () => !desktopPet?.available ? [] : desktopPet.shown ? [{ label: '隐藏桌宠', click: () => petAction('hide') }]
    : [{ label: '显示桌宠', click: () => desktopPet.enabled ? desktopPet.retry() : petAction('show') }]
  const pendingItem = items => ({ label: items.length ? `待查看 ${items.length} 项` : '没有待处理事项', enabled: items.length > 0, ...(items.length ? { submenu: items } : {}) })
  petMenu = () => [
    { label: '打开 ' + settings.productName, click: show },
    { label: '新建会话', click: () => action('new-session') },
    pendingItem(pending()),
    { type: 'separator' },
    ...petItem(),
    { label: '桌宠设置', click: () => { show(); petAction('settings') } },
  ]
  try {
    // The 32px monochrome asset is 16pt at Retina scale; macOS supplies the menu bar color.
    const icon = process.platform === 'darwin'
      ? nativeImage.createFromBuffer(readFileSync(join(app.getAppPath(), '../brand/tray-black.png')), { scaleFactor: 2 })
      : nativeImage.createFromPath(join(paths.root, 'resources/brand/icon-32.png'))
    if (process.platform === 'darwin') icon.setTemplateImage(true)
    lifecycle.check()
    if (icon.isEmpty()) throw new Error('No system tray icon available')
    tray = new Tray(icon)
    refreshTray = () => {
      if (!tray) return
      const items = pending()
      tray.setToolTip(settings.productName + (items.length ? ` · ${items.length} 项待查看` : ''))
      if (process.platform === 'darwin') tray.setTitle(items.length ? String(items.length) : '')
      tray.setContextMenu(Menu.buildFromTemplate([
      { label: '打开 ' + settings.productName, click: show },
      { label: '新建会话', click: () => action('new-session') },
      pendingItem(items),
      { type: 'separator' },
      ...petItem(),
      { label: '检查更新', click: () => { show(); void checkProductUpdates() } },
      { label: '设置', click: requestSettings },
      { type: 'separator' },
      { label: '退出 ' + settings.productName, click: () => app.quit() },
      ]))
    }
    refreshTray()
    attachTrayActivation(tray, show)
    tray.on('balloon-click', () => notificationAdapter?.balloonClick())
    tray.on('balloon-closed', () => notificationAdapter?.balloonClosed())
  } catch (error) {
    tray?.destroy(); tray = undefined
    if (isQuitting()) throw error
    console.warn(process.platform === 'darwin'
      ? 'System tray unavailable; use the Dock to reopen the window.'
      : 'System tray unavailable; closing the window will exit.')
  }
}

export function checkProductUpdates() {
 if (!updateCompleted || !mainWindow || mainWindow.isDestroyed()) return
 mainWindow.show();mainWindow.focus()
 return mainWindow.webContents.executeJavaScript("window.dispatchEvent(new Event('eduwork:open-updates'));").catch(()=>{})
}
export function prepareDesktopRecovery() {
  desktopFailureShown = true
  startupMessage = ''
  if (tray) {
    try { if (!tray.isDestroyed?.()) tray.destroy() } catch (error) { desktopHostLog(`[desktop:tray] ${error.message}\n`) }
    tray = undefined
  }
  // Keep the hidden BootPage alive while the native recovery dialog is open.
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide()
}
export async function showDesktopFailure(error, nativeRecovery) {
  if (isQuitting() || desktopFailureShown) return
  desktopFailureShown = true
  startupMessage = ''
  let rolledBack
  try { rolledBack = await contentUpdates?.rollback(error) }
  catch(rollbackError) { error=new Error(`${error.message}\n内容回退状态未能保存：${rollbackError.message}`,{cause:error}) }
  if (isQuitting()) return
  if (rolledBack) {
    // The updater owns this health handshake. Let it roll back the failed
    // candidate instead of starting another candidate before it observes the
    // original process exit.
    if (migrationLaunch?.healthFile) {
      try { await writeMigrationHealth(migrationLaunch, 'failed', '新版未完成启动，旧版数据仍保留') }
      catch (healthError) { error = new Error(`${error.message}\n启动状态未能保存：${healthError.message}`, { cause: error }) }
      if (!isQuitting()) desktopExit.handoff()
      return
    }
    // The automatic recovery restart must surface a cleanup failure instead of
    // silently relaunching, so it does not tolerate resource-only failures.
    const restartFailure = await restartDesktop({ strict: true })
    // A completed quit or one still in progress owns the outcome. A declined or
    // failed attempt leaves the process alive, even when the lifecycle already
    // closed, so it must still expose a recovery entry.
    if (desktopExit.complete || desktopExit.closing) return
    return nativeRecovery(error, restartFailure)
  }
  try { await writeMigrationHealth(migrationLaunch,'failed','新版未完成启动，旧版数据仍保留') }
  catch (healthError) { error = new Error(`${error.message}\n启动状态未能保存：${healthError.message}`, { cause: error }) }
  if (isQuitting()) return
  prepareDesktopRecovery()
  const failure = startupFailureDialog({error,productName:settings.productName,version:settings.productVersion,config:paths.config,logs:paths.logs})
  if (!failure) return nativeRecovery(error)
  let message = failure.options.message
  while (!isQuitting()) {
    const { response } = await dialog.showMessageBox({ ...failure.options, message })
    if (isQuitting()) return
    if (response === 0) { app.quit(); return }
    try {
      if (response === 1) {
        if (failure.needsConfiguration) {
          showRecoveryProgress('首次启动，正在下载并校验发行配置…')
          try { await retryPublisherContent(contentUpdates) } finally { hideRecoveryProgress() }
        }
        if (!isQuitting()) await restartDesktop()
      } else if (failure.needsConfiguration && response === 2) {
        const selected = await dialog.showOpenDialog({ title: '导入发行方提供的离线配置包', properties: ['openFile'], filters: [{ name: '签名内容包', extensions: ['json'] }] })
        if (isQuitting()) return
        if (selected.canceled) continue
        const path = selected.filePaths[0], info = await stat(path)
        if (isQuitting()) return
        if (!info.isFile() || info.size > 24 * 1024 * 1024) throw Error('离线内容包无效或过大')
        const bytes = await readFile(path)
        if (isQuitting()) return
        const requiredContent = contentUpdates.configurationFeed ?? contentUpdates
        await requiredContent.importOffline(bytes, { retryFailed: true })
        if (!isQuitting()) await restartDesktop()
      } else if (response === failure.logsButton && paths.logs) {
        const error = await shell.openPath(paths.logs)
        if (error) throw Error(error)
      } else if (failure.executable && response === 2) {
        const error = await shell.openPath(dirname(failure.executable))
        if (error) throw Error(error)
      } else if (failure.executable && response === 3) {
        clipboard.writeText(failure.diagnostics)
        message = '错误信息已复制，可粘贴给维护人员。'
      }
    } catch (error) {
      if (!isQuitting()) await dialog.showMessageBox({ type: 'error', title: '恢复操作未能完成', message: startupDiagnostic(error).message })
    }
  }
}
