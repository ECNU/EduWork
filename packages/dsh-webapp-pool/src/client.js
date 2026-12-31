// Web 应用池 — client sidebar page.

import React from 'react'
const { useCallback, useEffect, useRef, useState } = React
const h = React.createElement

    const PACKAGE = '@eduwork/dsh-webapp-pool'
    const PANEL_ID = 'webapp-pool'
    const ADD_FORM_ID = 'webapp-pool-add-form'
    const SCAN_REPLACE_HINT_ID = 'webapp-pool-scan-replace-hint'
    const SERVICE = 'webappPool'

    const color = {
      primary: 'var(--dsw-alias-label-primary)',
      secondary: 'var(--dsw-alias-label-secondary)',
      border: 'var(--dsw-alias-border-l2)',
      strongBorder: 'var(--dsw-alias-border-l3)',
      surface: 'var(--dsw-alias-card-fill)',
      nested: 'var(--dsw-alias-bg-layer-2)',
      base: 'var(--dsw-alias-bg-base)',
      brand: 'var(--dsw-alias-brand-text)',
      success: 'var(--dsw-alias-state-success-primary)',
      warning: 'var(--dsw-alias-state-warn-primary)',
      danger: 'var(--dsw-alias-state-error-primary)',
      idle: 'var(--dsw-alias-state-idle-primary)',
    }

    const PAGE_CLASS = 'webapp-pool-page'
    const PAGE_CSS = `
.webapp-pool-page .wp-button {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 28px;
  padding: 0 10px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  box-shadow: inset 0 0 0 var(--dsh-hairline-width, 0.5px) var(--dsw-alias-border-l3);
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  text-decoration: none;
  white-space: nowrap;
}

.webapp-pool-page .wp-button:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
}

.webapp-pool-page .wp-button:active:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-active);
}

.webapp-pool-page .wp-button:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}

.webapp-pool-page .wp-button:disabled {
  cursor: not-allowed;
  opacity: 0.4;
}

.webapp-pool-page .wp-button[data-variant="primary"] {
  background: var(--dsw-alias-button-primary-fill);
  color: var(--dsw-alias-label-primary-foreground);
  box-shadow: none;
}

.webapp-pool-page .wp-button[data-variant="primary"]:hover:not(:disabled) {
  background: var(--dsw-alias-button-primary-hover);
}

.webapp-pool-page .wp-button[data-variant="primary"]:active:not(:disabled) {
  background: var(--dsw-alias-button-primary-fill);
}

.webapp-pool-page .wp-button[data-variant="danger"] {
  color: var(--dsw-alias-state-error-primary);
}

.webapp-pool-page .wp-button[data-variant="danger"]:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover-danger);
}

.webapp-pool-page .wp-input {
  box-sizing: border-box;
  width: 100%;
  height: 32px;
  padding: 0 10px;
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-3);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 13px;
  line-height: 20px;
}

.webapp-pool-page .wp-input:focus-visible {
  border-color: var(--dsw-alias-state-business-primary);
  outline: none;
}

.webapp-pool-page .wp-input::placeholder {
  color: var(--dsw-alias-label-tertiary);
  opacity: 1;
}

.webapp-pool-page .wp-input[type="number"] {
  appearance: textfield;
  -moz-appearance: textfield;
}

.webapp-pool-page .wp-input[type="number"]::-webkit-inner-spin-button,
.webapp-pool-page .wp-input[type="number"]::-webkit-outer-spin-button {
  -webkit-appearance: none;
  margin: 0;
}

.webapp-pool-page .wp-input-grow {
  flex: 1 1 auto;
  min-width: 0;
}

.webapp-pool-page input[type="checkbox"] {
  accent-color: var(--dsw-alias-button-primary-fill);
}

.webapp-pool-page .wp-url {
  text-decoration: none;
}

.webapp-pool-page .wp-url:hover {
  text-decoration: underline;
}
`

    const styles = {
      shell: { height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0, background: color.base, color: color.primary },
      scroller: { flex: '1 1 auto', minHeight: 0, overflow: 'auto' },
      content: { maxWidth: 1040, margin: '0 auto', padding: '0 clamp(24px, 4vw, 48px) 48px', boxSizing: 'border-box' },
      header: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap', padding: 'calc(28px + var(--dsh-frame-top-clearance, 0px)) 0 18px' },
      title: { margin: 0, fontSize: 20, lineHeight: '28px', fontWeight: 500, outline: 'none' },
      subtitle: { margin: '4px 0 0', fontSize: 13, lineHeight: '20px', color: color.secondary, maxWidth: 650 },
      headerActions: { display: 'flex', gap: 8, flexWrap: 'wrap' },
      banner: { border: `1px solid ${color.strongBorder}`, borderRadius: 10, padding: '9px 12px', marginBottom: 12, fontSize: 13, lineHeight: '19px', background: color.surface },
      errorBanner: { border: `1px solid ${color.danger}`, borderRadius: 10, padding: '9px 12px', marginBottom: 12, fontSize: 13, lineHeight: '19px', background: color.surface, color: color.primary, display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10 },
      errorBannerText: { minWidth: 0, overflowWrap: 'anywhere' },
      card: { border: `1px solid ${color.border}`, borderRadius: 12, padding: 16, marginBottom: 12, background: color.surface },
      cardMain: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 14, flexWrap: 'wrap' },
      cardInfo: { flex: '1 1 340px', minWidth: 0 },
      titleRow: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      dot: { width: 8, height: 8, borderRadius: '50%', flex: '0 0 auto' },
      appName: { margin: 0, fontSize: 14, lineHeight: '20px', fontWeight: 600 },
      pill: { display: 'inline-flex', alignItems: 'center', height: 20, padding: '0 7px', borderRadius: 999, fontSize: 11.5, lineHeight: '20px', background: color.nested, color: color.primary },
      meta: { marginTop: 5, fontSize: 12.5, lineHeight: '18px', color: color.secondary, overflowWrap: 'anywhere' },
      url: { color: color.brand, fontSize: 13, overflowWrap: 'anywhere' },
      actions: { display: 'flex', gap: 7, flexWrap: 'wrap', alignItems: 'center', flex: '1 1 auto', justifyContent: 'flex-end' },
      footer: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', marginTop: 13, paddingTop: 12, borderTop: `1px solid ${color.border}` },
      footerGroup: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      check: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, color: color.secondary, cursor: 'pointer' },
      field: { display: 'flex', flexDirection: 'column', gap: 6, flex: '1 1 210px', minWidth: 0 },
      fieldLabel: { fontSize: 12, lineHeight: '18px', color: color.secondary },
      form: { border: `1px solid ${color.border}`, borderRadius: 12, padding: 16, marginBottom: 14, background: color.surface },
      formHead: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', marginBottom: 14 },
      formHeading: { flex: '1 1 280px', minWidth: 0 },
      formTitle: { margin: '0 0 4px', fontSize: 14, lineHeight: '20px', fontWeight: 600 },
      formHint: { margin: 0, fontSize: 12.5, lineHeight: '18px', color: color.secondary },
      scanPanel: { border: `1px solid ${color.border}`, borderRadius: 10, padding: '10px 12px', marginBottom: 12, background: color.nested, fontSize: 12.5, lineHeight: '18px' },
      scanHeadline: { margin: 0, fontSize: 13, lineHeight: '20px', fontWeight: 600 },
      scanSubhead: { margin: '4px 0 0', fontSize: 12, lineHeight: '18px', color: color.secondary },
      scanList: { listStyle: 'none', margin: '6px 0 0', padding: 0 },
      scanItem: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10, padding: '9px 0', flexWrap: 'wrap' },
      scanItemInfo: { flex: '1 1 240px', minWidth: 0 },
      scanItemTitle: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
      scanItemName: { fontSize: 13, fontWeight: 600, overflowWrap: 'anywhere' },
      scanTag: { display: 'inline-flex', alignItems: 'center', height: 19, padding: '0 6px', borderRadius: 999, background: color.surface, fontSize: 11.5, lineHeight: '19px' },
      scanSource: { fontSize: 12, color: color.secondary },
      scanMeta: { marginTop: 3, fontSize: 12, lineHeight: '17px', color: color.secondary, overflowWrap: 'anywhere' },
      scanPath: { fontFamily: 'ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace' },
      scanWarning: { margin: '3px 0 0', fontSize: 12, lineHeight: '18px', color: color.warning },
      scanCaution: { margin: '8px 0 0', fontSize: 12, lineHeight: '18px', color: color.secondary },
      srOnly: {
        position: 'absolute', width: 1, height: 1, margin: -1, padding: 0, overflow: 'hidden',
        clip: 'rect(0 0 0 0)', whiteSpace: 'nowrap', border: 0,
      },
      fieldRow: { display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 10 },
      inline: { display: 'flex', gap: 8, alignItems: 'center' },
      log: {
        margin: '12px 0 0', padding: 11, maxHeight: 280, overflow: 'auto', borderRadius: 8,
        border: `1px solid ${color.border}`, background: color.nested, color: color.primary,
        fontFamily: 'ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace',
        fontSize: 12, lineHeight: '18px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
      },
      empty: { border: `1px dashed ${color.strongBorder}`, borderRadius: 12, padding: '34px 18px', textAlign: 'center', color: color.secondary, fontSize: 13, background: color.surface },
      small: { fontSize: 12, color: color.secondary },
      path: { overflowWrap: 'anywhere', fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace' },
    }

    function buttonAttrs(kind) {
      return {
        className: 'wp-button',
        ...(kind ? { 'data-variant': kind } : {}),
      }
    }

    const STATUS = {
      stopped: { label: '未运行', tone: color.idle },
      starting: { label: '启动中', tone: color.warning },
      running: { label: '运行中', tone: color.success },
      session: { label: '运行中（会话）', tone: color.success },
      externalApp: { label: '运行中（外部）', tone: color.success },
      stopping: { label: '停止中', tone: color.warning },
      error: { label: '异常', tone: color.danger },
      external: { label: '端口被占用', tone: color.warning },
    }

    const START_BLOCKED = new Set(['external', 'session', 'externalApp'])

    function canStartApp(app) {
      return !app.hasProcess && !START_BLOCKED.has(app.status)
    }

    const EMPTY_FORM = { name: '', cwd: '', command: '', port: '', url: '', autoStart: false }
    const EMPTY_SCAN = {
      status: 'idle', candidates: [], error: '', skippedRegistered: 0,
      filledPort: null, autoFilled: false, autoFillSkipped: false,
    }
    const SCAN_CAUTION = '扫描只读取信息，不会启动、停止或接管应用。保存后，应用池会按端口和进程的目录或启动命令识别正在运行的同一应用，显示“运行中（会话）”或“运行中（外部）”，不会重复启动；匹配不到时显示“端口被占用”，仍可打开。要由应用池启动，需先停止原进程。启动命令来自该进程，可能包含敏感参数。'

    function errorText(error) {
      return error && typeof error.message === 'string' ? error.message : String(error)
    }

    function isFormPristine(form) {
      return !form.name && !form.cwd && !form.command && !form.port && !form.url
    }

    function candidateFields(candidate) {
      return {
        name: candidate.name,
        cwd: candidate.cwd,
        command: candidate.command,
        port: String(candidate.port),
        url: candidate.url,
      }
    }

    function normalizeCandidate(raw) {
      const port = Number(raw?.port)
      if (!Number.isInteger(port) || port < 1 || port > 65535) return null
      const name = String(raw?.name || '').trim()
      const pid = Number(raw?.pid)
      return {
        name: name || `本地 Web 应用（端口 ${port}）`,
        cwd: String(raw?.cwd || '').trim(),
        command: String(raw?.command || '').trim(),
        port,
        url: String(raw?.url || ''),
        pid: Number.isInteger(pid) && pid > 0 ? pid : null,
        processName: String(raw?.processName || '').trim(),
      }
    }

    function candidateWarnings(candidate) {
      const warnings = []
      if (!candidate.cwd) warnings.push('未读取到项目目录，代填后需手动填写。')
      if (!candidate.command) warnings.push('未读取到启动命令，代填后需手动填写。')
      return warnings
    }

    function createApi(ctx) {
      const invoke = async (method, ...args) => {
        const result = await ctx.remote[SERVICE][method](...args)
        if (result?.ok) return result.value
        throw new Error(result?.error?.message || 'Web 应用池服务暂时不可用')
      }
      return {
        list: () => invoke('list'),
        scanRunning: () => invoke('scanRunning'),
        start: id => invoke('start', id),
        stop: id => invoke('stop', id),
        restart: id => invoke('restart', id),
        add: input => invoke('add', input),
        remove: id => invoke('deleteApp', id),
        setAutoStart: (id, autoStart) => invoke('setAutoStart', id, autoStart),
        logs: id => invoke('logs', id),
        pickDirectory: async () => {
          const workspace = ctx.get('uiWorkspace')
          if (!workspace || typeof workspace.pickDirectory !== 'function') {
            throw new Error('当前界面没有可用的目录选择器，请手动填写项目目录')
          }
          return workspace.pickDirectory()
        },
      }
    }

    function StatusPill({ status, name }) {
      const info = STATUS[status] || STATUS.stopped
      return h('span', { style: styles.pill, role: 'status', 'aria-label': `${name}：${info.label}` }, info.label)
    }

    function AppCard({ app, busy, locked, expanded, logs, logsLoading, onAction, onToggleLogs, onAutoStart, onRemove }) {
      const running = app.status === 'running'
      const sessionOwned = app.status === 'session' || app.status === 'externalApp'
      const canStart = canStartApp(app)
      const canStop = app.hasProcess
      const canRestart = app.hasProcess
      const openable = running || app.status === 'external' || sessionOwned
      const listening = app.portOpen && (running || sessionOwned)
      const unavailable = Boolean(busy) || locked
      const logPanelId = `webapp-pool-logs-${app.id}`
      return h('section', { style: styles.card, 'aria-label': app.name },
        h('div', { style: styles.cardMain },
          h('div', { style: styles.cardInfo },
            h('div', { style: styles.titleRow },
              h('span', { style: { ...styles.dot, background: (STATUS[app.status] || STATUS.stopped).tone } }),
              h('h2', { style: styles.appName }, app.name),
              h(StatusPill, { status: app.status, name: app.name }),
              app.autoStart ? h('span', { style: { ...styles.pill, color: color.brand } }, '自动启动') : null,
            ),
            h('div', { style: styles.meta },
              openable
                ? h('a', {
                  className: 'wp-url', style: styles.url, href: app.url, target: '_blank', rel: 'noopener noreferrer',
                  'aria-label': `${app.name} 地址：${app.url}`,
                }, app.url)
                : h('span', { style: styles.url }, app.url),
              ` · 端口 ${app.port}${listening ? ' · 已监听' : ''}`,
            ),
            h('div', { style: styles.meta }, `目录：${app.cwd}`),
            h('div', { style: styles.meta }, `命令：${app.command}`),
            app.message ? h('div', { style: { ...styles.meta, color: app.status === 'error' ? color.danger : color.secondary } }, app.message) : null,
          ),
          h('div', { style: styles.actions },
            h('button', {
              type: 'button', ...buttonAttrs('primary'), disabled: unavailable || !canStart,
              'aria-label': `${app.name}：${busy === 'start' ? '启动中' : '启动'}`,
              onClick: () => onAction(app.id, 'start'),
            }, busy === 'start' ? '启动中…' : '启动'),
            h('button', {
              type: 'button', ...buttonAttrs(), disabled: unavailable || !canStop,
              'aria-label': `${app.name}：${busy === 'stop' ? '停止中' : '停止'}`,
              onClick: () => onAction(app.id, 'stop'),
            }, busy === 'stop' ? '停止中…' : '停止'),
            h('button', {
              type: 'button', ...buttonAttrs(), disabled: unavailable || !canRestart,
              'aria-label': `${app.name}：${busy === 'restart' ? '重启中' : '重启'}`,
              onClick: () => onAction(app.id, 'restart'),
            }, busy === 'restart' ? '重启中…' : '重启'),
            openable
              ? h('a', {
                ...buttonAttrs(), href: app.url, target: '_blank', rel: 'noopener noreferrer',
                'aria-label': `打开 ${app.name}`,
              }, '打开')
              : null,
          ),
        ),
        h('div', { style: styles.footer },
          h('label', { style: styles.check },
            h('input', {
              type: 'checkbox', checked: app.autoStart, disabled: unavailable,
              'aria-label': `${app.name}：随 EduWork 启动`,
              onChange: event => onAutoStart(app, event.target.checked),
            }),
            '随 EduWork 启动',
          ),
          h('div', { style: styles.footerGroup },
            h('button', {
              type: 'button', ...buttonAttrs(),
              'aria-expanded': expanded,
              'aria-controls': logPanelId,
              'aria-label': `${app.name}：${sessionOwned ? (expanded ? '收起日志说明' : '查看日志说明') : (expanded ? '收起日志' : '查看日志')}`,
              onClick: () => onToggleLogs(app.id),
            }, sessionOwned ? (expanded ? '收起说明' : '日志说明') : (expanded ? '收起日志' : '查看日志')),
            h('button', {
              type: 'button', ...buttonAttrs('danger'), disabled: unavailable,
              'aria-label': `${app.name}：${busy === 'remove' ? '删除中' : '删除'}`,
              onClick: () => onRemove(app),
            }, busy === 'remove' ? '删除中…' : '删除'),
          ),
        ),
        expanded
          ? h('div', null, sessionOwned
            ? h('div', {
              id: logPanelId, style: { ...styles.meta, marginTop: 10 },
            }, '当前实例由会话或应用池之外启动，应用池不记录它的日志。要查看日志或停止、重启，请在启动它的会话或终端中操作。')
            : h(React.Fragment, null,
              h('div', { style: { ...styles.meta, marginTop: 10, display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' } },
                h('span', null, '最近日志（最后 20,000 个字符）'),
                h('button', {
                  type: 'button', ...buttonAttrs(),
                  'aria-label': `${app.name}：${logsLoading ? '刷新中' : '刷新日志'}`,
                  onClick: () => onToggleLogs(app.id, true),
                }, logsLoading ? '刷新中…' : '刷新日志'),
              ),
              h('pre', {
                id: logPanelId, style: styles.log, tabIndex: 0, 'aria-label': `${app.name} 的最近日志`,
              }, logsLoading ? '加载日志中…' : logs || '（暂无日志）'),
            ))
          : null,
      )
    }

    function PoolPage({ api }) {
      const [apps, setApps] = useState([])
      const [dataPath, setDataPath] = useState('')
      const [notice, setNotice] = useState('')
      const [error, setError] = useState('')
      const [loadError, setLoadError] = useState('')
      const [loading, setLoading] = useState(true)
      const [loadFailed, setLoadFailed] = useState(false)
      const [busy, setBusy] = useState(null)
      const [allBusy, setAllBusy] = useState('')
      const [expanded, setExpanded] = useState('')
      const [logs, setLogs] = useState({})
      const [logsLoading, setLogsLoading] = useState('')
      const [formOpen, setFormOpen] = useState(false)
      const [form, setForm] = useState(EMPTY_FORM)
      const [saving, setSaving] = useState(false)
      const [picking, setPicking] = useState(false)
      const [scan, setScan] = useState(EMPTY_SCAN)
      const addButtonRef = useRef(null)
      const titleRef = useRef(null)
      const scanRequestRef = useRef(0)
      const formDraftRef = useRef(form)
      formDraftRef.current = form
      const scanning = scan.status === 'scanning'

      useEffect(() => {
        let active = true
        const tick = async () => {
          try {
            const value = await api.list()
            if (!active) return
            setApps(value?.apps || [])
            setDataPath(value?.dataPath || '')
            setNotice(value?.notice || '')
            setLoadFailed(Boolean(value?.loadFailed))
            setLoading(false)
            setLoadError('')
            if (expanded) {
              try {
                const result = await api.logs(expanded)
                if (active) setLogs(previous => ({ ...previous, [expanded]: result?.text || '（暂无日志）' }))
              } catch {
                // The panel stays usable when only the log tail is unavailable.
              }
            }
          } catch (reason) {
            if (active) {
              setLoadError(errorText(reason))
              setLoading(false)
            }
          }
        }
        tick()
        const timer = setInterval(tick, 2000)
        return () => {
          active = false
          clearInterval(timer)
        }
      }, [api, expanded])

      const refresh = useCallback(async () => {
        try {
          const value = await api.list()
          setApps(value?.apps || [])
          setDataPath(value?.dataPath || '')
          setNotice(value?.notice || '')
          setLoadFailed(Boolean(value?.loadFailed))
          setLoadError('')
        } catch (reason) {
          setError(errorText(reason))
        }
      }, [api])

      const run = useCallback(async (id, action) => {
        setBusy({ id, action })
        setError('')
        try {
          await api[action](id)
          await refresh()
        } catch (reason) {
          setError(errorText(reason))
        } finally {
          setBusy(null)
        }
      }, [api, refresh])

      const toggleLogs = useCallback(async (id, force) => {
        if (expanded === id && !force) {
          setExpanded('')
          return
        }
        setError('')
        setExpanded(id)
        setLogsLoading(id)
        try {
          const result = await api.logs(id)
          setLogs(previous => ({ ...previous, [id]: result?.text || '（暂无日志）' }))
        } catch (reason) {
          setError(errorText(reason))
          setLogs(previous => ({ ...previous, [id]: `日志加载失败：${errorText(reason)}` }))
        } finally {
          setLogsLoading('')
        }
      }, [api, expanded])

      const toggleAutoStart = useCallback(async (app, enabled) => {
        setBusy({ id: app.id, action: 'auto' })
        setError('')
        try {
          await api.setAutoStart(app.id, enabled)
          await refresh()
        } catch (reason) {
          setError(errorText(reason))
        } finally {
          setBusy(null)
        }
      }, [api, refresh])

      const removeApp = useCallback(async app => {
        if (!window.confirm(`删除“${app.name}”？正在运行的应用会先被停止。`)) return
        setBusy({ id: app.id, action: 'remove' })
        setError('')
        try {
          await api.remove(app.id)
          if (expanded === app.id) setExpanded('')
          await refresh()
          titleRef.current?.focus()
        } catch (reason) {
          setError(errorText(reason))
        } finally {
          setBusy(null)
        }
      }, [api, expanded, refresh])

      const startAll = useCallback(async () => {
        const targets = apps.filter(canStartApp)
        if (targets.length === 0) return
        setAllBusy('start')
        setError('')
        try {
          for (const app of targets) {
            try {
              await api.start(app.id)
            } catch (reason) {
              setError(errorText(reason))
            }
          }
          await refresh()
        } finally {
          setAllBusy('')
        }
      }, [api, apps, refresh])

      const stopAll = useCallback(async () => {
        const targets = apps.filter(app => app.hasProcess)
        if (targets.length === 0) return
        setAllBusy('stop')
        setError('')
        try {
          await Promise.all(targets.map(app => api.stop(app.id).catch(reason => setError(errorText(reason)))))
          await refresh()
        } finally {
          setAllBusy('')
        }
      }, [api, apps, refresh])

      const resetScan = useCallback(() => {
        scanRequestRef.current += 1
        setScan(EMPTY_SCAN)
      }, [])

      const openForm = useCallback(() => {
        resetScan()
        setError('')
        setFormOpen(true)
      }, [resetScan])

      const closeForm = useCallback(() => {
        resetScan()
        setFormOpen(false)
        setError('')
        addButtonRef.current?.focus()
      }, [resetScan])

      const toggleForm = useCallback(() => {
        if (saving) return
        if (formOpen) {
          closeForm()
        } else {
          openForm()
        }
      }, [closeForm, formOpen, openForm, saving])

      const dismissFeedback = useCallback(() => {
        setError('')
        setLoadError('')
        titleRef.current?.focus()
      }, [])

      const updateField = key => event => {
        setForm(previous => ({ ...previous, [key]: event.target.value }))
      }

      const pickDirectory = useCallback(async () => {
        setError('')
        setPicking(true)
        try {
          const picked = await api.pickDirectory()
          if (typeof picked === 'string' && picked) {
            setForm(previous => ({ ...previous, cwd: picked }))
          } else if (picked && typeof picked === 'object') {
            const value = picked.path || picked.directory || picked.cwd
            if (typeof value === 'string' && value) setForm(previous => ({ ...previous, cwd: value }))
          }
        } catch (reason) {
          setError(errorText(reason))
        } finally {
          setPicking(false)
        }
      }, [api])

      const startScan = useCallback(async () => {
        if (saving || picking || scan.status === 'scanning') return
        const requestId = ++scanRequestRef.current
        setError('')
        setScan({ ...EMPTY_SCAN, status: 'scanning' })
        try {
          const result = await api.scanRunning()
          if (requestId !== scanRequestRef.current) return
          const candidates = (Array.isArray(result?.candidates) ? result.candidates : [])
            .map(normalizeCandidate)
            .filter(Boolean)
          let filledPort = null
          let autoFilled = false
          let autoFillSkipped = false
          if (candidates.length === 1) {
            if (isFormPristine(formDraftRef.current)) {
              const candidate = candidates[0]
              setForm(previous => ({ ...previous, ...candidateFields(candidate) }))
              filledPort = candidate.port
              autoFilled = true
            } else {
              autoFillSkipped = true
            }
          }
          const skipped = Number(result?.skippedRegistered)
          setScan({
            status: 'done',
            candidates,
            error: '',
            skippedRegistered: Number.isInteger(skipped) && skipped > 0 ? skipped : 0,
            filledPort,
            autoFilled,
            autoFillSkipped,
          })
        } catch (reason) {
          if (requestId !== scanRequestRef.current) return
          setScan({ ...EMPTY_SCAN, status: 'error', error: errorText(reason) })
        }
      }, [api, picking, saving, scan.status])

      const fillCandidate = useCallback(candidate => {
        setError('')
        setForm(previous => ({ ...previous, ...candidateFields(candidate) }))
        setScan(previous => previous.status === 'done'
          ? { ...previous, filledPort: candidate.port, autoFilled: false, autoFillSkipped: false }
          : previous)
      }, [])

      const submit = useCallback(async event => {
        event.preventDefault()
        if (saving) return
        setSaving(true)
        setError('')
        try {
          await api.add({
            name: form.name,
            cwd: form.cwd,
            command: form.command,
            port: Number(form.port),
            url: form.url,
            autoStart: form.autoStart,
          })
          setForm(EMPTY_FORM)
          closeForm()
          await refresh()
        } catch (reason) {
          setError(errorText(reason))
        } finally {
          setSaving(false)
        }
      }, [api, closeForm, form, refresh, saving])

      const runningCount = apps.filter(app => app.status === 'running').length
      const startableCount = apps.filter(canStartApp).length
      const sessionCount = apps.filter(app => app.status === 'session').length
      const externalAppCount = apps.filter(app => app.status === 'externalApp').length
      const syncedSummary = [
        sessionCount > 0 ? `${sessionCount} 个在会话中运行` : '',
        externalAppCount > 0 ? `${externalAppCount} 个在应用池之外运行` : '',
      ].filter(Boolean).join('、')
      const hasRunning = apps.some(app => app.hasProcess)
      const feedbackError = error || loadError
      const anyBusy = allBusy !== '' || Boolean(busy)
      const filledCandidate = scan.status === 'done' && scan.filledPort
        ? scan.candidates.find(candidate => candidate.port === scan.filledPort) || null
        : null
      const filledSource = filledCandidate
        ? [filledCandidate.processName, filledCandidate.pid ? `PID ${filledCandidate.pid}` : ''].filter(Boolean).join(' · ')
        : ''
      let scanPanel = null
      if (scanning) {
        scanPanel = h('div', { style: styles.scanPanel },
          h('div', { style: styles.scanHeadline }, '正在扫描本机运行中的应用…'),
          h('div', { style: styles.scanSubhead }, '只读取进程和页面信息，不会启动或停止应用。'),
        )
      } else if (scan.status === 'error') {
        scanPanel = h('div', { style: { ...styles.scanPanel, borderColor: color.danger } },
          h('div', { role: 'alert' },
            h('div', { style: { ...styles.scanHeadline, color: color.danger } }, '扫描失败'),
            h('div', { style: { ...styles.scanSubhead, color: color.primary } }, scan.error),
            h('div', { style: styles.scanSubhead }, '仍可手动填写下面的信息。'),
          ),
        )
      } else if (scan.status === 'done') {
        if (scan.candidates.length === 0) {
          scanPanel = h('div', { style: styles.scanPanel },
            h('div', { style: styles.scanHeadline }, '没有发现可添加的运行中 Web 应用。'),
            scan.skippedRegistered > 0
              ? h('div', { style: styles.scanSubhead }, `已跳过 ${scan.skippedRegistered} 个已登记端口。`)
              : null,
            h('div', { style: styles.scanSubhead }, '只识别本机监听、且根地址返回 HTML 的应用；如果应用刚启动，可以稍后重试。'),
          )
        } else if (scan.autoFilled && filledCandidate) {
          scanPanel = h('div', { style: styles.scanPanel },
            h('div', { style: styles.scanHeadline }, `已自动代填「${filledCandidate.name}」（端口 ${filledCandidate.port}）。`),
            filledSource ? h('div', { style: styles.scanSubhead }, `来自 ${filledSource}`) : null,
            scan.skippedRegistered > 0
              ? h('div', { style: styles.scanSubhead }, `另有 ${scan.skippedRegistered} 个已登记端口未列出。`)
              : null,
            candidateWarnings(filledCandidate).map(warning => h('div', { key: warning, style: styles.scanWarning }, warning)),
            h('div', { style: styles.scanSubhead }, '已保留“随 EduWork 启动”的当前设置；请核对后点击“保存并添加”。'),
            h('div', { style: styles.scanCaution }, SCAN_CAUTION),
          )
        } else {
          const scanList = h('ul', { style: styles.scanList, 'aria-label': '可代填的运行中应用' },
            scan.candidates.map((candidate, index) => h('li', {
              key: candidate.port,
              style: index === 0 ? styles.scanItem : { ...styles.scanItem, borderTop: `1px solid ${color.border}` },
            },
            h('div', { style: styles.scanItemInfo },
              h('div', { style: styles.scanItemTitle },
                h('span', { style: styles.scanItemName }, candidate.name),
                h('span', { style: styles.scanTag }, `端口 ${candidate.port}`),
                scan.filledPort === candidate.port
                  ? h('span', { style: styles.scanTag }, '已填入')
                  : null,
                candidate.processName
                  ? h('span', { style: styles.scanSource }, candidate.pid ? `${candidate.processName} · PID ${candidate.pid}` : candidate.processName)
                  : null,
              ),
              candidate.url ? h('div', { style: styles.scanMeta }, candidate.url) : null,
              candidate.cwd ? h('div', { style: { ...styles.scanMeta, ...styles.scanPath } }, `目录：${candidate.cwd}`) : null,
              candidateWarnings(candidate).map(warning => h('div', { key: warning, style: styles.scanWarning }, warning)),
            ),
            h('button', {
              type: 'button', ...buttonAttrs(),
              disabled: saving || picking,
              'aria-label': `${scan.filledPort === candidate.port ? '重新代填' : '代填'} ${candidate.name}（端口 ${candidate.port}）`,
              'aria-describedby': SCAN_REPLACE_HINT_ID,
              onClick: () => fillCandidate(candidate),
            }, scan.filledPort === candidate.port ? '重新代填' : '代填'),
            )),
          )
          scanPanel = h('div', { style: styles.scanPanel },
            h('div', { style: styles.scanHeadline },
              filledCandidate ? `已代填「${filledCandidate.name}」，请核对后保存。` : `找到 ${scan.candidates.length} 个运行中的应用`,
            ),
            h('div', { id: SCAN_REPLACE_HINT_ID, style: styles.scanSubhead },
              '点“代填”或“重新代填”会替换名称、项目目录、启动命令、端口和打开地址这五项；“随 EduWork 启动”保持不变。'),
            scan.autoFillSkipped
              ? h('div', { style: styles.scanSubhead }, '表单已有内容，因此没有自动代填。')
              : null,
            scan.skippedRegistered > 0
              ? h('div', { style: styles.scanSubhead }, `另有 ${scan.skippedRegistered} 个已登记端口未列出。`)
              : null,
            scanList,
            h('div', { style: styles.scanCaution }, SCAN_CAUTION),
          )
        }
      }
      let emptyState = null
      if (loading) {
        emptyState = h('div', { style: styles.empty, role: 'status' }, '正在读取应用清单…')
      } else if (loadFailed) {
        emptyState = h('div', { style: styles.empty }, '应用清单读取失败，暂时不能添加或启动应用。请修复或移走清单文件后重新启动 EduWork。')
      } else if (apps.length === 0 && !formOpen) {
        emptyState = loadError
          ? h('div', { style: styles.empty }, '暂时无法读取应用清单，请稍后重试。')
          : h('div', { style: styles.empty },
            h('p', { style: { margin: '0 0 12px' } }, '还没有应用。把本机 Web 项目的启动命令交给 EduWork，就可以在这里统一管理。'),
            h('button', { type: 'button', ...buttonAttrs(), onClick: openForm }, '添加第一个应用'),
          )
      }
      let scanAnnouncement = ''
      if (formOpen && scan.status === 'scanning') {
        scanAnnouncement = '正在扫描本机运行中的应用。'
      } else if (formOpen && scan.status === 'done') {
        const skippedNote = scan.skippedRegistered > 0 ? `已跳过 ${scan.skippedRegistered} 个已登记端口。` : ''
        if (scan.candidates.length === 0) {
          scanAnnouncement = `没有发现可添加的运行中 Web 应用。${skippedNote}`
        } else if (scan.autoFilled && filledCandidate) {
          scanAnnouncement = `已自动代填「${filledCandidate.name}」（端口 ${filledCandidate.port}）。${skippedNote}请核对后保存。`
        } else if (filledCandidate) {
          scanAnnouncement = `已代填「${filledCandidate.name}」（端口 ${filledCandidate.port}），请核对后保存。${skippedNote}`
        } else {
          scanAnnouncement = `${scan.autoFillSkipped ? '表单已有内容，未自动代填。' : ''}找到 ${scan.candidates.length} 个运行中的应用。${skippedNote}`
        }
      }
      return h('div', { className: PAGE_CLASS, style: styles.shell },
        h('style', null, PAGE_CSS),
        h('div', { role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true', style: styles.srOnly }, scanAnnouncement),
        h('div', { style: styles.scroller },
          h('div', { style: styles.content },
            h('header', { style: styles.header, 'data-window-drag': true },
              h('div', { style: { minWidth: 0 } },
                h('h1', { ref: titleRef, tabIndex: -1, style: styles.title }, 'Web 应用池'),
                h('p', { style: styles.subtitle }, '在这里统一启动、停止和打开本机 Web 应用；添加时可一键扫描正在运行的应用并代填信息。勾选自动启动的应用会在 EduWork 打开时一起启动。'),
              ),
              h('div', { style: styles.headerActions },
                h('button', { type: 'button', ...buttonAttrs(), disabled: anyBusy || startableCount === 0, onClick: startAll }, allBusy === 'start' ? '正在启动…' : '全部启动'),
                h('button', { type: 'button', ...buttonAttrs(), disabled: anyBusy || !hasRunning, onClick: stopAll }, allBusy === 'stop' ? '正在停止…' : '全部停止'),
                h('button', {
                  type: 'button', ref: addButtonRef, ...buttonAttrs(formOpen ? undefined : 'primary'),
                  disabled: loading || loadFailed,
                  'aria-expanded': formOpen,
                  'aria-controls': ADD_FORM_ID,
                  onClick: toggleForm,
                }, formOpen ? '收起添加' : '添加应用'),
              ),
            ),
            feedbackError
              ? h('div', { role: 'alert', style: styles.errorBanner },
                h('span', { style: styles.errorBannerText }, feedbackError),
                h('button', { type: 'button', ...buttonAttrs(), onClick: dismissFeedback, 'aria-label': '关闭错误提示' }, '关闭'),
              )
              : null,
            notice ? h('div', { role: loadFailed ? 'alert' : 'status', style: loadFailed ? { ...styles.banner, borderColor: color.danger } : styles.banner }, notice) : null,
            formOpen
              ? h('form', { id: ADD_FORM_ID, style: styles.form, onSubmit: submit, 'aria-labelledby': 'webapp-pool-form-title' },
                h('div', { style: styles.formHead },
                  h('div', { style: styles.formHeading },
                    h('h2', { id: 'webapp-pool-form-title', style: styles.formTitle }, '添加应用'),
                    h('p', { style: styles.formHint }, '名称、项目目录、启动命令和端口必填；命令由系统 shell 执行，请只填写本机可信的命令。'),
                  ),
                  h('button', {
                    type: 'button', ...buttonAttrs(),
                    disabled: saving || picking || scanning,
                    onClick: startScan,
                    title: '扫描本机正在运行、并返回 HTML 页面的 Web 应用，列出可代填的候选',
                  }, scanning ? '扫描中…' : '扫描运行中的应用'),
                ),
                scanPanel,
                h('div', { style: styles.fieldRow },
                  h('label', { style: styles.field },
                    h('span', { style: styles.fieldLabel }, '名称'),
                    h('input', { className: 'wp-input', value: form.name, onChange: updateField('name'), placeholder: '例如：工作驾驶舱', autoFocus: true, required: true }),
                  ),
                  h('label', { style: { ...styles.field, flex: '0 1 150px' } },
                    h('span', { style: styles.fieldLabel }, '端口'),
                    h('input', {
                      className: 'wp-input', value: form.port, onChange: updateField('port'), placeholder: '5088',
                      inputMode: 'numeric', type: 'number', min: 1, max: 65535, step: 1, required: true,
                    }),
                  ),
                ),
                h('div', { style: styles.fieldRow },
                  h('div', { style: { ...styles.field, flex: '1 1 420px' } },
                    h('label', { htmlFor: 'webapp-pool-cwd', style: styles.fieldLabel }, '项目目录'),
                    h('div', { style: styles.inline },
                      h('input', {
                        id: 'webapp-pool-cwd', className: 'wp-input wp-input-grow', value: form.cwd,
                        onChange: updateField('cwd'), placeholder: 'G:\\项目目录', required: true,
                      }),
                      h('button', {
                        type: 'button', ...buttonAttrs(), disabled: picking || saving || scanning, onClick: pickDirectory,
                        'aria-label': '选择项目目录',
                      }, picking ? '选择中…' : '选择…'),
                    ),
                  ),
                ),
                h('div', { style: styles.fieldRow },
                  h('label', { style: { ...styles.field, flex: '1 1 100%' } },
                    h('span', { style: styles.fieldLabel }, '启动命令'),
                    h('input', { className: 'wp-input', value: form.command, onChange: updateField('command'), placeholder: '.venv\\Scripts\\python.exe run.py', required: true }),
                  ),
                ),
                h('div', { style: styles.fieldRow },
                  h('label', { style: { ...styles.field, flex: '1 1 100%' } },
                    h('span', { style: styles.fieldLabel }, '打开地址（可选，默认 http://127.0.0.1:端口/）'),
                    h('input', { className: 'wp-input', value: form.url, onChange: updateField('url'), placeholder: 'http://127.0.0.1:5088/' }),
                  ),
                ),
                h('label', { style: { ...styles.check, marginBottom: 12 } },
                  h('input', {
                    type: 'checkbox', checked: form.autoStart,
                    onChange: event => setForm(previous => ({ ...previous, autoStart: event.target.checked })),
                  }),
                  '随 EduWork 启动',
                ),
                h('div', { style: styles.footerGroup },
                  h('button', { type: 'submit', ...buttonAttrs('primary'), disabled: saving }, saving ? '保存中…' : '保存并添加'),
                  h('button', {
                    type: 'button', ...buttonAttrs(), disabled: saving,
                    onClick: () => {
                      setForm(EMPTY_FORM)
                      closeForm()
                    },
                  }, '取消'),
                ),
              )
              : null,
            emptyState || apps.map(app => h(AppCard, {
                key: app.id,
                app,
                busy: busy?.id === app.id ? busy.action : '',
                locked: anyBusy,
                expanded: expanded === app.id,
                logs: logs[app.id],
                logsLoading: logsLoading === app.id,
                onAction: run,
                onToggleLogs: toggleLogs,
                onAutoStart: toggleAutoStart,
                onRemove: removeApp,
              })),
            (apps.length > 0 || dataPath)
              ? h('p', { style: { ...styles.small, marginTop: 18 } },
                apps.length > 0 ? `受管应用运行中 ${runningCount} / ${apps.length} 个。` : null,
                apps.length > 0 && syncedSummary ? ` 另有 ${syncedSummary}（只读同步）。` : null,
                apps.length > 0 && dataPath ? ' ' : null,
                dataPath ? '清单保存在 ' : null,
                dataPath ? h('span', { style: styles.path }, dataPath) : null,
              )
              : null,
          ),
        ),
      )
    }

    function PoolIcon({ size = 16 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 18 18', fill: 'none', 'aria-hidden': true,
        style: { display: 'block' },
      },
      h('rect', { x: 2, y: 2.5, width: 14, height: 13, rx: 2.5, stroke: 'currentColor', strokeWidth: 1.2 }),
      h('path', { d: 'M2 6h14', stroke: 'currentColor', strokeWidth: 1.1 }),
      h('circle', { cx: 4.2, cy: 4.3, r: 0.55, fill: 'currentColor' }),
      h('path', { d: 'M7.3 8.1l4.4 2.5-4.4 2.5z', fill: 'currentColor' }),
      )
    }

    function codec(typeSymbol) {
      return { mode: 'strict', typeSymbol, create() { return { parse(value) { return value } } } }
    }

    const specs = [
      ['list', []],
      ['scanRunning', []],
      ['start', ['id']],
      ['stop', ['id']],
      ['restart', ['id']],
      ['add', ['input']],
      ['deleteApp', ['id']],
      ['setAutoStart', ['id', 'autoStart']],
      ['logs', ['id']],
    ]
    const descriptors = specs.map(([method, parameters]) => ({
      id: `${PACKAGE}#${SERVICE}/${method}`,
      service: SERVICE,
      namespace: SERVICE,
      method,
      invocation: { kind: 'direct' },
      parameters: parameters.map(name => ({ name, wire: name, source: 'json', codec: codec(`${PACKAGE}#${name}`) })),
      result: codec(`${PACKAGE}#result`),
    }))

    const remote = { package: PACKAGE, descriptors }

    export async function apply(ctx) {
      const unmount = await ctx.remote.$mount(remote)
      const follow = ctx.inject(['remote.webappPool'], remoteCtx => {
        const api = createApi(remoteCtx)
        remoteCtx.slots.inject('main', () => remoteCtx.slots.register({
          name: 'main', key: PANEL_ID, inject: () => ({ api }),
        }, PoolPage))
        remoteCtx.slots.inject('sidebar.panellist', () => remoteCtx.slots.register({
          name: 'sidebar.panellist', id: PANEL_ID, order: 20, label: '应用',
        }, PoolIcon))
      })
      return async () => {
        await follow.dispose()
        await unmount()
      }
    }

    export const inject = ['slots', 'remote']
