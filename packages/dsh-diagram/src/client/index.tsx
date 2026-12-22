import type { Context } from '@deepseek-ai/cordis'
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { svgMarkupOf } from '../svg.js'
import { parseDrawioAddress, relativeToWorkspace } from './address.js'

export const inject = ['slots', 'sidebarRightTabs']
const TAB_ID = '@eduwork/dsh-diagram'
// Not `drawio`: the community draw.io plugin registers that kind, and DSH refuses a second one.
const TAB_KIND = 'eduwork-diagram'

interface SessionScope { sessionId: string; cwd?: string }
interface FileViewerProps { content?: string; version?: string; truncated?: boolean; path: string; scope: SessionScope }
interface OfficialContext extends Context { slots: any; sidebarRightTabs: any }

export function apply(ctx: Context): void {
  const official = ctx as OfficialContext
  ctx.effect(() => official.sidebarRightTabs.register({
    id: TAB_ID,
    kind: TAB_KIND,
    // Switching to another tab keeps the canvas, with edits not yet written or a conflict still open.
    keepMounted: true,
    // The whole-address glob is what actually wins this file: tab types are
    // ranked by priority band, then by the length of the matched pattern, so a
    // bare `*.drawio` (8 characters) loses the claim to any type declaring a
    // broader address glob in the same `extension` band — e.g.
    // dsh-better-sidebar's file editor (`dsh-resource://file/**`, 22), which
    // then renders the XML instead of this canvas. Keeping both patterns makes
    // the specific one win wherever it matches.
    patterns: ['dsh-resource://file/**/*.drawio', '*.drawio'],
    priority: 'extension',
    title: (address: string) => fileName(parseDrawioAddress(address)?.path ?? 'Draw.io'),
  }), 'dsh-diagram: official tab definition')
  ctx.effect(() => official.slots.inject('sidebar.right.pane.tab', () => official.slots.register({
    name: 'sidebar.right.pane.tab',
    key: TAB_ID,
  }, OfficialDrawioTabBody)), 'dsh-diagram: official tab body')
  ctx.effect(() => official.slots.inject('sidebar.right.pane.tab.title', () => official.slots.register({
    name: 'sidebar.right.pane.tab.title',
    key: TAB_ID,
  }, OfficialDrawioTabTitle)), 'dsh-diagram: official tab title')
}

function OfficialDrawioTabTitle({ useTabInfo }: any): JSX.Element {
  const { tab } = useTabInfo()
  const title = tab?.title || (tab?.navigation?.address ? fileName(parseDrawioAddress(tab.navigation.address)?.path ?? 'Draw.io') : 'Draw.io')
  return <><CanvasIcon size={15} /><span>{title}</span></>
}

function OfficialDrawioTabBody({ sessionId, useSessions, useTabInfo }: any): JSX.Element {
  const { tab } = useTabInfo()
  const rawAddress = tab?.navigation?.address
  const resource = useMemo(() => parseDrawioAddress(rawAddress, sessionId), [rawAddress, sessionId])

  const activeCwd = useSessions((sessions: any) => sessions?.byId?.[sessionId]?.cwd) as string | undefined
  const resourceCwd = useSessions((sessions: any) => resource?.sessionId ? sessions?.byId?.[resource.sessionId]?.cwd : undefined) as string | undefined
  const cwd = activeCwd || resourceCwd
  const effectiveSessionId = sessionId || resource?.sessionId || ''

  // An absolute address carries no session, so it is openable only when it names
  // a file under this session's workspace; the host re-checks that boundary.
  const relativePath = resource?.scope === 'absolute' ? relativeToWorkspace(resource.path, cwd) : null
  const outsideWorkspace = resource?.scope === 'absolute' && cwd !== undefined && relativePath === null
  const openPath = resource?.scope === 'absolute' ? relativePath : resource?.path ?? null

  const [file, setFile] = useState<{ key: string; content: string; version?: string } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const key = `${effectiveSessionId}\0${cwd ?? ''}\0${openPath ?? ''}`

  useEffect(() => {
    if (!openPath || !effectiveSessionId || !cwd) return
    const controller = new AbortController()
    setError(null)
    void fsRead({ sessionId: effectiveSessionId, cwd }, openPath, controller.signal)
      .then(res => { if (!controller.signal.aborted) setFile({ key, content: res.content, version: res.version }) })
      .catch(reason => { if (!controller.signal.aborted) setError(messageOf(reason)) })
    return () => controller.abort()
  }, [key, openPath, effectiveSessionId, cwd])

  if (!resource || !resource.path) {
    return (
      <CenteredMessage
        title="无法打开画板"
        detail={rawAddress ? `无法解析 Draw.io 文件地址：${rawAddress}` : '无法获取文件导航地址。'}
      />
    )
  }
  if (!cwd) {
    return (
      <CenteredMessage
        title="无法打开画板"
        detail="当前会话没有关联可用的工作区，请先在 DSH 中打开或选择一个工作区文件夹。"
      />
    )
  }
  if (outsideWorkspace) {
    return (
      <CenteredMessage
        title="无法打开画板"
        detail={`该文件不在当前工作区内，画板只能打开工作区中的 .drawio 文件：${resource.path}`}
      />
    )
  }
  if (!openPath) return <CenteredMessage title="无法打开画板" detail="无法确定画板文件的工作区相对路径。" />
  if (error) return <CenteredMessage title="画板载入失败" detail={error} />
  if (file?.key !== key) return <CenteredMessage title="正在载入画板" detail={fileName(openPath)} />
  return <DrawioCanvas content={file.content} version={file.version} path={openPath} scope={{ sessionId: effectiveSessionId, cwd }} />
}

