import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { selectSidebarBrowser, assertSidebarBrowserSettings, launchWaitOptions } from './desktop-smoke-config.mjs'

test('desktop startup waits share the original launch deadline', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000 })
  const deadline = String(Date.now() + 180_000)
  assert.equal(launchWaitOptions(undefined), undefined)
  t.mock.timers.tick(25_000)
  assert.deepEqual(launchWaitOptions(deadline), { timeout: 155_000 })
  t.mock.timers.tick(154_999)
  assert.deepEqual(launchWaitOptions(deadline), { timeout: 1 })
  t.mock.timers.tick(1)
  assert.throws(() => launchWaitOptions(deadline), /deadline/)
  assert.throws(() => launchWaitOptions('invalid'), /deadline/)
})

const runtime = process.env.EDUWORK_TEST_RUNTIME
const composeEntries = runtime && (await import(pathToFileURL(createRequire(join(runtime, 'package.json')).resolve('@deepseek-ai/dsh-app-boot')).href)).composeEntries
const live = { skip: !runtime }
const entry = id => ({ id, name: '@eduwork/dsh-browser-upstream' })
const settings = (id, width = 'sidebar') => ({ ns: id, value: { sidebarWidth: width }, base: { sidebarWidth: 'sidebar' }, autoGenerate: false })

test('smoke selection follows the final enabled replacement, not the first insert', live, () => {
  const composition = [{ insert: [entry('original')] }, { id: 'original', disabled: true }, { insert: [entry('replacement')] }]
  const selected = selectSidebarBrowser(composition, composeEntries)
  assert.equal(selected.id, 'replacement')
  assert.equal(assertSidebarBrowserSettings(selected, [settings('replacement')]).id, 'replacement')
  assert.throws(() => assertSidebarBrowserSettings(selected, [settings('original')]), /replacement is active/)
})

test('smoke selection preserves the generic instance and respects later re-enabling', live, () => {
  const composition = [{ insert: [entry('original')] }]
  assert.equal(selectSidebarBrowser(composition, composeEntries).id, 'original')
  composition.push({ id: 'original', disabled: true }, { id: 'original', disabled: false })
  assert.equal(selectSidebarBrowser(composition, composeEntries).id, 'original')
})

test('smoke selection allows no enabled browser but rejects ambiguous enabled instances', live, () => {
  assert.equal(selectSidebarBrowser([], composeEntries), undefined)
  assert.equal(selectSidebarBrowser([{ insert: [entry('off')] }, { id: 'off', disabled: true }], composeEntries), undefined)
  assert.throws(() => selectSidebarBrowser([{ insert: [entry('one'), entry('two')] }], composeEntries), /Ambiguous.*one, two/)
})

test('selected browser must expose its live settings, width, custom UI and default', () => {
  const selected = entry('selected')
  for (const width of ['sidebar', 'desktop']) {
    assert.deepEqual(assertSidebarBrowserSettings(selected, [settings('selected', width)]), {
      id: 'selected', sidebarWidth: width, baseSidebarWidth: 'sidebar', autoGenerate: false,
    })
  }
  assert.throws(() => assertSidebarBrowserSettings(selected, []), /selected is active/)
  assert.throws(() => assertSidebarBrowserSettings(selected, [settings('selected', 'invalid')]), /sidebarWidth/)
  assert.throws(() => assertSidebarBrowserSettings(selected, [{ ...settings('selected'), autoGenerate: true }]), /own settings UI/)
  assert.throws(() => assertSidebarBrowserSettings(selected, [{ ...settings('selected'), base: { sidebarWidth: 'desktop' } }]), /follows the Sidebar/)
})
