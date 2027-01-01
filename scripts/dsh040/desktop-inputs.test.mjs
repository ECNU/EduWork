import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { adaptNativeDesktopSource } from '../../dsh-electron/scripts/native-desktop-source.mjs'
import { prepareNative } from '../../dsh-host/prepare-native.mjs'
import { browserStoragePatch } from './browser-storage.mjs'
import { candidate040, desktop040, desktopBundlePatch, verifyDesktopRuntime040 } from './desktop-inputs.mjs'

test('private desktop host cannot select two source versions', async () => {
  await assert.rejects(prepareNative({ dsh030: true, dsh040: true }), /single DSH/)
})

test('desktop input pins match the new caption modules and file drag dependency', async () => {
  const json = async name => JSON.parse(await readFile(join(candidate040, name), 'utf8'))
  const inputs = await json('upstream-electron.json')
  for (const name of ['linux-caption', 'preload-caption']) {
    assert.match(inputs['apps/desktop/src/' + name + '.ts'], /^[a-f0-9]{64}$/)
  }
  const lock = await json('desktop-probe/package-lock.json')
  assert.equal(lock.packages['node_modules/@deepseek-ai/dsh-util-file-drag'].version, desktop040.packageVersion)
  assert.deepEqual(lock.packages[''].dependencies, (await json('desktop-probe/package.json')).dependencies)
})

test('recovery choices preserve credentials and report actions while excluding global plugin disable', () => {
  const source = `const actions: RecoveryAction[] = kind === 'address-in-use' ? ['exit', 'restart'] : ['exit', 'restart', 'disable-plugins']
if (report) actions.push('report')`
  const result = adaptNativeDesktopSource('apps/desktop/src/fatal-recovery.ts', source)
  assert.equal(result, "const actions: RecoveryAction[] = ['exit', 'restart']\nif (report) actions.push('report')")
  assert.throws(() => adaptNativeDesktopSource('apps/desktop/src/fatal-recovery.ts', source.replace('restart', 'reboot')))
})

test('reject an unpatched, wrong-version or tampered desktop receipt before accessing modules', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'desktop-inputs-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const receipt = { dshCommit: desktop040.commit, dshVersion: desktop040.packageVersion,
    source: 'npm-lock', platform: process.platform, arch: process.arch, packageLockSHA256: desktop040.packageLockSHA256,
    compatibilityPatches: [desktopBundlePatch, browserStoragePatch] }
  for (const change of [
    { dshVersion: '0.3.0-rc.5' }, { dshCommit: 'wrong' }, { packageLockSHA256: 'wrong' },
    { compatibilityPatches: [] }, { compatibilityPatches: [desktopBundlePatch] },
    { compatibilityPatches: [browserStoragePatch] }, { compatibilityPatches: [desktopBundlePatch, desktopBundlePatch] },
    { compatibilityPatches: [{ ...desktopBundlePatch, afterSHA256: 'wrong' }, browserStoragePatch] },
    { compatibilityPatches: [desktopBundlePatch, { ...browserStoragePatch, afterSHA256: 'wrong' }] },
  ]) {
    await writeFile(join(dir, '.chatecnu-dsh-runtime.json'), JSON.stringify({ ...receipt, ...change }))
    await assert.rejects(verifyDesktopRuntime040(dir), { code: 'ERR_ASSERTION' })
  }
  await writeFile(join(dir, '.chatecnu-dsh-runtime.json'), JSON.stringify(receipt))
  await assert.rejects(verifyDesktopRuntime040(dir, { original: true }), { code: 'ERR_ASSERTION' })
})
