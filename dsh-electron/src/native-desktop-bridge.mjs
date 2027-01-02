import { app, dialog, ipcMain, Menu, nativeTheme, session } from 'electron'
import { DESKTOP_IPC, assertDesktopSender } from './ipc.ts'
import { DesktopBrowserGuests } from './browser-guests.ts'
import { installMicrophonePermissions } from './microphone-permissions.ts'
import { installDesktopShortcuts } from './keyboard.ts'
import { resolveDesktopLocale, resolveDesktopStartupLocale } from './locale.ts'
import { brandDesktopLocale } from './desktop-locale.mjs'
import { readDesktopLocaleCache, writeDesktopLocaleCache } from './locale-cache.ts'
import { installFileActions } from './file-actions.ts'
import { installDesktopFileDrag } from './file-drag.ts'
import { desktopEditMenu, desktopViewMenu, setDesktopApplicationMenu } from './desktop-menu.mjs'
import { SIDEBAR_BROWSER_IPC } from './sidebar-browser.mjs'
import { attachSidebarBrowserMenu } from './sidebar-browser-menu.mjs'
import { watchUpdateDocument } from './update-observer.mjs'
import { connectDesktopFrames } from './desktop-frames.mjs'

export const USER_GUIDE_ROUTE = '/eduwork-user-guide'
export const USER_GUIDE_EVENT = 'eduwork:open-user-guide'
export const WORKBENCH_IPC = Object.freeze({
  workbench: 'eduwork:workbench',
  hostStopping: 'eduwork:host-stopping',
})
export const WORKBENCH_ACTIONS = Object.freeze([
  'status', 'check-updates', 'diagnostics', 'download-update', 'schedule-update', 'install-update',
  'use-stable-updates', 'use-development-updates', 'download-content-update', 'restart-content-update',
  'enable-automatic-download', 'disable-automatic-download', 'enable-software-updates', 'disable-software-updates',
  'download-portable-migration', 'install-portable-migration', 'cancel-portable-migration',
])

