// Opt-in check against a running, isolated product and its real UI primitives.
// EDUWORK_DESKTOP_TEST_CDP=http://127.0.0.1:... npm run test:desktop
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { randomUUID } from 'node:crypto'

const endpoint = new URL(process.env.EDUWORK_DESKTOP_TEST_CDP)
assert.ok(endpoint.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(endpoint.hostname))
const browser = await chromium.connectOverCDP(endpoint.href)
const page = browser.contexts()[0].pages().find(page => page.url().startsWith('dsh-app://app/'))
assert.ok(page, 'Use the real isolated EduWork desktop, not a panel fixture')
page.setDefaultTimeout(5000)
const cdp = await page.context().newCDPSession(page)
const owned = [], prefix = 'desktop-calendar-' + randomUUID()
async function rpc(method, args = {}) {
  const result = await page.evaluate(async ({ method, args, rpcId }) => {
    const response = await fetch('/api/' + method, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } }) })
    return (await response.json()).result
  }, { method, args, rpcId: randomUUID() })
  assert.equal(result.ok, true, method)
  return result.value
}
try {
  await page.reload()
  await page.getByRole('button', { name: '日历', exact: true }).click()
  for (const [width, height] of [[1280, 720], [1024, 640]]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
    const close = page.getByRole('button', { name: '收起日程侧栏' })
    if (await close.isVisible()) await close.click()
    await page.getByRole('button', { name: '新建日程', exact: true }).click()
    const form = page.getByRole('complementary', { name: '日程侧栏' }).getByRole('form', { name: '新建日程' })
    const title = `${prefix}-${width}`
    await form.getByLabel('标题', { exact: true }).fill(title)
    await form.getByText('重复与提醒', { exact: true }).click()
    await form.getByRole('combobox', { name: '重复', exact: true }).selectOption('custom')
    await form.getByRole('button', { name: /^周[一二三四五六日]$/, pressed: false }).first().click()
    const save = form.getByRole('button', { name: '保存', exact: true })
    // The sidebar scrolls independently when recurrence fields are expanded.
    await save.scrollIntoViewIfNeeded()
    const rect = await save.boundingBox()
    assert.ok(rect && rect.x >= 0 && rect.x + rect.width <= width && rect.y >= 0 && rect.y + rect.height <= height,
      `Save must be reachable inside the ${width}x${height} desktop viewport`)
    await save.click()
    await form.waitFor({ state: 'hidden' })
    const event = (await rpc('calendar/snapshot')).events.find(event => event.title === title)
    assert.ok(event, 'Actual desktop form must save the recurring event')
    owned.push(event)
    assert.equal(event.recurrence?.freq, 'weekly')
    assert.equal(event.recurrence.byDay.length, 2)
    console.log(`PASS ${width}x${height}: recurring form saves through the desktop sidebar`)
  }
} finally {
  await page.keyboard.press('Escape').catch(() => {})
  try {
    for (const event of owned) await rpc('calendar/deleteEvent', { input: { source: event.source, uid: event.uid } })
    if (owned.length) assert.ok(!(await rpc('calendar/snapshot')).events.some(event => event.title.startsWith(prefix)))
  } finally {
    await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => {})
    await cdp.detach()
    await browser.close()
  }
}
