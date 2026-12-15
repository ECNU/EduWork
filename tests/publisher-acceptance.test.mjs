import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { publisherForAcceptance, verifyPublisherFirstLaunch } from '../scripts/lib/publisher-acceptance.mjs'

const publicKey = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' })
const descriptor = (configuration, skills) => ({ contentUpdates: {
  publisher: 'test-publisher', baseURL: 'https://updates.example.test/content',
  publicKey, configuration, skills, bundled: { configuration: 0, skills: 0 },
} })

test('configuration-only publisher can ship bundled skills without an online skill revision', () => {
  verifyPublisherFirstLaunch(descriptor(true, false), { configurationRevision: 8, skillsRevision: 0 })
})

test('every enabled component must actually have activated on first launch', () => {
  const both = descriptor(true, true)
  verifyPublisherFirstLaunch(both, { configurationRevision: 8, skillsRevision: 2 })
  assert.throws(() => verifyPublisherFirstLaunch(both, { configurationRevision: 8, skillsRevision: 0 }), /publisher skills/)
  assert.throws(() => verifyPublisherFirstLaunch(both, { configurationRevision: 0, skillsRevision: 2 }), /publisher configuration/)
  verifyPublisherFirstLaunch(descriptor(false, true), { configurationRevision: 0, skillsRevision: 2 })
})

test('missing, malformed or unsuccessful launch evidence cannot pass acceptance', () => {
  for (const revision of [undefined, null, 0, -1, '8', 1.5, NaN]) {
    assert.throws(() => verifyPublisherFirstLaunch(descriptor(true, false), { configurationRevision: revision }), /publisher configuration/)
  }
  assert.throws(() => verifyPublisherFirstLaunch(descriptor(true, false), null), /publisher configuration/)
  assert.throws(() => verifyPublisherFirstLaunch(descriptor(false, false), { configurationRevision: 8 }), /enabled content source/)
  assert.throws(() => verifyPublisherFirstLaunch({}, { configurationRevision: 8 }), /enabled content source/)
  assert.throws(() => verifyPublisherFirstLaunch({ contentUpdates: { ...descriptor(true, false).contentUpdates, configuration: 'true' } }, { configurationRevision: 8 }))
})

for (const platform of ['win32', 'darwin']) {
  test('first launch checks the actual ' + platform + ' descriptor and only falls back when absent', async t => {
    const product = await mkdtemp(join(tmpdir(), 'eduwork-acceptance-'))
    t.after(() => rm(product, { recursive: true, force: true }))
    const folder = join(product, 'resources/desktop')
    await mkdir(folder, { recursive: true })
    const generic = join(folder, 'publisher-bootstrap.json')
    const override = join(folder, 'publisher-bootstrap.' + platform + '.json')
    const defaults = { schemaVersion: 1, ...descriptor(true, false) }
    const split = { schemaVersion: 1, ...descriptor(true, true) }
    split.contentUpdates.skillsBaseURL = 'https://updates.example.test/skills'
    const evidence = { configurationRevision: 8, skillsRevision: 0 }
    const read = () => publisherForAcceptance(product, platform)

    assert.equal(await read(), null)
    await writeFile(generic, JSON.stringify(defaults))
    verifyPublisherFirstLaunch(await read(), evidence)
    await writeFile(override, JSON.stringify(split))
    const selected = await read()
    assert.throws(() => verifyPublisherFirstLaunch(selected, evidence), /publisher skills/)
    verifyPublisherFirstLaunch(selected, { ...evidence, skillsRevision: 1 })
    await writeFile(generic, JSON.stringify(split))
    await writeFile(override, JSON.stringify(defaults))
    verifyPublisherFirstLaunch(await read(), evidence)
    await writeFile(override, '{')
    await assert.rejects(read(), SyntaxError)
    await writeFile(override, JSON.stringify({ ...defaults, contentUpdates: { ...defaults.contentUpdates, configuration: false } }))
    await assert.rejects(read(), /configuration/)
  })
}
