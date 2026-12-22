import { compareVersions } from './content-update-protocol.mjs'
import { versionParts } from './release-policy.mjs'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

// API compatibility is independent of the exact artifacts selected by a build.
export const rebuiltDshPeerRange = '>=0.2.0-rc.2 <0.3.0-0 || >=0.2.2-rc.1 <0.2.3-0'
export function isDsh020(version, minimum = '0.2.0-rc.1') {
  try {
    versionParts(version)
    const plain = version.split('+')[0]
    return compareVersions(plain, minimum) >= 0 && compareVersions(plain, '0.3.0-0') < 0
  } catch { return false }
}

// Institution plugins come from the edition repository under their own scope;
// the assembler marks them as distribution-owned explicitly.
export function rebuiltDshPeers(manifest, version, { editionOwned = false } = {}) {
  const owned = /^@(eduwork|chatecnu-work)\//.test(manifest.name ?? '') || editionOwned && /^@[a-z0-9-]+\/[a-z0-9._-]+$/.test(manifest.name ?? '') && !/^@deepseek-ai\//.test(manifest.name)
  if (!owned) throw Error('Only rebuilt distribution-owned plugins may project DSH peers')
  const [[major, minor]] = versionParts(version)
  const native020 = isDsh020(version, '0.2.0-rc.2')
  if (!native020 && (major !== 0 || minor !== 1)) throw Error('This DSH API series needs explicit compatibility qualification')
  // Historical 0.1 builds keep their previous contract; they are not certified
  // for another API by changing metadata in the current source checkout.
  const range = native020 ? rebuiltDshPeerRange : version
  return Object.fromEntries(Object.entries(manifest.peerDependencies ?? {}).map(([name, value]) =>
    [name, /^@deepseek-ai\/dsh(?:-|$)/.test(name) ? range : value]))
}

// Code-loading qualification remains exact. Keep feature decisions in the same
// row so an upgrade cannot silently lose defaults or restore a retired adapter.
const baselines = {
  '0.2.2-rc.3': { commit: '38a6a5c965aa99ab525161efb7cc5cf1fe62fced', native: true, configurableSubagents: true, upstreamReveal: true, builtinSchedule: true },
  '0.2.2-rc.2': { commit: 'ddac96760b6edf8fa0fe17cbdcf0b512f4c12b2c', native: true, configurableSubagents: true, upstreamReveal: true, builtinSchedule: true },
  '0.1.5-rc.2': { commit: 'fb2c4b9e698e30edb738bca4cf0618587db7d203', native: false },
  '0.1.7-alpha.2': { commit: '00102833dfaee1da9f48a3a8eae9d34005a75218', native: true },
  '0.1.7-rc.2': { commit: '477b4f420553e8a52c2fbccc464d7561b239c443', native: true, configurableSubagents: true },
  '0.2.0-rc.2': { commit: '639ed015397290b3745d163aafe02ffee4aa3f84', native: true, configurableSubagents: true, upstreamReveal: true, migrateSchedule: true },
  '0.2.2-rc.1': { commit: '66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db', native: true, configurableSubagents: true, upstreamReveal: true, builtinSchedule: true },
  '0.2.1-rc.5': { commit: 'b830ec950faba0a46dda564be3e2d854afed94f1', native: true, configurableSubagents: true, upstreamReveal: true, builtinSchedule: true },
  '0.2.1-rc.3': { commit: '1f81c047fc48fa190a683e469daa699857e9afe8', native: true, configurableSubagents: true, upstreamReveal: true, builtinSchedule: true },
  '0.2.1-rc.2': { commit: '687f282e8625c6b8d11ff58211a90524be2e4317', native: true, configurableSubagents: true, upstreamReveal: true, builtinSchedule: true },
}
// This value owns the on-disk 0.3 development profile created by rc.2.
// Changing it on a Runtime bump locks existing testers out of their data.
export const dsh030Distribution = 'eduwork-rc2-dev'

