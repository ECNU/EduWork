import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { desktopManifest040 } from './desktop-manifest.mjs'

const cli = '@deepseek-ai/dsh'
const catalog = '@deepseek-ai/dsh-official-bundles'
const option = '@deepseek-ai/dsh-timeline'
const demand = '@deepseek-ai/dsh-subagent-claude-code'
const version = '0.4.0-rc.2'
const manifest = { private: true, dependencies: { [cli]: version, existing: '1.2.3' } }
const dependencies = { [option]: version, [catalog]: version }
const dsh = { bundle: { patch: './cordis.patch.yml' } }

async function fixture(t, options = [option]) {
  const root = await mkdtemp(join(tmpdir(), 'desktop-manifest-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dir = name => join(root, 'node_modules', name)
  const write = async (name, fields) => {
    await mkdir(dir(name), { recursive: true })
    await writeFile(join(dir(name), 'package.json'), JSON.stringify({ name, version, ...fields }))
  }
  await writeFile(join(root, 'package.json'), JSON.stringify(manifest))
  await write(cli, { dependencies })
  await write(catalog, { type: 'module' })
  await mkdir(join(dir(catalog), 'lib'))
  await writeFile(join(dir(catalog), 'lib/index.js'),
    'export const OPTIONAL_BUNDLES = ' + JSON.stringify(options) + ', ON_DEMAND_BUNDLES = ' + JSON.stringify([demand]))
  await write(option, { dsh })
  await writeFile(join(dir(option), dsh.bundle.patch), '[]')
  return { root, dir, write }
}

test('desktop discovery adds only shipped options and leaves the Web anchor unchanged', async t => {
  const { root } = await fixture(t)
  const anchor = join(root, 'package.json')
  const expected = { ...manifest, dependencies: { ...manifest.dependencies, [option]: version } }
  assert.deepEqual(await desktopManifest040(root), expected)
  assert.equal(await readFile(anchor, 'utf8'), JSON.stringify(manifest))
  await writeFile(anchor, JSON.stringify(expected))
  assert.deepEqual(await desktopManifest040(root), expected)
  await writeFile(anchor, JSON.stringify({ dependencies: { ...manifest.dependencies, [option]: 'other' } }))
  await assert.rejects(desktopManifest040(root), /Conflicting desktop package version/)
})

test('reject CLI, official package and patch drift before producing the desktop manifest', async t => {
  const { root, dir, write } = await fixture(t)
  await write(cli, { dependencies, version: 'other' })
  await assert.rejects(desktopManifest040(root), /package version/)
  await write(cli, { dependencies: { ...dependencies, [option]: '*' } })
  await assert.rejects(desktopManifest040(root), /Unpinned/)
  await write(cli, { dependencies })
  await write(option, { name: 'other', dsh })
  await assert.rejects(desktopManifest040(root), /Unexpected desktop package/)
  await write(option, { version: 'other', dsh })
  await assert.rejects(desktopManifest040(root), /package version/)
  await write(option, {})
  await assert.rejects(desktopManifest040(root), /Unexpected official DSH patch/)
  await write(option, { dsh })
  await rm(join(dir(option), dsh.bundle.patch))
  await assert.rejects(desktopManifest040(root), { code: 'ENOENT' })
})

test('an on-demand package must not become a shipped option', async t => {
  const { root } = await fixture(t, [demand])
  await assert.rejects(desktopManifest040(root), /On-demand/)
})

test('a linked catalog cannot redirect desktop bundle discovery', async t => {
  const { root, dir } = await fixture(t)
  const target = join(root, 'redirected')
  await rename(dir(catalog), target)
  await symlink(target, dir(catalog), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(desktopManifest040(root), /linked desktop file/)
})
