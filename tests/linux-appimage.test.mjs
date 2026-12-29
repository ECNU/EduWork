import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { desktopBuildTargets } from '../scripts/desktop-build-targets.mjs'
import { desktopPaths } from '../dsh-electron/src/desktop-paths.mjs'
import { packageLinuxAppImage, stageAppImageFeed } from '../scripts/package-linux-appimage.mjs'
import { installLinuxAppImageEntry } from '../dsh-electron/src/linux-appimage-entry.mjs'
import { appImageChannels, guardAppImageInstall, runningAppImage } from '../dsh-electron/src/linux-appimage-updates.mjs'
import { linuxAppImageFeed } from '../dsh-electron/scripts/assemble-linux.mjs'

test('Linux is opt-in for the public matrix and remains available for isolated builds', () => {
  assert.deepEqual(desktopBuildTargets('with-linux').map(target => target.platform), ['windows','macos','macos-x64','linux'])
  assert.throws(() => desktopBuildTargets('with-linux','ps1'), /Node build recipe/)
  assert.deepEqual(desktopBuildTargets('linux'), [{ platform: 'linux', script: 'linux', runner: 'ubuntu-24.04' }])
  assert.throws(() => desktopBuildTargets('linux', 'ps1'), /Node build recipe/)
})

test('Linux desktop data is outside a read-only AppImage', () => {
  const paths = desktopPaths({ appRoot: '/opt/EduWork/usr/lib/eduwork/resources/app', appData: '/tmp/eduwork-user-config',
    settings: { distribution: 'eduwork', sourceAlpha: false, productVersion: '0.4.13', configurationOwnership: 'user', product: '../product', node: '../runtime/node' }, platform: 'linux' })
  assert.equal(paths.home, '/tmp/eduwork-user-config/eduwork-electron/dsh')
  assert.equal(paths.userData, '/tmp/eduwork-user-config/eduwork-electron/browser')
})

test('Linux launcher follows a moved AppImage and respects other editions and user entries', { skip: process.platform !== 'linux' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-xdg-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, '数据 %f $dir')
  const mount = join(root, 'mount')
  const resources = join(mount, 'usr/lib/eduwork/resources')
  const appId = 'org.eduwork.example.electron'
  const settings = { appId }
  const env = { APPDIR: mount, APPIMAGE: join(root, 'App 1.AppImage'), XDG_DATA_HOME: home }
  const entry = join(home, 'applications', appId + '.desktop')
  const link = join(home, appId, 'launch')
  const run = overrides => installLinuxAppImageEntry({ env, settings, resources, uid: 1000, ...overrides })
  await mkdir(join(resources, 'brand'), { recursive: true })
  await writeFile(join(resources, 'brand/icon-256.png'), 'icon')
  await writeFile(join(mount, 'EduWork.desktop'), '[Desktop Entry]\nName=Example\nExec=eduwork\nIcon=eduwork\n')
  await writeFile(env.APPIMAGE, 'binary', { mode: 0o755 })
  for (const options of [{ uid: 0 }, { settings: { appId, sourceAlpha: true } }, { env: { ...env, APPIMAGE: 'relative' } },
    { env: { ...env, EDUWORK_DESKTOP_TEST_DATA_ROOT: root } }, { resources: root }]) await run(options)
  await assert.rejects(readFile(entry), { code: 'ENOENT' })
  env.APPDIR = join(root, 'mount-alias')
  await symlink(mount, env.APPDIR)
  await run()
  const generated = await readFile(entry, 'utf8')
  assert.ok(generated.includes('%%f') && !generated.includes(mount))
  assert.equal(await readFile(join(home, appId, 'icon.png'), 'utf8'), 'icon')
  assert.equal(await readlink(link), env.APPIMAGE)
  const moved = join(root, 'renamed.AppImage')
  await rename(env.APPIMAGE, moved)
  env.APPIMAGE = moved
  await run()
  assert.equal(await readlink(link), moved)
  assert.equal(await readFile(entry, 'utf8'), generated)
  await run({ settings: { appId: 'org.eduwork.other.electron' } })
  assert.equal(await readlink(join(home, 'org.eduwork.other.electron/launch')), moved)
  await writeFile(entry, '[Desktop Entry]\nName=Mine\n')
  await run()
  assert.equal(await readFile(entry, 'utf8'), '[Desktop Entry]\nName=Mine\n')
  await writeFile(entry, generated)
  await rm(link)
  await writeFile(link, 'mine')
  await run()
  assert.equal(await readFile(link, 'utf8'), 'mine')
})

test('Linux native update feeds require explicit HTTPS packaging and separate channels', () => {
  const feed = linuxAppImageFeed('https://example.invalid/linux/', 'eduwork')
  assert.equal(feed.url, 'https://example.invalid/linux')
  assert.notEqual(feed.updaterCacheDirName, linuxAppImageFeed(feed.url, 'other').updaterCacheDirName)
  for (const url of ['file:///updates', 'http://example.invalid', 'https://user@example.invalid', feed.url + '?id=x'])
    assert.throws(() => linuxAppImageFeed(url, 'eduwork'))
  for (const [channel, version, ok] of [['stable', '0.6.0', true], ['develop', '0.6.0', false],
    ['stable', '0.6.0-dev.20261229.1', false], ['develop', '0.6.0-dev.20261229.1', true],
    ['nightly', '0.6.0-dev.20261229.1', false]]) assert.equal(appImageChannels.accepts(channel, version), ok)
})

