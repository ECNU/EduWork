import assert from 'node:assert/strict'
import test from 'node:test'
import { platformOf, type Agent } from '../../src/web/platform.ts'

const iphone = (browser: string): Agent => ({ userAgent: `Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) ${browser}`, maxTouchPoints: 5 })
const android = (browser: string, brands?: string[]): Agent => ({ userAgent: `Mozilla/5.0 (Linux; Android 15; 24129PN74C) AppleWebKit/537.36 (KHTML, like Gecko) ${browser}`, maxTouchPoints: 5, ...brands && { brands } })
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15'

test('each browser gets the Home Screen steps of its own', () => {
  const cases: [string, Agent, ReturnType<typeof platformOf>][] = [
    // iOS 26 freezes the system version in the User-Agent; Safari's own version tells.
    ['Safari on iOS 26', iphone('Version/26.0 Mobile/15E148 Safari/604.1'), 'ios-safari-26'],
    ['Safari on iOS 17', iphone('Version/17.5 Mobile/15E148 Safari/604.1'), 'ios-safari'],
    ['Safari on an iPad, which says Macintosh', { userAgent: MAC, maxTouchPoints: 5 }, 'ipad-safari'],
    ['Safari on an older iPad', { userAgent: 'Mozilla/5.0 (iPad; CPU OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1', maxTouchPoints: 5 }, 'ipad-safari'],
    ['Chrome on iPhone', iphone('CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1'), 'ios-other'],
    ['Edge on iPhone, which names a Safari version too', iphone('Version/18.0 EdgiOS/131.0.2903.68 Mobile/15E148 Safari/604.1'), 'ios-other'],
    ['QQ Browser on iPhone', iphone('Version/18.0 MQQBrowser/15.6.0 Mobile/15E148 Safari/604.1'), 'ios-other'],
    ['Edge on Android', android('Chrome/131.0.0.0 Mobile Safari/537.36 EdgA/131.0.0.0'), 'android-edge'],
    ['Chrome on Android', android('Chrome/131.0.0.0 Mobile Safari/537.36', ['Google Chrome', 'Chromium', 'Not_A Brand']), 'android-chrome'],
    // Built on Chromium, it says Chrome in its User-Agent; only its brands tell it is not Chrome.
    ['Xiaomi\'s browser', android('Chrome/122.0.6261.119 Mobile Safari/537.36 XiaoMi/MiuiBrowser/19.6.70905', ['Chromium', 'Not(A:Brand']), 'android-other'],
    ['Firefox on Android', android('Gecko/131.0 Firefox/131.0'), 'android-other'],
    ['Safari on a Mac', { userAgent: MAC, maxTouchPoints: 0 }, undefined],
    ['Chrome on Windows', { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', maxTouchPoints: 0, brands: ['Google Chrome'] }, undefined],
  ]
  for (const [name, agent, platform] of cases) assert.equal(platformOf(agent), platform, name)
})
