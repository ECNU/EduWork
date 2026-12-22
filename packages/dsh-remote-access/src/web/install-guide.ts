/**
 * How to add the page to the Home Screen in this browser: numbered steps with
 * the browser's own buttons drawn in, and an arrow at the edge of the screen
 * where the first one is. On Android the steps start with letting the browser
 * add home screen icons, which Xiaomi, Huawei and other phones refuse
 * third-party browsers by default, and where the browser offers its own
 * install prompt, a button opens it instead.
 */
import { copyText, h, type Child } from './dom.ts'
import type { Platform } from './platform.ts'
import { text } from './text.ts'

/** What to do once the page is on the Home Screen. */
export type After = keyof typeof text.guideAfter

/** Where the first step's button is: the edge of the screen, and where along it. */
const POINT: Partial<Record<Platform, readonly ['top' | 'bottom', 'center' | 'end']>> = {
  'ios-safari-26': ['bottom', 'end'],
  'ios-safari': ['bottom', 'center'],
  'ipad-safari': ['top', 'end'],
  'android-edge': ['bottom', 'center'],
  'android-chrome': ['top', 'end'],
}
const ARROWS = { 'top end': '↗', 'top center': '↑', 'bottom end': '↘', 'bottom center': '↓' }

/** Safari's Share: a box with an arrow up out of it. */
const SHARE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 9H6v11h12V9h-2M12 3v12M8 7l4-4 4 4"/></svg>'
const GLYPHS: Record<string, string> = { more: '···', kebab: '⋮', menu: '≡' }

function icon(name: string): HTMLElement {
  const glyph = h('span', { className: 'glyph', ariaHidden: 'true' })
  if (name === 'share') glyph.innerHTML = SHARE
  else glyph.textContent = GLYPHS[name] ?? ''
  return glyph
}

/** A step whose `{name}`s are the browser's buttons. */
function step(template: string): HTMLLIElement {
  return h('li', {}, ...template.split(/\{(\w+)\}/).map((part, index) => index % 2 === 1 ? icon(part) : part))
}

interface InstallPrompt extends Event {
  prompt(): Promise<void>
  readonly userChoice: Promise<{ readonly outcome: 'accepted' | 'dismissed' }>
}
let installPrompt: InstallPrompt | undefined
addEventListener('beforeinstallprompt', event => {
  event.preventDefault()
  installPrompt = event as InstallPrompt
})
addEventListener('appinstalled', () => { installPrompt = undefined })

/**
 * The steps for this browser, ending with what to do once the page is added.
 * @param onInstalled - closes the guide once the browser's own prompt added it.
 */
export function guideSteps(platform: Platform, after: After, onInstalled?: () => void): Child[] {
  const prompt = onInstalled === undefined ? undefined : installPrompt
  const point = POINT[platform]
  const address = h('p', { className: 'link', textContent: new URL(document.baseURI).href })
  const copy = h('button', { textContent: text.copyAddress })
  copy.onclick = () => void copyText(address.textContent!, address).then(copied => (copy.textContent = copied ? text.copied : text.copyByHand))
  return [
    prompt !== undefined && h('button', {
      className: 'primary', textContent: text.guideInstall, onclick: async () => {
        installPrompt = undefined
        await prompt.prompt()
        if ((await prompt.userChoice).outcome === 'accepted') onInstalled?.()
      },
    }),
    h('ol', { className: 'steps' },
      platform.startsWith('android') && step(text.guideShortcut),
      ...prompt !== undefined ? [step(text.guidePrompt)] : text.guide[platform].map(step),
      step(text.guideAfter[after])),
    platform === 'android-other' && address,
    platform === 'android-other' && copy,
    prompt === undefined && point !== undefined && h('div', { className: `pointer ${point.join(' ')}`, ariaHidden: 'true', textContent: ARROWS[point.join(' ') as keyof typeof ARROWS] }),
  ]
}

/** The steps on a sheet over the page, until the user closes it. */
export function showGuide(platform: Platform, after: After, onClose?: () => void): void {
  document.querySelector('.guide')?.remove()
  const close = (): void => {
    sheet.remove()
    onClose?.()
  }
  const steps = guideSteps(platform, after, close)
  const edge = POINT[platform]?.[0]
  const sheet = h('div', { className: `guide${edge === undefined ? '' : ` edge-${edge}`}`, role: 'dialog', ariaLabel: text.guideTitle },
    h('div', { className: 'card' }, h('h1', { textContent: text.guideTitle }), ...steps, h('button', { textContent: text.guideClose, onclick: close })))
  document.body.append(sheet)
}
