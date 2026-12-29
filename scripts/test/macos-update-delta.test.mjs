import test from 'node:test'
import assert from 'node:assert/strict'
import { deltaName } from '../macos-update-delta.mjs'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { run } from '../lib/build-util.mjs'
import { buildCandidateDeltas } from '../lib/candidate-deltas.mjs'
import { prepareMacArtifacts } from '../lib/macos-stages.mjs'

test('delta file names identify the release and the version they patch',()=>{
  assert.equal(deltaName('EduWork','0.4.4','0.4.3'),'EduWork-0.4.4-macos-arm64-electron-from-0.4.3.delta')
  assert.throws(()=>deltaName('EduWork','0.4.4','../0.4.3'))
})

test('public DMG and patch start together, but DMG failure is still fatal', async () => {
  const starts = []
  const gate = Promise.withResolvers()
  const jobs = prepareMacArtifacts('EduWork', async () => {
    starts.push('DMG')
    await gate.promise
    throw new Error('DMG mismatch')
  }, async () => { starts.push('patch'); return [] })
  assert.deepEqual(starts, ['DMG', 'patch'])
  gate.resolve()
  await assert.rejects(jobs, /DMG mismatch/)
})

test('a failed public patch leaves only full packages, while edition failures propagate', async t => {
  const output = await mkdtemp(join(tmpdir(), 'eduwork-patch-'))
  t.after(() => rm(output, { recursive: true, force: true }))
  const opts = { product: 'EduWork', bases: ['old.zip'], output }
  await writeFile(join(output, 'full.zip'), 'accepted')
  const fail = async ({ output: dir }) => {
    await writeFile(join(dir, 'partial.delta'), 'partial')
    throw new Error('rebuild mismatch')
  }
  const [installer, deltas] = await prepareMacArtifacts('EduWork', async () => 'valid',
    () => buildCandidateDeltas(fail, opts))
  assert.equal(installer, 'valid')
  assert.deepEqual(deltas, [])
  assert.deepEqual(await readdir(output), ['full.zip'])
  await assert.rejects(buildCandidateDeltas(fail, { ...opts, product: 'Other' }), /rebuild mismatch/)
})

test('a patch subprocess can be stopped at the remaining time budget', async () => {
  await assert.rejects(run(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { timeout: 100 }), /timed out/)
})
