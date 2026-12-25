import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  ALLOW_JIT_ENTITLEMENT,
  ALLOW_UNSIGNED_EXECUTABLE_MEMORY_ENTITLEMENT,
  JIT_ENTITLEMENTS_PLIST,
  NODE_X64_ENTITLEMENTS_PLIST,
  detectMacosAppHardenedRuntime,
  macosRuntimeEntitlements,
  parseCodesignMetadata,
  parseEnabledEntitlements,
  verifyMacosBinaryEntitlements,
  verifyMacosDesktopRuntimeEntitlements,
} from '../../scripts/lib/macos-runtime-entitlements.mjs'

const run = promisify(execFile)
const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const MACH_O_ARM64_HEADER = Buffer.from('cffaedfe00000000', 'hex')

async function createMachO(path) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, MACH_O_ARM64_HEADER)
}

test('entitlement plist files declare minimal upstream-aligned keys only', async () => {
  const jitXml = await readFile(JIT_ENTITLEMENTS_PLIST, 'utf8')
  const nodeX64Xml = await readFile(NODE_X64_ENTITLEMENTS_PLIST, 'utf8')
  const appXml = await readFile(join(repoRoot, 'dsh-electron/entitlements.plist'), 'utf8')
  assert.deepEqual(parseEnabledEntitlements(jitXml), [ALLOW_JIT_ENTITLEMENT])
  assert.deepEqual(parseEnabledEntitlements(nodeX64Xml), [
    ALLOW_JIT_ENTITLEMENT,
    ALLOW_UNSIGNED_EXECUTABLE_MEMORY_ENTITLEMENT,
  ])
  assert.deepEqual(parseEnabledEntitlements(appXml), ['com.apple.security.device.audio-input'])
})

test('selects architecture-specific Node entitlements and matches darwin LibreOffice helpers by directory', () => {
  for (const nodePath of [
    'Contents/Resources/runtime/node',
    'runtime/node',
    'dependencies/node/bin/node',
    'Contents\\Resources\\runtime\\node',
  ]) {
    assert.deepEqual(macosRuntimeEntitlements(nodePath, 'arm64'), {
      role: 'node',
      entitlementsPath: JIT_ENTITLEMENTS_PLIST,
      requiredKeys: [ALLOW_JIT_ENTITLEMENT],
    }, `${nodePath} arm64`)
    assert.deepEqual(macosRuntimeEntitlements(nodePath, 'x64'), {
      role: 'node',
      entitlementsPath: NODE_X64_ENTITLEMENTS_PLIST,
      requiredKeys: [ALLOW_JIT_ENTITLEMENT, ALLOW_UNSIGNED_EXECUTABLE_MEMORY_ENTITLEMENT],
    }, `${nodePath} x64`)
  }

  for (const helperPath of [
    'Contents/Resources/product/d/node_modules/@deepseek-ai/libreoffice-kit-darwin-arm64/bin/dsoffice',
    'Contents/Resources/product/d/node_modules/@deepseek-ai/libreoffice-kit-darwin-arm64/bin/libreoffice-kit',
    'Contents/Resources/product/d/node_modules/@deepseek-ai/libreoffice-kit-darwin-x64/bin/dsoffice',
    'product/d/node_modules/@deepseek-ai/libreoffice-kit-darwin-arm64/bin/renamed-helper',
    'node_modules/@deepseek-ai/libreoffice-kit-darwin-arm64/bin/dsoffice',
  ]) {
    for (const arch of ['arm64', 'x64']) {
      assert.deepEqual(macosRuntimeEntitlements(helperPath, arch), {
        role: 'libreoffice-kit-helper',
        entitlementsPath: JIT_ENTITLEMENTS_PLIST,
        requiredKeys: [ALLOW_JIT_ENTITLEMENT],
      }, `${helperPath} ${arch}`)
    }
  }

  for (const nonMatching of [
    'Contents/Resources/product/d/node_modules/@deepseek-ai/libreoffice-kit-darwin-arm64/bin/nested/tool',
    'Contents/Resources/product/d/node_modules/@deepseek-ai/libreoffice-kit-darwin-arm64/lib/libmergedlo.dylib',
    'Contents/Resources/product/d/node_modules/@deepseek-ai/libreoffice-kit-win32-x64/bin/dsoffice.exe',
    'Contents/Resources/product/d/node_modules/example-native-addon/build/Release/binding.node',
    'Contents/Resources/product/r/a/whisper-cli',
  ]) {
    assert.equal(macosRuntimeEntitlements(nonMatching, 'arm64'), undefined, nonMatching)
  }

  assert.throws(() => macosRuntimeEntitlements('../outside/node', 'arm64'), /stay inside/)
  assert.throws(() => macosRuntimeEntitlements('Contents/Resources/runtime/node', 'ia32'), /Unsupported/)
})

