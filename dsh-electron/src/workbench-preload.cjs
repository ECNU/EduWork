// Only the trusted application main frame receives the desktop workbench IPC;
// the main process verifies the sender window and frame again.
if (process.isMainFrame && location.protocol === 'dsh-app:' && location.host === 'app') {
  const { contextBridge, ipcRenderer } = require('electron')
  contextBridge.exposeInMainWorld('eduworkDesktop', {
    workbench: action => ipcRenderer.invoke('eduwork:workbench', action),
    onHostStopping: listener => {
      const handle = (_event, reason) => listener(reason)
      ipcRenderer.on('eduwork:host-stopping', handle)
      return () => { ipcRenderer.off('eduwork:host-stopping', handle) }
    },
  })
}
