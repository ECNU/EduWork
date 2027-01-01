import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'

test('Electron delegates all four native directory entry points including edit workspace', async () => {
  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  const outlets = new Map()
  const ctx = {
    remoteAccess: { whenAccess(method, register) {
      assert.equal(method, 'directoryPicker/pick')
      Array.from(register())
    } },
    slots: { inject: (_name, setup) => setup(), register: ({ name }, render) => outlets.set(name, render) },
  }
  vm.runInNewContext(source, { window: { __ModuleLoader__: { load: entry => entry.factory().apply(ctx) } } })
  assert.deepEqual([...outlets.keys()], [
    'sidebar.workspaces.directoryFlow', 'conversation.hero.workspace.directoryFlow',
    'workspace.picker.directoryFlow', 'workspace.dialogs.directoryFlow',
  ])
  for (const outlet of outlets.values()) {
    const owner = { open: true, busy: false, onPicked() {}, onCancel() {}, onError() {} }
    let rendered = 0
    outlet({ ...owner, renderFactorySlot(name, props, options) {
      assert.equal(name, 'directory.browser.native')
      assert.equal(options.fallback, null)
      for (const key of Object.keys(owner)) assert.equal(props[key], owner[key])
      rendered++
    } })
    assert.equal(rendered, 1)
  }
})
