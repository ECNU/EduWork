// rc.5 resolves bundle patches installation-first but can execute a different
// profile copy. Remove this adaptation when upstream unifies both selections.
import { adaptPinnedBundleSource } from '../lib/optional-bundle-source.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

export const bootEntry = 'node_modules/@deepseek-ai/dsh-app-boot/lib/index.js'
export const bundlePatch = Object.freeze({
  id: 'eduwork-optional-bundle-source-v2', package: '@deepseek-ai/dsh-app-boot', version: '0.3.0-rc.5',
  file: 'lib/index.js', beforeSHA256: '97f6fdd5beb6eaa9765ed113c090ce3385f23e0891748ea167237cd9799efbfe',
  afterSHA256: '5aed488528198bff5e9bd0956a4c080be904cea07a306bd3f0a2cac2e9aa9e9f',
})

const digest = input => createHash('sha256').update(input).digest('hex')
export function adaptBundleSource(bytes) {
  return adaptPinnedBundleSource(bytes, bundlePatch)
}

export function verifyBundleSource(bytes, patches) {
  const desktop = patches?.find(patch => patch.id === bundlePatch.id)
  if (desktop) assert.deepEqual(desktop, bundlePatch, 'Unexpected desktop patch receipt')
  assert.equal(digest(bytes), desktop ? bundlePatch.afterSHA256 : bundlePatch.beforeSHA256, 'Unexpected app-boot bytes')
  return Boolean(desktop)
}