export function isDsh030Runtime(identity) {
  return identity?.dshVersion === '0.3.0-rc.4' && identity.dshCommit === '22a53e17f6b4c38096bfa655da76c46f2f9887b3'
}

// Desktop 0.3 isolates plugin dependencies from DSH's own React and media packages.
// The media service receives the directory that owns node_modules.
export function mediaEnvironmentRelativePath(identity) {
  return isDsh030Runtime(identity) ? 'd/node_modules/@eduwork' : 'd'
}

// The ordinary assembler verifies the complete npm inventory before installing
// the Host. A development profile, even with npm plugins, cannot be promoted.
export function isDsh030PublicInput(identity) {
  return isDsh030Runtime(identity) && identity.kind === 'eduwork-web' && identity.distribution === 'eduwork'
    && identity.developmentOnly === undefined && identity.published === false
    && identity.pluginMode === 'npm' && identity.runtimeMode === 'npm'
    && /^[0-9a-f]{64}$/.test(identity.pluginInstallLockSHA256)
    && Array.isArray(identity.externalPackages) && identity.externalPackages.length > 0
    && identity.externalPackages.every(p => p?.source === 'npm')
}

export function isDsh030Public(identity) {
  if (!isDsh030PublicInput(identity) || identity.automaticUpdates !== true) return false
  try { versionParts(identity.version) } catch { return false }
  const stable = !identity.version.includes('-')
  return identity.sourceRelease === stable && identity.sourceAlpha === !stable
    && identity.releaseChannel === (stable ? 'stable' : 'development')
}

export function isDsh030Development(identity) {
  return identity?.distribution === dsh030Distribution && identity.kind === 'eduwork-web'
    && isDsh030Runtime(identity)
    && identity.developmentOnly === true && identity.sourceAlpha === true && identity.published === false
    && identity.automaticUpdates === false && identity.pluginMode === 'development' && identity.runtimeMode === 'npm'
    && /^\d+\.\d+\.\d+-dev\.\d{8}\.[1-9]\d*$/.test(identity.version)
}

export function developmentPluginPeers(manifest, identity) {
  if (!isDsh030Development(identity)) {
    throw Error('Only rebuilt product plugins in the isolated development assembly may use these peers')
  }
  return privateDesktopPeers(manifest, identity)
}

export function privateDesktopPeers(manifest, identity) {
  const compilerInput = isDsh030Runtime(identity) && identity.source === 'npm-lock'
    && identity.distribution === undefined && identity.published === undefined && identity.developmentOnly === undefined
  if (!(compilerInput || isDsh030Development(identity) || isDsh030PublicInput(identity)) || !/^@(eduwork|chatecnu-work)\//.test(manifest.name ?? '')) {
    throw Error('Only rebuilt product plugins may use these desktop peers')
  }
  return Object.fromEntries(Object.entries(manifest.peerDependencies ?? {}).map(([name, value]) => [
    name, /^@deepseek-ai\/dsh(?:-|$)/.test(name) ? identity.dshVersion
      : name === '@deepseek-ai/cordis' ? '4.2.1' : name === '@deepseek-ai/schemastery' ? '3.20.1' : value,
  ]))
}

export function qualifiedDesktopBaseline(identity) {
  if (isDsh030Development(identity) || isDsh030Public(identity)) {
    return { commit: identity.dshCommit, native: true, configurableSubagents: true, upstreamReveal: true, builtinSchedule: true }
  }
  const baseline = Object.hasOwn(baselines, identity?.dshVersion) ? baselines[identity.dshVersion] : undefined
  return baseline && baseline.commit === identity.dshCommit ? { ...baseline } : undefined
}

// The legacy PowerShell assembler uses the same projection as Host installation.
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { readFile, writeFile } = await import('node:fs/promises')
  const [path, version] = process.argv.slice(2)
  const manifest = JSON.parse(await readFile(path, 'utf8'))
  manifest.peerDependencies = rebuiltDshPeers(manifest, version)
  await writeFile(path, JSON.stringify(manifest, null, 2) + '\n')
}
