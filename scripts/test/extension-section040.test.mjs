import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { ExtensionsController } from '../../dsh-plugins/client-ui-extensions/src/controller.js'
import { sectionManager, sectionSnapshot, sectionSource } from '../../dsh-plugins/client-ui-extensions/src/section.js'
import { preview } from '../../dsh-plugins/client-ui-extensions/src/preview.js'
import { extensions } from '../../dsh-plugins/client-ui-extensions/lib/catalog.js'

const shipped = extensions.map(row => ({ ...row, availability: 'installation', enabled: row.defaultEnabled }))
const zh = text => text.zh
const diagram = '@eduwork/dsh-diagram'

test('the component list follows Host entry IDs, including a disabled bundle awaiting restart', async () => {
  const active = { entryId: 'include:diagram', enabled: true, fiberPhase: 'active' }
  const bundle = { name: diagram, enabled: false, rows: [
    { rowId: 'one', moduleName: diagram }, { rowId: 'two', moduleName: diagram, entryId: active.entryId },
  ] }
  const manager = {
    listBundles(options) {
      assert.deepEqual(options, {})
      return { ok: true, value: [bundle] }
    },
    listPlugins(...args) {
      assert.equal(args.length, 0)
      return { ok: true, value: [{ ...active, entryId: 'different' }, active] }
    },
  }
  const adapter = sectionManager(manager)
  const [first, second] = (await adapter.listBundles({})).value[0].rows
  assert.equal(first.live, undefined)
  assert.equal(second.live, active)
  manager.listPlugins = () => ({ ok: false })
  assert.equal((await adapter.listBundles({})).ok, false)
})

test('all shipped plugins have local, localized illustrations independent of user data', () => {
  for (const { name } of shipped) {
    const zh = preview(name, 'zh'), en = preview(name, 'en')
    assert.notEqual(zh.alt, en.alt)
    for (const image of [zh, en]) {
      assert.match(image.src, /^data:image\/svg\+xml,/)
      const svg = decodeURIComponent(image.src.split(',')[1])
      assert.match(svg, /viewBox="0 0 480 270"/)
      assert.doesNotMatch(svg, /<script|href=|<foreignObject|<image/i)
    }
  }
  assert.equal(preview('other', 'zh'), undefined)
})

test('the native section uses a stable order, keeps disabled entries searchable and never owns missing or profile packages', () => {
  const rows = shipped.map(row => row.name.endsWith('remote-access') ? { ...row, availability: 'missing' } : row)
  const snapshot = sectionSnapshot(rows.reverse(), zh)
  assert.equal(snapshot.label, 'EduWork')
  assert.deepEqual(snapshot.entries.map(entry => entry.label),
    ['编辑消息', '批注', '侧聊', '文献检索', '邮件助手', '画图（draw.io）', 'VeryMath 数学科研', '自动审批', '外部智能体'])
  assert.deepEqual(snapshot.ownedPackages, snapshot.entries.map(entry => entry.packageName))
  assert.equal(snapshot.entries.find(entry => entry.id === diagram).enabled, false)
  assert.equal(snapshot.entries.find(entry => entry.label === '侧聊').enabled, true)
  assert.equal(sectionSnapshot(shipped, zh).entries.length, extensions.length)
  assert.deepEqual(sectionSnapshot([{ ...rows[0], availability: 'profile' }], zh).ownedPackages, [])
})

test('the page shares a cached, localized snapshot and re-reads actual selections when reopened', async () => {
  let calls = 0, lang = 'zh', enabled = true
  const listeners = new Set()
  const locale = {
    resolveText: text => text[lang],
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) },
  }
  const controller = new ExtensionsController({
    async listBundles() {
      calls++
      return { ok: true, value: [{ name: diagram, availability: 'installation', enabled }] }
    },
  })
  const source = sectionSource(controller, locale)
  assert.deepEqual(source.getSnapshot().entries, [])
  assert.equal(calls, 0)
  let invalidations = 0
  const off = source.subscribe(() => invalidations++)
  const off2 = source.subscribe(() => {})
  await setImmediate()
  assert.equal(calls, 1)
  assert.equal(listeners.size, 1)
  const first = source.getSnapshot()
  assert.equal(first, source.getSnapshot())
  assert.equal(first.entries[0].enabled, true)
  lang = 'en'
  for (const fn of listeners) fn()
  assert.notEqual(source.getSnapshot(), first)
  assert.equal(source.getSnapshot().entries[0].label, 'Diagrams (draw.io)')
  assert(invalidations > 0)
  off()
  assert.equal(listeners.size, 1)
  off2()
  assert.equal(listeners.size, 0)
  enabled = false
  const close = source.subscribe(() => {})
  await setImmediate()
  assert.equal(calls, 2)
  assert.equal(source.getSnapshot().entries[0].enabled, false)
  close()
  controller.dispose()
})

test('a failed first read keeps a retry entry and a later successful read clears it', async () => {
  const controller = new ExtensionsController({ listBundles: async () => ({ ok: false }) })
  const source = sectionSource(controller, { resolveText: zh, subscribe: () => () => {} }, () => '重试')
  const off = source.subscribe(() => {})
  await setImmediate()
  assert.deepEqual(source.getSnapshot().entries, [{ id: 'retry', label: '重试' }])
  controller.manager.listBundles = async () => ({ ok: true, value: shipped })
  await controller.refresh()
  assert.deepEqual(source.getSnapshot(), sectionSnapshot(shipped, zh))
  off()
  controller.dispose()
})

test('losing both the write and inventory response locks every stale switch until a fresh read', async () => {
  let writes = 0, offline = false
  const controller = new ExtensionsController({
    listBundles: async () => offline ? { ok: false } : { ok: true, value: shipped },
    setBundleEnabled: async () => {
      writes++
      if (offline) throw Error('disconnected')
      return { ok: true, value: { application: 'applied' } }
    },
  })
  await controller.refresh()
  offline = true
  await controller.setEnabled(diagram, true)
  assert.equal(controller.state.error, 'loadFailed')
  await controller.setEnabled('@eduwork/dsh-side-chat', false)
  assert.equal(writes, 1)
  offline = false
  const pending = controller.refresh()
  await controller.setEnabled(diagram, true)
  await pending
  assert.equal(writes, 1)
  await controller.setEnabled(diagram, true)
  assert.equal(writes, 2)
})

test('changing a second plugin does not clear a pending restart for the first', async () => {
  const controller = new ExtensionsController({
    listBundles: async () => ({ ok: true, value: shipped }),
    setBundleEnabled: async (name, enabled) => ({
      ok: true, value: { application: name === diagram && enabled ? 'restart-required' : 'applied' },
    }),
  })
  await controller.refresh()
  await controller.setEnabled(diagram, true)
  await controller.setEnabled('@eduwork/dsh-side-chat', false)
  assert.deepEqual(controller.state.notices, { [diagram]: 'restartRequired' })
  await controller.setEnabled(diagram, false)
  assert.deepEqual(controller.state.notices, {})
  controller.dispose()
})
