import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { desktopBuildPlan } from './desktop-build-plan.mjs'

// Assembly stages share the selected, repository-contained source lock. The
// separate source hashes still verify every upstream file before adaptation.
const core = fileURLToPath(new URL('../', import.meta.url))
export async function pinnedDshInputs({ version, dshVersion }) {
  const plan = await desktopBuildPlan({ core, version, dshVersion })
  const lock = JSON.parse(await readFile(plan.sourceLock, 'utf8'))
  assert.equal(lock.packageVersion, plan.dshVersion)
  assert.equal(lock.commit, plan.upstreamCommit)
  function verifyReceipt(receipt) {
    assert.equal(receipt.dshVersion, plan.dshVersion, 'Unqualified Runtime version')
    assert.equal(receipt.dshCommit, plan.upstreamCommit, 'Unqualified Runtime source')
    if (plan.developmentOnly) {
      assert.equal(receipt.source, 'npm-lock')
      assert.equal(receipt.packageLockSHA256, lock.runtime.npm.packageLockSHA256)
    }
  }
  return { plan, lock, verifyReceipt }
}

// Existing release callers stay on the default recipe. Trial callers bind their
// own verifier once, so importing the default cannot silently change a trial.
const defaults = await pinnedDshInputs({ version: '0.0.0' })
export const pinnedDshDirectory = defaults.plan.candidate
export const pinnedDshContract = defaults.lock
export const verifyPinnedDshReceipt = defaults.verifyReceipt