function DrawioCanvas({ content, version, truncated, path, scope }: FileViewerProps): JSX.Element {
  const frame = useRef<HTMLIFrameElement>(null)
  // What the file holds as far as the canvas knows: null after a write found it changed, until the user chooses.
  const latestFile = useRef<string | null>(content ?? '')
  const latestEditor = useRef(content ?? '')
  const latestVersion = useRef(version)
  const saveTimer = useRef<number | undefined>(undefined)
  const writing = useRef(false)
  // While a conflict is open, through loading the new version too, edits wait for the user's choice. The file's
  // version when the write found it changed: 保留我的修改 replaces that version only.
  const held = useRef(false)
  const conflictVersion = useRef<string | undefined>(undefined)
  const pollError = useRef<string | null>(null)
  const [ready, setReady] = useState(false)
  const [saveState, setSaveState] = useState<'loading' | 'saved' | 'saving' | 'external' | 'conflict' | 'error'>('loading')
  const [error, setError] = useState<string | null>(truncated ? '文件过大，DSH 只返回了截断内容，无法安全打开。' : null)
  const lastUserActivity = useRef(0)
  const isInteracting = useRef(false)
  const { dark, accent: accentColor } = useDshTheme()
  const initialDark = useRef(dark)
  const src = useMemo(() => `/dsh-diagram/runtime/index.html?embed=1&proto=json&spin=1&offline=1&local=1&ui=min&libraries=1&configure=1&noExitBtn=1&saveAndExit=0&dark=${initialDark.current ? '1' : '0'}`, [])

  const post = useCallback((message: unknown) => {
    frame.current?.contentWindow?.postMessage(JSON.stringify(message), window.location.origin)
  }, [])

  // After a conflict: the file replaces the canvas, with any edit made meanwhile.
  const reloadFromDisk = useCallback(async () => {
    try {
      setSaveState('loading')
      const result = await fsRead(scope, path)
      latestFile.current = result.content
      latestEditor.current = result.content
      latestVersion.current = result.version
      post({ action: 'load', xml: result.content, autosave: 1, title: fileName(path), dark, noExitBtn: 1, saveAndExit: 0 })
      held.current = false
      setSaveState('saved')
      setError(null)
    } catch (reason) {
      setSaveState('conflict')
      setError(messageOf(reason))
    }
  }, [scope, path, dark, post])

  // Writes the canvas until the file holds its latest state, one write at a time: an edit made during a write
  // is written after it, on the version it returned.
  const persist = useCallback(async () => {
    if (writing.current || held.current) return
    writing.current = true
    setSaveState('saving')
    try {
      while (latestEditor.current !== latestFile.current) {
        const xml = latestEditor.current
        const outcome = await fsWrite(scope, path, xml, latestVersion.current)
        latestFile.current = xml
        latestVersion.current = outcome.version
      }
      setSaveState('saved')
      setError(null)
    } catch (reason) {
      if (reason instanceof FileConflict) {
        held.current = true
        latestFile.current = null
        conflictVersion.current = reason.version
        setSaveState('conflict')
        setError(null)
      } else if (latestFile.current === null) {
        // 保留我的修改 failed otherwise: the choice stays open.
        held.current = true
        setSaveState('conflict')
        setError(messageOf(reason))
      } else {
        setSaveState('error')
        setError(messageOf(reason))
      }
    } finally {
      writing.current = false
    }
  }, [scope.sessionId, scope.cwd, path])

  // After a conflict: write this canvas over the version the conflict found. If the file changed again since,
  // the conflict stays.
  const keepMine = useCallback(() => {
    held.current = false
    latestVersion.current = conflictVersion.current
    void persist()
  }, [persist])

  const scheduleSave = useCallback((xml: string, immediate = false) => {
    lastUserActivity.current = Date.now()
    latestEditor.current = xml
    if (saveTimer.current !== undefined) {
      window.clearTimeout(saveTimer.current)
      saveTimer.current = undefined
    }
    if (immediate) {
      void persist()
    } else {
      saveTimer.current = window.setTimeout(() => {
        saveTimer.current = undefined
        void persist()
      }, 350)
    }
  }, [persist])

  useEffect(() => {
    latestFile.current = content ?? ''
    latestEditor.current = content ?? ''
    latestVersion.current = version
  }, [content, version, path])

  // draw.io's in-place text editor hands its text over only when the edit ends, and stays in the page until then,
  // focused or not.
  const editingText = () => Boolean(frame.current?.contentDocument?.querySelector('.mxCellEditor'))

  const markActivity = useCallback(() => {
    lastUserActivity.current = Date.now()
  }, [])

  useEffect(() => {
    const attached = new WeakSet<Document>()
    const handleFrameAttach = () => {
      try {
        const doc = frame.current?.contentDocument
        if (!doc || attached.has(doc)) return
        attached.add(doc)
        const onDown = () => {
          isInteracting.current = true
          lastUserActivity.current = Date.now()
        }
        const onUp = () => {
          isInteracting.current = false
          lastUserActivity.current = Date.now()
        }
        const onKey = () => {
          lastUserActivity.current = Date.now()
        }
        // 仅在用户按住拖拽、松手或输入时感知，单纯鼠标移动(hover)不打断
        doc.addEventListener('pointerdown', onDown, true)
        doc.addEventListener('pointerup', onUp, true)
        doc.addEventListener('keydown', onKey, true)
      } catch {}
    }
    const timer = window.setInterval(handleFrameAttach, 800)
    return () => window.clearInterval(timer)
  }, [])

  const [menuOpen, setMenuOpen] = useState(false)
  const [exportFormat, setExportFormat] = useState<'png' | 'svg' | 'xmlpng'>('png')
  const [isTransparent, setIsTransparent] = useState(false)
  const [isExporting, setIsExporting] = useState(false)
  const [toast, setToast] = useState<string | null>(null)
  const pendingExport = useRef<{ format: 'png' | 'svg' | 'xmlpng'; target: 'workspace' | 'download' | 'clipboard'; targetPath: string } | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  const showToast = useCallback((msg: string) => {
    setToast(msg)
    window.setTimeout(() => setToast(current => current === msg ? null : current), 3200)
  }, [])

  const startExport = useCallback((target: 'workspace' | 'download' | 'clipboard') => {
    if (!ready || isExporting) return
    // The workspace target is SVG-only: DSH's filesystem service writes text
    // (there is no binary write seam), so a raster export would land as base64
    // text. PNG and XML-PNG stay available through download and clipboard.
    if (target === 'workspace' && exportFormat !== 'svg') {
      showToast('仅 SVG 支持保存到工作区，PNG / XML-PNG 请使用下载或剪贴板')
      return
    }
    const ext = exportFormat === 'svg' ? '.svg' : exportFormat === 'xmlpng' ? '.drawio.png' : '.png'
    const base = path.replace(/\.drawio$/i, '')
    const targetPath = `${base}${ext}`

    pendingExport.current = {
      format: exportFormat,
      target,
      targetPath,
    }
    setIsExporting(true)
    setMenuOpen(false)
    post({
      action: 'export',
      format: exportFormat,
      scale: exportFormat === 'svg' ? 1 : 2,
      transparent: isTransparent,
      border: 10,
      spin: '正在渲染导出图片...',
    })
  }, [ready, isExporting, exportFormat, isTransparent, path, post, showToast])

  const handleExportResult = useCallback(async (pending: { format: 'png' | 'svg' | 'xmlpng'; target: 'workspace' | 'download' | 'clipboard'; targetPath: string }, data: string) => {
    try {
      if (pending.target === 'download') {
        const link = document.createElement('a')
        link.download = fileName(pending.targetPath)
        link.href = data
        document.body.appendChild(link)
        link.click()
        document.body.removeChild(link)
        showToast(`已开始下载：${fileName(pending.targetPath)}`)
      } else if (pending.target === 'clipboard') {
        try {
          if (pending.format === 'svg') {
            const svgText = svgMarkupOf(data) ?? data
            await navigator.clipboard.writeText(svgText)
            showToast('已复制 SVG 代码到剪贴板')
          } else {
            const res = await fetch(data)
            const blob = await res.blob()
            await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
            showToast('已复制图片到剪贴板')
          }
        } catch {
          // 剪贴板受限或报错时降级为自动下载
          const link = document.createElement('a')
          link.download = fileName(pending.targetPath)
          link.href = data
          document.body.appendChild(link)
          link.click()
          document.body.removeChild(link)
          showToast(`剪贴板无权限，已自动下载：${fileName(pending.targetPath)}`)
        }
      } else if (pending.target === 'workspace') {
        const result = await fsSaveImage(scope, pending.targetPath, data)
        showToast(`已保存到工作区：${fileName(result.path)} (${Math.round(result.bytes / 1024)} KB)`)
      }
    } catch (reason) {
      setError(`导出失败：${messageOf(reason)}`)
    }
  }, [scope, showToast])

  useEffect(() => {
    const handleOutsideClick = (e: MouseEvent) => {
      if (menuOpen && menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false)
      }
    }
    window.addEventListener('pointerdown', handleOutsideClick)
    return () => window.removeEventListener('pointerdown', handleOutsideClick)
  }, [menuOpen])

  // The frame says init once, when it loads: re-registering the listener for newer callbacks must not reset the canvas.
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow || event.origin !== window.location.origin) return
      let message: { event?: string; xml?: string; format?: string; data?: string }
      try { message = typeof event.data === 'string' ? JSON.parse(event.data) : event.data }
      catch { return }
      if (message.event === 'configure') {
        post({ action: 'configure', config: { compressXml: false, enableCssDarkMode: true, defaultLibraries: 'general;uml;er;bpmn;flowchart;basic;arrows2', enabledLibraries: null } })
      } else if (message.event === 'init') {
        post({ action: 'load', xml: latestEditor.current, autosave: 1, title: fileName(path), dark, noExitBtn: 1, saveAndExit: 0 })
        setReady(true)
        setSaveState(state => state === 'loading' ? 'saved' : state)
      } else if ((message.event === 'autosave' || message.event === 'save') && typeof message.xml === 'string') {
        scheduleSave(message.xml, message.event === 'save')
      } else if (message.event === 'export' && typeof message.data === 'string') {
        const pending = pendingExport.current
        pendingExport.current = null
        setIsExporting(false)
        if (pending) {
          void handleExportResult(pending, message.data)
        }
      }
    }
    window.addEventListener('message', receive)
    return () => window.removeEventListener('message', receive)
  }, [src, dark, path, post, scheduleSave, handleExportResult])

  useEffect(() => {
    if (!ready || truncated) return
    let cancelled = false
    // A failed read shows until a later one succeeds; an error from saving stays.
    const synced = () => setError(current => current === pollError.current ? null : current)
    const poll = async () => {
      // 1. 用户按住鼠标拖拽或正在改文字时，绝不读取
      if (isInteracting.current || editingText()) return
      // 2. 刚松手或打字后 1.5 秒内（操作缓冲），暂停轮询
      if (Date.now() - lastUserActivity.current < 1500) return
      // 3. 本地正在防抖保存中，不从磁盘读取
      if (saveTimer.current !== undefined) return
      // 4. 正在保存，或画板里有还没写进文件的修改（冲突中文件内容记为未知）时不载入外部版本：保存会发现冲突，由用户选择保留哪一份
      if (writing.current || latestEditor.current !== latestFile.current) return
      // 5. 浏览器标签页切后台时静默
      if (typeof document !== 'undefined' && document.hidden) return

      // 这一轮开始时画板知道的文件版本：期间画板自己写过文件（包括“保留我的修改”），读到的就是旧的，丢弃
      const known = latestVersion.current
      try {
        // 轻量检查版本号
        const stat = await fsStat(scope, path)
        if (cancelled || isInteracting.current || Date.now() - lastUserActivity.current < 1200 || writing.current || latestVersion.current !== known) return
        if (stat.version && latestVersion.current && stat.version === latestVersion.current) return synced()

        const res = await fsRead(scope, path)
        // 6. 响应返回后二次防护：若这期间用户按下了鼠标、开始拖动或改了画板，丢弃本次结果
        if (cancelled || isInteracting.current || editingText() || Date.now() - lastUserActivity.current < 1200 || writing.current || latestVersion.current !== known || latestEditor.current !== latestFile.current) return
        if (res.content === latestFile.current || res.content === latestEditor.current) {
          latestVersion.current = res.version
          return synced()
        }

        latestFile.current = res.content
        latestEditor.current = res.content
        latestVersion.current = res.version
        post({ action: 'load', xml: res.content, autosave: 1, title: fileName(path), dark, noExitBtn: 1, saveAndExit: 0 })
        setSaveState('external')
        synced()
        window.setTimeout(() => { if (!cancelled) setSaveState(state => state === 'external' ? 'saved' : state) }, 1200)
      } catch (reason) {
        // Like a result, a failure is stale once the canvas wrote the file or has edits of its own.
        if (!cancelled && !writing.current && latestVersion.current === known && latestEditor.current === latestFile.current) {
          pollError.current = messageOf(reason)
          setError(pollError.current)
        }
      }
    }
    // 空闲时每 2.5 秒正常读取一次
    const timer = window.setInterval(() => { void poll() }, 2500)
    return () => { cancelled = true; window.clearInterval(timer) }
  }, [ready, truncated, scope.sessionId, scope.cwd, path, dark, post])

  useEffect(() => () => {
    if (saveTimer.current !== undefined) window.clearTimeout(saveTimer.current)
    // Not while a conflict waits for the user's choice: closing the tab chooses neither.
    if (!held.current && latestEditor.current !== latestFile.current) void fsWrite(scope, path, latestEditor.current, latestVersion.current, true)
  }, [scope.sessionId, scope.cwd, path])

  if (truncated) return <CenteredMessage title="无法打开画板" detail="文件内容已被截断，继续编辑可能损坏原文件。" />

  const targetExt = exportFormat === 'svg' ? '.svg' : exportFormat === 'xmlpng' ? '.drawio.png' : '.png'
  const previewName = `${fileName(path).replace(/\.drawio$/i, '')}${targetExt}`

  return (
    <div style={styles.root}>
      <iframe ref={frame} title={`${fileName(path)} Draw.io 画板`} src={src} style={styles.frame} />

      {/* 右上角悬浮导出工具面板 */}
      <div ref={menuRef} style={styles.toolbar}>
        <button
          type="button"
          onClick={() => setMenuOpen(open => !open)}
          disabled={!ready || isExporting}
          style={{ ...styles.exportTrigger, ...(isExporting ? styles.triggerActive : {}) }}
          title="导出当前画板为图片"
        >
          <CameraIcon size={14} />
          <span>{isExporting ? '正在导出...' : '导出图片'}</span>
          <span style={styles.arrowIcon}>▾</span>
        </button>

        {menuOpen ? (
          <div style={styles.exportMenu}>
            <div style={styles.menuHeader}>
              <span style={styles.menuTitle}>导出画板图片</span>
              <span style={styles.menuSub}>{previewName}</span>
            </div>

            <div style={styles.formatRow}>
              {(['png', 'svg', 'xmlpng'] as const).map(fmt => (
                <button
                  key={fmt}
                  type="button"
                  onClick={() => setExportFormat(fmt)}
                  style={{
                    ...styles.formatBtn,
                    ...(exportFormat === fmt ? { ...styles.formatBtnActive, borderColor: accentColor } : {}),
                  }}
                >
                  {fmt === 'png' ? 'PNG (超清)' : fmt === 'svg' ? 'SVG (矢量)' : 'XML-PNG'}
                </button>
              ))}
            </div>

            {exportFormat !== 'svg' ? (
              <label style={styles.checkRow}>
                <input
                  type="checkbox"
                  checked={isTransparent}
                  onChange={e => setIsTransparent(e.target.checked)}
                  style={styles.checkbox}
                />
                <span>透明背景</span>
              </label>
            ) : null}

            {exportFormat !== 'svg' ? (
              <span style={styles.menuSub}>保存到工作区仅支持 SVG；PNG / XML-PNG 请用下载或剪贴板。</span>
            ) : null}

            <div style={styles.actionCol}>
              <button
                type="button"
                onClick={() => startExport('workspace')}
                disabled={exportFormat !== 'svg'}
                title={exportFormat === 'svg' ? `保存为 ${targetExt} 到画板同级目录` : '仅 SVG 支持保存到工作区，PNG / XML-PNG 请使用下载或剪贴板'}
                style={{
                  ...styles.actionBtn,
                  ...(exportFormat === 'svg' ? { ...styles.actionBtnPrimary, background: accentColor } : { opacity: 0.5, cursor: 'not-allowed' }),
                }}
              >
                <SaveIcon size={13} />
                <span>保存到工作区 {exportFormat === 'svg' ? `(${targetExt})` : '(仅 SVG)'}</span>
              </button>

              <button
                type="button"
                onClick={() => startExport('clipboard')}
                style={styles.actionBtn}
              >
                <CopyIcon size={13} />
                <span>复制到剪贴板</span>
              </button>

              <button
                type="button"
                onClick={() => startExport('download')}
                style={styles.actionBtn}
              >
                <DownloadIcon size={13} />
                <span>下载图片文件</span>
              </button>
            </div>
          </div>
        ) : null}
      </div>

      {/* Toast 提示 */}
      {toast ? (
        <div style={styles.toast}>
          <CheckIcon size={14} />
          <span>{toast}</span>
        </div>
      ) : null}

      <div role="status" aria-live="polite" style={{ ...styles.status, ...(saveState === 'error' || saveState === 'conflict' ? styles.statusError : {}) }}>
        <span style={{ ...styles.dot, background: saveState === 'conflict' ? 'var(--dsw-alias-warning, #e6a23c)' : accentColor }} />{statusText(saveState)}
      </div>
      {saveState === 'conflict' ? (
        <div role="group" aria-label="文件已被外部或 AI 修改" style={styles.conflict}>
          <span title={error ?? undefined}>{error ? '上次没有成功，可以重试' : '文件已被外部或 AI 修改'}</span>
          <button type="button" onClick={() => editingText() ? showToast('先点画板空白处结束改字，再保留') : keepMine()} style={styles.conflictButton}>保留我的修改</button>
          <button type="button" onClick={() => void reloadFromDisk()} style={styles.conflictButton}>载入新版本</button>
        </div>
      ) : error ? (
        <button type="button" title={error} onClick={() => setError(null)} style={styles.error}>保存失败 · 点击关闭</button>
      ) : null}
    </div>
  )
}

