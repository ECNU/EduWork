import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, realpathSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { readMigrationJSON } from './first-run-migration-intent.mjs'

export const bootstrapKey = userData => createHash('sha256').update(userData.toLowerCase()).digest('hex').slice(0, 24)
const markerName = '.eduwork-bootstrap.json'
const warn = (phase, path, error) => console.warn(`[bootstrap ${phase}] ${path}: ${error.code ?? 'error'} ${error.message}`)

export function markBootstrapProfile(profile, distribution, userDataKey) {
  writeFileSync(join(profile, markerName), JSON.stringify({ schemaVersion: 1, distribution, userDataKey, pid: process.pid }),
    { flag: 'wx', mode: 0o600 })
}

export function removeBootstrapProfile(profile) {
  try {
    if (!lstatSync(profile).isDirectory() || realpathSync(profile).toLowerCase() !== resolve(profile).toLowerCase()) return
    // Keep the ownership marker until Chromium releases every profile entry.
    for (const name of readdirSync(profile)) {
      if (name !== markerName) rmSync(join(profile, name), { recursive: true, force: true })
    }
    rmSync(join(profile, markerName), { force: true })
    rmdirSync(profile)
  } catch (error) { if (error.code !== 'ENOENT') warn('profile', profile, error) }
}

export function removeBootstrapLock(lockPath) {
  try { if (lstatSync(lockPath).isDirectory()) rmdirSync(lockPath) }
  catch (error) { if (error.code !== 'ENOENT') warn('lock', lockPath, error) }
}

export function reclaimBootstrapPaths({ temp, distribution, userDataKey, currentProfile, activeLockPath, isPidExited }) {
  let entries
  try { entries = readdirSync(temp, { withFileTypes: true }) }
  catch (error) { warn('scan', temp, error); return }
  const prefix = `eduwork-bootstrap-${userDataKey}-`
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue
    const profile = join(temp, entry.name)
    if (profile === currentProfile) continue
    try {
      const marker = readMigrationJSON(join(profile, markerName), 1024)
      if (marker?.schemaVersion === 1 && marker.distribution === distribution && marker.userDataKey === userDataKey
        && Number.isInteger(marker.pid) && marker.pid > 0 && marker.pid <= 0x7fffffff && isPidExited(marker.pid)) removeBootstrapProfile(profile)
    } catch (error) { warn('ownership', profile, error) }
  }
  const lockPath = join(temp, `eduwork-bootstrap-lock-${userDataKey}`)
  if (lockPath !== activeLockPath) removeBootstrapLock(lockPath)
}
