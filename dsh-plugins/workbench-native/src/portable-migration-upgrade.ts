import React from 'react'

const h = React.createElement

export function SameVersionMigration({ migration, run, locked, button, note, progressBar }) {
  const { state, error, failedOperation, retryDownload, downloadedBytes, totalBytes, cancellable } = migration
  const canInstall = state === 'ready' || (state === 'error' && failedOperation === 'install' && !retryDownload)
  const downloading = state === 'downloading'
  const progress = downloading && totalBytes > 0 ? Math.min(100, Math.floor(downloadedBytes / totalBytes * 100)) : undefined
  return h('div', { style: { marginTop: 12 } },
    state === 'available' && h('button', { type: 'button', style: button, disabled: locked,
      onClick: () => run('download-portable-migration') }, '切换到标准安装（需重启一次）'),
    downloading && progressBar('安装包下载进度', progress),
    cancellable && h('button', { type: 'button', style: button, onClick: () => run('cancel-portable-migration') }, '取消下载'),
    state === 'verifying' && h('p', { role: 'status', style: note }, '正在校验安装包…'),
    state === 'applying' && h('p', { role: 'status', style: note }, '正在退出并安装…'),
    state === 'ready' && h('p', { role: 'status', style: note }, '已下载并校验，可以继续使用。'),
    error && h('p', { role: 'alert', style: note }, error),
    canInstall && h('button', { type: 'button', style: button, disabled: locked,
      onClick: () => run('install-portable-migration') }, '立即重启更新'),
    state === 'error' && !canInstall && h('button', { type: 'button', style: button, disabled: locked,
      onClick: () => run('download-portable-migration') }, '重新下载'))
}