function useDshTheme(): { dark: boolean; accent: string } {
  const [theme, setTheme] = useState(readDshTheme)
  useEffect(() => {
    const refresh = () => {
      const next = readDshTheme()
      setTheme((current) => current.dark === next.dark && current.accent === next.accent ? current : next)
    }
    const observer = new MutationObserver(refresh)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] })
    observer.observe(document.body, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] })
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    media.addEventListener('change', refresh)
    window.addEventListener('storage', refresh)
    const timer = window.setInterval(refresh, 1000)
    return () => {
      observer.disconnect()
      media.removeEventListener('change', refresh)
      window.removeEventListener('storage', refresh)
      window.clearInterval(timer)
    }
  }, [])
  return theme
}

function readDshTheme(): { dark: boolean; accent: string } {
  return {
    dark: detectDark(),
    accent: localStorage.getItem('dsh-dream-skin:accent') || accent,
  }
}

function detectDark(): boolean {
  const preferred = localStorage.getItem('dsh-dream-skin:builtin-last')
  if (preferred === 'dark') return true
  if (preferred === 'light') return false
  const value = getComputedStyle(document.documentElement).getPropertyValue('--dsw-alias-container-bg').trim()
  const numbers = value.match(/[\d.]+/g)?.slice(0, 3).map(Number)
  if (numbers?.length === 3) return (numbers[0] * .299 + numbers[1] * .587 + numbers[2] * .114) < 128
  return document.documentElement.classList.contains('dark') || window.matchMedia('(prefers-color-scheme: dark)').matches
}

