/**
 * Notices on a remote device: a settings section with the switch, and the
 * conversation on screen told to the loader page, which carries out both
 * (web/push.ts). A tapped notice opens its conversation here.
 */
import { useEffect, useState, type ReactNode } from 'react'
import type { PushState, RemotePush } from '../web/bridge.ts'
import type { Key } from './locale.ts'
import { accent, button, note, primary, section } from './styles.ts'

interface Props { t(key: Key): string; push: RemotePush }

const STATE_NOTE: Partial<Record<PushState, Key>> = { install: 'deviceInstall', denied: 'deviceDenied', unsupported: 'deviceUnsupported' }
const FAILURE: Record<'offline' | 'unpaired' | 'unreachable', Key> = { offline: 'deviceOffline', unpaired: 'deviceUnpaired', unreachable: 'deviceUnreachable' }

function DeviceNotices({ t, push }: Props) {
  const [status, setStatus] = useState<Awaited<ReturnType<RemotePush['status']>>>()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<Key>()
  useEffect(() => void push.status().then(setStatus), [push])

  const set = async (on: boolean): Promise<void> => {
    setFailure(undefined)
    if (status?.state === 'install') return push.guide()
    // Asked here, in the frame the user touched: browsers ask only on a gesture.
    if (on) {
      const permission = await Notification.requestPermission()
      if (permission !== 'granted') {
        const current = await push.status()
        setStatus(current)
        // Left undecided when the request is dismissed, or blocked without asking (Edge, for a site the user rarely
        // visits); a browser that then blocks the site for good reports denied, which has its own note.
        if (permission === 'default' && current.state === 'off') setFailure('deviceNotAllowed')
        return
      }
    }
    setBusy(true)
    const result: { state: PushState; failure?: keyof typeof FAILURE } = await (on ? push.enable() : push.disable()).finally(() => setBusy(false))
    setStatus(current => current && { ...current, state: result.state })
    setFailure(result.failure && FAILURE[result.failure])
  }

  const message = busy ? 'deviceTesting' : failure ?? (status && STATE_NOTE[status.state])
  return (
    <div style={{ color: primary }}>
      <h3 style={{ margin: 0, fontSize: 16, fontWeight: 650 }}>{t('deviceTitle')}</h3>
      <p style={note}>{t('deviceIntro')}</p>
      <section style={section}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 14 }}>
          <input type="checkbox" role="switch" style={{ accentColor: accent }} checked={status?.state === 'on'}
            disabled={busy || status === undefined || status.state === 'denied' || status.state === 'unsupported'}
            onChange={event => void set(event.currentTarget.checked)} />
          {t('deviceSwitch')}
        </label>
        <p style={note}>{t('deviceAsleep')}</p>
        {message !== undefined && <p role={failure ? 'alert' : 'status'} style={note}>{t(message)}</p>}
        {status?.guide === true && <button type="button" style={{ ...button, marginTop: 10 }} onClick={() => push.guide()}>{t('addToHomeScreen')}</button>}
      </section>
    </div>
  )
}

interface Selection { getSnapshot(): { props?: { sessionId?: string }; current?: string }; subscribe(listener: () => void): () => void }

/** DSH's slots, where settings sections and actions are added. */
export interface Slots { inject(name: string, register: () => () => void): void; register<P>(entry: object, component: (props: P) => ReactNode): () => void }

export interface NoticesSurface {
  slots: Slots
  inject(deps: string[], callback: (surface: NoticesSurface & {
    sessions: { list: Selection }
    uiWorkspace: { openSession(sessionId: string): void }
    /** activePanelId is null while the conversation shows, rather than a global panel such as the calendar. */
    layout: { panelInfo: { getSnapshot(): { activePanelId: string | null }; subscribe(listener: () => void): () => void } }
    get(name: 'uiSession'): { adapter: { current: Selection } } | undefined
    effect(execute: () => () => void, label?: string): void
  }) => void): void
}

export function notices(ctx: NoticesSurface, t: (key: Key) => string, push: RemotePush): void {
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section', id: 'remote-access.device', order: 16, label: () => t('deviceNav'), inject: () => ({ t, push }),
  }, DeviceNotices))
  ctx.inject(['sessions', 'uiWorkspace', 'layout'], inner => {
    // DSH 0.2 keeps the current conversation in the UI session adapter, as workbench-native reads it; a global panel may cover it.
    const selection = inner.get('uiSession')?.adapter.current ?? inner.sessions.list
    const panel = inner.layout.panelInfo
    inner.effect(() => {
      const report = (): void => {
        const value = selection.getSnapshot()
        push.viewing(panel.getSnapshot().activePanelId === null ? value.props?.sessionId || value.current || undefined : undefined)
      }
      report()
      const stops = [selection.subscribe(report), panel.subscribe(report)]
      return () => stops.forEach(stop => stop())
    }, 'remote-access: conversation on screen')
    inner.effect(() => push.onOpenSession(sessionId => inner.uiWorkspace.openSession(sessionId)), 'remote-access: tapped notices')
  })
}
