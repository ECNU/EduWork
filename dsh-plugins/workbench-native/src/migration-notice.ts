import React, { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'

const h = React.createElement
const surface = 'var(--dsw-alias-bg-layer-1, #fff)'
const border = '1px solid var(--dsw-alias-border-l2, #ddd)'
const secondary = 'var(--dsw-alias-label-secondary, #666)'
const danger = 'var(--dsw-alias-state-error-primary, #a82332)'
const mono = 'var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)'
const button = { padding: '6px 10px', fontSize: 12, color: 'inherit', background: surface, border, borderRadius: 6, cursor: 'pointer', whiteSpace: 'nowrap' as const }
const card = { fontSize: 13, lineHeight: 1.5, overflowWrap: 'anywhere' as const }
const sectionTitle = { margin: '12px 0 6px', fontSize: 12, fontWeight: 600, color: secondary }
const statusDot = color => h('span', { 'aria-hidden': true, style: { width: 6, height: 6, borderRadius: '50%', background: color, flexShrink: 0, display: 'inline-block' } })

// Keep the receipt in About. Only the launch which completed migration may show a summary.
export function MigrationNotice({ service, settings = false, renderIntro = null, openReceipt = null, reveal = false, subscribeReveal = null }) {
  const [status, setStatus] = useState(null), [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const [clear, setClear] = useState(false), [expanded, setExpanded] = useState(false), [revealTick, setRevealTick] = useState(0), [highlighted, setHighlighted] = useState(false)
  const migrated = React.useRef(false)
  const receipt = React.useRef<HTMLDetailsElement>(null)
  useEffect(() => subscribeReveal?.(() => setRevealTick(n => n + 1)), [subscribeReveal])
  useEffect(() => {
    if ((reveal || revealTick > 0) && receipt.current) {
      receipt.current.open = true
      receipt.current.querySelector('summary')?.focus()
      receipt.current.scrollIntoView({ block: 'center' })
      setHighlighted(true)
      const timer = setTimeout(() => setHighlighted(false), 1800)
      return () => clearTimeout(timer)
    }
  }, [reveal, revealTick, status?.available])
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
  if (!status.available && !(settings && status.programDir && status.dataDir)) return null
  if (!settings && !clear) return null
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
  const location = (key, label, path, exists = true) => h('div', {
    key,
    style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', alignItems: 'center', gap: '4px 12px', padding: '7px 0', borderBottom: border },
  },
    h('div', { style: { minWidth: 0 } },
      h('div', { style: { fontWeight: 500, fontSize: 13 } }, label),
      h('div', { style: { marginTop: 2, color: secondary, fontSize: 12, fontFamily: mono, overflowWrap: 'anywhere' } }, path)),
    exists ? h('button', { type: 'button', style: { ...button, ...(busy ? { opacity: 0.5, cursor: 'default' } : {}) }, disabled: busy, 'aria-label': `打开${label}`,
      onClick: () => act({ action: 'open-migration-directory', target: key }) }, '打开目录')
      : h('span', { style: { color: secondary, fontSize: 12, whiteSpace: 'nowrap' } }, '该目录已移除或移动'))
  const shown = (label, rows, total) => rows.length < total ? `${label}（显示前 ${rows.length} / 共 ${total} 个）` : label
  const truncated = status.available && (status.workspacesMoved.length < status.workspacesMovedTotal || status.workspacesMissing.length < status.workspacesMissingTotal)
  const locations = h('div', { style: { borderTop: border } },
    location('program', '程序目录', status.programDir),
    location('data', '数据目录', status.dataDir),
    status.available && location('legacy', '旧版保留目录', status.legacyDir, status.legacyExists))
  const details = status.available && h(React.Fragment, null,
    h('p', { style: { margin: '4px 0 8px', color: secondary, fontSize: 12 } }, `从 ${status.sourceVersion} 导入于 ${new Date(status.createdAt).toLocaleDateString()}`),
    warning && h('div', {
      role: 'alert',
      style: {
        display: 'flex', alignItems: 'center', gap: 8, margin: '8px 0', padding: '8px 10px', borderRadius: 8, fontSize: 12, color: danger,
        background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary, #a82332) 8%, transparent)',
        border: '1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary, #a82332) 28%, transparent)',
      },
    },
      statusDot(danger),
      h('span', null, status.workspacesMissingTotal > 0
        ? `有 ${status.workspacesMissingTotal} 个工作区未找到，请先核对并保留旧目录。`
        : '未能读取完整工作区迁移明细，请先核对并保留旧目录。')),
    locations,
    status.workspacesMoved.length > 0 && h(React.Fragment, null,
      h('p', { style: { margin: '10px 0 4px', fontSize: 12, fontWeight: 500 } }, shown('已复制到当前数据目录 workspaces/ 的工作区', status.workspacesMoved, status.workspacesMovedTotal)),
      h('ul', { style: { margin: '0 0 8px', paddingLeft: 18, fontSize: 12, fontFamily: mono } }, status.workspacesMoved.map(row => h('li', { key: row.id }, `${row.from} → ${row.to}`)))),
    status.workspacesMissing.length > 0 && h(React.Fragment, null,
      h('p', { style: { margin: '10px 0 4px', fontSize: 12, fontWeight: 500, color: danger } }, shown('请核对以下未找到的工作区', status.workspacesMissing, status.workspacesMissingTotal)),
      h('ul', { style: { margin: '0 0 8px', paddingLeft: 18, fontSize: 12, fontFamily: mono } }, status.workspacesMissing.map(row => h('li', { key: row.id }, row.path)))),
    status.workspacesDetailUnavailable ? h('p', { style: { margin: '6px 0', fontSize: 12, color: secondary } }, '完整工作区迁移明细文件：', h('span', { style: { fontFamily: mono } }, status.workspacesDetailFile))
      : truncated && h('p', { style: { margin: '6px 0', fontSize: 12, color: secondary } }, '完整工作区迁移明细：', h('span', { style: { fontFamily: mono } }, status.workspacesDetailFile)),
    h('div', { style: sectionTitle }, '注意事项'),
    h('ul', { style: { margin: '0 0 4px', paddingLeft: 18, fontSize: 12, color: secondary, lineHeight: 1.65 } },
      h('li', null, '旧程序和旧数据保留为恢复副本，应用会把新增数据保存到当前数据位置；确认新版正常后可自行清理，系统不会自动删除。'),
      h('li', null, '外部工作区仍使用原路径。清理前请检查外部工作区，以及自己放在旧目录中的个人文件。'),
      h('li', null, '如曾在任务栏固定旧图标，请右键取消固定并重新固定当前图标。')),
  )
  if (settings) return h('details', {
    'data-about-migration': true,
    'data-highlighted': highlighted ? 'true' : undefined,
    ref: receipt,
    style: {
      transition: 'background 0.6s ease',
      borderRadius: 8,
      background: highlighted ? 'color-mix(in srgb, var(--dsw-alias-state-business-primary, #3575ef) 8%, transparent)' : 'transparent',
    },
  },
    h('summary', null,
      h('svg', { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M2 7V5a1 1 0 0 1 1-1h6l2 3h10a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V7Zm0 3h20' })),
      status.available ? '安装位置与迁移记录' : '当前安装位置', warning && h('small', { style: { color: danger, display: 'inline-flex', alignItems: 'center', gap: 4 } }, statusDot(danger), '请核对工作区')),
    h('div', { style: card }, status.available ? details : locations,
      error && h('p', { role: 'alert', style: { margin: '8px 0 0', fontSize: 12, color: danger } }, error)))
  const title = status.sameVersion ? '已切换到标准安装版' : '升级已完成'
  return createPortal(h('aside', { 'aria-label': '升级结果', style: { ...card, position: 'fixed', zIndex: 900,
    bottom: 20, right: 20, maxHeight: 'min(70vh, 540px)', overflow: 'auto', width: 'min(360px, calc(100vw - 40px))',
    boxSizing: 'border-box', padding: 16, background: surface, border, borderRadius: 14, boxShadow: '0 8px 32px #0002' } },
    h('div', { role: warning ? 'alert' : 'status' },
      h('strong', { style: { fontSize: 15, display: 'flex', alignItems: 'center', gap: 6 } },
        warning && statusDot(danger),
        warning ? title + '，请核对工作区' : title),
      h('p', { style: { margin: '6px 0 12px', color: secondary } },
        status.workspacesMissingTotal ? '有 ' + status.workspacesMissingTotal + ' 个工作区未找到，请先保留旧目录。'
          : status.workspacesDetailUnavailable ? '暂时无法读取迁移明细，请先保留旧目录。'
          : status.legacyExists ? `已从 ${status.sourceVersion} 迁入。旧版目录已保留，位置可在「设置 → 关于」查看。`
          : `已从 ${status.sourceVersion} 迁入。位置可在「设置 → 关于」查看。`)),
    h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
      h('button', { type: 'button', style: button, 'aria-expanded': expanded, onClick: () => { if (!openReceipt?.()) setExpanded(!expanded) } }, expanded ? '收起详情' : '查看详情'),
      !warning && !status.sameVersion && renderIntro?.(true),
      h('button', { type: 'button', style: { ...button, marginLeft: 'auto', ...(busy ? { opacity: 0.5, cursor: 'default' } : {}) }, disabled: busy,
        onClick: () => act({ action: 'dismiss-migration-notice' }) }, '知道了')),
    error && h('p', { role: 'alert', style: { margin: '8px 0 0', fontSize: 12, color: danger } }, error),
    expanded && details), document.body)
}
