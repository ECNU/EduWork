import { readFileSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

// One security pin for the build toolchain, packaged Host and media runtime.
// A matching old Host receipt is not sufficient to admit an old executable.
const manifest = JSON.parse(readFileSync(new URL('../../dsh-desktop/internal/productruntime/builtin/node-runtime-manifest.json', import.meta.url), 'utf8'))
export const pinnedNodeVersion = `v${manifest.nodeVersion}`

export function assertPinnedNodeVersion(actual = process.version, label = 'Node.js build toolchain') {
  if (actual !== pinnedNodeVersion) throw new Error(`${label} must use pinned ${pinnedNodeVersion}; found ${actual}`)
}

export function assertPreparedNode(actual, prepared) {
  assertPinnedNodeVersion(actual, 'Packaged Node.js')
  if (prepared !== actual) throw new Error('Node and qualified Host runtime versions differ; rebuild the Host with the pinned Node.js')
}

const samePath = (left, right) => resolve(left).toLowerCase() === resolve(right).toLowerCase()

async function assertFile(path, message) {
  let info
  try { info = await stat(path) }
  catch { throw new Error(message) }
  if (!info.isFile()) throw new Error(message)
}

async function assertAbsent(path, message) {
  try { await stat(path) }
  catch (error) {
    if (error?.code === 'ENOENT') return
    throw error
  }
  throw new Error(message)
}

export async function assertWindowsRuntimeLayout({ desktop, resources, appRoot, desktopConfig, mode = 'electron' }) {
  if (mode !== 'electron' && mode !== 'standalone') {
    throw new Error(`Unsupported Windows --node-runtime mode: ${mode} (expected electron or standalone)`)
  }
  const electronExecutable = join(desktop, 'EduWork-Electron.exe')
  const standaloneNode = join(resources, 'runtime/node.exe')
  const standaloneLicense = join(resources, 'runtime/LICENSE-Node')
  const expectedNodeBin = join(resources, 'runtime/bin')
  const expectedBrowser = join(resources, 'runtime/EduWork-Browser.exe')
  const node = resolve(appRoot, desktopConfig.node ?? '../runtime/node.exe')
  const nodeBin = desktopConfig.nodeBin ? resolve(appRoot, desktopConfig.nodeBin) : dirname(node)
  const browserPath = desktopConfig.browser ? resolve(appRoot, desktopConfig.browser) : electronExecutable

  if (mode === 'electron') {
    if (!samePath(node, electronExecutable)) {
      throw new Error(`Windows Electron built-in Node build must point eduwork.desktop.json node to EduWork-Electron.exe; found ${desktopConfig.node ?? '(unset)'}`)
    }
    if (!desktopConfig.nodeBin || !samePath(nodeBin, expectedNodeBin)) {
      throw new Error(`Windows Electron built-in Node build must point eduwork.desktop.json nodeBin to ../runtime/bin; found ${desktopConfig.nodeBin ?? '(unset)'}`)
    }
    if (!desktopConfig.browser || !samePath(browserPath, expectedBrowser)) {
      throw new Error(`Windows Electron built-in Node build must point eduwork.desktop.json browser to ../runtime/EduWork-Browser.exe; found ${desktopConfig.browser ?? '(unset)'}`)
    }
    await assertAbsent(standaloneNode, 'Windows Electron built-in Node build must not ship standalone runtime/node.exe')
    await assertAbsent(standaloneLicense, 'Windows Electron built-in Node build must not ship standalone runtime/LICENSE-Node')
    await assertFile(join(nodeBin, 'node.cmd'), 'Windows Electron built-in Node build must ship runtime/bin/node.cmd')
    await assertFile(browserPath, 'Windows Electron built-in Node build must ship runtime/EduWork-Browser.exe')
    return { electronNode: true, node, nodeBin, browserPath }
  }

  if (!samePath(node, standaloneNode)) {
    throw new Error(`Windows standalone Node build must point eduwork.desktop.json node to ../runtime/node.exe; found ${desktopConfig.node ?? '(unset)'}`)
  }
  await assertFile(standaloneNode, 'Windows standalone Node build must ship runtime/node.exe')
  await assertFile(standaloneLicense, 'Windows standalone Node build must ship runtime/LICENSE-Node')
  return { electronNode: false, node, nodeBin, browserPath }
}
