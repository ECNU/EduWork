import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { mediaEnvironmentRelativePath } from '../../dsh-host/dsh-compatibility.mjs'
import { productRuntimeLayout, productRuntimeRelativePath, RUNTIME_LAYOUT_ASAR_DSH, RUNTIME_LAYOUT_LOOSE } from '../../dsh-host/runtime-layout.mjs'
import { asarUnpackedPath as artifactAsarUnpackedPath } from '../../packages/dsh-knowledge-studio/packages/artifact-services/lib/asar-path.js'
import {
  collectWindowsAsarUnpackSet,
  discoverOfficePackagePrefixes,
  packWindowsProductAsar,
  scanWindowsPortableExecutables,
} from '../lib/windows-asar-runtime.mjs'

function syntheticPeBuffer() {
  const buf = Buffer.alloc(128)
  buf.writeUInt16LE(0x5a4d, 0) // MZ
  buf.writeUInt32LE(64, 0x3c)  // e_lfanew
  buf.writeUInt32LE(0x4550, 64) // PE\0\0
  return buf
}

async function writeTree(root, entries) {
  for (const [rel, content] of Object.entries(entries)) {
    const abs = join(root, rel)
    await mkdir(dirname(abs), { recursive: true })
    await writeFile(abs, content)
  }
}

test('runtime layout helpers fail closed on unknown layout and preserve loose default', () => {
  assert.equal(productRuntimeLayout({}), RUNTIME_LAYOUT_LOOSE)
  assert.equal(productRuntimeLayout({ runtimeLayout: 'loose' }), RUNTIME_LAYOUT_LOOSE)
  assert.equal(productRuntimeLayout({ runtimeLayout: 'asar-dsh' }), RUNTIME_LAYOUT_ASAR_DSH)
  assert.throws(() => productRuntimeLayout({ runtimeLayout: 'mystery' }), /Unsupported product runtime layout/)
  assert.equal(productRuntimeRelativePath({}), 'd')
  assert.equal(productRuntimeRelativePath({ runtimeLayout: 'asar-dsh' }), 'app.asar/dsh')
  const rc5 = { dshVersion: '0.3.0-rc.5', dshCommit: '42235f1263a2e7bd2e07617d27f498dcbb77a261' }
  assert.equal(mediaEnvironmentRelativePath(rc5), 'd/node_modules/@eduwork')
  assert.equal(mediaEnvironmentRelativePath({ ...rc5, runtimeLayout: 'asar-dsh' }), 'app.asar/dsh/node_modules/@eduwork')
})

test('asarUnpackedPath handles user parent directories containing app.asar without corrupting prefix', () => {
  const tricky = 'D:\\app.asar\\EduWork\\resources\\product\\app.asar\\dsh\\node_modules\\@eduwork\\dsh-artifact-services\\python\\runner.py'
  const expected = 'D:\\app.asar\\EduWork\\resources\\product\\app.asar.unpacked\\dsh\\node_modules\\@eduwork\\dsh-artifact-services\\python\\runner.py'
  assert.equal(artifactAsarUnpackedPath(tricky), expected)
  assert.equal(artifactAsarUnpackedPath(expected), expected)
  const looseUnderAsarParent = 'D:\\app.asar\\EduWork\\resources\\product\\d\\node_modules\\@eduwork\\dsh-artifact-services\\python\\runner.py'
  assert.equal(artifactAsarUnpackedPath(looseUnderAsarParent), looseUnderAsarParent)
})

test('scanWindowsPortableExecutables detects valid PE headers and rejects corrupt .exe files', async t => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-asar-pe-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeTree(root, {
    'bin/real.exe': syntheticPeBuffer(),
    'bin/extensionless': syntheticPeBuffer(),
    'lib/script.js': 'export const ok = true\n',
    'native/darwin.node': Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]),
  })
  const found = await scanWindowsPortableExecutables(root, ['bin/real.exe', 'bin/extensionless', 'lib/script.js', 'native/darwin.node'])
  assert.deepEqual(found, ['bin/extensionless', 'bin/real.exe'])

  await writeTree(root, { 'bin/broken.exe': 'not a pe binary' })
  await assert.rejects(
    () => scanWindowsPortableExecutables(root, ['bin/broken.exe']),
    /invalid PE file: bin\/broken\.exe/,
  )
})

