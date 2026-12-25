import assert from 'node:assert/strict'
import { join } from 'node:path'
import { isDsh030NpmDesktop, isDsh030Runtime } from '../../dsh-host/dsh-compatibility.mjs'
import { verifyPublishedPackageFiles } from '../published-package-inputs.mjs'
import { chatUserContentPatch } from '../patch-chat-user-content-runtime.mjs'
import { permissionIconsPatch } from '../patch-permission-icons-runtime.mjs'
import { remotionBundlerPatch } from '../patch-remotion-bundler-runtime.mjs'
import { remotionRendererPatch } from '../patch-remotion-renderer-runtime.mjs'
import { writeJSON } from '../lib/build-util.mjs'
import { candidate, verifyRuntime } from './check.mjs'
import { digest, expectedWindowsPlugins, verifyDevelopmentRenderer } from './product-inputs.mjs'

export async function verifyPublicShell(identity, receipt) {
  assert(isDsh030NpmDesktop(identity), 'Expected a prepared desktop with locked npm plugins')
  assert(isDsh030Runtime(receipt) && receipt.developmentOnly === undefined, 'Expected a public desktop shell')
  assert.equal(receipt.host.upstreamCommit, identity.dshCommit, 'Unexpected Host revision')
  assert.equal(receipt.host.upstreamVersion, identity.dshVersion, 'Unexpected Host version')
  assert.equal(receipt.desktopToolsLockSHA256, await digest(join(candidate, 'desktop-probe/package-lock.json')),
    'Unexpected desktop tools')
}

// Verify each copied file using the reviewed patch list, never paths from the receipt.
export async function verifyDesktopPatches(modules, identity) {
  const receipts = identity.runtimePatches
  if (!isDsh030NpmDesktop(identity)) return verifyDevelopmentRenderer(modules, receipts)
  const split = Object.keys(remotionRendererPatch.files).length
  await verifyDevelopmentRenderer(modules, receipts.slice(0, split))
  const { id, package: name, version, files } = remotionBundlerPatch
  const outputs = {
    'dist/index.js': '9b74c04fc5b0fc79f3ca8108448893a7f365f5431fbb38a94ede54475a3fd0d8',
    'dist/bundle.js': '6f21cb0ee4da5a1684ec1ba97da7e8217b6c86014ec7438d7f31c8062d98d0ff',
  }
  const expected = [
    ...Object.entries(files).map(([file, beforeSHA256]) =>
      ({ id, package: name, version, file, beforeSHA256, afterSHA256: outputs[file] })),
    { ...chatUserContentPatch, afterSHA256: '2d932a046cdffa9294c1f74a17d3ecd2a5469ee35c940bb69ab612513706ce52' },
    { ...permissionIconsPatch, afterSHA256: '0da496fc4418e753ea80ec727804c334f26ab638be2a6cbc5f61d7c5a6c14129' },
  ]
  assert.deepEqual(receipts.slice(split), expected, 'Unexpected desktop patch receipt')
  for (const patch of expected) {
    const root = patch.package === name ? join(modules, '@eduwork/node_modules') : modules
    assert.equal(await digest(join(root, patch.package, patch.file)), patch.afterSHA256,
      'Unexpected desktop patch output for ' + patch.package)
  }
}

export async function verifyDesktopPlugins(product, identity, platform) {
  await verifyRuntime(join(product, 'd'), { desktop: true })
  await verifyDesktopPatches(join(product, 'd/node_modules'), identity)
  return expectedWindowsPlugins(product, identity, platform)
}

// The input inventory describes the unpruned product. Retain it for build
// evidence, but omit that stale, multi-MiB list from the desktop summary.
export async function finalizeDesktopPlugins(product, identity, expectedPlugins) {
  await verifyPublishedPackageFiles(expectedPlugins, join(product, 'd/node_modules'))
  const { publishedPackageFiles, ...summary } = identity
  await writeJSON(join(product, 'assembly.json'), summary)
}
