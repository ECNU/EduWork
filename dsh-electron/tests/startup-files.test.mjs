import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { warmStartupFiles } from '../src/startup-files.mjs'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-startup-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const product = join(root, 'product'), userData = join(root, 'profile')
  await mkdir(userData)
  const modules = join(product, 'd/node_modules')
  const add = async path => {
    const file = join(modules, path)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, 'synthetic')
    return file
  }
  return { add, modules, options: { product, userData, platform: 'win32', version: 'dev.1', cancelled: () => false } }
}

test('startup reads only bundled manifests, scripts and translations and skips directory links', async t => {
  const { add, modules, options } = await fixture(t)
  const expected = await Promise.all([
    'dep/package.json', '@deepseek-ai/host/package.json', '@deepseek-ai/host/lib/index.mjs',
    '@eduwork/plugin/lib/client.js', '@chatecnu-work/ui/locale/zh.json',
  ].map(add))
  await add('dep/lib/index.js')
  await add('@eduwork/plugin/lib/debug.map')
  await add('@eduwork/plugin/lib/nested/private.js')
  await add('@eduwork/plugin/locale/data.txt')
  await add('@eduwork/node_modules/package.json')
  await writeFile(join(options.userData, 'package.json'), 'private')
  await writeFile(join(options.userData, 'en.json'), 'private')
  await symlink(options.userData, join(modules, '@deepseek-ai/user'), 'junction')
  await symlink(options.userData, join(modules, '@deepseek-ai/host/locale'), 'junction')
  const seen = []
  await warmStartupFiles({ ...options, read: async file => { seen.push(file) } })
  assert.deepEqual(seen.sort(), expected.sort())
  assert.equal(await readFile(join(options.userData, 'en.json'), 'utf8'), 'private')
})

test('startup overlaps bounded reads, tolerates individual failures and skips repeat launches', async t => {
  const { add, options } = await fixture(t)
  for (let i = 0; i < 12; i++) await add('module' + i + '/package.json')
  let active = 0, peak = 0, total = 0
  const read = async () => {
    peak = Math.max(peak, ++active)
    total++
    await setImmediate()
    active--
    throw Error('unavailable')
  }
  await warmStartupFiles({ ...options, read })
  assert.equal(total, 12)
  assert.ok(peak > 1 && peak <= 4)
  await warmStartupFiles({ ...options, read })
  assert.equal(total, 12)
  await warmStartupFiles({ ...options, version: 'dev.2', read })
  assert.equal(total, 24)
})

test('cancelling startup leaves no completion marker and the next launch can retry', async t => {
  const { add, options } = await fixture(t)
  const file = await add('@eduwork/demo/lib/client.cjs')
  for (let i = 0; i < 12; i++) await add('dep' + i + '/package.json')
  let seen = 0
  await warmStartupFiles({ ...options, cancelled: () => seen > 0, read: async () => { seen++ } })
  assert.ok(seen > 0 && seen <= 4)
  assert.deepEqual(await readdir(options.userData), [])
  await warmStartupFiles(options)
  assert.equal((await readdir(options.userData)).length, 1)
  assert.equal(await readFile(file, 'utf8'), 'synthetic')
})

test('a missing runtime or a linked module root is ignored', async t => {
  const { modules, options } = await fixture(t)
  await warmStartupFiles(options)
  await mkdir(dirname(modules), { recursive: true })
  await mkdir(join(options.userData, 'external'))
  await writeFile(join(options.userData, 'external/package.json'), '{}')
  await symlink(options.userData, modules, 'junction')
  await warmStartupFiles(options)
  assert.deepEqual(await readdir(options.userData), ['external'])
})

test('an omitted layout means portable on Windows only', async t => {
  const { add, options } = await fixture(t)
  await add('dep/package.json')
  let reads = 0
  const read = async () => { reads++ }
  for (const scope of [{ platform: 'darwin' }, { platform: 'linux' }, { dataLayout: 'installed' }, { dataLayout: 'unknown' }]) {
    await warmStartupFiles({ ...options, ...scope, read })
  }
  assert.equal(reads, 0)
  assert.deepEqual(await readdir(options.userData), [])
  await warmStartupFiles({ ...options, dataLayout: undefined, read })
  await warmStartupFiles({ ...options, dataLayout: 'portable', version: 'dev.2', read })
  assert.equal(reads, 2)
})