test('discoverOfficePackagePrefixes collects recursive dependencies, peers, and target engine only', async t => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-asar-office-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeTree(root, {
    'node_modules/@deepseek-ai/libreoffice-kit/package.json': JSON.stringify({
      name: '@deepseek-ai/libreoffice-kit',
      dependencies: { koffi: '1.0.0' },
      optionalDependencies: {
        '@deepseek-ai/libreoffice-kit-win32-x64': '0.2.4',
        '@deepseek-ai/libreoffice-kit-darwin-arm64': '0.2.4',
      },
    }),
    'node_modules/@deepseek-ai/libreoffice-kit-win32-x64/package.json': JSON.stringify({
      name: '@deepseek-ai/libreoffice-kit-win32-x64',
    }),
    'node_modules/@deepseek-ai/libreoffice-kit-darwin-arm64/package.json': JSON.stringify({
      name: '@deepseek-ai/libreoffice-kit-darwin-arm64',
    }),
    'node_modules/koffi/package.json': JSON.stringify({
      name: 'koffi',
      dependencies: { 'sub-dep': '1.0.0' },
    }),
    'node_modules/sub-dep/package.json': JSON.stringify({ name: 'sub-dep' }),
    'node_modules/unrelated/package.json': JSON.stringify({ name: 'unrelated' }),
  })
  const prefixes = await discoverOfficePackagePrefixes(root, { platform: 'win32', arch: 'x64' })
  assert.deepEqual(prefixes, [
    'node_modules/@deepseek-ai/libreoffice-kit-win32-x64/',
    'node_modules/@deepseek-ai/libreoffice-kit/',
    'node_modules/koffi/',
    'node_modules/sub-dep/',
  ])
})

