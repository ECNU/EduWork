import { join } from 'node:path'

// Only the product document can acknowledge an import or a release. Ownership
// must be checked again for every message, including after a renderer reload.
export function connectDesktopFrames({ app, ipcMain, ipc, getWindow, owner, createDesktopSharedTextures,
  platform = process.platform, arch = process.arch }) {
  if (!createDesktopSharedTextures || (platform !== 'win32' && platform !== 'darwin')) return undefined
  // The shell is loose in resources/app even when the product Runtime is in ASAR.
  const root = app.getAppPath()
  const textures = createDesktopSharedTextures(root, getWindow)
  const accept = (event, id) => {
    if (!Number.isSafeInteger(id) || id < 1) return false
    try { return owner(event) === getWindow() } catch { return false }
  }
  const imported = (event, id, result) => {
    if (accept(event, id)) textures.rendererImported(id, result)
  }
  const released = (event, id) => {
    if (accept(event, id)) textures.rendererReleased(id)
  }
  const reset = options => {
    void textures.reset(options).catch(() => console.warn('Desktop frame reset failed'))
  }
  const resetPage = () => reset()
  const gpuExit = (_event, details) => {
    if (details.type === 'GPU') reset({ gpuProcessGone: true })
  }
  ipcMain.on(ipc.sharedTextureImported, imported)
  ipcMain.on(ipc.sharedTextureReleased, released)
  app.on('child-process-gone', gpuExit)
  let dispose
  return {
    hostOptions: {
      frameReceiverPath: join(root, 'lib/native', `${platform}-${arch}`, 'frame-forwarding.node'),
      channels: [textures.channel],
    },
    attach(window) {
      // Same-document navigations retain the renderer's texture leases.
      window.webContents.on('did-navigate', resetPage)
      window.webContents.on('render-process-gone', resetPage)
      window.once('closed', resetPage)
    },
    detach() {
      ipcMain.removeListener(ipc.sharedTextureImported, imported)
      ipcMain.removeListener(ipc.sharedTextureReleased, released)
      app.removeListener('child-process-gone', gpuExit)
    },
    // A graceful update stop can be followed by the backend controller's stop.
    // Cleanup of this optional service must not mask the actual Host stop error.
    disposeHost() {
      return dispose ??= textures.dispose().catch(() => console.warn('Desktop frame cleanup failed'))
    },
  }
}
