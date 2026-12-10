// Both updates and Wails imports acknowledge startup through the same health
// handshake. Its presence alone does not mean that historical data is copied.
export function startupLaunchMessage(launch) {
  switch (launch?.kind) {
    case 'electron-update-v1': return '正在完成更新，启动本地服务…'
    case 'legacy-wails-v1':
    case 'wails-host-v1': return '正在迁移旧版历史数据…'
    default: return ''
  }
}

// Hiding the application before its first window must also survive Host readiness.
export function shouldPresentMainWindow({ presented, appHidden, startupFailure, quitting, recoveryActive, destroyed, startupWindowPresent }) {
  return !presented && !appHidden && !startupFailure && !quitting && !recoveryActive && !destroyed && !startupWindowPresent
}
