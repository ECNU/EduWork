function displayProgress({ copied, total } = {}) {
  if (Number.isSafeInteger(copied) && Number.isSafeInteger(total) && copied > 0 && copied < total) {
    return { copied, total, label: '正在复制文件', count: `${copied} / ${total}` }
  }
  return { label: copied === undefined ? '正在检查原有数据…' : '正在校验迁移完整性…' }
}

export function migrationProgressPage(progress, dark = false) {
  const { copied, total, label, count = '' } = displayProgress(progress)
  const attributes = total ? ` max="${total}" value="${copied}"` : ''
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>迁移 EduWork 数据</title>
<style>
${import.meta.migrationStyles ?? ''}
/* The DSH dialog occupies its own window during bootstrap, without a workbench backdrop. */
body { margin: 0; background: var(--dsw-alias-bg-layer-1); -webkit-app-region: drag; }
body::before { display: none; }
main { width: 100%; max-height: 100vh; border-radius: 0; }
#status { display: flex; justify-content: space-between; font-size: 13px; font-variant-numeric: tabular-nums; }
#progress { --dsw-alias-button-primary-fill: var(--dsw-alias-trajectory-accent); height: 6px; margin-top: 8px; border-radius: 4px; overflow: hidden; }
#progress:indeterminate { background: linear-gradient(var(--dsw-alias-button-primary-fill) 0 0) center / 30% 100% no-repeat; }
@media (prefers-reduced-motion: no-preference) {
  #progress:indeterminate { animation: scan 1.3s ease-in-out infinite alternate; }
  @keyframes scan { from { background-position: left; } to { background-position: right; } }
}
</style>
<body${dark ? ' data-ds-dark-theme' : ''}>
<main><header><h1>迁移到标准安装版</h1></header>
<p>原便携目录保持不变，完成后将自动打开工作台。</p>
<label id="status" for="progress"><span aria-live="polite">${label}</span><span>${count}</span></label>
<progress id="progress"${attributes}></progress>
</main></body></html>`
}

export async function withMigrationProgress(BrowserWindow, run, dark) {
  const window = new BrowserWindow({ width: 420, height: 168, frame: false, show: false, resizable: false, closable: false,
    autoHideMenuBar: true, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, partition: 'eduwork-first-run' } })
  try {
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('will-navigate', event => event.preventDefault())
    await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(migrationProgressPage(undefined, dark))}`)
    window.show()
    window.setProgressBar(2)
    return await run(progress => {
      if (window.isDestroyed()) return
      const { copied, total, label, count = '' } = displayProgress(progress)
      window.setProgressBar(total ? copied / total : 2)
      void window.webContents.executeJavaScript(`{
        const progress = document.querySelector('progress');
        const status = document.querySelector('label');
        const phase = ${JSON.stringify(label)};
        if (status.firstChild.textContent !== phase) status.firstChild.textContent = phase;
        status.lastChild.textContent = ${JSON.stringify(count)};
        ${total ? `progress.max = ${total}; progress.value = ${copied};` : "progress.removeAttribute('value');"}
      }`).catch(() => {})
    })
  } finally { if (!window.isDestroyed()) window.destroy() }
}
