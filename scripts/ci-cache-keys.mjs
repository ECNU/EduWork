import { createHash } from 'node:crypto'
import { appendFile, readFile } from 'node:fs/promises'
import { dirname, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { run } from './lib/build-util.mjs'
import { desktopBuildPlan } from './desktop-build-plan.mjs'
import { selectPackage } from './packages/catalog.mjs'

const scriptRoot = dirname(fileURLToPath(import.meta.url))
const repositoryRoot = resolve(scriptRoot, '..')
const unix = value => value.split(sep).join('/')
const captureVersion = (command, args) => run(command, args, { capture: true, echo: false })

async function hashFiles(coreRoot, paths) {
  const rows = await Promise.all(paths.map(async path => ({
    path: unix(relative(coreRoot, resolve(coreRoot, path))),
    sha256: createHash('sha256').update(await readFile(resolve(coreRoot, path))).digest('hex'),
  })))
  rows.sort((left, right) => left.path.localeCompare(right.path, 'en'))
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 16)
}

async function commandVersion(exec, command, args, { firstLine = false, versionLine = false } = {}) {
  try {
    const result = await exec(command, args)
    const output = typeof result === 'string' ? result : result.stdout || result.stderr || ''
    const lines = output.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    if (versionLine) return lines.find(line => /version/i.test(line)) ?? lines[0] ?? 'missing'
    if (firstLine) return lines[0] ?? 'missing'
    return lines.join(' ') || 'missing'
  } catch {
    return 'missing'
  }
}

export async function computeCiCacheKeys({ coreRoot = repositoryRoot, os = process.env.RUNNER_OS ?? { darwin: 'macOS', linux: 'Linux', win32: 'Windows' }[process.platform], arch = process.env.RUNNER_ARCH ?? process.arch.toUpperCase(), packageId = '', env = process.env, exec = captureVersion } = {}) {
  const plan = await desktopBuildPlan({ core: coreRoot, version: '0.0.0-alpha.1', includeLegacyValidation: false })
  coreRoot = plan.core
  const candidate = unix(relative(coreRoot, plan.candidate))
  const downloadsHash = await hashFiles(coreRoot, [
    'config/desktop-build.json',
    'config/macos-native.lock.json',
    'config/appimage.lock.json',
    'dsh-desktop/internal/productruntime/builtin/node-runtime-manifest.json',
    'dsh-desktop/internal/productruntime/builtin/python-runtime-manifest.json',
    `${candidate}/desktop-probe/package-lock.json`,
    'packages/dsh-knowledge-studio/packages/artifact-services/lib/transcription-components.js',
  ])
  const dshNpmHash = await hashFiles(coreRoot, [
    `${candidate}/npm-runtime/package-lock.json`,
    `${candidate}/source-probe/package-lock.json`,
    `${candidate}/desktop-probe/package-lock.json`,
    'scripts/electron-builder/package-lock.json',
  ])
  const runtimeHash = await hashFiles(coreRoot, [`${candidate}/npm-runtime/package-lock.json`])
  const prefix = `eduwork-downloads-v1-${os}-${arch}`
  const dshPrefix = `eduwork-dsh-npm-v1-${os}-${arch}-node24`
  const runtimePrefix = `eduwork-dsh-runtime-npm-v1-${os}-${arch}-node24`
  const result = {
    downloads_key: `${prefix}-${downloadsHash}`,
    downloads_restore_key: `${prefix}-`,
    dsh_npm_key: `${dshPrefix}-${dshNpmHash}`,
    dsh_npm_restore_key: `${dshPrefix}-`,
    npm_runtime_key: `${runtimePrefix}-${runtimeHash}`,
    npm_runtime_restore_key: `${runtimePrefix}-`,
  }

  if (os === 'macOS' || os === 'macos' || os === 'Darwin') {
    const toolchain = {
      imageOS: env.ImageOS ?? 'local',
      imageVersion: env.ImageVersion ?? 'local',
      xcodebuild: await commandVersion(exec, 'xcodebuild', ['-version']),
      cc: await commandVersion(exec, 'cc', ['--version'], { firstLine: true }),
      cmake: await commandVersion(exec, 'cmake', ['--version'], { firstLine: true }),
      perl: await commandVersion(exec, 'perl', ['-v'], { versionLine: true }),
      make: await commandVersion(exec, 'make', ['--version'], { firstLine: true }),
    }
    const toolchainHash = createHash('sha256').update(JSON.stringify(toolchain)).digest('hex').slice(0, 12)
    const nativeInputsHash = await hashFiles(coreRoot, [
      'config/macos-native.lock.json',
      'scripts/prepare-macos-release-inputs.mjs',
      'scripts/lib/native-compile-cache.mjs',
    ])
    result.native_key = `eduwork-native-v1-${os}-${arch}-${toolchainHash}-${nativeInputsHash}`
  }

  if (packageId) {
    const selected = selectPackage(packageId)
    const packageLock = `${selected.directory}/package-lock.json`
    const packageHash = await hashFiles(coreRoot, [packageLock])
    const packagePrefix = `eduwork-pkg-npm-v1-${os}-${arch}-node24-${selected.group}`
    result.pkg_npm_key = `${packagePrefix}-${packageHash}`
    result.pkg_npm_restore_key = `${packagePrefix}-`
  }
  return result
}

async function main() {
  const { values } = parseArgs({ options: {
    core: { type: 'string' }, os: { type: 'string' }, arch: { type: 'string' }, package: { type: 'string' },
    'github-output': { type: 'string' },
  } })
  const keys = await computeCiCacheKeys({
    coreRoot: values.core ?? '.', os: values.os, arch: values.arch, packageId: values.package ?? '',
  })
  const output = values['github-output'] ?? process.env.GITHUB_OUTPUT
  if (output) await appendFile(output, Object.entries(keys).map(([name, value]) => `${name}=${value}\n`).join(''))
  console.log(JSON.stringify(keys))
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main()
