import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

// Optional root lets npm-pack acceptance check the extracted published payload too.
export async function verifyUpstream(root = fileURLToPath(new URL('..', import.meta.url))) {
  const manifest = JSON.parse(await readFile(join(root, 'UPSTREAM.json'), 'utf8'))
  const overrides = new Map(manifest.patches.map(patch => [patch.path, patch.sha256]))
  let count = 0
  for (const source of manifest.sources) {
    assert.match(source.commit, /^[a-f0-9]{40}$/)
    const repo = source.repository.split('/')[1]
    for (const file of source.files) {
      const path = `${repo}/${file.path}`
      const content = await readFile(join(root, 'skills', path))
      assert.equal(createHash('sha256').update(content).digest('hex'), overrides.get(path) ?? file.sha256, path)
      if (!overrides.has(path)) assert.equal(content.length, file.size, path)
      count++
    }
  }
  return { files: count, repositories: manifest.sources.length, patches: overrides.size }
}
if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  console.log(await verifyUpstream(process.argv[2]))
}
