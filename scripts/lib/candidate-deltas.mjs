import { mkdtemp, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'

// Keep institutional callers strict. A public patch is optional, but a partial
// patch (or its Windows checksum) must never reach the release directory.
export async function buildCandidateDeltas(create, options) {
  const { product, bases, output } = options
  if (!bases.length) return []
  if (product !== 'EduWork') return create(options)
  const temp = await mkdtemp(join(output, '.patch-'))
  try {
    let deltas
    try {
      deltas = await create({ ...options, output: temp, work: join(temp, 'delta-work') })
    } catch (error) {
      console.warn('::warning::Optional update patch failed. Keeping only the full update.')
      console.warn('Patch error:', String(error).split(/[\r\n]/)[0].slice(0, 250))
      return []
    }
    // Promote only completed, verified files. Any failure during promotion
    // remains fatal, as do all archive, DMG and release manifest checks.
    for (const { name } of deltas) {
      await rename(join(temp, name), join(output, name))
      if (name.endsWith('.zip')) await rename(join(temp, name + '.sha256'), join(output, name + '.sha256'))
    }
    return deltas
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}
