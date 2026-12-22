// The macOS native inputs are prepared once and installed into a product. These
// tests run against synthetic trees: they cover the split contract and the
// speech-catalog agreement, not the downloads and compilers themselves.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installMacosReleaseInputs } from '../scripts/prepare-macos-release-inputs.mjs'
import { installVerifiedWindowsLicenses, pinnedWindowsLicenses } from '../scripts/prepare-windows-release-inputs.mjs'

const targetPlatform = `darwin-${process.platform === 'darwin' ? process.arch : 'arm64'}`
const MODEL = {
  id: 'whisper-tiny-q5_1',
  url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-tiny-q5_1.bin',
  sha256: '818710568da3ca15689e31a743197b520007872ff9576237bda97bd1b469c3d7',
}

async function syntheticInputs(root, { manifestModel = MODEL } = {}) {
  const inputs = join(root, 'inputs')
  await mkdir(join(inputs, 'python/bin'), { recursive: true })
  await writeFile(join(inputs, 'python/bin/python3'), '#!/bin/sh\n')
  await mkdir(join(inputs, 'python/lib/python3.12'), { recursive: true })
  await writeFile(join(inputs, 'python/lib/libpython3.12.dylib'), 'embedding')
  await writeFile(join(inputs, 'office-python'), '#!/bin/sh\n')
  await mkdir(join(inputs, 'speech'), { recursive: true })
  await writeFile(join(inputs, 'speech/whisper-cli'), 'binary')
  await writeFile(join(inputs, 'speech/model.bin'), 'model')
  await mkdir(join(inputs, 'licenses'), { recursive: true })
  await writeFile(join(inputs, 'licenses/LICENSE-whisper.cpp'), 'license')
  await writeFile(join(inputs, 'inputs.json'), `${JSON.stringify({
    schemaVersion: 1,
    node: process.execPath,
    platform: targetPlatform,
    whisperVersion: '1.8.3',
    speechModel: manifestModel,
    nativeLockSHA256: 'b'.repeat(64),
  }, null, 2)}\n`)
  return inputs
}

async function syntheticProduct(root, catalog) {
  const product = join(root, 'product')
  const packageRoot = join(product, 'd/node_modules/@eduwork/dsh-artifact-services')
  const lib = join(packageRoot, 'lib')
  await mkdir(lib, { recursive: true })
  await writeFile(join(product, 'assembly.json'), '{}')
  await writeFile(join(packageRoot, 'package.json'), '{"type":"module"}\n')
  await writeFile(join(lib, 'transcription-components.js'), `export const getTranscriptionComponents = () => (${JSON.stringify(catalog)})\n`)
  return product
}

const catalogWith = overrides => ({
  engine: { id: 'whisper-cpp', version: overrides.engineVersion },
  models: overrides.models ?? [MODEL],
})