test('Linux guards stale downloads, name collisions and failure after unlink', { skip: process.platform !== 'linux' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-update-'))
  const previous = process.env.APPIMAGE
  t.after(async () => {
    if (previous === undefined) delete process.env.APPIMAGE
    else process.env.APPIMAGE = previous
    await rm(root, { recursive: true, force: true })
  })
  const path = join(root, 'app-1.0.0.AppImage')
  const target = join(root, 'app-1.0.1.AppImage')
  const resources = join(root, 'usr/lib/eduwork/resources')
  await mkdir(resources, { recursive: true })
  await writeFile(path, 'old')
  process.env.APPIMAGE = path
  const env = { APPDIR: root, APPIMAGE: path }
  const settings = { productVersion: '1.0.0' }
  const app = { isPackaged: true, getVersion: () => '1.0.0' }
  const running = () => runningAppImage({ settings, resources, app, env })
  assert.equal(running(), undefined)
  settings.linuxAppImageUpdates = true
  assert.equal(running(), undefined)
  await writeFile(join(resources, 'app-update.yml'), 'test')
  if (process.getuid() === 0) { assert.equal(running(), undefined); return }
  env.APPDIR = join(root, 'tmp-alias')
  await symlink(root, env.APPDIR)
  const image = running()
  assert.equal(image.path, path)
  const updater = { installerPath: join(root, 'pending', basename(target)) }
  const downloaded = { version: '1.0.1', downloadedFile: updater.installerPath,
    files: [{ size: 3, sha512: createHash('sha512').update('new').digest('base64') }] }
  const guard = () => guardAppImageInstall(image, updater, downloaded, '1.0.1')
  await assert.rejects(guard, /不完整/)
  await mkdir(join(root, 'pending'))
  await writeFile(updater.installerPath, 'bad', { mode: 0o755 })
  await assert.rejects(guard, /校验/)
  await writeFile(updater.installerPath, 'new')
  const first = await guard()
  await writeFile(target, 'mine')
  assert.throws(first.verify, /已取消/)
  first.finish(false)
  delete downloaded.files[0].sha512
  downloaded.files[0].sha2 = 'a'.repeat(64)
  await assert.rejects(guard, /校验/)
  downloaded.files[0].sha2 = createHash('sha256').update('new').digest('hex')
  await assert.rejects(guard, /已取消/)
  assert.equal(await readFile(target, 'utf8'), 'mine')
  await rm(target)
  const second = await guard()
  second.verify()
  await rm(path)
  second.finish(false)
  assert.equal(await readFile(path, 'utf8'), 'old')
})

test('AppImage feed staging binds the full file and never overwrites a channel manifest', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'linux-feed-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  for (const [version, channel] of [['0.6.0', 'stable'], ['0.6.0-dev.20261229.1', 'develop']]) {
    const image = join(dir, 'EduWork-' + version + '-linux-x86_64.AppImage')
    await writeFile(image, 'file')
    const manifest = await stageAppImageFeed(image, version, 4)
    assert.equal(basename(manifest), channel + '-linux.yml')
    const metadata = JSON.parse(await readFile(manifest, 'utf8'))
    assert.equal(metadata.version, version)
    assert.deepEqual(metadata.files, [{ url: basename(image), size: 4, sha512: createHash('sha512').update('file').digest('base64') }])
    await assert.rejects(stageAppImageFeed(image, version, 4), { code: 'EEXIST' })
  }
})

test('AppImage packaging invokes the pinned tool and writes a checksum', async t => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-appimage-test-')); t.after(() => rm(root, { recursive: true, force: true }))
  const candidate = join(root, 'candidate'); await mkdir(join(candidate, 'resources/app'), { recursive: true }); await mkdir(join(candidate, 'resources/brand'), { recursive: true })
  await writeFile(join(candidate, 'eduwork.bin'), 'binary'); await writeFile(join(candidate, 'eduwork'), '#!/bin/sh\n')
  await writeFile(join(candidate, 'resources/app/eduwork.desktop.json'), '{}'); await writeFile(join(candidate, 'resources/brand/icon-256.png'), 'png')
  await writeFile(join(candidate, 'release.json'), JSON.stringify({ version: '0.4.13-dev.20261117.1', productName: 'EduWork' }))
  const tool = join(root, 'fake-appimagetool.mjs'), runtime = join(root, 'runtime-x86_64')
  await writeFile(tool, `#!/usr/bin/env node
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
const args = process.argv.slice(2)
assert.equal(args[0], '--appimage-extract-and-run')
assert.equal(args[1], '--runtime-file', 'Use appimagetool CLI to select the pinned runtime and prevent a network fallback')
assert.equal(await readFile(args[2], 'utf8'), 'runtime')
await writeFile(args.at(-1), 'appimage')
`); await chmod(tool, 0o755)
  await writeFile(runtime, 'runtime')
  const result = await packageLinuxAppImage({ candidate, output: join(root, 'EduWork.AppImage'), appimagetool: tool, appimageRuntime: runtime })
  assert.equal(result.bytes, 8)
})