async function fsStat(scope: SessionScope, path: string, signal?: AbortSignal): Promise<{ version: string; size: number }> {
  return call<{ version: string; size: number }>('stat', scope, { path }, false, signal)
}

async function fsRead(scope: SessionScope, path: string, signal?: AbortSignal): Promise<{ content: string; version: string }> {
  return call<{ content: string; version: string }>('read', scope, { path }, false, signal)
}

async function fsWrite(scope: SessionScope, path: string, content: string, version?: string, keepalive = false): Promise<{ version: string }> {
  return call<{ version: string }>('write', scope, { path, content, ...(version ? { version } : {}) }, keepalive)
}

/** A write found the file at another version than the one it was asked to replace. */
class FileConflict extends Error {
  version: string
  constructor(version: string) {
    super('File has been modified by an external process or agent.')
    this.version = version
  }
}

async function fsSaveImage(scope: SessionScope, path: string, data: string): Promise<{ path: string; bytes: number }> {
  return call<{ path: string; bytes: number }>('save-image', scope, { path, data })
}

async function call<T = { ok: true }>(method: string, scope: SessionScope, extra: Record<string, unknown>, keepalive = false, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/dsh-diagram/api/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: scope.sessionId, ...(scope.cwd ? { cwd: scope.cwd } : {}), ...extra }), keepalive, signal })
  const envelope = await response.json().catch(() => null) as { ok?: boolean; value?: T; version?: string; error?: { message?: string } } | null
  if (response.status === 409 && envelope?.version !== undefined) throw new FileConflict(envelope.version)
  if (!response.ok || envelope?.ok !== true || envelope.value === undefined) throw new Error(envelope?.error?.message ?? `HTTP ${response.status}`)
  return envelope.value
}

