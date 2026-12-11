/**
 * Which browser the page is in, as far as adding it to the Home Screen goes:
 * where the button is and what it is called differ by browser and version.
 */

/** What the page knows about its browser: the User-Agent, touch points, and the brands of User-Agent Client Hints where offered. */
export interface Agent { readonly userAgent: string; readonly maxTouchPoints: number; readonly brands?: readonly string[] }

export type Platform =
  /** Safari from iOS 26, whose Share is under ··· beside the address bar. */
  | 'ios-safari-26'
  /** Safari before iOS 26, with Share at the bottom. */
  | 'ios-safari'
  /** Safari on an iPad, with Share at the top. */
  | 'ipad-safari'
  | 'ios-other'
  | 'android-edge'
  | 'android-chrome'
  | 'android-other'

/** iPadOS gives Safari a Mac's User-Agent; only touch tells them apart. */
const isIpad = ({ userAgent, maxTouchPoints }: Agent): boolean => /iPad/.test(userAgent) || (userAgent.includes('Macintosh') && maxTouchPoints > 1)
export const isIos = (agent: Agent): boolean => /iPhone|iPod/.test(agent.userAgent) || isIpad(agent)

/** iOS browsers that name a Safari version as Safari does. */
const NOT_SAFARI = /EdgiOS|MQQBrowser|UCBrowser|baiduboxapp|baidubrowser|Quark|SogouMobileBrowser|QHBrowser/

/** The browser's Home Screen steps; undefined on a computer, which needs none. */
export function platformOf(agent: Agent): Platform | undefined {
  const { userAgent, brands = [] } = agent
  if (isIos(agent)) {
    const safari = /Version\/(\d+)[\d.]* .*Safari\//.exec(userAgent)
    if (safari === null || NOT_SAFARI.test(userAgent)) return 'ios-other'
    if (isIpad(agent)) return 'ipad-safari'
    return Number(safari[1]) >= 26 ? 'ios-safari-26' : 'ios-safari'
  }
  if (!/Android/.test(userAgent)) return undefined
  if (/EdgA\//.test(userAgent) || brands.includes('Microsoft Edge')) return 'android-edge'
  // Browsers built on Chromium say Chrome in their User-Agent too; only the Client Hints brand is Chrome's own.
  return brands.includes('Google Chrome') ? 'android-chrome' : 'android-other'
}

export function currentAgent(): Agent {
  const brands = (navigator as { userAgentData?: { brands: { brand: string }[] } }).userAgentData?.brands.map(({ brand }) => brand)
  return { userAgent: navigator.userAgent, maxTouchPoints: navigator.maxTouchPoints, ...brands !== undefined && { brands } }
}

/** Opened from the Home Screen. */
export const standalone = (): boolean => matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true
