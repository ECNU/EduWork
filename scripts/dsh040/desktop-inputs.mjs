// The desktop experiment consumes the unmodified npm Runtime built by the 0.4 lane.
// Keep this source pin separate from the default release recipe.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const desktop040 = Object.freeze({
  commit: '29eacede0b60be1d4943f53ab40854d55a207ffd',
  packageVersion: '0.4.0-rc.2',
  packageLockSHA256: '89aaf37dbe18a337706d1764f87e74601a9ca8be6c0e8479fb74419fba73ca2d',
  appBootSHA256: '301398a745bafd73cae5137f0b580c6dfe484f281da67ebc3845a1c89ebc589e',
})
export const candidate040 = fileURLToPath(new URL('../../third_party/dsh/candidate-v0.4.0-rc.2/', import.meta.url))
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

export const desktopBundlePatch = Object.freeze({
  id: 'eduwork-optional-bundle-source-v2', package: '@deepseek-ai/dsh-app-boot',
  version: desktop040.packageVersion, file: 'lib/index.js', beforeSHA256: desktop040.appBootSHA256,
  afterSHA256: '886b86645599c3a8785a33f03705ee95226abf50457dc38d345160d4a4a16814',
})

export async function verifyDesktopRuntime040(runtime, { original = false } = {}) {
  const receipt = JSON.parse(await readFile(join(runtime, '.chatecnu-dsh-runtime.json'), 'utf8'))
  assert.equal(receipt.source, 'npm-lock')
  assert.equal(receipt.dshVersion, desktop040.packageVersion)
  assert.equal(receipt.dshCommit, desktop040.commit)
  assert.equal(receipt.platform, process.platform)
  assert.equal(receipt.arch, process.arch)
  const expected = original ? [] : [desktopBundlePatch]
  if (!original && receipt.compatibilityPatches?.length === 2) {
    const { browserStoragePatch } = await import('./browser-storage.mjs')
    expected.push(browserStoragePatch)
    const client = join(runtime, 'node_modules', browserStoragePatch.package, browserStoragePatch.file)
    assert.equal(sha(await readFile(client)), browserStoragePatch.afterSHA256)
  }
  assert.deepEqual(receipt.compatibilityPatches, expected)
  assert.equal(receipt.packageLockSHA256, desktop040.packageLockSHA256)
  const bytes = await readFile(join(runtime, '.chatecnu-dsh-npm-install-lock.json'))
  assert.equal(sha(bytes), desktop040.packageLockSHA256, 'Unexpected desktop Runtime lock')
  const lock = JSON.parse(bytes)
  const modules = join(runtime, 'node_modules')
  for (const name of new Set([...Object.keys(lock.packages[''].dependencies), '@deepseek-ai/dsh-app-boot',
    '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-web-frontend', '@deepseek-ai/cordis', '@deepseek-ai/schemastery'])) {
    const pkg = JSON.parse(await readFile(join(modules, name, 'package.json'), 'utf8'))
    assert.equal(pkg.name, name)
    assert.equal(pkg.version, lock.packages['node_modules/' + name].version, 'Unexpected version of ' + name)
  }
  assert.equal(sha(await readFile(join(modules, '@deepseek-ai/dsh-app-boot/lib/index.js'))),
    original ? desktop040.appBootSHA256 : desktopBundlePatch.afterSHA256)
  return receipt
}