function CanvasIcon({ size = 16, className }: { size?: number; className?: string }): JSX.Element {
  return <svg className={className} aria-hidden viewBox="0 0 20 20" width={size} height={size} fill="none"><rect x="2.5" y="2.5" width="15" height="15" rx="2.5" stroke="currentColor"/><circle cx="7" cy="7" r="1.5" fill="currentColor"/><circle cx="13" cy="13" r="1.5" fill="currentColor"/><path d="M8.4 7.8l3.2 4.4M8.2 6.2h3.6M6.2 8.2v3.6" stroke="currentColor" strokeLinecap="round"/></svg>
}

function CameraIcon({ size = 16, className }: { size?: number; className?: string }): JSX.Element {
  return <svg className={className} aria-hidden viewBox="0 0 20 20" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M4 6.5A1.5 1.5 0 0 1 5.5 5h1.8a1.5 1.5 0 0 0 1.2-.6l.5-.7A1.5 1.5 0 0 1 10.2 3h1.6a1.5 1.5 0 0 1 1.2.7l.5.7a1.5 1.5 0 0 0 1.2.6h1.8A1.5 1.5 0 0 1 18 6.5v9a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 2 15.5v-9z"/><circle cx="10" cy="11" r="3.5"/></svg>
}

function SaveIcon({ size = 16, className }: { size?: number; className?: string }): JSX.Element {
  return <svg className={className} aria-hidden viewBox="0 0 20 20" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M16 17H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h9.5l3.5 3.5V16a1 1 0 0 1-1 1z"/><path d="M13 17v-6H7v6"/><path d="M7 3v4h6"/></svg>
}