test('packWindowsProductAsar packs d/ into product/app.asar/dsh with verified unpacked Tier 1 set', async t => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-asar-pack-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const product = join(root, 'product')
  const pe = syntheticPeBuffer()
  await writeTree(product, {
    'assembly.json': JSON.stringify({
      schemaVersion: 1,
      distribution: 'eduwork',
      dshVersion: '0.3.0-rc.5',
      dshCommit: '42235f1263a2e7bd2e07617d27f498dcbb77a261',
    }),
    'desktop-resources.json': JSON.stringify({
      schemaVersion: 1,
      platform: 'win32-x64',
      environment: {
        DSH_OFFICE_PYTHON: 'r/v/Scripts/python.exe',
        DSH_MEDIA_NODE_ENV: 'd/node_modules/@eduwork',
      },
    }),
    'd/package.json': JSON.stringify({ name: 'dsh-runtime', version: '0.3.0-rc.5' }),
    'd/node_modules/@deepseek-ai/dsh/index.js': 'export const ok = 1\n',
    'd/node_modules/@deepseek-ai/dsh-cua-windows/native/bin/cua.exe': pe,
    'd/node_modules/@deepseek-ai/dsh-cua-windows/native/bin/cua.exe.config': '<configuration/>',
    'd/node_modules/@eduwork/node_modules/@remotion/bundler/dist/bundle.js': 'module.exports = {}\n',
    'd/node_modules/@eduwork/node_modules/@remotion/compositor-win32-x64-msvc/ffmpeg.exe': pe,
    'd/node_modules/@eduwork/node_modules/@esbuild/win32-x64/esbuild.exe': pe,
    'd/node_modules/@eduwork/dsh-artifact-services/lib/runtime.js': 'export {}\n',
    'd/node_modules/@eduwork/dsh-artifact-services/lib/speech.ps1': 'Write-Output ok\n',
    'd/node_modules/@eduwork/dsh-artifact-services/python/runner.py': 'print("ok")\n',
    'd/node_modules/@eduwork/dsh-media-openai/lib/resize-image.py': 'print("resize")\n',
    'd/node_modules/@eduwork/dsh-verymath/skills/AI4Math-Sagemath-skill/sagemath-skill/references/doc.txt': 'sage ref text\n',
    'd/node_modules/@eduwork/dsh-verymath/skills/AI4Math-Optimization/skills/osqp-solver/scripts/solve_qp.py': 'print("qp")\n',
    'd/node_modules/@eduwork/dsh-diagram/vendor/drawio/index.html': '<html>drawio</html>\n',
  })

  const { unpacked, peFiles } = await collectWindowsAsarUnpackSet(join(product, 'd'), [
    'package.json',
    'node_modules/@deepseek-ai/dsh/index.js',
    'node_modules/@deepseek-ai/dsh-cua-windows/native/bin/cua.exe',
    'node_modules/@deepseek-ai/dsh-cua-windows/native/bin/cua.exe.config',
    'node_modules/@eduwork/node_modules/@remotion/bundler/dist/bundle.js',
    'node_modules/@eduwork/node_modules/@remotion/compositor-win32-x64-msvc/ffmpeg.exe',
    'node_modules/@eduwork/node_modules/@esbuild/win32-x64/esbuild.exe',
    'node_modules/@eduwork/dsh-artifact-services/lib/runtime.js',
    'node_modules/@eduwork/dsh-artifact-services/lib/speech.ps1',
    'node_modules/@eduwork/dsh-artifact-services/python/runner.py',
    'node_modules/@eduwork/dsh-media-openai/lib/resize-image.py',
    'node_modules/@eduwork/dsh-verymath/skills/AI4Math-Sagemath-skill/sagemath-skill/references/doc.txt',
    'node_modules/@eduwork/dsh-verymath/skills/AI4Math-Optimization/skills/osqp-solver/scripts/solve_qp.py',
    'node_modules/@eduwork/dsh-diagram/vendor/drawio/index.html',
  ])
  assert.equal(peFiles.length, 3)
  assert.equal(unpacked.has('node_modules/@eduwork/node_modules/@remotion/bundler/dist/bundle.js'), false)
  assert.equal(unpacked.has('node_modules/@eduwork/dsh-diagram/vendor/drawio/index.html'), false)
  assert.equal(unpacked.has('node_modules/@eduwork/dsh-verymath/skills/AI4Math-Sagemath-skill/sagemath-skill/references/doc.txt'), false)
  assert.equal(unpacked.has('node_modules/@eduwork/dsh-verymath/skills/AI4Math-Optimization/skills/osqp-solver/scripts/solve_qp.py'), true)
  assert.equal(unpacked.has('node_modules/@eduwork/dsh-artifact-services/lib/speech.ps1'), true)

  const summary = await packWindowsProductAsar({ product })
  assert.equal(summary.totalFiles, 14)
  assert.equal(summary.unpackedFiles, 8)
  assert.equal(summary.packedFiles, 6)
  assert.equal(summary.peFiles, 3)
  assert.equal(existsSync(join(product, 'd')), false)
  assert.equal(existsSync(join(product, 'app.asar')), true)
  assert.equal(existsSync(join(product, 'app.asar.unpacked/dsh/node_modules/@eduwork/dsh-artifact-services/python/runner.py')), true)
  assert.equal(existsSync(join(product, 'app.asar.unpacked/dsh/node_modules/@eduwork/dsh-diagram/vendor/drawio/index.html')), false)

  const assembly = JSON.parse(await readFile(join(product, 'assembly.json'), 'utf8'))
  assert.equal(assembly.runtimeLayout, RUNTIME_LAYOUT_ASAR_DSH)
  const resources = JSON.parse(await readFile(join(product, 'desktop-resources.json'), 'utf8'))
  assert.equal(resources.environment.DSH_MEDIA_NODE_ENV, 'app.asar/dsh/node_modules/@eduwork')
})

test('packWindowsProductAsar rejects malformed manifests or missing Office kit before writing archives', async t => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-asar-fail-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const badResources = join(root, 'bad-resources')
  await writeTree(badResources, {
    'assembly.json': JSON.stringify({ distribution: 'eduwork' }),
    'desktop-resources.json': '{not-json',
    'd/package.json': '{}',
  })
  await assert.rejects(() => packWindowsProductAsar({ product: badResources }), SyntaxError)
  assert.equal(existsSync(join(badResources, 'app.asar')), false)
  assert.equal(existsSync(join(badResources, 'd/package.json')), true)
  assert.equal(JSON.parse(await readFile(join(badResources, 'assembly.json'), 'utf8')).runtimeLayout, undefined)

  const missingOffice = join(root, 'missing-office')
  await writeTree(missingOffice, {
    'assembly.json': JSON.stringify({ distribution: 'eduwork' }),
    'd/package.json': '{}',
  })
  await assert.rejects(
    () => packWindowsProductAsar({ product: missingOffice, requireOfficeKit: true }),
    /libreoffice-kit is missing/,
  )
  assert.equal(existsSync(join(missingOffice, 'app.asar')), false)
  assert.equal(existsSync(join(missingOffice, 'd/package.json')), true)
})