test('parses codesign flags and top-level boolean entitlements safely', () => {
  const adhoc = parseCodesignMetadata('Identifier=dsoffice\nCodeDirectory v=20400 size=100 flags=0x2(adhoc) hashes=1+2\nTeamIdentifier=not set\n')
  assert.equal(adhoc.hardenedRuntime, false)
  assert.equal(adhoc.adHoc, true)

  const developerIdRuntime = parseCodesignMetadata('Identifier=dsoffice\nCodeDirectory v=20500 size=100 flags=0x22013311(runtime) hashes=1+2\nTeamIdentifier=EXAMPLE123\n')
  assert.equal(developerIdRuntime.hardenedRuntime, true)
  assert.equal(developerIdRuntime.adHoc, false)
  assert.equal(developerIdRuntime.teamIdentifier, 'EXAMPLE123')

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <!-- <key>com.apple.security.cs.allow-jit</key><true/> -->
  <key>com.apple.security.device.audio-input</key><false/>
  <key>nested</key><dict><key>com.apple.security.cs.allow-jit</key><true/></dict>
  <key>list</key><array><true/></array>
  <key>label</key><string>value</string>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key><true />
</dict></plist>`
  assert.deepEqual(parseEnabledEntitlements(xml), [ALLOW_UNSIGNED_EXECUTABLE_MEMORY_ENTITLEMENT])
  assert.deepEqual(parseEnabledEntitlements(''), [])
})

test('verifies desktop bundle runtime helpers by directory and enforces entitlements when Hardened Runtime is set', async t => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-jit-policy-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const app = join(root, 'Synthetic.app')
  const nodePath = join(app, 'Contents/Resources/runtime/node')
  const helperBin = join(app, 'Contents/Resources/product/d/node_modules/@deepseek-ai/libreoffice-kit-darwin-arm64/bin')
  await createMachO(nodePath)
  await createMachO(join(helperBin, 'dsoffice'))
  await createMachO(join(helperBin, 'libreoffice-kit'))
  await createMachO(join(helperBin, 'nested/ignored-tool'))
  await writeFile(join(helperBin, 'README.txt'), 'not a Mach-O binary')

  const adhocCodesign = async args => {
    if (args.includes('--verbose=4')) {
      return { stdout: '', stderr: 'Identifier=synthetic\nCodeDirectory v=20400 size=10 flags=0x2(adhoc) hashes=1+2\n' }
    }
    return { stdout: '', stderr: '' }
  }
  const adhocResult = await verifyMacosDesktopRuntimeEntitlements({ app, arch: 'arm64', codesign: adhocCodesign })
  assert.deepEqual(adhocResult.map(item => item.path), [
    'Contents/Resources/runtime/node',
    'Contents/Resources/product/d/node_modules/@deepseek-ai/libreoffice-kit-darwin-arm64/bin/dsoffice',
    'Contents/Resources/product/d/node_modules/@deepseek-ai/libreoffice-kit-darwin-arm64/bin/libreoffice-kit',
  ])
  assert.ok(adhocResult.every(item => item.hardenedRuntime === false))
  await assert.rejects(
    verifyMacosDesktopRuntimeEntitlements({ app, arch: 'arm64', requireHardenedRuntime: true, codesign: adhocCodesign }),
    /missing Hardened Runtime/,
  )

  const missingEntitlementCodesign = async args => {
    if (args.includes('--verbose=4')) {
      return { stdout: '', stderr: 'Identifier=synthetic\nCodeDirectory v=20500 size=10 flags=0x10002(adhoc,runtime) hashes=1+2\n' }
    }
    return { stdout: '', stderr: '' }
  }
  await assert.rejects(
    verifyMacosDesktopRuntimeEntitlements({ app, arch: 'arm64', codesign: missingEntitlementCodesign }),
    /com\.apple\.security\.cs\.allow-jit.*dsh-electron\/entitlements-jit\.plist/,
  )

  const jitXml = await readFile(JIT_ENTITLEMENTS_PLIST, 'utf8')
  const jitOnlyCodesign = async args => {
    if (args.includes('--verbose=4')) {
      return { stdout: '', stderr: 'Identifier=synthetic\nCodeDirectory v=20500 size=10 flags=0x10002(adhoc,runtime) hashes=1+2\n' }
    }
    return { stdout: jitXml, stderr: '' }
  }
  const runtimeResult = await verifyMacosDesktopRuntimeEntitlements({
    app,
    arch: 'arm64',
    requireHardenedRuntime: true,
    codesign: jitOnlyCodesign,
  })
  assert.ok(runtimeResult.every(item => item.hardenedRuntime === true && item.entitlements.includes(ALLOW_JIT_ENTITLEMENT)))

  // x64 Node requires allow-unsigned-executable-memory in addition to allow-jit.
  await assert.rejects(
    verifyMacosBinaryEntitlements({
      binaryPath: nodePath,
      relativePath: 'Contents/Resources/runtime/node',
      arch: 'x64',
      codesign: jitOnlyCodesign,
    }),
    /com\.apple\.security\.cs\.allow-unsigned-executable-memory.*dsh-electron\/entitlements-node-x64\.plist/,
  )
})

test('auto-detects outer Contents/MacOS/Electron Hardened Runtime and enforces nested runtimes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-outer-hardened-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const app = join(root, 'Hardened.app')
  const outerElectron = join(app, 'Contents/MacOS/Electron')
  const nodePath = join(app, 'Contents/Resources/runtime/node')
  const helperBin = join(app, 'Contents/Resources/product/d/node_modules/@deepseek-ai/libreoffice-kit-darwin-arm64/bin/dsoffice')
  await createMachO(nodePath)
  await createMachO(helperBin)

  // Missing outer Electron returns false cleanly.
  assert.equal(await detectMacosAppHardenedRuntime({ app, codesign: async () => { throw new Error('should not inspect missing file') } }), false)

  await createMachO(outerElectron)
  const hardenedOuterWithAdhocNested = async args => {
    const target = args.at(-1)
    if (args.includes('--verbose=4')) {
      if (target.replaceAll('\\', '/').endsWith('Contents/MacOS/Electron')) {
        return { stdout: '', stderr: 'Identifier=EduWork\nCodeDirectory v=20500 size=10 flags=0x10000(runtime) hashes=1+2\nTeamIdentifier=EXAMPLE123\n' }
      }
      return { stdout: '', stderr: 'Identifier=nested\nCodeDirectory v=20400 size=10 flags=0x2(adhoc) hashes=1+2\n' }
    }
    return { stdout: '', stderr: '' }
  }
  assert.equal(await detectMacosAppHardenedRuntime({ app, codesign: hardenedOuterWithAdhocNested }), true)
  await assert.rejects(
    verifyMacosDesktopRuntimeEntitlements({ app, arch: 'arm64', requireHardenedRuntime: 'auto', codesign: hardenedOuterWithAdhocNested }),
    /missing Hardened Runtime/,
  )
})

test('check-desktop-runtimes enforces Office docx/xlsx/pptx conversion and macOS JIT entitlements', async () => {
  const scriptPath = join(repoRoot, 'scripts/check-desktop-runtimes.mjs')
  await run(process.execPath, ['--check', scriptPath])
  const script = await readFile(scriptPath, 'utf8')
  assert.match(script, /detectMacosAppHardenedRuntime/)
  assert.match(script, /verifyMacosDesktopRuntimeEntitlements/)
  assert.match(script, /EDUWORK_REQUIRE_HARDENED_RUNTIME/)
  assert.match(script, /--require-hardened-runtime/)
  assert.match(script, /--arch/)
  assert.match(script, /convertOfficeFile/)
  assert.match(script, /format:\s*'docx'/)
  assert.match(script, /format:\s*'xlsx'/)
  assert.match(script, /format:\s*'pptx'/)
  assert.match(script, /%PDF-/)
})

test('real macOS codesign --options runtime rejects missing allow-jit and allows JIT once signed with entitlements-jit.plist', { skip: process.platform !== 'darwin' }, async t => {
  await run('plutil', ['-lint', JIT_ENTITLEMENTS_PLIST])
  await run('plutil', ['-lint', NODE_X64_ENTITLEMENTS_PLIST])

  const root = await mkdtemp(join(tmpdir(), 'eduwork-macos-jit-sign-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const arch = process.arch
  const app = join(root, 'Synthetic.app')
  const nodeBin = join(app, 'Contents/Resources/runtime/node')
  const helperBin = join(app, `Contents/Resources/product/d/node_modules/@deepseek-ai/libreoffice-kit-darwin-${arch}/bin/dsoffice`)
  await mkdir(dirname(nodeBin), { recursive: true })
  await mkdir(dirname(helperBin), { recursive: true })

  const probeSource = join(root, 'jit-probe.c')
  await writeFile(probeSource, [
    '#include <errno.h>',
    '#include <pthread.h>',
    '#include <stdint.h>',
    '#include <stdio.h>',
    '#include <sys/mman.h>',
    '#include <unistd.h>',
    'int main(void) {',
    '  long page = sysconf(_SC_PAGESIZE);',
    '  size_t size = page > 0 ? (size_t)page : 4096;',
    '  void *mem = mmap(NULL, size, PROT_READ | PROT_WRITE | PROT_EXEC, MAP_PRIVATE | MAP_ANON | MAP_JIT, -1, 0);',
    '  if (mem == MAP_FAILED) {',
    '    fprintf(stderr, "MAP_JIT_DENIED errno=%d\\n", errno);',
    '    return 42;',
    '  }',
    '#if defined(__arm64__) || defined(__aarch64__)',
    '  pthread_jit_write_protect_np(0);',
    '#endif',
    '  *(volatile uint32_t *)mem = 0xd65f03c0u;',
    '#if defined(__arm64__) || defined(__aarch64__)',
    '  pthread_jit_write_protect_np(1);',
    '#endif',
    '  munmap(mem, size);',
    '  puts("JIT_OK");',
    '  return 0;',
    '}',
    '',
  ].join('\n'))
  await run('xcrun', ['clang', probeSource, '-o', helperBin])
  await run('xcrun', ['clang', probeSource, '-o', nodeBin])

  const nodePolicy = macosRuntimeEntitlements('Contents/Resources/runtime/node', arch)
  const helperPolicy = macosRuntimeEntitlements(`Contents/Resources/product/d/node_modules/@deepseek-ai/libreoffice-kit-darwin-${arch}/bin/dsoffice`, arch)
  assert.ok(nodePolicy && helperPolicy)

  const csrutil = spawnSync('/usr/bin/csrutil', ['status'], { encoding: 'utf8' })
  const enforcesAdhocHardenedRuntime =
    /System Integrity Protection status:\s*enabled\./i.test(csrutil.stdout ?? '') && !process.env.CI

  const assertKernelRefusal = (result, label) => {
    if (!enforcesAdhocHardenedRuntime && result.status === 0 && result.signal === null) {
      t.diagnostic('Host macOS VM does not enforce kernel MAP_JIT refusal on ad-hoc binaries; codesign Hardened Runtime + entitlement verification contract verified')
      return
    }
    assert.ok(
      result.signal === 'SIGTRAP' || result.status === 42,
      `expected MAP_JIT refusal (status 42) or SIGTRAP ${label}, got status=${result.status} signal=${result.signal}`,
    )
  }

  // State 1: sign node properly, but sign dsoffice with Hardened Runtime and NO entitlements (reproducing #378).
  await run('/usr/bin/codesign', ['--force', '--sign', '-', '--options', 'runtime', '--timestamp=none', '--entitlements', nodePolicy.entitlementsPath, nodeBin])
  await run('/usr/bin/codesign', ['--force', '--sign', '-', '--options', 'runtime', '--timestamp=none', helperBin])
  await run('/usr/bin/codesign', ['--verify', '--strict', nodeBin])
  await run('/usr/bin/codesign', ['--verify', '--strict', helperBin])

  await assert.rejects(
    verifyMacosDesktopRuntimeEntitlements({ app, arch, requireHardenedRuntime: true }),
    /dsoffice.*com\.apple\.security\.cs\.allow-jit/,
  )
  const denied = spawnSync(helperBin, [], { encoding: 'utf8', timeout: 10_000 })
  assertKernelRefusal(denied, 'without allow-jit')

  // State 2: signing dsoffice with only app audio-input entitlement still fails.
  await run('/usr/bin/codesign', ['--force', '--sign', '-', '--options', 'runtime', '--timestamp=none', '--entitlements', join(repoRoot, 'dsh-electron/entitlements.plist'), helperBin])
  await assert.rejects(
    verifyMacosDesktopRuntimeEntitlements({ app, arch, requireHardenedRuntime: true }),
    /dsoffice.*com\.apple\.security\.cs\.allow-jit/,
  )
  const deniedAudio = spawnSync(helperBin, [], { encoding: 'utf8', timeout: 10_000 })
  assertKernelRefusal(deniedAudio, 'with audio-only entitlements')

  // State 3: signing dsoffice with entitlements-jit.plist satisfies both the verifier and the kernel MAP_JIT/W^X check.
  await run('/usr/bin/codesign', ['--force', '--sign', '-', '--options', 'runtime', '--timestamp=none', '--entitlements', helperPolicy.entitlementsPath, helperBin])
  await run('/usr/bin/codesign', ['--verify', '--strict', helperBin])
  const verified = await verifyMacosDesktopRuntimeEntitlements({ app, arch, requireHardenedRuntime: true })
  assert.equal(verified.length, 2)
  assert.ok(verified.every(entry => entry.hardenedRuntime && entry.entitlements.includes(ALLOW_JIT_ENTITLEMENT)))

  for (const [name, binary] of [['dsoffice', helperBin], ['node', nodeBin]]) {
    const ok = spawnSync(binary, [], { encoding: 'utf8', timeout: 10_000 })
    assert.equal(ok.signal, null, `expected clean exit for ${name} with allow-jit, got signal=${ok.signal}`)
    assert.equal(ok.status, 0, `${name} stderr: ${ok.stderr}`)
    assert.equal(ok.stdout.trim(), 'JIT_OK')
  }
})