function CopyIcon({ size = 16, className }: { size?: number; className?: string }): JSX.Element {
  return <svg className={className} aria-hidden viewBox="0 0 20 20" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><rect x="7" y="7" width="10" height="10" rx="1.5"/><path d="M4 13H3.5A1.5 1.5 0 0 1 2 11.5v-8A1.5 1.5 0 0 1 3.5 2h8A1.5 1.5 0 0 1 13 3.5V4"/></svg>
}

function DownloadIcon({ size = 16, className }: { size?: number; className?: string }): JSX.Element {
  return <svg className={className} aria-hidden viewBox="0 0 20 20" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M10 3v10m0 0l-3.5-3.5M10 13l3.5-3.5"/><path d="M3 14v2a1.5 1.5 0 0 0 1.5 1.5h11a1.5 1.5 0 0 0 1.5-1.5v-2"/></svg>
}

function CheckIcon({ size = 16, className }: { size?: number; className?: string }): JSX.Element {
  return <svg className={className} aria-hidden viewBox="0 0 20 20" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M4 10.5l4 4 8-9"/></svg>
}

function CenteredMessage({ title, detail }: { title: string; detail: string }): JSX.Element {
  return <div style={styles.center}><strong>{title}</strong><span style={styles.muted}>{detail}</span></div>
}

