import { createElement as h, useEffect, useState } from 'react'
import defaults from '../locales/highlights.json'
import { startTour } from './tour'
import type { GuideCopy, GuideLocale } from './copy'

const releases = 'https://github.com/ECNU/EduWork/releases'
const targets = {
  check: '[data-about-check]',
  channel: '[data-eduwork-update-panel] [role="radiogroup"]',
  components: '[data-about-components] > summary',
}
type Key = keyof typeof targets
type HighlightCopy = { ui?: Record<string, string>; steps?: Partial<Record<Key, { title?: string; body?: string }>> }
export type HighlightConfig = { version: string; releaseNotesUrl?: string; copy?: Partial<Record<GuideLocale, HighlightCopy>> }
type State = { tourSeen?: unknown; lastHighlights?: unknown }
type Form = {
  getSnapshot(): { value?: State }
  subscribe(check: () => void): () => void
  set(field: string, value: unknown): Promise<unknown>
}

function httpsLink(value?: string) {
  if (!value || !URL.canParse(value)) return
  const url = new URL(value)
  if (url.protocol === 'https:' && !url.username && !url.password) return url
}

export function highlightEdition(version: string, custom?: HighlightConfig, releaseNotesPage?: string) {
  const configured = custom?.version === defaults.version ? custom : undefined
  // About knows the installed build, independently of the curated tour or selected update channel.
  const page = httpsLink(releaseNotesPage)
  if (page) {
    page.searchParams.delete('version')
    if (typeof version === 'string' && /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)) page.searchParams.set('version', version)
  }
  const notes = httpsLink(configured?.releaseNotesUrl)?.href ?? page?.href ?? releases
  const stable = version === defaults.version
  return { stable, supported: stable || version?.startsWith(defaults.version + '-dev.'), notes, configured }
}

export function introDecision(version: string, state?: State) {
  if (!highlightEdition(version).stable || state?.lastHighlights === version) return 'skip'
  if (!state) return 'wait'
  return state.tourSeen === true ? 'offer' : 'first-run'
}

function localized(locale: GuideLocale, configured?: HighlightConfig) {
  const base = defaults[locale]
  const custom = configured?.copy?.[locale]
  const text = (field: unknown, fallback: string) => typeof field === 'string' && field.trim() ? field : fallback
  const ui = Object.fromEntries(Object.entries(base.ui).map(([key, value]) => [key, text(custom?.ui?.[key], value)]))
  const pages = (Object.keys(targets) as Key[]).map(key => ({
    title: text(custom?.steps?.[key]?.title, base.steps[key].title),
    body: text(custom?.steps?.[key]?.body, base.steps[key].body),
    find: (doc: Document) => doc.querySelector(targets[key]),
  }))
  return { ui, pages }
}

// Open book with a fan of pages. Distributions can supply their own theme artwork via CSS.
function Book() {
  return h('svg', { 'aria-hidden': true, viewBox: '0 0 272 108', fill: 'none', stroke: 'currentColor', strokeWidth: .9 },
    ...Array.from({ length: 11 }, (_, i) => h('path', { key: i, d:
      'M142 95 Q' + (106 - i) + ' ' + (58 - i * 4) + ' ' + (25 + i * 6) + ' ' + (81 - i * 7) +
      'L' + (18 + i * 6) + ' ' + (87 - i * 7) + ' M142 95 Q' + (184 + i) + ' ' + (50 - i * 4) + ' ' + (268 - i * 6) + ' ' + (76 - i * 7) })),
    h('path', { d: 'M10 89Q78 72 142 98Q211 72 272 86 M15 94Q81 78 142 101Q215 77 272 91 M136 16l2 8 8 2-8 2-2 8-2-8-8-2 8-2Z M178 8v10m-5-5h10 M49 28v8m-4-4h8' }))
}

const action = { cursor: 'pointer', background: 'transparent', border: 0, padding: '5px 0',
  fontSize: 13, color: 'var(--dsw-alias-state-business-primary, #3269d2)' }

