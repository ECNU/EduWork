import React, { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'

const h = React.createElement
const surface = 'var(--dsw-alias-bg-layer-1, #fff)'
const border = '1px solid var(--dsw-alias-border-l2, #ddd)'
const button = { padding: '5px 9px', color: 'inherit', background: surface, border, borderRadius: 6, cursor: 'pointer' }
const card = { fontSize: 13, lineHeight: 1.5, overflowWrap: 'anywhere' as const }

export function MigrationNotice({ service, settings = false }) {
  const [status, setStatus] = useState(null), [error, setError] = useState(''), [busy, setBusy] = useState(false)
  useEffect(() => {
    let mounted = true
    void service({ action: 'migration-notice-status' }).then(value => { if (mounted) setStatus(value) }, () => {})
    return () => { mounted = false }
  }, [service])
  if (!status?.available || (!settings && !status.showOnStartup)) return null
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
    error && h('p', { role: 'alert' }, error))
  if (settings) return h('details', { style: { ...card, marginTop: 12 } }, h('summary', null, '迁移位置说明'), details)
  return createPortal(h('aside', { 'aria-label': '迁移位置说明', style: { ...card, position: 'fixed', zIndex: 10500,
    top: 52, right: 16, maxHeight: 'calc(100vh - 68px)', overflow: 'auto', width: 'min(390px, calc(100vw - 32px))',
    boxSizing: 'border-box', padding: 16, background: surface, border, borderRadius: 10, boxShadow: '0 8px 32px #0002' } },
  h('header', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 } },
    h('strong', null, '迁移位置说明'), h('button', { type: 'button', style: button, disabled: busy,
      onClick: () => act({ action: 'dismiss-migration-notice' }) }, '关闭')), details), document.body)
}