test('install copies the prepared native tree and writes the resource manifest', async () => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-native-install-'))
  try {
    const catalog = catalogWith({ engineVersion: '1.8.3' })
    const inputs = await syntheticInputs(root)
    const product = await syntheticProduct(root, catalog)

    await installMacosReleaseInputs({ inputs, product })

    assert.equal(await readFile(join(product, 'r/a/model.bin'), 'utf8'), 'model')
    assert.equal(await readFile(join(product, 'r/a/whisper-cli'), 'utf8'), 'binary')
    assert.equal(await readFile(join(product, 'r/licenses/LICENSE-whisper.cpp'), 'utf8'), 'license')
    assert.equal(await readFile(join(product, 'r/p/bin/python3'), 'utf8'), '#!/bin/sh\n')
    await assert.rejects(() => readFile(join(product, 'r/p/lib/libpython3.12.dylib')), /ENOENT/)
    const manifest = JSON.parse(await readFile(join(product, 'desktop-resources.json'), 'utf8'))
    assert.equal(manifest.platform, targetPlatform)
    // The desktop executable is the product's Chromium.
    assert.deepEqual(Object.keys(manifest.environment).sort(), ['DSH_MEDIA_NODE_ENV', 'DSH_OFFICE_PYTHON'])
    assert.equal(manifest.environment.DSH_MEDIA_NODE_ENV, 'd')
    assert.equal(manifest.browser, undefined)
    assert.equal(manifest.pluginConfig['eduwork-artifact-services'].transcription.local.modelPath, 'r/a/model.bin')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('install is a re-entry: a second run replaces the resources instead of failing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-native-reentry-'))
  try {
    const catalog = catalogWith({ engineVersion: '1.8.3' })
    const inputs = await syntheticInputs(root)
    const product = await syntheticProduct(root, catalog)

    await installMacosReleaseInputs({ inputs, product })
    await writeFile(join(product, 'r/a/stale-file'), 'from an earlier product')
    await writeFile(join(product, 'assembly.json'), JSON.stringify({
      dshVersion: '0.3.0-rc.4', dshCommit: '22a53e17f6b4c38096bfa655da76c46f2f9887b3',
    }))
    await installMacosReleaseInputs({ inputs, product })

    await assert.rejects(() => readFile(join(product, 'r/a/stale-file')), /ENOENT/)
    const manifest = JSON.parse(await readFile(join(product, 'desktop-resources.json'), 'utf8'))
    assert.equal(manifest.environment.DSH_MEDIA_NODE_ENV, 'd/node_modules/@eduwork')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('install refuses a product whose whisper version differs from the lock', async () => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-native-version-'))
  try {
    const inputs = await syntheticInputs(root)
    const product = await syntheticProduct(root, catalogWith({ engineVersion: '1.7.0' }))
    await assert.rejects(
      () => installMacosReleaseInputs({ inputs, product }),
      /Whisper source differs from the shared speech protocol version/,
    )
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('install refuses inputs whose pinned model differs from the product catalog', async () => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-native-model-'))
  try {
    // The catalog the product ships is pinned; the prepared input tree claims a
    // different hash for the same model id, which must not be installed.
    const pinned = catalogWith({ engineVersion: '1.8.3' })
    const inputs = await syntheticInputs(root, { manifestModel: { ...MODEL, sha256: 'c'.repeat(64) } })
    const product = await syntheticProduct(root, pinned)
    await assert.rejects(
      () => installMacosReleaseInputs({ inputs, product }),
      /product transcription model differs from the pinned native input/,
    )
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('install fails loudly when the product has no transcription catalog', async () => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-native-catalog-'))
  try {
    const inputs = await syntheticInputs(root)
    const product = join(root, 'empty-product')
    await mkdir(product, { recursive: true })
    await assert.rejects(
      () => installMacosReleaseInputs({ inputs, product }),
      /Transcription catalog is missing/,
    )
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('native input licenses are pinned, verified before copying, and downloaded before compilation', async () => {
  const macos = await readFile(new URL('../scripts/prepare-macos-release-inputs.mjs', import.meta.url), 'utf8')
  const windows = await readFile(new URL('../scripts/prepare-windows-release-inputs.mjs', import.meta.url), 'utf8')
  const windowsLock = await readFile(new URL('../config/windows-native-licenses.lock.json', import.meta.url), 'utf8')
  const modelHash = 'b5d65a59060e68c4ff940e1eddfa6f94b2d68fdf58ed7f4dd57721c997e35e9d'
  const whisperHash = 'e562a2ddfaf8280537795ac5ecd34e3012b6582a147ef69ba6a6a5c08c84757d'
  assert.ok(macos.includes(modelHash))
  assert.ok(windows.includes('windows-native-licenses.lock.json'))
  assert.ok(windowsLock.includes(modelHash))
  assert.ok(windowsLock.includes(whisperHash))
  const pinned = pinnedWindowsLicenses('1.8.3')
  assert.equal(pinned.model.sha256, modelHash)
  assert.equal(pinned.whisper.sha256, whisperHash)
  const downloadPosition = macos.indexOf('await download(WHISPER_MODEL_LICENSE.url')
  const compilePosition = macos.indexOf('await cachedCompile({')
  assert.ok(downloadPosition >= 0 && compilePosition >= 0 && downloadPosition < compilePosition)
  assert.throws(() => pinnedWindowsLicenses('9.9.9'), /pinned whisper\.cpp license hash/)
  const root = await mkdtemp(join(tmpdir(), 'eduwork-win-license-'))
  try {
    const prepared = join(root, 'prepared')
    const notices = join(root, 'notices')
    await mkdir(prepared, { recursive: true })
    await writeFile(join(prepared, 'LICENSE-whisper.cpp'), 'tampered whisper license')
    await writeFile(join(prepared, 'LICENSE-whisper-model'), 'tampered model license')
    await assert.rejects(
      () => installVerifiedWindowsLicenses({ preparedDirectory: prepared, noticesDirectory: notices, asrEngineVersion: '1.8.3' }),
      /Prepared license hash mismatch/,
    )
    await assert.rejects(
      () => installVerifiedWindowsLicenses({ preparedDirectory: prepared, noticesDirectory: notices, asrEngineVersion: '9.9.9' }),
      /pinned whisper\.cpp license hash/,
    )
    for (const [label, broken] of [
      ['missing-model-hash', { schemaVersion: 1, whisper: { '1.8.3': { url: 'https://example.test/w', sha256: whisperHash } }, model: { url: 'https://example.test/m' } }],
      ['empty-whisper-hash', { schemaVersion: 1, whisper: { '1.8.3': { url: 'https://example.test/w', sha256: '' } }, model: { url: 'https://example.test/m', sha256: modelHash } }],
      ['http-url', { schemaVersion: 1, whisper: { '1.8.3': { url: 'http://example.test/w', sha256: whisperHash } }, model: { url: 'https://example.test/m', sha256: modelHash } }],
    ]) {
      const brokenLock = join(root, `${label}.lock.json`)
      await writeFile(brokenLock, JSON.stringify(broken))
      assert.throws(() => pinnedWindowsLicenses('1.8.3', brokenLock), /requires HTTPS URL and 64-hex SHA-256/, label)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})
