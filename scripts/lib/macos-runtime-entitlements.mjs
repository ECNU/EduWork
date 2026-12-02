// Based on DSH apps/desktop/scripts/macos-runtime.ts (MIT): select and verify
// minimal Hardened Runtime JIT entitlements for macOS runtime executables.
import { execFile } from 'node:child_process'
import { access, open, readdir } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const repoRoot = fileURLToPath(new URL('../../', import.meta.url))

export const JIT_ENTITLEMENTS_PLIST = resolve(repoRoot, 'dsh-electron/entitlements-jit.plist')
export const NODE_X64_ENTITLEMENTS_PLIST = resolve(repoRoot, 'dsh-electron/entitlements-node-x64.plist')

export const ALLOW_JIT_ENTITLEMENT = 'com.apple.security.cs.allow-jit'
export const ALLOW_UNSIGNED_EXECUTABLE_MEMORY_ENTITLEMENT = 'com.apple.security.cs.allow-unsigned-executable-memory'

const CS_RUNTIME_FLAG = 0x10000
const MACH_O_MAGICS = new Set([
  'cafebabe', 'cafebabf', 'cefaedfe', 'cffaedfe',
  'feedface', 'feedfacf', 'bebafeca', 'bfbafeca',
])
const BUNDLED_NODE_PATTERN = /^(?:(?:Contents\/Resources\/)?runtime\/node|dependencies\/node\/bin\/node)$/u
const LIBREOFFICE_HELPER_PATTERN = /^(?:(?:Contents\/Resources\/)?(?:product\/d\/)?)?node_modules\/@deepseek-ai\/libreoffice-kit-darwin-(?:arm64|x64)\/bin\/[^/]+$/u

function normalizeRelativePath(value) {
  if (typeof value !== 'string' || !value || /[\r\n\0]/u.test(value)) {
    throw new Error(`Invalid macOS runtime path: ${String(value)}`)
  }
  const normalized = value.replaceAll('\\', '/').replace(/^(?:\.\/|\/)+/u, '')
  if (!normalized || normalized.split('/').includes('..')) {
    throw new Error(`macOS runtime path must stay inside the bundle: ${value}`)
  }
  return normalized
}

function assertArchitecture(arch) {
  if (arch !== 'arm64' && arch !== 'x64') {
    throw new Error(`Unsupported macOS runtime architecture: ${String(arch)}`)
  }
  return arch
}

/**
 * Resolve the minimal Hardened Runtime entitlements required for a macOS
 * runtime Mach-O executable. LibreOffice helpers are matched by directory
 * rather than binary name so renames such as `libreoffice-kit` -> `dsoffice`
 * retain `com.apple.security.cs.allow-jit`.
 */
export function macosRuntimeEntitlements(relativePath, arch = process.arch) {
  assertArchitecture(arch)
  const path = normalizeRelativePath(relativePath)
  if (BUNDLED_NODE_PATTERN.test(path)) {
    if (arch === 'x64') {
      return {
        role: 'node',
        entitlementsPath: NODE_X64_ENTITLEMENTS_PLIST,
        requiredKeys: [ALLOW_JIT_ENTITLEMENT, ALLOW_UNSIGNED_EXECUTABLE_MEMORY_ENTITLEMENT],
      }
    }
    return {
      role: 'node',
      entitlementsPath: JIT_ENTITLEMENTS_PLIST,
      requiredKeys: [ALLOW_JIT_ENTITLEMENT],
    }
  }
  if (LIBREOFFICE_HELPER_PATTERN.test(path)) {
    return {
      role: 'libreoffice-kit-helper',
      entitlementsPath: JIT_ENTITLEMENTS_PLIST,
      requiredKeys: [ALLOW_JIT_ENTITLEMENT],
    }
  }
  return undefined
}

