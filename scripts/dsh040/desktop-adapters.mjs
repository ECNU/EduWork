// Private, rebuilt development adapters only. Do not rewrite npm or release inputs.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readInputs } from './check.mjs'

const adapters = new Map([
  ['@chatecnu-work/dsh-credentials-native', ['cordis', 'dsh-credentials']],
  ['@chatecnu-work/dsh-desktop-boundary', ['cordis']],
  ['@eduwork/desktop-services', ['cordis', 'schemastery', 'dsh-settings', 'dsh-session', 'dsh-host-directory-picker']],
  ['@eduwork/desktop-directory-flow', []],
])

export async function desktopAdapterManifest040(source, receipt) {
  const { lock, packageLock } = await readInputs()
  assert.equal(receipt.source, 'npm-lock')
  assert.equal(receipt.dshVersion, lock.packageVersion)
  assert.equal(receipt.dshCommit, lock.commit)
  assert.equal(receipt.packageLockSHA256, lock.runtime.npm.packageLockSHA256)
  const names = adapters.get(source.name)
  assert(names, 'Expected a private desktop adapter')
  const peers = names.map(name => '@deepseek-ai/' + name)
  assert.deepEqual(Object.keys(source.peerDependencies ?? {}).sort(), [...peers].sort())
  const result = { ...structuredClone(source), private: true }
  for (const name of peers) {
    const version = packageLock.packages['node_modules/' + name]?.version
    assert.ok(version, 'Missing pinned peer ' + name)
    result.peerDependencies[name] = version
  }
  return result
}

// An isolated trial with an in-memory bridge must never fall back to the
// user's process environment or project .env when a credential is absent.
export function isolateTrialCredentials040(source) {
  const text = source.replaceAll('\r\n', '\n')
  assert.equal(createHash('sha256').update(text).digest('hex'),
    '39e0375936cbec516c3494c8e34d095de533da208ff176aad87ac646e3001f2c',
    'Review the credential adapter before enabling trial mode')
  const isolated = text.replace(/  ambient\(ref\) \{[\s\S]*?\n  \}/, '  ambient() { return undefined }')
  assert(!isolated.includes('launchEnvironment') && !isolated.includes('process.env'))
  return isolated
}
