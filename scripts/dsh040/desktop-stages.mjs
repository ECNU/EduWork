// Exercise the pinned desktop inputs in a fresh workspace. This pipeline ends
// before product assembly: it cannot package, install or enable an update feed.
import assert from 'node:assert/strict'
import { copyFile, lstat, mkdir, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { desktopVersion } from '../desktop-build-plan.mjs'
import { nodeBundledCli, runBundledCli, runNode, sha256File, writeJSON } from '../lib/build-util.mjs'
import { assertPinnedNodeVersion } from '../lib/node-runtime-contract.mjs'
import { runPipeline, stage, Workspace } from '../lib/stage-runner.mjs'
import { candidate, json, readInputs, verifyRuntime } from './check.mjs'
import { privateSources040 } from './private-inputs.mjs'

const core = resolve(import.meta.dirname, '../..')
const version040 = '0.4.0-rc.2'
const receiptFile = '.chatecnu-dsh-runtime.json'

export async function desktopPaths040({ workspace, dependencies, upstream }) {
  assert(workspace?.trim() && dependencies?.trim() && (upstream === undefined || upstream.trim()),
    'Use --workspace <new directory> --dependencies <installed development dependencies> [--upstream <pinned source>]')
  const path = resolve(workspace)
  const root = join(await realpath(dirname(path)), basename(path))
  const inputs = await Promise.all([core, dependencies, ...(upstream ? [upstream] : [])].map(p => realpath(p)))
  for (const input of inputs) {
    const suffix = relative(input, root)
    assert(isAbsolute(suffix) || suffix === '..' || suffix.startsWith('..' + sep), 'Workspace must be outside all inputs')
  }
  await assert.rejects(lstat(root), { code: 'ENOENT' }, 'Use a new desktop workspace')
  return { root, dependencies: inputs[1], upstream: inputs[2] }
}

function lockedTools(name, folder) {
  return stage({
    name, outputs: [name],
    inputs: () => sha256File(join(candidate, folder, 'package-lock.json')),
    async run(ws) {
      const cwd = ws.resolvePath(name)
      await mkdir(cwd)
      for (const file of ['package.json', 'package-lock.json']) {
        await copyFile(join(candidate, folder, file), join(cwd, file))
      }
      await runBundledCli('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd })
    },
  })
}

export function checkClients040(report, version) {
  assert.equal(report.dshVersion, version040)
  assert.equal(report.productRelease.dshVersion, version040)
  assert.equal(report.productRelease.version, version)
  assert.equal(report.productRelease.stage, 'development')
  assert.equal(report.productRelease.publishable, false)
  assert.deepEqual(report.manifests.map(m => m.name).sort(), Object.values(privateSources040).sort())
  const clients = new Set(report.packages.map(p => p.name))
  assert.equal(clients.size, 12)
  assert.equal(report.packages.length, clients.size)
  for (const name of clients) assert(Object.values(privateSources040).includes(name), 'Unexpected desktop client ' + name)
}

export function desktopStages040({ version, dependencies, workspaceBrowser = false, upstream }) {
  assert.match(version ?? '', /^\d+\.\d+\.\d+-dev\.\d{8}\.[1-9]\d*$/, 'Expected a desktop development version')
  desktopVersion(version)
  // The npm installer verifies every integrity. Checkpoint only the two
  // Runtime receipts; this one-shot pipeline never reuses a previous tree.
  const stages = [
    stage({
      name: 'web-runtime', outputs: ['web-runtime/' + receiptFile],
      inputs: () => sha256File(join(candidate, 'LOCK.json')),
      async run(ws) {
        const output = ws.resolvePath('web-runtime')
        await runNode(join(core, 'dsh-desktop/scripts/prepare-dsh-runtime.mjs'),
          ['--source', 'npm', '--lock', join(candidate, 'LOCK.json'), '--output', output])
        await verifyRuntime(output)
      },
    }),
    stage({
      name: 'runtime', requires: ['web-runtime'], outputs: ['runtime/' + receiptFile],
      async run(ws) {
        await runNode(join(import.meta.dirname, 'prepare-desktop-runtime.mjs'), [
          '--runtime', ws.resolvePath('web-runtime'), '--output', ws.resolvePath('runtime'),
          ...(workspaceBrowser ? ['--workspace-browser'] : []),
        ])
      },
    }),
    lockedTools('compiler', 'desktop-compiler'),
    stage({
      name: 'source-clients', requires: ['runtime', 'compiler'], outputs: ['source', 'client-build.json'],
      async run(ws) {
        await runNode(join(core, 'scripts/build-pinned-dsh-plugin-clients.mjs'), [
          '--runtime', ws.resolvePath('runtime'), '--dependencies', dependencies,
          '--dsh040-compiler', ws.resolvePath('compiler'), '--version', version,
          '--output', ws.resolvePath('source'), '--report', ws.resolvePath('client-build.json'),
        ])
        checkClients040(await json(ws.resolvePath('client-build.json')), version)
      },
    }),
  ]
  if (upstream) stages.push(
    lockedTools('desktop-tools', 'desktop-probe'),
    stage({
      name: 'host-adapter', outputs: ['host'],
      run: ws => runNode(join(core, 'dsh-host/prepare-native.mjs'),
        ['--dsh040', '--upstream', upstream, '--output', ws.resolvePath('host')]),
    }),
    stage({
      name: 'shell', requires: ['host-adapter', 'runtime', 'desktop-tools'], outputs: ['shell'],
      run: ws => runNode(join(core, 'dsh-electron/scripts/build-shell.mjs'), [
        '--pinned-dsh-source', '--dsh040', '--upstream', upstream, '--host', ws.resolvePath('host'),
        '--runtime', ws.resolvePath('runtime'), '--desktop-tools', ws.resolvePath('desktop-tools'),
        '--output', ws.resolvePath('shell'),
      ]),
    }),
  )
  return stages
}

export async function runDesktopStages040({ workspace, dependencies, upstream, version, workspaceBrowser = false }) {
  const paths = await desktopPaths040({ workspace, dependencies, upstream })
  const stages = desktopStages040({ ...paths, version, workspaceBrowser })
  assertPinnedNodeVersion()
  assert(await nodeBundledCli('npm'), 'Use the complete pinned Node distribution with npm')
  const { lock } = await readInputs()
  const { desktop040, verifyDesktopRuntime040 } = await import('./desktop-inputs.mjs')
  assert.equal(lock.packageVersion, version040)
  assert.equal(lock.commit, desktop040.commit)
  assert.equal(lock.runtime.npm.packageLockSHA256, desktop040.packageLockSHA256)
  assert.equal(lock.runtime.npm.appBootSHA256, desktop040.appBootSHA256)
  if (workspaceBrowser) await import('./browser-storage.mjs')
  const shared = await json(join(paths.dependencies, 'node_modules/@eduwork/dsh-artifact-services/package.json'))
  const source = await json(join(core, 'packages/dsh-knowledge-studio/packages/artifact-services/package.json'))
  assert.equal(shared.name, source.name)
  assert.equal(shared.version, source.version)
  const parameters = { kind: 'dsh040-desktop-inputs', developmentOnly: true, publishable: false,
    version, dshVersion: version040, dshCommit: lock.commit, workspaceBrowser, shell: !!upstream }
  const ws = new Workspace({ root: paths.root, parameters, stages })
  await mkdir(paths.root)
  await ws.enter()
  const { executed } = await runPipeline(ws)
  await verifyRuntime(ws.resolvePath('web-runtime'))
  const runtime = await verifyDesktopRuntime040(ws.resolvePath('runtime'))
  assert.equal(runtime.compatibilityPatches.length, workspaceBrowser ? 2 : 1)
  if (upstream) {
    const shell = await json(ws.resolvePath('shell/source-receipt.json'))
    assert.equal(shell.developmentOnly, true)
    assert.equal(shell.dshVersion, version040)
    assert.equal(shell.dshCommit, lock.commit)
    assert.equal(shell.host.upstreamCommit, lock.commit)
    assert.equal(shell.desktopToolsLockSHA256, await sha256File(join(candidate, 'desktop-probe/package-lock.json')))
  }
  const receipt = { schemaVersion: 1, ...parameters, executed, runtime,
    compilerLockSHA256: await sha256File(ws.resolvePath('compiler/package-lock.json')),
    clientBuildSHA256: await sha256File(ws.resolvePath('client-build.json')),
    ...(upstream ? { shellReceiptSHA256: await sha256File(ws.resolvePath('shell/source-receipt.json')) } : {}) }
  await writeJSON(ws.resolvePath('receipt.json'), receipt)
  return receipt
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    workspace: { type: 'string' }, dependencies: { type: 'string' }, version: { type: 'string' },
    upstream: { type: 'string' }, 'workspace-browser': { type: 'boolean' },
  } })
  const result = await runDesktopStages040({ ...values, workspaceBrowser: values['workspace-browser'] })
  console.log('Verified development inputs for ' + result.version + ': ' + result.executed.join(', '))
}
