/**
 * Package-internal path resolution for bundled resources.
 * @module @eduwork/dsh-verymath/core
 */
import { dirname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Directory of the compiled `core` module; bundled skills live at `../../skills`. */
const moduleDir = dirname(fileURLToPath(import.meta.url))

const INNERMOST_ASAR_ROOT = /([\\/])app\.asar(\.unpacked)?(?=[\\/](?:dsh(?:[\\/]|$)|node_modules[\\/]))(?!.*[\\/]app\.asar(?:\.unpacked)?(?=[\\/](?:dsh(?:[\\/]|$)|node_modules[\\/])))/u
const LOOSE_PRODUCT_AFTER = /(?:^|[\\/])product[\\/]d[\\/]node_modules(?:[\\/]|$)/u

/** Map an archive-internal path under `app.asar` to its sibling `app.asar.unpacked` file. */
export function asarUnpackedPath(filePath: string): string {
  return filePath.replace(INNERMOST_ASAR_ROOT, (match, sep, unpacked, offset) => {
    if (unpacked || LOOSE_PRODUCT_AFTER.test(filePath.slice(offset + match.length))) return match
    return `${sep}app.asar.unpacked`
  })
}

/** Resolve the bundled skills directory shipped inside the plugin package. */
export function bundledSkillsDir(): string {
  return normalize(join(moduleDir, '..', '..', 'skills'))
}

/** Trusted package resources with upstream relative paths (logical path; readable inside ASAR by Host JS). */
export function officialResource(repository: string, ...parts: string[]): string {
  return join(bundledSkillsDir(), repository, ...parts)
}

/** Trusted package resources guaranteed to live on disk (mapped to `app.asar.unpacked` when archived). */
export function unpackedOfficialResource(repository: string, ...parts: string[]): string {
  return asarUnpackedPath(officialResource(repository, ...parts))
}