const fileName = (path: string): string => path.replace(/\\/g, '/').split('/').pop() || path
const messageOf = (reason: unknown): string => reason instanceof Error ? reason.message : String(reason)
const statusText = (state: string): string => state === 'loading' ? '正在载入' : state === 'saving' ? '正在保存' : state === 'external' ? '已同步 AI 修改' : state === 'conflict' ? '检测到冲突' : state === 'error' ? '保存失败' : '已保存'
const fg = 'var(--dsw-alias-label-primary, currentColor)'
const muted = 'var(--dsw-alias-label-secondary, rgba(127,127,127,.9))'
const layer = 'var(--dsw-alias-container-bg, Canvas)'
const border = 'var(--dsw-alias-border-l3, rgba(127,127,127,.24))'
const accent = 'var(--dsw-alias-brand-primary, #ed67ad)'
const styles: Record<string, React.CSSProperties> = {
  root: { position: 'relative', width: '100%', height: '100%', minHeight: 0, overflow: 'hidden', color: fg, background: layer },
  frame: { display: 'block', width: '100%', height: '100%', border: 0, background: layer },
  toolbar: { position: 'absolute', right: 12, top: 12, zIndex: 10, display: 'flex', flexDirection: 'column', alignItems: 'flex-end' },
  exportTrigger: { display: 'flex', alignItems: 'center', gap: 6, padding: '5px 10px', border: `1px solid ${border}`, borderRadius: 6, color: fg, background: layer, boxShadow: 'var(--dsw-alias-shadow-sm, 0 2px 8px rgba(0,0,0,.12))', fontSize: 12, fontWeight: 500, cursor: 'pointer', backdropFilter: 'blur(8px)', transition: 'all 0.15s ease' },
  triggerActive: { opacity: 0.75, cursor: 'wait' },
  arrowIcon: { fontSize: 10, opacity: 0.6, marginLeft: 2 },
  exportMenu: { marginTop: 6, width: 220, padding: 12, border: `1px solid ${border}`, borderRadius: 8, background: layer, boxShadow: 'var(--dsw-alias-shadow-md, 0 6px 20px rgba(0,0,0,.18))', backdropFilter: 'blur(12px)', display: 'flex', flexDirection: 'column', gap: 10 },
  menuHeader: { display: 'flex', flexDirection: 'column', gap: 2, paddingBottom: 6, borderBottom: `1px solid ${border}` },
  menuTitle: { fontSize: 12, fontWeight: 600, color: fg },
  menuSub: { fontSize: 10, color: muted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  formatRow: { display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 4 },
  formatBtn: { padding: '4px 2px', border: `1px solid ${border}`, borderRadius: 4, background: 'transparent', color: muted, fontSize: 10.5, cursor: 'pointer', textAlign: 'center', transition: 'all 0.1s ease' },
  formatBtnActive: { color: fg, fontWeight: 600, background: 'var(--dsw-alias-fill-quaternary, rgba(127,127,127,0.12))' },
  checkRow: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: muted, cursor: 'pointer', userSelect: 'none' },
  checkbox: { cursor: 'pointer', margin: 0 },
  actionCol: { display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 4 },
  actionBtn: { display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, padding: '6px 10px', border: `1px solid ${border}`, borderRadius: 5, background: 'transparent', color: fg, fontSize: 11.5, cursor: 'pointer', transition: 'all 0.12s ease' },
  actionBtnPrimary: { color: '#ffffff', border: 'none', fontWeight: 500 },
  toast: { position: 'absolute', top: 12, left: '50%', transform: 'translateX(-50%)', zIndex: 12, display: 'flex', alignItems: 'center', gap: 6, padding: '6px 14px', border: `1px solid ${border}`, borderRadius: 20, background: layer, color: fg, boxShadow: 'var(--dsw-alias-shadow-md, 0 4px 14px rgba(0,0,0,.16))', fontSize: 12, backdropFilter: 'blur(10px)', pointerEvents: 'none' },
  status: { position: 'absolute', right: 10, bottom: 9, zIndex: 2, display: 'flex', alignItems: 'center', gap: 6, padding: '4px 8px', border: `1px solid ${border}`, borderRadius: 999, color: muted, background: layer, boxShadow: 'var(--dsw-alias-shadow-sm, 0 2px 8px rgba(0,0,0,.12))', fontSize: 11, pointerEvents: 'none' },
  statusError: { color: 'var(--dsw-alias-danger, #d84f5f)' },
  dot: { width: 6, height: 6, borderRadius: 99, background: accent },
  error: { position: 'absolute', left: 10, bottom: 9, zIndex: 3, padding: '5px 9px', border: `1px solid ${border}`, borderRadius: 7, color: 'var(--dsw-alias-danger, #d84f5f)', background: layer, cursor: 'pointer', font: 'inherit', fontSize: 11 },
  conflict: { position: 'absolute', left: 10, bottom: 9, zIndex: 3, display: 'flex', alignItems: 'center', gap: 6, padding: '5px 9px', border: `1px solid ${border}`, borderRadius: 7, color: 'var(--dsw-alias-warning, #e6a23c)', background: layer, fontSize: 11 },
  conflictButton: { padding: '2px 8px', border: `1px solid ${border}`, borderRadius: 5, color: fg, background: layer, cursor: 'pointer', font: 'inherit', fontSize: 11 },
  center: { boxSizing: 'border-box', width: '100%', height: '100%', display: 'grid', placeContent: 'center', gap: 6, padding: 24, color: fg, background: layer, textAlign: 'center' },
  muted: { color: muted, fontSize: 12 },
}
