import { createHash } from 'node:crypto'
import { appendFile, readFile } from 'node:fs/promises'
import { dirname, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { run } from './lib/build-util.mjs'
import { desktopBuildPlan, desktopCacheInputPaths } from './desktop-build-plan.mjs'
import { candidatePath } from './dsh030/check.mjs'
import { runtimeChecks, selectPackage } from './packages/catalog.mjs'

const scriptRoot = dirname(fileURLToPath(import.meta.url))
const repositoryRoot = resolve(scriptRoot, '..')
const unix = value => value.split(sep).join('/')
const captureVersion = (command, args) => run(command, args, { capture: true, echo: false })
export const MIN_CACHED_PACKAGE_DEPENDENCIES = 5

async function hashFiles(coreRoot, paths) {
  const rows = await Promise.all(paths.map(async path => ({
    path: unix(relative(coreRoot, resolve(coreRoot, path))),
    sha256: createHash('sha256').update(await readFile(resolve(coreRoot, path))).digest('hex'),
  })))
  rows.sort((left, right) => left.path.localeCompare(right.path, 'en'))
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 16)
}

export function countExternalLockDependencies(lock) {
  if (!lock || typeof lock !== 'object' || !lock.packages || typeof lock.packages !== 'object') return 0
  return Object.entries(lock.packages).filter(([key, entry]) => Boolean(key) && entry && !entry.link && Boolean(entry.resolved)).length
}

async function commandVersion(exec, command, args, { firstLine = false } = {}) {
  try {
    const result = await exec(command, args)
    const output = typeof result === 'string' ? result : result.stdout || result.stderr || ''
    const lines = output.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    if (firstLine) return lines[0] ?? 'missing'
    return lines.join(' ') || 'missing'
  } catch {
    return 'missing'
  }
}

export async function computeCiCacheKeys({ coreRoot = repositoryRoot, os = process.env.RUNNER_OS ?? { darwin: 'macOS', linux: 'Linux', win32: 'Windows' }[process.platform], arch = process.env.RUNNER_ARCH ?? process.arch.toUpperCase(), packageId = '', env = process.env, exec = captureVersion } = {}) {
  const plan = await desktopBuildPlan({ core: coreRoot, version: '0.0.0-alpha.1', includeLegacyValidation: false })
  coreRoot = plan.core
  const inputs = desktopCacheInputPaths(plan)
  const downloadsHash = await hashFiles(coreRoot, inputs.downloads)
  const packageRuntime = runtimeChecks.has(packageId)
  const runtimeHash = await hashFiles(coreRoot, packageRuntime
    ? [candidatePath + '/npm-runtime/package-lock.json'] : inputs.npmRuntime)
  const sourceNpmHash = await hashFiles(coreRoot, inputs.sourceNpm)
  const prefix = `eduwork-downloads-v1-${os}-${arch}`
  const runtimePrefix = `eduwork-dsh-runtime-npm-v1-${os}-${arch}-node24`
  const sourcePrefix = `eduwork-dsh-source-npm-v1-${os}-${arch}-node24`
  const result = {
    downloads_key: `${prefix}-${downloadsHash}`,
    downloads_restore_key: `${prefix}-`,
    npm_runtime_key: `${runtimePrefix}-${runtimeHash}`,
    npm_runtime_restore_key: `${runtimePrefix}-`,
    dsh_source_npm_key: `${sourcePrefix}-${sourceNpmHash}`,
    dsh_source_npm_restore_key: `${sourcePrefix}-`,
  }

  if (os === 'macOS' || os === 'macos' || os === 'Darwin') {
    const toolchain = {
      imageOS: env.ImageOS ?? 'local',
      imageVersion: env.ImageVersion ?? 'local',
      xcodebuild: await commandVersion(exec, 'xcodebuild', ['-version']),
      cc: await commandVersion(exec, 'cc', ['--version'], { firstLine: true }),
      cmake: await commandVersion(exec, 'cmake', ['--version'], { firstLine: true }),
      make: await commandVersion(exec, 'make', ['--version'], { firstLine: true }),
    }
    const toolchainHash = createHash('sha256').update(JSON.stringify(toolchain)).digest('hex').slice(0, 12)
    const nativeInputsHash = await hashFiles(coreRoot, inputs.macosNative)
    result.native_key = `eduwork-native-v1-${os}-${arch}-${toolchainHash}-${nativeInputsHash}`
  }

  if (packageId) {
    result.pkg_runtime_enabled = String(packageRuntime)
    const selected = selectPackage(packageId)
    const packageLock = `${selected.directory}/package-lock.json`
    const lockText = await readFile(resolve(coreRoot, packageLock), 'utf8')
    let externalCount = MIN_CACHED_PACKAGE_DEPENDENCIES
    try {
      const parsed = JSON.parse(lockText.replace(/^\uFEFF/, ''))
      if (parsed && typeof parsed === 'object' && 'packages' in parsed) {
        externalCount = countExternalLockDependencies(parsed)
      }
    } catch {
      externalCount = MIN_CACHED_PACKAGE_DEPENDENCIES
    }
    if (externalCount >= MIN_CACHED_PACKAGE_DEPENDENCIES) {
      const packageHash = await hashFiles(coreRoot, [packageLock])
      const packagePrefix = `eduwork-pkg-npm-v1-${os}-${arch}-node24-${selected.group}`
      result.pkg_npm_enabled = 'true'
      result.pkg_npm_key = `${packagePrefix}-${packageHash}`
      result.pkg_npm_restore_key = `${packagePrefix}-`
    } else {
      result.pkg_npm_enabled = 'false'
      result.pkg_npm_key = ''
      result.pkg_npm_restore_key = ''
    }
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
