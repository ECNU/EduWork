import { build } from 'esbuild'
import { copyFile, mkdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
await mkdir(new URL('../lib/', import.meta.url), { recursive: true })
await build({ absWorkingDir: root, entryPoints: ['src/index.js'], outfile: 'lib/index.js',
  bundle: true, platform: 'node', format: 'esm', target: 'node24', packages: 'external' })
await build({ absWorkingDir: root, entryPoints: ['src/client.js'], outfile: 'lib/client.js',
  bundle: true, platform: 'browser', format: 'cjs', target: 'es2022', external: ['react', 'react/*'],
  banner: { js: `window.__ModuleLoader__.load({ id: ${JSON.stringify(manifest.name)}, factory: (require) => { var module = { exports: {} }; var exports = module.exports;` },
  footer: { js: 'return module.exports; } });' },
})
await copyFile(new URL('../src/scan.ps1', import.meta.url), new URL('../lib/scan.ps1', import.meta.url))
