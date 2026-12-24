import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, access } from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { prepareNative } from '../prepare-native.mjs'
import { redactHostDiagnostic } from '../redacted-log.mjs'

const upstream = process.env.EDUWORK_TEST_DSH030_UPSTREAM

test('redact Desktop credentials in IPC diagnostics and HTTP headers', () => {
  assert.equal(redactHostDiagnostic('Cookie: dsh-desktop-session=synthetic; other=ok'),
    'Cookie: dsh-desktop-session=[redacted]; other=ok')
})

test('0.3 Host verifies the new sources and emits a complete private IPC handshake', { skip: !upstream }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-host-030-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const output = join(root, 'host')
  const receipt = await prepareNative({ upstream, output })
  assert.equal(receipt.upstreamVersion, '0.3.0-rc.5')
  assert.ok(receipt.adaptations.includes('desktop-startup-keep-alive-buffer'))
  assert.ok(receipt.outputs['desktop-host/lib/desktop-keep-alive.mjs'])
  const entry = await readFile(join(output, 'desktop-host/lib/index.js'), 'utf8')
  assert.ok(entry.includes('bufferDesktopStartup(ctx.webServer.port)'))
  await assert.rejects(prepareNative({ upstream, output: join(root, 'old'), dsh030: false }), /source hash mismatch/)
  for (const file of Object.keys(receipt.outputs).filter(file => /\.(?:mjs|js)$/.test(file))) {
    const content = await readFile(join(output, file), 'utf8')
    for (const [, specifier] of content.matchAll(/(?:from\s*|import\s*)['"](\.[^'"]+)['"]/g)) {
      assert.doesNotMatch(specifier, /\.ts$/, file)
      await access(resolve(output, dirname(file), specifier))
    }
  }
  const { DesktopParentAuthentication } = await import(pathToFileURL(join(output, 'parent-authentication.mjs')))
  const auth = new DesktopParentAuthentication()
  await assert.rejects(auth.readyCookie(), /before the authentication handoff/)
  const broken = new DesktopParentAuthentication()
  await assert.rejects(broken.deliver({ send: (_, done) => done(new Error('private detail')) }),
    { message: 'dsh desktop host authentication handoff failed' })
  await assert.rejects(broken.readyCookie(), /handoff failed/)

  const { receiveDesktopSecret } = await import(pathToFileURL(join(output, 'desktop-host/lib/authentication.js')))
  const channel = Object.assign(new EventEmitter(), { connected: true })
  const invalid = receiveDesktopSecret(channel)
  channel.emit('message', { type: 'desktop-auth', secret: 'invalid-synthetic' })
  await assert.rejects(invalid.secret, { message: 'Desktop authentication message is invalid' })
  assert.equal(invalid.signal.aborted, true)
  const delivered = receiveDesktopSecret(channel)
  await auth.deliver({ send: (message, done) => { channel.emit('message', message); done(null) } })
  assert.ok(await auth.readyCookie() === 'dsh-desktop-session=' + await delivered.secret)
  channel.emit('disconnect')
  assert.equal(delivered.signal.aborted, true)
})