export function registerHighlights(slots: any, form: Form, settings: { highlights?: HighlightConfig; releaseNotesPage?: string }, copy: () => GuideCopy,
  ready: () => boolean, autoStart: boolean) {
  const content = (version: string) => {
    const edition = highlightEdition(version, settings.highlights, settings.releaseNotesPage)
    const locale = (document.documentElement.lang || navigator.language || 'zh').toLowerCase().startsWith('zh') ? 'zh-CN' : 'en'
    const { ui, pages } = localized(locale, edition.configured)
    const replay = () => startTour({ copy: copy(), highlights: pages, onDone: () => {} })
    return { ...edition, ui, replay }
  }
  // The settings store is shared with the sidebar launcher. Wait for About itself to
  // mount before measuring its controls. Never click DSH buttons by translated text.
  let playOnOpenUntil = 0
  function Banner({ version }) {
    const { supported, notes, ui, replay } = content(version)
    useEffect(() => {
      if (!supported || Date.now() > playOnOpenUntil) return
      const frame = requestAnimationFrame(() => { playOnOpenUntil = 0; replay() })
      return () => cancelAnimationFrame(frame)
    }, [version, supported])
    if (!supported) return h('a', { href: notes, target: '_blank', rel: 'noopener noreferrer' }, ui.notes + ' ↗')
    return h('div', { 'data-whats-new': true }, h(Book),
      h('strong', null, h('span', { 'aria-hidden': true }, '✧'), ui.title),
      h('button', { type: 'button', onClick: replay }, ui.experience, h('span', { 'aria-hidden': true }, '  ▸')),
      h('a', { href: notes, target: '_blank', rel: 'noopener noreferrer' }, ui.notes + ' ↗'))
  }

  // A single owner for both windows into this feature. A new profile already gets the first-run tour.
  // No startup prompt on previews, unknown versions or releases without a curated set of changes.
  let offered = false
  function Intro({ version, migrated }) {
    const [visible, show] = useState(false)
    const { stable, ui, replay } = content(version)
    useEffect(() => {
      if (!stable || !autoStart || offered) return
      let timer: ReturnType<typeof setTimeout> | undefined
      let observer: MutationObserver | undefined
      const record = () => {
        offered = true
        void form.set('lastHighlights', version).catch(() => {})
      }
      const check = () => {
        if (offered) return
        const decision = introDecision(version, form.getSnapshot().value)
        if (decision === 'wait' || decision === 'skip') return
        if (decision === 'first-run' || migrated) { record(); return }
        if (!observer) {
          observer = new MutationObserver(check)
          observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-modal', 'open', 'role'] })
        }
        if (!timer && ready()) timer = setTimeout(() => {
          timer = undefined
          if (offered || !ready() || introDecision(version, form.getSnapshot().value) !== 'offer') return
          observer?.disconnect()
          show(true)
          record()
        }, 1200)
      }
      const unsubscribe = form.subscribe(check)
      check()
      return () => { unsubscribe(); observer?.disconnect(); clearTimeout(timer) }
    }, [version, migrated, stable])
    useEffect(() => {
      if (!visible) return
      const observer = new MutationObserver(() => { if (!ready()) show(false) })
      observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-modal', 'open', 'role'] })
      return () => observer.disconnect()
    }, [visible])
    const launch = () => {
      show(false)
      const actions = slots.entries?.('sidebar.settings').find(entry => entry.store)?.store.create().actions
      if (!actions?.openSection) return replay()
      playOnOpenUntil = Date.now() + 3000
      actions.openSection('about')
    }
    if (migrated && stable) return h('button', { type: 'button', style: action, onClick: launch }, ui.experience)
    if (!visible) return null
    return h('aside', { 'aria-label': ui.title, 'data-upgrade-intro': true, style: {
      position: 'fixed', bottom: 20, right: 20, zIndex: 900, width: 'min(344px, calc(100vw - 40px))',
      background: 'var(--dsw-alias-bg-layer-1, #fff)', color: 'var(--dsw-alias-label-primary, #191919)',
      border: '1px solid var(--dsw-alias-border-l2,#ddd)', borderRadius: 14, boxSizing: 'border-box',
      boxShadow: '0 8px 32px #0002', padding: '16px 18px 10px', fontSize: 14, lineHeight: 1.6 } },
      h('strong', null, ui.title + ' · ' + version), h('p', { role: 'status', style: { margin: '5px 0' } }, ui.summary),
      h('button', { type: 'button', style: action, onClick: launch }, ui.experience),
      h('button', { type: 'button', style: { ...action, marginLeft: 18, color: 'inherit' }, onClick: () => show(false) }, ui.dismiss))
  }

  const stops = [slots.inject('settings.about.highlights', () => slots.register({ name: 'settings.about.highlights' }, Banner)),
    slots.inject('eduwork.upgrade.intro', () => slots.register({ name: 'eduwork.upgrade.intro' }, Intro))]
  return () => { for (const stop of stops) if (typeof stop === 'function') stop() }
}