/** Parse CodeDirectory flags from `codesign -d --verbose=4` stderr output. */
export function parseCodesignMetadata(displayOutput) {
  const text = String(displayOutput ?? '')
  const match = text.match(/^CodeDirectory\b[^\n]*?\bflags=(0x[0-9a-f]+|\d+)(?:\(([^)]*)\))?/mu)
  if (!match) throw new Error('codesign metadata is missing CodeDirectory flags')
  const flags = Number.parseInt(match[1], match[1].startsWith('0x') ? 16 : 10)
  const flagNames = (match[2] ?? '').split(',').map(name => name.trim()).filter(Boolean)
  const hardenedRuntime = (flags & CS_RUNTIME_FLAG) !== 0 || flagNames.includes('runtime')
  const adHoc = flagNames.includes('adhoc') || (flags & 0x2) !== 0
  const identifier = text.match(/^Identifier=(.+)$/mu)?.[1]?.trim() ?? ''
  const teamIdentifier = text.match(/^TeamIdentifier=(.+)$/mu)?.[1]?.trim() ?? ''
  return { flags, flagNames, hardenedRuntime, adHoc, identifier, teamIdentifier }
}

/** Parse top-level `<true/>` boolean entitlement keys from an XML plist. */
export function parseEnabledEntitlements(xml) {
  const stripped = String(xml ?? '').replace(/<!--[\s\S]*?-->/gu, '')
  if (!stripped.trim()) return []
  const enabled = []
  const tokenPattern = /<(dict|array)\s*\/>|<(\/?)(dict|array)\b[^>]*>|<key>([^<]*)<\/key>|<(true|false)\s*\/>|<(string|integer|real|date|data)\b[^>]*>[\s\S]*?<\/\6>|<(string|integer|real|date|data)\s*\/>/gu
  let depth = 0
  let currentKey = null
  for (const match of stripped.matchAll(tokenPattern)) {
    const [, selfClosingContainer, closingSlash, container, keyName, boolLiteral, valueTag, selfClosingValueTag] = match
    if (selfClosingContainer) {
      if (depth === 1) currentKey = null
      continue
    }
    if (container) {
      if (closingSlash) {
        depth = Math.max(0, depth - 1)
        if (depth === 1) currentKey = null
      } else {
        if (depth === 1) currentKey = null
        depth += 1
      }
      continue
    }
    if (depth !== 1) continue
    if (keyName !== undefined) {
      currentKey = keyName.trim()
    } else if (boolLiteral !== undefined) {
      if (boolLiteral === 'true' && currentKey) enabled.push(currentKey)
      currentKey = null
    } else if (valueTag !== undefined || selfClosingValueTag !== undefined) {
      currentKey = null
    }
  }
  return [...new Set(enabled)].sort()
}

export async function isMachOBinary(filePath) {
  const handle = await open(filePath, 'r')
  try {
    const header = Buffer.alloc(4)
    const { bytesRead } = await handle.read(header, 0, 4, 0)
    return bytesRead === 4 && MACH_O_MAGICS.has(header.toString('hex'))
  } finally {
    await handle.close()
  }
}

async function runCodesign(args) {
  return execFileAsync('/usr/bin/codesign', args, { encoding: 'utf8', timeout: 30_000 })
}

/**
 * Inspect one signed macOS binary and assert that if Hardened Runtime is
 * enabled (or required), all expected boolean entitlements are present.
 */
