import assert from 'node:assert/strict'
import { X509Certificate } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { app, session } from 'electron'
import electronUpdater from 'electron-updater'

async function check() {
  await app.whenReady()
  assert.equal(process.versions.electron, process.env.EDUWORK_TEST_ELECTRON_VERSION)
  const directory = process.env.EDUWORK_TEST_OUTPUT
  const fingerprint = new X509Certificate(await readFile(process.env.EDUWORK_TEST_TLS_CERT)).fingerprint256
  const network = session.fromPartition('electron-updater', { cache: false })
  network.setCertificateVerifyProc(({ hostname, certificate }, done) => {
    const allowed = ['127.0.0.1', 'github.com'].includes(hostname)
    done(allowed && new X509Certificate(certificate.data).fingerprint256 === fingerprint ? 0 : -2)
  })
  const { autoUpdater } = electronUpdater
  autoUpdater.logger = null
  autoUpdater.forceDevUpdateConfig = true
  autoUpdater.updateConfigPath = join(directory, 'app-update.yml')
  const { DesktopUpdateCoordinator } = await import('./update-coordinator.mjs')
  const source = name => pathToFileURL(join(process.env.EDUWORK_TEST_SOURCE, name))
  const { startInstalledUpdates } = await import(source('installed-updates.mjs'))
  const { softwareUpdateControl } = await import(source('software-update-control.mjs'))
  const { migrateUpdateChannel } = await import(source('update-channel-migration.mjs'))
  const version = app.getVersion()
  const policies = []
  const onPolicy = async policy => {
    policies.push(policy)
    await writeFile(join(directory, 'state/update-preferences.json'), JSON.stringify({ schemaVersion: 1, policy, source: 'user' }))
  }
  const open = async () => softwareUpdateControl({
    dataRoot: directory, version, policy: await migrateUpdateChannel({ dataRoot: directory, version }), onPolicy,
    start: ({ policy }) => startInstalledUpdates({
      app: { isPackaged: true }, resourcesPath: directory, version, policy,
      Coordinator: DesktopUpdateCoordinator, onPolicy,
      feedLayout: process.env.EDUWORK_TEST_MODE === 'named' ? 'v2' : undefined,
      stopBeforeInstall: assert.fail,
    }),
  })
  let control = await open()
  async function download(expected, error) {
    await control.action('download-update')
    for (let i = 0; i < 200; i++) {
      await delay(30)
      const { update } = await control.action('status')
      if (update.state === 'downloading' || update.state === 'verifying') continue
      assert.equal(update.state, expected, update.error)
      if (error) {
        assert.equal(update.failedOperation, 'download')
        assert.match(update.error, error)
      }
      return
    }
    assert.fail('Update download timed out')
  }
  const mode = process.env.EDUWORK_TEST_MODE
  if (mode === 'legacy') {
    assert.equal((await control.action('check-updates')).update.latestVersion, '0.5.0')
    assert.equal((await control.action('use-development-updates')).update.latestVersion, '0.5.0')
    await control.action('disable-software-updates')
    await control.close()
    return
  }
  let preview
  if (mode !== 'named') {
    assert.equal((await control.action('status')).update.state, 'idle')
    const older = await control.action('check-updates')
    assert.equal(older.update.state, 'up_to_date', older.message)
    assert.equal(older.update.latestVersion, undefined)
    // The same client is outside the 10% rollout and inside the 50% rollout.
    const withheld = await control.action('check-updates')
    assert.equal(withheld.update.state, 'up_to_date', withheld.message)
    assert.equal(withheld.update.latestVersion, undefined)
    const stable = await control.action('check-updates')
    assert.equal(stable.update.latestVersion, '0.5.1', stable.message)
    assert.equal(autoUpdater.allowDowngrade, false)
    assert.equal(autoUpdater.allowPrerelease, false)
    await control.action('disable-software-updates')
    await control.close()
    control = await open()
    assert.equal((await control.action('check-updates')).update.state, 'disabled')
    await control.action('enable-software-updates')
    preview = await control.action('use-development-updates')
  } else {
    const saved = await control.action('check-updates')
    assert.equal(saved.update.state, 'disabled')
    assert.equal(saved.update.policy, 'development')
    await control.action('enable-software-updates')
    const experiment = await control.action('check-updates')
    assert.equal(experiment.update.state, 'up_to_date')
    assert.equal(experiment.update.latestVersion, undefined)
    const promoted = await control.action('check-updates')
    assert.equal(promoted.update.latestVersion, '0.5.1', promoted.message)
    assert.equal(promoted.update.policy, 'development')
    const next = await control.action('check-updates')
    assert.equal(next.update.latestVersion, '0.5.2-dev.20261215.1', next.message)
    // A 404 leaves the last checked candidate intact in the pinned coordinator.
    const missing = await control.action('check-updates')
    assert.equal(missing.update.state, 'error')
    assert.equal(missing.update.failedOperation, 'check')
    assert.equal(missing.update.policy, 'development')
    assert.equal(missing.update.latestVersion, next.update.latestVersion)
    // Withdraw only the preview, then all newer offers.
    const fallback = await control.action('check-updates')
    assert.equal(fallback.update.latestVersion, '0.5.1')
    assert.equal(fallback.update.policy, 'development')
    const withdrawn = await control.action('check-updates')
    assert.equal(withdrawn.update.state, 'up_to_date')
    assert.equal(withdrawn.update.latestVersion, undefined)
    await assert.rejects(control.action('download-update'), /尚无可下载/)
    preview = await control.action('check-updates')
  }
  assert.equal(preview.update.latestVersion, '0.5.2-dev.20261215.1', preview.message)
  assert.equal(autoUpdater.allowDowngrade, false)
  assert.equal(autoUpdater.allowPrerelease, true)
  await download('error', /ERR_CONTENT_LENGTH_MISMATCH/)
  let restored = await control.action('use-stable-updates')
  if (mode === 'named') {
    // A preview version in a stable file must not become downloadable.
    assert.equal(restored.update.state, 'up_to_date')
    assert.equal(restored.update.latestVersion, undefined)
    await assert.rejects(control.action('download-update'), /尚无可下载/)
    restored = await control.action('check-updates')
  }
  assert.equal(restored.update.latestVersion, '0.5.1', restored.message)
  assert.deepEqual(policies, mode === 'named' ? ['stable'] : ['development', 'stable'])
  await download('error', /checksum mismatch/)
  await download('ready')
  await control.close()
}

check().then(() => app.exit(0), error => {
  console.error(error)
  app.exit(1)
})
