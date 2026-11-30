const { contextBridge, ipcRenderer } = require('electron')
// This partition gets no desktop preload, filesystem API, token or Host URL.
const argument = process.argv.find(value => value.startsWith('--eduwork-embedded='))
try {
  const spec = JSON.parse(decodeURIComponent(argument.slice('--eduwork-embedded='.length)))
  if (process.isMainFrame && location.origin === spec.origin && location.pathname === spec.pathname && location.hash === spec.hash) {
    contextBridge.exposeInMainWorld(spec.bridgeName, Object.freeze({ postMessage(value) {
      const text = typeof value === 'string' ? value : JSON.stringify(value)
      if (typeof text === 'string' && text.length <= 8192) ipcRenderer.send('eduwork:embedded:message', text)
    } }))
  }
} catch { /* Unconfigured or foreign documents receive no bridge. */ }
