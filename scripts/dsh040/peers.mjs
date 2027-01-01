import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'

const renderer = '@deepseek-ai/dsh-client-ui-renderer'

async function installed(modules, name) {
  if (!/^(?:@[a-z0-9_~-][a-z0-9._~-]*\/)?[a-z0-9_~-][a-z0-9._~-]*$/i.test(name)) {
    throw new Error('Invalid peer package name: ' + name)
  }
  try {
    const pkg = JSON.parse(await readFile(join(modules, name, 'package.json'), 'utf8'))
    if (pkg.name !== name || typeof pkg.version !== 'string') throw new Error('Unexpected Runtime package: ' + name)
    return pkg
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return null
  }
}

// DSH admission gives engines.dsh precedence. Audit all peers independently,
// including optional peers when present, without searching parent installations.
export async function inspectPeers(runtime, manifest) {
  const peers = Object.entries(manifest.peerDependencies ?? {})
  if (!peers.length) return []
  const modules = resolve(runtime, 'node_modules')
  const { minVersion, satisfies } = createRequire(import.meta.url)(join(modules, 'semver'))
  let client
  return Promise.all(peers.map(async ([name, range]) => {
    const react = name === 'react' || name === 'react-dom'
    let version
    if (react) {
      // React is bundled in the browser. This is a declared lower bound only.
      client ??= installed(modules, renderer)
      const declared = (await client)?.devDependencies?.[name]
      version = declared ? minVersion(declared)?.version ?? null : null
    } else {
      version = (await installed(modules, name))?.version ?? null
    }
    const source = react ? 'renderer-devDependency-minimum' : 'runtime'
    const optional = manifest.peerDependenciesMeta?.[name]?.optional === true
    if (version === null) return { name, range, version, status: optional ? 'optional-missing' : 'missing', source }
    const dsh = /^@deepseek-ai\/dsh(?:-|$)/.test(name)
    const requirement = dsh && ['workspace:^', 'workspace:~', 'workspace:*'].includes(range) ? version : range
    const ok = typeof requirement === 'string' && requirement.trim() &&
      satisfies(version, requirement, { includePrerelease: dsh })
    return { name, range, version, status: ok ? 'satisfied' : 'mismatch', source }
  }))
}
