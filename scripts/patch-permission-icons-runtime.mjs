import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// Presentation only. The custom auto-approval preset must NOT become the
// reserved upstream `auto` preset: their approval and sandbox semantics differ.
// Retire this adapter when upstream exposes an official preset icon extension.
export const permissionIconsPatch = Object.freeze({
  id: 'auto-approval-permission-icon-v1',
  package: '@deepseek-ai/dsh-client-ui-permission-presets',
  version: '0.3.0-rc.4', file: 'lib/client.js',
  beforeSHA256: '95969e6f447b45d0254f04fc30204bee85a79dee15a258ef48783c3a0a7b998a',
})
const sha256 = value => createHash('sha256').update(value).digest('hex')
const anchor = 'function permissionGlyph(value,surface){return permissionGlyphs.get(value)?.[surface]}'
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
