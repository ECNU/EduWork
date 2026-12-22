import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { runInNewContext } from 'node:vm'
import { patchPermissionIconsRuntime, patchPermissionIconsSource, permissionIconsPatch as patch } from '../patch-permission-icons-runtime.mjs'

const runtime = process.env.EDUWORK_TEST_RUNTIME
const sha256 = value => createHash('sha256').update(value).digest('hex')
test('permission icon adapter refuses unreviewed input', () => {
  assert.throws(() => patchPermissionIconsSource(Buffer.from('changed')), /input changed/)
})

test('permission icon adapter preserves the npm input and rejects version changes and reapplication', { skip: !runtime }, async t => {
  const originalRoot = join(runtime, 'node_modules', patch.package)
  const original = await readFile(join(originalRoot, patch.file))
  const modules = await mkdtemp(join(tmpdir(), 'eduwork-permission-icons-'))
  t.after(() => rm(modules, { recursive: true, force: true }))
  const root = join(modules, patch.package)
  await mkdir(join(root, 'lib'), { recursive: true })
  const manifest = join(root, 'package.json'), target = join(root, patch.file)
  await writeFile(manifest, await readFile(join(originalRoot, 'package.json')))
  await writeFile(target, original)
  const receipt = await patchPermissionIconsRuntime(modules)
  const output = await readFile(target)
  assert.equal(receipt.beforeSHA256, sha256(original))
  assert.equal(receipt.afterSHA256, sha256(output))
  assert.deepEqual(await readFile(join(originalRoot, patch.file)), original)
  await assert.rejects(patchPermissionIconsRuntime(modules), /input changed/)
  assert.deepEqual(await readFile(target), output)
  await writeFile(manifest, JSON.stringify({ name: patch.package, version: '0.2.3' }))
  await assert.rejects(patchPermissionIconsRuntime(modules), /newly qualified/)
  assert.deepEqual(await readFile(target), output)
})

// Run the actual locked client module and its PermissionSelect component.
// Export only this private component for the harness; do not replace its logic.
// Hooks and primitive boundaries are synthetic, while menu/trigger construction
// and the selection handler are the production code. Full browser rendering is
// separately covered by the assembled-product acceptance.
function component(source) {
  let result
  const jsx = (type, props) => ({ type, props })
  const primitives = new Proxy({}, { get: (_, name) => name })
  const dependencies = {
    '@deepseek-ai/dsh-client-store': {},
    '@deepseek-ai/dsh-client-ui-primitives/client': primitives,
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
    react: { useState: value => [value, () => {}], useEffect() {}, useCallback: fn => fn },
  }
  const anchor = 'return module.exports}'
  assert.equal(source.split(anchor).length, 2)
  runInNewContext(source.replace(anchor, 'module.exports.testPermissionSelect=PermissionSelect;' + anchor), {
    window: { __ModuleLoader__: { load({ factory }) {
      result = factory(name => { assert.ok(name in dependencies, name); return dependencies[name] })
    } } },
  })
  return result.testPermissionSelect
}

test('actual permission component supplies both icons while preserving IDs and reserved-mode behavior', { skip: !runtime }, async () => {
  const input = await readFile(join(runtime, 'node_modules', patch.package, patch.file))
  const before = component(input.toString('utf8'))
  const after = component(patchPermissionIconsSource(input))
  const options = ['read-only', 'workspace-write', 'auto-approval', 'danger-full-access', 'auto', 'custom-team']
    .map(value => ({ value, name: value === 'auto-approval' ? '自动审批' : value, description: 'host description' }))
  const calls = []
  const render = (Component, currentValue) => Component({
    locked: false, select: async id => { calls.push(id); return true },
    useProjection: () => ({ currentValue }),
    usePermissionCatalog: selector => selector({ value: { options } }),
    t: (key, args) => args?.name ?? key,
  }).props.children[0].props
  const old = render(before, 'auto-approval'), current = render(after, 'auto-approval')
  assert.equal(old.items.find(item => item.id === 'auto-approval').icon, undefined)
  const icon = current.items.find(item => item.id === 'auto-approval').icon
  assert.equal(icon.type, 'PermissionIconAutoReviewRegular')
  assert.equal(current.anchor.props.children[0].props.children.type, 'PermissionIconAutoReviewMedium')
  assert.equal(current.anchor.props.children[0].props['aria-hidden'], true)
  assert.equal(current.anchor.props.title, 'host description')
  assert.equal(current.items.find(item => item.id === 'auto-approval').label, '自动审批')
  assert.equal(current.items.find(item => item.id === 'custom-team').icon, undefined)
  for (const id of ['read-only', 'workspace-write', 'danger-full-access', 'auto']) {
    assert.equal(JSON.stringify(current.items.find(item => item.id === id)), JSON.stringify(old.items.find(item => item.id === id)))
  }
  const menu = render(after, 'workspace-write')
  menu.onSelect('auto-approval')
  assert.deepEqual(calls, ['auto-approval'], 'custom preset submits its unchanged ID')
  menu.onSelect('auto')
  menu.onSelect('danger-full-access')
  assert.deepEqual(calls, ['auto-approval'], 'reserved presets still wait for their own confirmation')
  assert.equal(render(after, 'workspace-write').selectedId, 'workspace-write', 'no default selection change')
})
