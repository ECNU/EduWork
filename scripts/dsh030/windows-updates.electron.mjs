import assert from 'node:assert/strict'
import { X509Certificate } from 'node:crypto'
import { readFile } from 'node:fs/promises'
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
  const version = app.getVersion()
  const policies = []
  const open = () => softwareUpdateControl({
    dataRoot: directory, version, policy: 'stable',
    start: ({ policy }) => startInstalledUpdates({
      app: { isPackaged: true }, resourcesPath: directory, version, policy,
      Coordinator: DesktopUpdateCoordinator, onPolicy: async value => policies.push(value),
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
  const older = await control.action('check-updates')
  assert.equal(older.update.state, 'idle', older.message)
  assert.equal(older.update.latestVersion, undefined)
  // The same client is outside the 10% rollout and inside the 50% rollout.
  const withheld = await control.action('check-updates')
  assert.equal(withheld.update.state, 'idle', withheld.message)
  assert.equal(withheld.update.latestVersion, undefined)
  const stable = await control.action('check-updates')
  assert.equal(stable.update.latestVersion, '0.4.16', stable.message)
  assert.equal(autoUpdater.allowDowngrade, false)
  assert.equal(autoUpdater.allowPrerelease, false)
  await control.action('disable-software-updates')
  await control.close()
  control = await open()
  assert.equal((await control.action('check-updates')).update.state, 'disabled')
  await control.action('enable-software-updates')
  const preview = await control.action('use-development-updates')
  assert.equal(preview.update.latestVersion, '0.4.17-dev.1', preview.message)
  assert.equal(autoUpdater.allowDowngrade, false)
  assert.equal(autoUpdater.allowPrerelease, true)
  await download('error', /ERR_CONTENT_LENGTH_MISMATCH/)
  const restored = await control.action('use-stable-updates')
  assert.equal(restored.update.latestVersion, '0.4.16', restored.message)
  assert.deepEqual(policies, ['development', 'stable'])
  await download('error', /checksum mismatch/)
  await download('ready')
  await control.close()
}

check().then(() => app.exit(0), error => {
  console.error(error)
  app.exit(1)
})
