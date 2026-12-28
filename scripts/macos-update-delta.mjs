// Sparkle delta updates for stable macOS releases. The publish stage patches
// each earlier release archive (see update-delta-bases.mjs) to the accepted
// application and proves that the patch rebuilds it.
import { macosArchitecture } from './lib/macos-architecture.mjs'
import { rm, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { desktopVersion } from './desktop-build-plan.mjs'
import { capture, ensureDir, readJSON, run, sha256File } from './lib/build-util.mjs'

export function deltaName(product, version, from, arch = 'arm64') {
  desktopVersion(from)
  return `${product}-${version}-${macosArchitecture(arch).archivePlatform}-electron-from-${from}.delta`
}

export async function createMacDeltas({ arch = process.arch, binaryDelta, app, archiveBytes, bases, product, version, output, work, timeoutMs = 0 }) {
  const deltas = []
  const target = macosArchitecture(arch)
  for (const base of bases) {
    const start = performance.now()
    const step = label => {
      const elapsed = performance.now() - start
      console.log(`Delta ${basename(base)}: ${label} (+${(elapsed / 1000).toFixed(1)}s)`)
      if (!timeoutMs) return {}
      if (elapsed >= timeoutMs) throw new Error('Patch time budget exhausted')
      return { timeout: Math.ceil(timeoutMs - elapsed) }
    }
    if (!basename(base).endsWith(`-${target.archivePlatform}-electron.zip`)) throw new Error('macOS delta base has another architecture')
    await rm(work, { recursive: true, force: true })
    await ensureDir(work)
    await run('ditto', ['-x', '-k', base, work], step('extract'))
    const before = join(work, basename(app)), rebuilt = join(work, 'rebuilt.app')
    const { version: from } = await readJSON(join(before, 'Contents/Resources/release.json'))
    const patch = join(output, deltaName(product, version, from, arch))
    await run(binaryDelta, ['create', before, app, patch], step('create'))
    const { size } = await stat(patch)
    if (size > archiveBytes / 2) {
      console.log(`Skipping the delta from ${from}: it is larger than half of the full archive`)
      await rm(patch)
      continue
    }
    // BinaryDelta checks the rebuilt tree against the hash it recorded, which
    // covers contents and permissions. diff compares the rebuilt tree with the
    // accepted application independently of the tool that wrote the patch.
    await run(binaryDelta, ['apply', before, rebuilt, patch], step('rebuild'))
    await capture('diff', ['-rq', '--no-dereference', app, rebuilt], step('compare'))
    deltas.push({ from, name: basename(patch), bytes: size, sha256: await sha256File(patch) })
    step('verified')
  }
  await rm(work, { recursive: true, force: true })
  return deltas
}
