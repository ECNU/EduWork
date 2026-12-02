import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// Presentation only. The custom auto-approval preset must NOT become the
// reserved upstream `auto` preset: their approval and sandbox semantics differ.
// Retire this adapter when upstream exposes an official preset icon extension.
export const permissionIconsPatch = Object.freeze({
  id: 'auto-approval-permission-icon-v1',
  package: '@deepseek-ai/dsh-client-ui-permission-presets',
  version: '0.2.2-rc.3', file: 'lib/client.js',
  beforeSHA256: '977cfa1952a2f270d4f408358f9abce1140cc1a69226bfdf38aa318a93979baa',
})
const sha256 = value => createHash('sha256').update(value).digest('hex')
const anchor = 'function permissionGlyph(value){return permissionGlyphs.get(value)}'
const alias = 'permissionGlyphs.set("auto-approval",permissionGlyphs.get(AUTO_REVIEW_PRESET));'

export function patchPermissionIconsSource(input) {
  if (sha256(input) !== permissionIconsPatch.beforeSHA256) {
    throw new Error('Permission icon input changed; review or retire the adapter')
  }
  const source = input.toString('utf8')
  if (source.split(anchor).length !== 2) throw new Error('Permission icon anchor changed')
  // Both the menu and the current-mode trigger already read this map. Reuse
  // the same official currentColor artwork without changing either component.
  return source.replace(anchor, alias + anchor)
}

export async function patchPermissionIconsRuntime(modules) {
  const root = join(modules, permissionIconsPatch.package)
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  if (manifest.name !== permissionIconsPatch.package || manifest.version !== permissionIconsPatch.version) {
    throw new Error('Permission icons require a newly qualified Runtime')
  }
  const path = join(root, permissionIconsPatch.file)
  const output = patchPermissionIconsSource(await readFile(path))
  await writeFile(path, output)
  return { ...permissionIconsPatch, afterSHA256: sha256(output) }
}