// Only main-process collaborators cross this composition boundary. Host launch
// credentials never become a renderer API or a browser guest's session cookie.
export function installNativeDesktopBridge({ getHost, waitForHost, getWindow, reportFatal, onBootFailure, checkUpdates, updates, workbench, pickDirectory, bootBrand, bootHint, sidebarBrowser, createDesktopSharedTextures }) {
  const userData = app.getPath('userData')
  const languages = app.getPreferredSystemLanguages()
  // The Host may be unavailable at startup; reuse the last language confirmed
  // by settings or the owned renderer, as locked upstream does.
  const cachedLocale = readDesktopLocaleCache(userData)
  let locale = cachedLocale === undefined ? resolveDesktopStartupLocale(null, languages) : resolveDesktopLocale(cachedLocale)
  const owner = event => {
    const window = getWindow()
    assertDesktopSender(event, ['app'])
    if (!window || window.isDestroyed() || event.sender !== window.webContents
      || event.senderFrame !== window.webContents.mainFrame) throw new Error('Rejected desktop command')
    return window
  }
  const frames = connectDesktopFrames({ app, ipcMain, ipc: DESKTOP_IPC, getWindow, owner, createDesktopSharedTextures })
  const guests = new DesktopBrowserGuests(() => getHost()?.origin)
  installFileActions(owner, () => getHost()?.origin)
  const disposeFileDrags = installDesktopFileDrag(owner, (address, signal) => {
    const host = getHost()
    if (!host) return Promise.reject(new Error('File drag Host unavailable'))
    return host.resolveDragResource(address, signal)
  })
  // Boot and locale requests start before the Host exists now. They join the
  // one startup attempt, then revalidate that the waiting frame still owns it.
  const currentHost = async event => {
    owner(event)
    if (waitForHost) await waitForHost()
    owner(event)
    const host = getHost()
    if (!host) throw new Error('Desktop Host is unavailable')
    return host
  }
  // An edition plugin may serve a user guide at USER_GUIDE_ROUTE; the page opens
  // it on the USER_GUIDE_EVENT window event. The item appears only once the Host
  // has confirmed the route, so editions without a guide show no dead entry.
  let userGuide = false
  // Both official sidebar locations share one presentation source. The bridge
  // only observes status; installation still goes through checkUpdates().
  let updateBinding
  const releaseUpdates = () => {
    updateBinding?.release()
    updateBinding = undefined
  }
  const ensureUpdateBinding = window => {
    if (!updates) return undefined
    if (updateBinding?.window !== window) {
      updateBinding?.dispose()
      updateBinding = watchUpdateDocument({ window, updates, getWindow,
        send: presentation => window.webContents.send(DESKTOP_IPC.updatesPresentation, presentation) })
    }
    return updateBinding
  }
  const bindUpdates = window => {
    const binding = ensureUpdateBinding(window)
    if (!binding) return
    // The official source asks once per document. Rebind so a missed
    // navigation event cannot inherit the previous document's delivery state.
    binding.release()
    binding.bind()
  }
  const chinese = () => /[\u4e00-\u9fff]/u.test(locale.messages.quit ?? '')
  const openUserGuide = () => {
    const window = getWindow()
    if (!window || window.isDestroyed()) return
    window.show(); window.focus()
    void window.webContents.executeJavaScript(`window.dispatchEvent(new Event(${JSON.stringify(USER_GUIDE_EVENT)}))`).catch(() => {})
  }
  const applicationItems = () => [
    { role: 'about', label: locale.messages.aboutMenu.replaceAll('DeepSeek Harness', app.getName()) },
    { type: 'separator' },
    ...(userGuide ? [{ label: locale.messages.userGuide ?? (chinese() ? '使用教程' : 'User Guide'), click: openUserGuide }] : []),
    { label: locale.messages.checkUpdatesMenu, click: () => void Promise.resolve().then(checkUpdates).catch(error => dialog.showErrorBox(app.getName(), error.message)) },
    { type: 'separator' },
    ...(process.platform === 'darwin' ? [
      { role: 'hide', label: locale.messages.hideApplication.replaceAll('DeepSeek Harness', app.getName()) },
      { role: 'hideOthers', label: locale.messages.hideOtherApplications },
      { role: 'unhide', label: locale.messages.showAllApplications },
      { type: 'separator' },
    ] : []),
    { role: 'quit', label: locale.messages.quit },
  ]
  const refreshMenu = () => setDesktopApplicationMenu(Menu.buildFromTemplate([
    { label: app.getName(), submenu: applicationItems() },
    shortcuts.fileMenu(locale.messages), desktopEditMenu(locale), desktopViewMenu(locale),
    ...(process.platform === 'darwin' ? [{ role: 'windowMenu' }] : []),
  ]))
  const shortcuts = installDesktopShortcuts(getWindow, app.getPath('userData'),
    process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux', refreshMenu,
    () => ({ revision: 0, blocked: false }))
  ipcMain.handle(DESKTOP_IPC.directoryPick, event => { owner(event); return pickDirectory() })
  installMicrophonePermissions(session.defaultSession, () => getWindow()?.webContents)
  ipcMain.handle(DESKTOP_IPC.boot, async event => {
    const host = await currentHost(event)
    return host.boot()
  })
  ipcMain.handle(DESKTOP_IPC.bootFailed, (event, message) => {
    owner(event)
    if (typeof message !== 'string') throw new Error('Invalid boot diagnostic')
    const error = new Error(message.slice(0, 4000))
    if (onBootFailure) { onBootFailure(error); return }
    reportFatal(error, 'web-boot')
  })
  ipcMain.on('eduwork:boot-brand', event => {
    // Product name and a packaged PNG only; never expose Host state or paths.
    let value = ''
    try {
      const window = getWindow()
      if (window && !window.isDestroyed() && event.sender === window.webContents
        && event.senderFrame === event.sender.mainFrame && typeof bootBrand === 'function') value = bootBrand()
    } catch { /* A label failure must never block the page. */ }
    event.returnValue = value
  })
  ipcMain.on('eduwork:boot-hint', event => {
    // Fixed advice and the local log folder only; never Host state.
    let value = ''
    try {
      const window = getWindow()
      if (window && !window.isDestroyed() && event.sender === window.webContents
        && event.senderFrame === event.sender.mainFrame && typeof bootHint === 'function') value = bootHint(locale.id)
    } catch { /* A hint failure must never block the page. */ }
    event.returnValue = value
  })
  // Each workspace's partition, as DSH reserves it, for clearing what the Sidebar browser keeps.
  ipcMain.handle(DESKTOP_IPC.browserAcquire, (event, workspace) => {
    owner(event)
    const reservation = guests.acquire(event.sender, workspace)
    sidebarBrowser.data.reserved(reservation.partition)
    return reservation
  })
  ipcMain.handle(DESKTOP_IPC.browserRelease, (event, lease) => { owner(event); return guests.release(event.sender, lease) })
  ipcMain.on(SIDEBAR_BROWSER_IPC.bind, (event, guestId, sessionId, tabId) => {
    try { void sidebarBrowser.bind(owner(event), guestId, sessionId, tabId).catch(() => {}) } catch { /* Not the application page. */ }
  })
  ipcMain.on(SIDEBAR_BROWSER_IPC.opened, (event, request, result) => {
    try { owner(event) } catch { return }
    sidebarBrowser.opened(request, result)
  })
  ipcMain.handle(SIDEBAR_BROWSER_IPC.clearData, event => sidebarBrowser.data.confirmAll(owner(event), locale)
    .catch(error => { dialog.showErrorBox(app.getName(), error.message); return false }))
  ipcMain.on(SIDEBAR_BROWSER_IPC.width, (event, guestId, desktop, width, request) => {
    try { sidebarBrowser.widthShown(owner(event), guestId, desktop, width, request) } catch { /* Not the application page. */ }
  })
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ['ws://127.0.0.1/*'] }, (details, callback) => {
    callback(getHost()?.socketHeaders(details, getWindow()?.webContents.id) ?? {})
  })
  ipcMain.handle(DESKTOP_IPC.localeBootstrap, async event => {
    const host = await currentHost(event)
    const preference = await host.readLocalePreference()
    locale = resolveDesktopStartupLocale(preference, languages)
    writeDesktopLocaleCache(userData, locale.id)
    refreshMenu()
    return { languages, preference }
  })
  ipcMain.on(DESKTOP_IPC.localeChanged, (event, next) => {
    try { owner(event) } catch { return }
    if (typeof next !== 'string') return
    locale = resolveDesktopStartupLocale(next, languages)
    writeDesktopLocaleCache(userData, locale.id)
    refreshMenu()
  })
  ipcMain.on(DESKTOP_IPC.nativeThemeSet, (event, source) => {
    try { owner(event) } catch { return }
    if (['light', 'dark', 'system'].includes(source)) nativeTheme.themeSource = source
  })
  // The product's update settings remain authoritative. This upstream header
  // action opens that existing updater; it does not start a second installer.
  ipcMain.handle(DESKTOP_IPC.updatesStatus, event => {
    const window = owner(event)
    if (!updates) return { phase: 'idle' }
    bindUpdates(window)
    // A reloaded renderer asks once; do not hand it a stale pre-reload snapshot.
    return updates.presentation(true)
  })
  ipcMain.handle(DESKTOP_IPC.updatesOpen, event => { owner(event); return checkUpdates() })
  ipcMain.handle(WORKBENCH_IPC.workbench, (event, action) => {
    owner(event)
    if (typeof action !== 'string' || !WORKBENCH_ACTIONS.includes(action)) throw new Error('Invalid desktop action')
    if (!workbench) throw new Error('桌面服务尚未就绪，请稍后重试。')
    return workbench(action)
  })
  if (process.platform === 'win32') {
    ipcMain.on(DESKTOP_IPC.windowsAppearance, (event, _language, color, symbolColor) => {
      let window
      try { window = owner(event) } catch { return }
      // Document lang is English before the Host locale bootstrap. Only
      // localeBootstrap/localeChanged own the shell language, matching upstream.
      const validColor = value => typeof value === 'string' && /^(?:#[\da-f]{3,8}|rgba?\([\d.,%\s]+\))$/iu.test(value)
      if (validColor(color) && validColor(symbolColor)) window.setTitleBarOverlay({ color, symbolColor })
    })
    ipcMain.handle(DESKTOP_IPC.windowsMenu, (event, name, x, y) => {
      const window = owner(event)
      if (!['application', 'edit'].includes(name) || !Number.isFinite(x) || !Number.isFinite(y)
        || x < 0 || y < 0 || x > 100000 || y > 100000) throw new Error('Invalid menu request')
      const items = name === 'application' ? applicationItems() : [
        ['undo', 'Z'], ['redo', 'Y'], null,
        ['cut', 'X'], ['copy', 'C'], ['paste', 'V'], ['delete', 'Delete'], null, ['selectAll', 'A'],
      ].map(item => item ? {
        label: locale.messages[item[0]],
        ...(item[0] === 'delete' ? {} : { accelerator: `Ctrl+${item[1]}` }),
        click: () => shortcuts.sendEditingKey(item[1], item[0] === 'delete' ? [] : ['control']),
      } : { type: 'separator' })
      const zoom = window.webContents.getZoomFactor()
      return new Promise(resolve => Menu.buildFromTemplate(items).popup({ window, x: Math.round(x * zoom), y: Math.round(y * zoom), callback: resolve }))
    })
  }
  refreshMenu()
  return {
    // locale.ts also runs in the sandboxed preload: brand only at this
    // main-process boundary, never import electron.app into shared locale code.
    locale: () => brandDesktopLocale(locale, app.getName()),
    async probeUserGuide() {
      if (waitForHost) await waitForHost()
      const response = await getHost()?.fetch(new Request(`dsh-app://app${USER_GUIDE_ROUTE}/`, { method: 'HEAD' })).catch(() => null)
      const available = response?.ok === true
      if (available !== userGuide) { userGuide = available; refreshMenu() }
      return available
    },
    frames,
    attach(window) {
      frames?.attach(window)
      guests.bind(window, (guest, lease) => {
        const releaseShortcuts = shortcuts.attachGuest(window, guest, lease)
        const releaseData = sidebarBrowser.data.attach(guest)
        const clearSite = () => void sidebarBrowser.data.confirmSite(window, locale, guest).catch(error => dialog.showErrorBox(app.getName(), error.message))
        const releaseMenu = attachSidebarBrowserMenu(window, guest, () => locale, { byAgent: () => sidebarBrowser.byAgent(guest),
          desktopWidth: () => sidebarBrowser.desktopWidth(guest), chooseWidth: desktop => sidebarBrowser.chooseWidth(guest, desktop), website: () => sidebarBrowser.website(guest), clearSite })
        return () => { releaseShortcuts(); releaseData(); releaseMenu() }
      })
      // After bind, which replaces a guest's preferences: Sidebar pages paint
      // the browser's own background, as in Chrome, rather than letting the
      // application show through, so the Agent's screenshots show what the user sees.
      window.webContents.on('will-attach-webview', (_event, preferences) => { preferences.transparent = false })
      // The Sidebar ignores a load another navigation replaced (net::ERR_ABORTED),
      // but the error's code does not reach the renderer, and Electron also fails
      // a load with that abort of the page it replaced. Either way the Sidebar
      // would report a page failed that the user or the Agent navigated away from.
      window.webContents.on('did-attach-webview', (_event, guest) => {
        const loadURL = guest.loadURL.bind(guest)
        guest.loadURL = (...args) => loadURL(...args).catch(error => { if (error.errno !== -3) throw error })
      })
      shortcuts.attach(window)
      // Watch this document now; the first status request binds a fresh
      // presentation subscription. A reload releases it for the next document.
      ensureUpdateBinding(window)
      window.once('closed', releaseUpdates)
    },
    disposeFileDrags,
    dispose() { frames?.detach(); updateBinding?.dispose(); updateBinding = undefined; shortcuts.dispose(); updates?.dispose() },
  }
}
