import React from 'react'

const h = React.createElement
const defaultSuccess = 'var(--dsw-alias-state-success-primary, #3f9b62)'
const defaultDanger = 'var(--dsw-alias-state-error-primary, #a82332)'
const defaultDisabled = { opacity: 0.5, cursor: 'default' }
const defaultDot = color => h('span', { 'aria-hidden': true, style: { width: 6, height: 6, borderRadius: '50%', background: color, flexShrink: 0, display: 'inline-block' } })
const defaultSize = n => n < 1048576 ? Math.ceil(Math.max(0, n || 0) / 1024) + ' KB' : (Math.max(0, n || 0) / 1048576).toFixed(1) + ' MB'

export function SameVersionMigration({
  migration, run, locked, button, primary = button, disabledStyle = defaultDisabled, note, row,
  border = 'var(--dsw-alias-border-l2, #ddd)', secondary = 'var(--dsw-alias-label-secondary, #777)',
  success = defaultSuccess, danger = defaultDanger, statusDot = defaultDot, size = defaultSize, progressBar,
}) {
  const { state, error, failedOperation, retryDownload, downloadedBytes, totalBytes, cancellable, version } = migration
  const canInstall = state === 'ready' || (state === 'error' && failedOperation === 'install' && !retryDownload)
  const downloading = state === 'downloading'
  const progress = downloading && totalBytes > 0 ? Math.min(100, Math.floor(downloadedBytes / totalBytes * 100)) : undefined
  const expanded = state !== 'available'
  const progressRow = row || { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16 }
  const actionRow = { display: 'flex', justifyContent: 'flex-end', flexWrap: 'wrap' as const, gap: 8, marginTop: 12 }
  const btnStyle = style => locked ? { ...style, ...disabledStyle } : style
  return h('div', { 'data-portable-migration': true, style: expanded ? { borderBottom: `1px solid ${border}`, paddingBottom: 12 } : undefined },
    h('div', { 'data-update-row': true, style: expanded ? { borderBottom: 'none' } : undefined },
      h('div', { style: { minWidth: 0, flex: '1 1 220px' } }, '切换到标准安装版',
        h('p', { style: note }, '版本号不变，原便携目录会保留。若安装版已有数据，需在启动时选择如何处理，数据不会自动合并。')),
      state === 'available' && h('button', { type: 'button', style: btnStyle(primary), disabled: locked,
        onClick: () => run('download-portable-migration') }, '下载安装器')),
    downloading && h('div', null,
      progressBar('安装包下载进度', progress),
      h('div', { style: { ...progressRow, flexWrap: 'wrap', gap: '4px 12px', marginTop: 6, fontSize: 12, color: secondary, fontVariantNumeric: 'tabular-nums' } },
        h('span', { style: { minWidth: 0, overflowWrap: 'anywhere' } }, version ? `正在下载 ${version} 标准安装器` : '正在下载标准安装器'),
        h('span', { style: { flexShrink: 0 } }, progress !== undefined ? `${size(downloadedBytes)} / ${size(totalBytes)} · ${progress}%` : '后台下载中…')),
      h('p', { style: note }, '下载期间可以继续对话，关闭此面板不影响下载。')),
    (state === 'verifying' || state === 'applying') && h('div', null,
      progressBar(state === 'verifying' ? '安装包校验进度' : '安装准备进度', undefined),
      h('p', { role: 'status', style: { ...note, marginTop: 8 } }, state === 'verifying' ? '正在校验安装包…' : '正在退出并切换到标准安装版…')),
    cancellable && h('div', { style: { ...actionRow, marginTop: 10 } },
      h('button', { type: 'button', style: button, onClick: () => run('cancel-portable-migration') }, '取消下载')),
    state === 'ready' && h('div', { style: { marginTop: 10, padding: 11, border: `1px solid ${border}`, borderRadius: 10 } },
      h('p', { role: 'status', style: { margin: 0, fontSize: 12, display: 'flex', alignItems: 'center', gap: 6 } },
        statusDot(success), version ? `版本 ${version} 标准安装版已下载并校验。` : '标准安装版已下载并校验。'),
      h('p', { style: { ...note, marginTop: 2 } }, '可以继续使用便携版。切换前，请先完成正在运行的任务。'),
      h('div', { style: actionRow },
        h('button', { type: 'button', style: btnStyle(primary), disabled: locked, onClick: () => run('install-portable-migration') }, '重启并切换'))),
    state === 'error' && h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px 12px', marginTop: 10 } },
      error ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flex: '1 1 200px' } },
        statusDot(danger), h('p', { role: 'alert', style: { ...note, margin: 0, color: danger, overflowWrap: 'anywhere' } }, error)) : h('span', null),
      canInstall
        ? h('button', { type: 'button', style: { ...btnStyle(primary), flexShrink: 0 }, disabled: locked, onClick: () => run('install-portable-migration') }, '重启并切换')
        : h('button', { type: 'button', style: { ...btnStyle(button), flexShrink: 0 }, disabled: locked, onClick: () => run('download-portable-migration') }, '重新下载')))
}
