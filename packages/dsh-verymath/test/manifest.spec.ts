import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { satisfies } from 'semver'
import { describe, expect, it } from 'vitest'

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const manifest = JSON.parse(
  readFileSync(join(root, 'package.json'), 'utf8'),
) as {
  devDependencies: Record<string, string>
  peerDependencies: Record<string, string>
}

const dshPeers = [
  '@deepseek-ai/dsh-fs',
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-skill',
  '@deepseek-ai/dsh-tools',
] as const

describe('DSH peer manifest', () => {
  it('pins the current EduWork runtime and still admits older supported peers', () => {
    for (const name of dshPeers) {
      const range = manifest.peerDependencies[name]
      expect(range, name).toBeDefined()
      expect(manifest.devDependencies[name], `${name} development pin`).toBe('0.2.2-rc.3')
      expect(satisfies('0.2.2-rc.1', range!), `${name} @ 0.2.2-rc.1`).toBe(true)
      expect(satisfies('0.2.2-rc.3', range!), `${name} @ 0.2.2-rc.3`).toBe(true)
      expect(satisfies('0.2.2-rc.5', range!), `${name} @ 0.2.2-rc.5`).toBe(true)
    }
  })

  it('supports the 0.3.0 series from rc.2 while excluding adjacent versions', () => {
    for (const name of dshPeers) {
      const range = manifest.peerDependencies[name]!
      expect(satisfies('0.2.0', range), `${name} @ 0.2.0`).toBe(false)
      for (const version of ['0.3.0-rc.2', '0.3.0-rc.5', '0.3.0']) {
        expect(satisfies(version, range), name + ' @ ' + version).toBe(true)
      }
      for (const version of ['0.3.0-rc.1', '0.3.1-rc.1', '0.3.1']) {
        expect(satisfies(version, range, { includePrerelease: true }), name + ' @ ' + version).toBe(false)
      }
    }
  })
})
