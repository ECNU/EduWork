import React, { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'

const h = React.createElement
const surface = 'var(--dsw-alias-bg-layer-1, #fff)'
const border = '1px solid var(--dsw-alias-border-l2, #ddd)'
const button = { padding: '5px 9px', color: 'inherit', background: surface, border, borderRadius: 6, cursor: 'pointer' }
const card = { fontSize: 13, lineHeight: 1.5, overflowWrap: 'anywhere' as const }

// Keep the receipt in About. Only the launch which completed migration may show a summary.
export function MigrationNotice({ service, settings = false, renderIntro = null, openReceipt = null, reveal = false }) {
  const [status, setStatus] = useState(null), [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const [clear, setClear] = useState(false), [expanded, setExpanded] = useState(false)
  const migrated = React.useRef(false)
  const receipt = React.useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    if (reveal && receipt.current) {
      receipt.current.open = true
      receipt.current.querySelector('summary')?.focus()
      receipt.current.scrollIntoView({ block: 'nearest' })
    }
  }, [reveal, status?.available])
  useEffect(() => {
    let mounted = true
    void service({ action: 'migration-notice-status' }).then(value => {
      if (!mounted) return
      migrated.current = Boolean(value?.showOnStartup)
      setStatus(value ?? { available: false })
    }, () => { if (mounted) setStatus({ available: false }) })
    return () => { mounted = false }
  }, [service])
  const pending = !settings && status?.available && status.showOnStartup
  useEffect(() => {
    if (!pending) return
    let settled = false
    const check = () => {
      if (settled) setClear(!document.querySelector('dialog[open], [aria-modal="true"], [role="alertdialog"], [data-eduwork-about]'))
    }
    const observer = new MutationObserver(check)
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-modal', 'open', 'role'] })
    const timer = setTimeout(() => { settled = true; check() }, 900)
    return () => { clearTimeout(timer); observer.disconnect() }
  }, [pending])
  if (!status) return null
  if (!settings && !pending) return migrated.current || !renderIntro ? null : createPortal(renderIntro(false), document.body)
  if (!status.available || (!settings && !clear)) return null
  const warning = status.workspacesMissingTotal > 0 || status.workspacesDetailUnavailable
  const act = async request => {
    setError(''); setBusy(true)
    try {
      const next = await service(request)
      setStatus(next)
      if (next.error) setError(next.error)
    } catch (error) { setError(error.message) }
    finally { setBusy(false) }
  }
  const location = (key, label, path, exists = true) => h('div', { key, style: { marginTop: 8 } },
    h('div', null, label), h('div', null, path),
    exists ? h('button', { type: 'button', style: button, disabled: busy, 'aria-label': `打开${label}`,
      onClick: () => act({ action: 'open-migration-directory', target: key }) }, '打开目录') : h('span', null, '该目录已移除或移动'))
  const shown = (label, rows, total) => rows.length < total ? `${label}（显示前 ${rows.length} / 共 ${total} 个）` : label
  const truncated = status.workspacesMoved.length < status.workspacesMovedTotal || status.workspacesMissing.length < status.workspacesMissingTotal
  const details = h(React.Fragment, null,
    h('p', null, `从 ${status.sourceVersion} 导入于 ${new Date(status.createdAt).toLocaleDateString()}`),
    location('program', '新程序位置', status.programDir), location('data', '当前数据位置', status.dataDir),
    location('legacy', '旧版保留目录', status.legacyDir, status.legacyExists),
    h('p', null, '旧程序和旧数据保留为恢复副本，应用会把新增数据保存到当前数据位置。确认新版正常后可自行清理旧目录，系统不会自动删除。'),
    status.workspacesMoved.length > 0 && h(React.Fragment, null,
      h('p', null, shown('已复制到当前数据目录 workspaces/ 的工作区', status.workspacesMoved, status.workspacesMovedTotal)),
      h('ul', null, status.workspacesMoved.map(row => h('li', { key: row.id }, `${row.from} → ${row.to}`)))),
    status.workspacesMissing.length > 0 && h(React.Fragment, null,
      h('p', null, shown('请核对以下未找到的工作区', status.workspacesMissing, status.workspacesMissingTotal)),
      h('ul', null, status.workspacesMissing.map(row => h('li', { key: row.id }, row.path)))),
    status.workspacesDetailUnavailable ? h('p', null, '未能读取完整工作区迁移明细。文件位置：', status.workspacesDetailFile)
      : truncated && h('p', null, '完整工作区迁移明细：', status.workspacesDetailFile),
    h('p', null, '外部工作区仍使用原路径。清理前请检查外部工作区，以及自己放在旧目录中的个人文件。'),
    h('p', null, '如曾在任务栏固定旧图标，请右键取消固定并重新固定当前图标。'),
    settings && error && h('p', { role: 'alert' }, error))
  if (settings) return h('details', { 'data-about-migration': true, ref: receipt },
    h('summary', null,
      h('svg', { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M2 7V5a1 1 0 0 1 1-1h6l2 3h10a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V7Zm0 3h20' })),
      '安装位置与迁移记录', warning && h('small', null, '请核对工作区')),
    h('div', { style: card }, details))
  return createPortal(h('aside', { 'aria-label': '升级结果', style: { ...card, position: 'fixed', zIndex: 900,
    bottom: 20, right: 20, maxHeight: 'min(70vh, 540px)', overflow: 'auto', width: 'min(360px, calc(100vw - 40px))',
    boxSizing: 'border-box', padding: 16, background: surface, border, borderRadius: 14, boxShadow: '0 8px 32px #0002' } },
    h('div', { role: warning ? 'alert' : 'status' },
      h('strong', { style: { fontSize: 15 } }, warning ? '升级已完成，请核对工作区' : '升级已完成'),
      h('p', { style: { margin: '6px 0 12px' } },
        status.workspacesMissingTotal ? '有 ' + status.workspacesMissingTotal + ' 个工作区未找到，请先保留旧目录。'
          : status.workspacesDetailUnavailable ? '暂时无法读取迁移明细，请先保留旧目录。'
          : status.legacyExists ? '旧版目录已保留。新程序和数据的位置可在「设置 → 关于」中查看。'
          : '新程序和数据的位置可在「设置 → 关于」中查看。')),
    h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
      h('button', { type: 'button', style: button, 'aria-expanded': expanded, onClick: () => { if (!openReceipt?.()) setExpanded(!expanded) } }, expanded ? '收起详情' : '查看详情'),
      !warning && renderIntro?.(true),
      h('button', { type: 'button', style: { ...button, marginLeft: 'auto' }, disabled: busy,
        onClick: () => act({ action: 'dismiss-migration-notice' }) }, '知道了')),
    error && h('p', { role: 'alert' }, error),
    expanded && details), document.body)
}
