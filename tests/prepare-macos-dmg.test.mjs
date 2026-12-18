import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { prepareMacosDmg } from '../scripts/prepare-macos-dmg.mjs'

const run = promisify(execFile)
const coreRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

test('prepareMacosDmg enforces macOS host and clean output preconditions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-dmg-guard-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const app = join(root, 'Missing.app')
  const output = join(root, 'Missing.dmg')
  const workDirectory = join(root, 'work')
  if (process.platform !== 'darwin') {
    await assert.rejects(
      prepareMacosDmg({ app, output, workDirectory, coreRoot }),
      /DMG packaging requires macOS/,
    )
    return
  }
  await assert.rejects(
    prepareMacosDmg({ app, output, workDirectory, coreRoot }),
    /complete signed application is required/,
  )
  await mkdir(join(app, 'Contents'), { recursive: true })
  await writeFile(join(app, 'Contents/Info.plist'), '<plist/>')
  await assert.rejects(
    prepareMacosDmg({ app, output: join(root, 'bad.zip'), workDirectory, coreRoot }),
    /Choose a new DMG and packaging workspace/,
  )
  await writeFile(output, 'existing')
  await assert.rejects(
    prepareMacosDmg({ app, output, workDirectory, coreRoot }),
    /Choose a new DMG and packaging workspace/,
  )
})

test('prepareMacosDmg builds and verifies a real Finder DMG from a small signed app', { skip: process.platform !== 'darwin' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-dmg-e2e-'))
  let safeToClean = true
  try {
    const app = join(root, 'Synthetic EduWork.app')
    const contents = join(app, 'Contents')
    await mkdir(join(contents, 'MacOS'), { recursive: true })
    await mkdir(join(contents, 'Resources'))
    const source = join(root, 'main.c')
    const executable = join(contents, 'MacOS', 'DmgFixture')
    await writeFile(source, '#include <stdio.h>\nint main(void) { puts("SYNTHETIC_DMG_OK"); return 0; }\n')
    await run('clang', [source, '-o', executable])
    await writeFile(
      join(contents, 'Info.plist'),
      '<?xml version="1.0" encoding="UTF-8"?>\n'
      + '<plist version="1.0"><dict>'
      + '<key>CFBundleDisplayName</key><string>Synthetic EduWork</string>'
      + '<key>CFBundleName</key><string>Synthetic EduWork</string>'
      + '<key>CFBundleExecutable</key><string>DmgFixture</string>'
      + '<key>CFBundleIdentifier</key><string>org.eduwork.synthetic.dmg</string>'
      + '<key>CFBundlePackageType</key><string>APPL</string>'
      + '<key>CFBundleVersion</key><string>1</string>'
      + '</dict></plist>\n',
    )
    await writeFile(join(contents, 'Resources', 'data.txt'), 'Synthetic DMG payload\n')
    await symlink('data.txt', join(contents, 'Resources', 'current'))
    await run('codesign', ['--force', '--deep', '--sign', '-', '--timestamp=none', app])
    await run('codesign', ['--verify', '--deep', '--strict', app])

    const output = join(root, 'Synthetic-EduWork.dmg')
    const workDirectory = join(root, 'dmg-work')
    safeToClean = false
    const result = await prepareMacosDmg({ app, output, workDirectory, coreRoot })
    safeToClean = true

    assert.equal(result.asset.name, 'Synthetic-EduWork.dmg')
    assert.equal(result.asset.bytes, (await stat(output)).size)
    assert.ok(result.asset.bytes > 0)
    assert.match(result.asset.sha256, /^[a-f0-9]{64}$/)
    assert.equal(await readFile(`${output}.sha256`, 'utf8'), `${result.asset.sha256}  ${result.asset.name}\n`)
    assert.deepEqual(result.checks, {
      imageIntegrity: 'passed',
      applicationSignature: 'passed',
      matchesZipApplication: 'passed',
      installationWindow: 'passed',
    })
  } finally {
    // Only remove the temp tree after prepareMacosDmg returns cleanly so an
    // interrupted run never recurses into an unexpectedly mounted volume.
    if (safeToClean) await rm(root, { recursive: true, force: true })
  }
})
