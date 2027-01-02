// Apply only to byte-verified rc.2 inputs. Desktop mechanics remain upstream;
// edition account, update and recovery policy are composed by native-desktop.
export function adaptNativeDesktopSource(file, source) {
  const replace = (from, to) => {
    if (source.split(from).length !== 2) throw new Error(`Native desktop anchor changed in ${file}: ${from.slice(0, 80)}`)
    source = source.replace(from, to)
  }
  if (file === 'apps/desktop/src/main.ts') {
    const start = source.indexOf('function createWindow(')
    const end = source.indexOf('\nasync function main()', start)
    if (start < 0 || end < 0) throw new Error('Official window factory boundary changed')
    // Extract the official platform window factory, not its DeepSeek account,
    // installer or profile ownership. Its input file hash is in the receipt.
    source = `import { BrowserWindow, Menu, nativeTheme, shell } from 'electron'
import type { MenuItemConstructorOptions } from 'electron'
import { DESKTOP_IPC, SCHEME } from './ipc.ts'
import { WINDOWS_TITLEBAR_HEIGHT } from './windows-layout.ts'
import { resolveDesktopLocale } from './locale.ts'
import { app } from 'electron'
const chromeFallbackFill = () => nativeTheme.shouldUseDarkColors ? '#1b1b1c' : '#f9fafb'
export ${source.slice(start, end)}
`
    replace('function createWindow(preload: string, show = false, primary = false)',
      'function createWindow(preload: string, show = false, primary = false, currentDesktopLocale = () => resolveDesktopLocale(app.getLocale()))')
    // Match only the handler. Platform blocks following it belong to the
    // official window factory, including Windows/macOS fullscreen events.
    replace(`  window.webContents.setWindowOpenHandler(({ url }) => {
    if (['http:', 'https:'].includes(new URL(url).protocol)) void shell.openExternal(url)
    return { action: 'deny' }
  })\n`, '')
    const navigation = source.slice(source.indexOf("  window.webContents.on('will-navigate'"), source.indexOf('  return window'))
    replace(navigation, '')
  }
  if (file.endsWith('/preload-app.ts')) {
    // The settings UI registers its channel picker only when this bridge is
    // exposed. EduWork manages channels in its own software update panel.
    replace('function createProductApi(): DshDesktopProductApi {', `function createProductApi() {
  const api = createUpstreamProductApi()
  const { channels: _upstreamChannels, ...updates } = api.updates
  return { ...api, updates }
}

function createUpstreamProductApi(): DshDesktopProductApi {`)
    replace("import { PLATFORM_IPC } from './platform-ipc.ts'\n", '')
    replace("import { installMandatoryUpdateOverlay } from './preload-mandatory-overlay.ts'\n", '')
    replace("  if (process.platform === 'win32') installMandatoryUpdateOverlay()\n", '')
    const onboarding = source.slice(source.indexOf("  contextBridge.exposeInMainWorld('dshOnboarding'"), source.indexOf('  ipcRenderer.on(DESKTOP_IPC.enterWorkspace'))
    replace(onboarding, '')
    const platform = source.slice(source.indexOf("  contextBridge.exposeInMainWorld('dshPlatform'"), source.indexOf('\n}\n\nmarkDocumentPlatform()'))
    replace(platform, '')
  }
  if (file.endsWith('/microphone-permissions.ts')) {
    // Keep the official main-frame/audio/OS checks, with the product's deny
    // default. Clipboard writes are the one required non-media permission.
    replace("if (permission !== 'media') return true", "if (permission !== 'media') return permission === 'clipboard-sanitized-write' && contents === primary() && details.isMainFrame && applicationFrame(origin)")
    replace("if (permission !== 'media') { callback(true); return }", "if (permission !== 'media') { callback(permission === 'clipboard-sanitized-write' && contents === primary() && details.isMainFrame && applicationFrame(details.requestingUrl)); return }")
  }
  if (file.endsWith('/fatal-recovery.ts')) {
    // Disabling all plugins also disables this distribution's essential login,
    // Studio and service adapters. Offer restart/exit, not that destructive path.
    if (source.includes('const actions: RecoveryAction[]')) {
      // 0.4 maps responses through this list, including credential recovery and reporting.
      replace("kind === 'address-in-use' ? ['exit', 'restart'] : ['exit', 'restart', 'disable-plugins']", "['exit', 'restart']")
    } else {
      replace(': [messages.exitApplication, messages.restartApplication, messages.disableThirdPartyPlugins]', ': [messages.exitApplication, messages.restartApplication]')
    }
  }
  if (file.endsWith('/quit-confirmation.ts')) {
    // Host inspection errors can contain private configuration values.
    replace("await inspection.catch((error: unknown) => {\n      console.warn('desktop quit: task inspection unavailable', error)",
      "await inspection.catch(() => {\n      console.warn('desktop quit: task inspection unavailable')")
  }
  if (file === 'apps/desktop/src/ipc.ts') {
    replace("  readonly percent?: number\n  readonly failedOperation?: 'check' | 'download' | 'install'", "  readonly percent?: number\n  readonly downloadedBytes?: number\n  readonly totalBytes?: number\n  readonly failedOperation?: 'check' | 'download' | 'install'")
  }
  if (file === 'apps/desktop/src/updates/electron-updater/channel.ts') {
    // DSH 0.2 only has nightly for previews. On 0.3 keep nightly separate from dev.yml.
    if (source.includes("'develop'")) {
      replace("channel: 'nightly' | 'stable' | 'develop')", "channel: 'nightly' | 'stable' | 'develop', names?: Readonly<Record<string, string>>)")
      replace('updater.channel = channel', "updater.channel = names ? names[channel] : { stable: 'latest', develop: 'dev', nightly: 'nightly' }[channel]")
      replace('updater.allowPrerelease = true', "updater.allowPrerelease = channel !== 'stable'")
    } else {
      replace('updater.channel = channel', "updater.channel = channel === 'stable' ? 'latest' : 'dev'")
      replace('updater.allowPrerelease = true', "updater.allowPrerelease = channel === 'nightly'")
    }
  }
  if (file === 'apps/desktop/src/updates/electron-updater/http-executor.ts') {
    // Keep rollout selection local. Retire this override when the updater can omit the header itself.
    const executor = 'export class DesktopUpdateHttpExecutor extends ElectronHttpExecutor {'
    replace(executor, `${executor}
  override createRequest(...args: Parameters<ElectronHttpExecutor['createRequest']>): ClientRequest {
    const request = super.createRequest(...args)
    request.removeHeader('x-user-staging-id')
    return request
  }
`)
  }
  if (file === 'apps/desktop/src/updates/electron-updater/discard.ts') {
    // A retry keeps the checked feed target. Channel changes still retire it.
    replace('discardDesktopUpdate(updater: AppUpdater)', 'discardDesktopUpdate(updater: AppUpdater, keepTarget = false)')
    replace('  internal.updateInfoAndProvider = null', '  if (!keepTarget) internal.updateInfoAndProvider = null')
  }
  if (file === 'apps/desktop/src/update-coordinator.ts') {
    // DSH 0.3's feed extension only accepts generic servers and adds device
    // headers. Keep its HTTP executor, but let electron-updater read app-update.yml.
    if (source.includes('installDesktopUpdateProvider')) {
      replace("import { installDesktopUpdateProvider } from './updates/electron-updater/provider.ts'\n", '')
      const registration = source.match(/^      installDesktopUpdateProvider\(updater, \(\) => \{\n(?: {8}.*\n)+      \}\)\n/m)
      if (!registration) throw new Error('Native desktop update provider registration changed')
      replace(registration[0], '')
      // Keep DSH's channel state, cancellation and downgrade policy. The
      // optional last argument only controls static manifest routing.
      replace('      readonly bundledDshVersion?: string\n    },', `      readonly bundledDshVersion?: string
    },
    private readonly installedChannels?: {
      names: Readonly<Record<string, string>>
      accepts: (channel: string, version: string) => boolean
    },`)
      const select = 'selectUpdateChannel(this.updater, channel)'
      if (source.split(select).length !== 3) throw new Error('Native desktop channel selection changed')
      source = source.replaceAll(select, 'selectUpdateChannel(this.updater, channel, this.installedChannels?.names)')
      // GenericProvider does not filter prereleases on allowPrerelease alone.
      replace('this.release = result.isUpdateAvailable && gt(version, this.currentVersion())',
        'this.release = result.isUpdateAvailable && gt(version, this.currentVersion()) && (this.installedChannels?.accepts(this.channel, version) ?? true)')
    }
    replace('this.setState({ phase: percent >= 100 ? \'verifying\' : \'downloading\', ...this.target(), percent })', 'this.setState({ phase: percent >= 100 ? \'verifying\' : \'downloading\', ...this.target(), percent, downloadedBytes: progress.transferred, totalBytes: progress.total })')
    replace('    this.disposed = true\n    this.updater.off(\'download-progress\', this.onProgress)', '    this.disposed = true\n    this.cancellation?.cancel()\n    this.updater.off(\'download-progress\', this.onProgress)')
    // Allow product preflight (Windows NSIS or Linux AppImage) to return a
    // vanished or corrupt package to available so the user can re-download.
    const installCatch = "        if (this.current.phase === 'error' && this.current.failedOperation === 'install') return this.current"
    replace(installCatch, `        if (error instanceof Error && 'redownload' in error && error.redownload === true) {
          await discardDesktopUpdate(this.updater, true)
          this.release = { kind: 'checked', version }
          return this.setState({ phase: 'available', version, message: error.message })
        }
${installCatch}`)
    // Non-silent mode keeps NSIS installation progress visible.
    replace('this.updater.quitAndInstall(true, true)', 'this.updater.quitAndInstall(false, true)')
  }
  return source
}