export async function verifyMacosBinaryEntitlements({
  binaryPath,
  relativePath,
  arch = process.arch,
  requireHardenedRuntime = false,
  codesign = runCodesign,
}) {
  const policy = macosRuntimeEntitlements(relativePath, arch)
  if (!policy) {
    throw new Error(`No macOS JIT entitlement requirement is defined for ${relativePath}`)
  }
  let display
  try {
    display = await codesign(['-d', '--verbose=4', binaryPath])
  } catch (error) {
    throw new Error(`macOS signature inspection failed for ${relativePath}: ${error.stderr?.trim() || error.message}`)
  }
  const metadata = parseCodesignMetadata(`${display.stdout ?? ''}\n${display.stderr ?? ''}`)
  if (requireHardenedRuntime && !metadata.hardenedRuntime) {
    throw new Error(`${relativePath} is missing Hardened Runtime (codesign --options runtime)`)
  }
  let entitlements = []
  if (metadata.hardenedRuntime) {
    const dump = await codesign(['-d', '--entitlements', '-', '--xml', binaryPath])
    entitlements = parseEnabledEntitlements(dump.stdout)
    const missing = policy.requiredKeys.filter(key => !entitlements.includes(key))
    if (missing.length > 0) {
      const plistLabel = relative(repoRoot, policy.entitlementsPath).replaceAll('\\', '/')
      throw new Error(
        `${relativePath} enables Hardened Runtime without required entitlement(s) ${missing.join(', ')}; sign with --entitlements ${plistLabel}`,
      )
    }
  }
  return {
    path: normalizeRelativePath(relativePath),
    role: policy.role,
    hardenedRuntime: metadata.hardenedRuntime,
    entitlements,
  }
}

/**
 * Detect whether the outer macOS `.app` executable (`Contents/MacOS/Electron`)
 * is signed with Hardened Runtime (`codesign --options runtime`).
 */
export async function detectMacosAppHardenedRuntime({
  app,
  codesign = runCodesign,
}) {
  const outerExecutable = join(resolve(app), 'Contents/MacOS/Electron')
  try {
    await access(outerExecutable)
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
  let display
  try {
    display = await codesign(['-d', '--verbose=4', outerExecutable])
  } catch (error) {
    throw new Error(`macOS signature inspection failed for Contents/MacOS/Electron: ${error.stderr?.trim() || error.message}`)
  }
  const metadata = parseCodesignMetadata(`${display.stdout ?? ''}\n${display.stderr ?? ''}`)
  return metadata.hardenedRuntime
}

/**
 * Verify bundled Node and every LibreOffice Kit helper Mach-O executable inside
 * a macOS `.app` bundle. Discovers helpers by directory so binary renames stay
 * covered automatically.
 */
export async function verifyMacosDesktopRuntimeEntitlements({
  app,
  arch = process.arch,
  requireHardenedRuntime = false,
  codesign = runCodesign,
}) {
  assertArchitecture(arch)
  const appRoot = resolve(app)
  const enforceHardenedRuntime = requireHardenedRuntime === 'auto'
    ? await detectMacosAppHardenedRuntime({ app: appRoot, codesign })
    : Boolean(requireHardenedRuntime)
  const targets = ['Contents/Resources/runtime/node']
  const helperDirectoryRelative = `Contents/Resources/product/d/node_modules/@deepseek-ai/libreoffice-kit-darwin-${arch}/bin`
  const helperDirectory = join(appRoot, helperDirectoryRelative)
  let entries
  try {
    entries = await readdir(helperDirectory, { withFileTypes: true })
  } catch (error) {
    throw new Error(`Missing macOS LibreOffice Kit helper directory ${helperDirectoryRelative}: ${error.message}`)
  }
  const helpers = []
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    if (!entry.isFile()) continue
    const candidate = join(helperDirectory, entry.name)
    if (await isMachOBinary(candidate)) {
      helpers.push(`${helperDirectoryRelative}/${entry.name}`)
    }
  }
  if (helpers.length === 0) {
    throw new Error(`No Mach-O helper executable found under ${helperDirectoryRelative}`)
  }
  targets.push(...helpers)
  const checked = []
  for (const relativePath of targets) {
    checked.push(await verifyMacosBinaryEntitlements({
      binaryPath: join(appRoot, relativePath),
      relativePath,
      arch,
      requireHardenedRuntime: enforceHardenedRuntime,
      codesign,
    }))
  }
  return checked
}
