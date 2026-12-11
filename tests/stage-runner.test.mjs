import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  Workspace, digestPath, maxParallelism, parallelSets, runPipeline, runStages, stage,
} from '../scripts/lib/stage-runner.mjs'
import { pathExists } from '../scripts/lib/build-util.mjs'
import { writeStageTimingsEvidence } from '../scripts/lib/desktop-build-evidence.mjs'

async function sandbox(prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix))
  return {
    root,
    workspace: join(root, 'build'),
    cleanup: () => rm(root, { recursive: true, force: true }),
  }
}

const quiet = () => {}

test('stages run in dependency order and independent stages overlap', async () => {
  const { workspace, cleanup } = await sandbox('eduwork-stages-order-')
  try {
    const events = []
    const work = (name, delay) => async () => {
      events.push(`start:${name}`)
      await new Promise(resolve => setTimeout(resolve, delay))
      events.push(`end:${name}`)
    }
    const stages = [
      stage({ name: 'a', outputs: ['a.txt'], run: async (ws) => { await work('a', 30)(); await writeFile(join(ws.root, 'a.txt'), 'a') } }),
      stage({ name: 'b', outputs: ['b.txt'], run: async (ws) => { await work('b', 30)(); await writeFile(join(ws.root, 'b.txt'), 'b') } }),
      stage({ name: 'c', requires: ['a', 'b'], outputs: ['c.txt'], run: async (ws) => { await work('c', 0)(); await writeFile(join(ws.root, 'c.txt'), `${await readFile(join(ws.root, 'a.txt'), 'utf8')}${await readFile(join(ws.root, 'b.txt'), 'utf8')}`) } }),
    ]
    const ws = new Workspace({ root: workspace, parameters: {}, stages })
    await ws.enter()
    await runStages(ws, { jobs: 2, log: quiet })

    for (const name of ['a', 'b', 'c']) assert.ok(events.includes(`start:${name}`), `${name} never ran`)
    // Two slots: the independent stages must be in flight together, and the
    // dependent one must not start until both of them finished.
    assert.ok(events.indexOf('start:b') < events.indexOf('end:a'), 'a and b did not overlap')
    assert.ok(events.indexOf('end:a') < events.indexOf('start:c'), 'c started before a finished')
    assert.ok(events.indexOf('end:b') < events.indexOf('start:c'), 'c started before b finished')
    assert.equal(await readFile(join(ws.root, 'c.txt'), 'utf8'), 'ab')
    assert.deepEqual(new Set(ws.executed), new Set(['a', 'b', 'c']))
  } finally { await cleanup() }
})

test('a rerun skips satisfied stages and reruns changed ones downstream', async () => {
  const { workspace, cleanup } = await sandbox('eduwork-stages-skip-')
  try {
    let version = 'one'
    const runs = []
    const stages = [
      stage({ name: 'source', outputs: ['source.txt'], inputs: () => ({ version }), run: async (ws) => { runs.push('source'); await writeFile(join(ws.root, 'source.txt'), version) } }),
      stage({ name: 'derived', requires: ['source'], outputs: ['derived.txt'], run: async (ws) => { runs.push('derived'); await writeFile(join(ws.root, 'derived.txt'), `${await readFile(join(ws.root, 'source.txt'), 'utf8')}!`) } }),
    ]
    const first = new Workspace({ root: workspace, parameters: {}, stages })
    await first.enter()
    await runStages(first, { log: quiet })
    assert.deepEqual(runs, ['source', 'derived'])

    const second = new Workspace({ root: workspace, parameters: {}, stages })
    const entry = await second.enter()
    assert.equal(entry.reused, true)
    await runStages(second, { log: quiet })
    assert.deepEqual(runs, ['source', 'derived'], 'nothing reran')
    assert.deepEqual(second.skipped.sort(), ['derived', 'source'])

    version = 'two'
    const third = new Workspace({ root: workspace, parameters: {}, stages })
    await third.enter()
    await runStages(third, { log: quiet })
    assert.deepEqual(runs, ['source', 'derived', 'source', 'derived'], 'the change propagated')
    assert.equal(await readFile(join(workspace, 'derived.txt'), 'utf8'), 'two!')
  } finally { await cleanup() }
})

test('a recorded artifact that vanished stops the run instead of being trusted', async () => {
  const { workspace, cleanup } = await sandbox('eduwork-stages-vanish-')
  try {
    const stages = [
      stage({ name: 'produce', outputs: ['artifact.bin'], run: async (ws) => { await writeFile(join(ws.root, 'artifact.bin'), 'payload') } }),
    ]
    const first = new Workspace({ root: workspace, parameters: {}, stages })
    await first.enter()
    await runStages(first, { log: quiet })

    await rm(join(workspace, 'artifact.bin'))
    const second = new Workspace({ root: workspace, parameters: {}, stages })
    await second.enter()
    await assert.rejects(() => runStages(second, { log: quiet }), (error) => {
      assert.equal(error.code, 'EDUWORK_VANISHED_ARTIFACT')
      return true
    })
  } finally { await cleanup() }
})

test('a recorded artifact modified underneath the checkpoint stops the run', async () => {
  const { workspace, cleanup } = await sandbox('eduwork-stages-modified-')
  try {
    const stages = [
      stage({ name: 'produce', outputs: ['artifact.bin'], run: async (ws) => { await writeFile(join(ws.root, 'artifact.bin'), 'payload') } }),
    ]
    const first = new Workspace({ root: workspace, parameters: {}, stages })
    await first.enter()
    await runStages(first, { log: quiet })

    await writeFile(join(workspace, 'artifact.bin'), 'tampered')
    const second = new Workspace({ root: workspace, parameters: {}, stages })
    await second.enter()
    await assert.rejects(() => runStages(second, { log: quiet }), (error) => {
      assert.equal(error.code, 'EDUWORK_MODIFIED_ARTIFACT')
      return true
    })
  } finally { await cleanup() }
})

test('a workspace without a checkpoint is not silently adopted', async () => {
  const { root, workspace, cleanup } = await sandbox('eduwork-stages-conflict-')
  try {
    await mkdir(workspace, { recursive: true })
    await writeFile(join(workspace, 'someone-elses-file.txt'), 'do not overwrite\n')
    const stages = [stage({ name: 'noop', run: async () => {} })]
    const guarded = new Workspace({ root: workspace, parameters: {}, stages })
    await assert.rejects(() => guarded.enter(), (error) => {
      assert.equal(error.code, 'EDUWORK_WORKSPACE_CONFLICT')
      return true
    })
    const adopted = new Workspace({ root: workspace, parameters: {}, stages })
    assert.equal((await adopted.enter({ force: true })).reused, false)
    assert.equal(await readFile(join(workspace, 'someone-elses-file.txt'), 'utf8'), 'do not overwrite\n')
    assert.ok(root)
  } finally { await cleanup() }
})

test('a checkpoint from different arguments is refused', async () => {
  const { workspace, cleanup } = await sandbox('eduwork-stages-arguments-')
  try {
    const stages = [stage({ name: 'noop', outputs: ['noop.txt'], run: async (ws) => { await writeFile(join(ws.root, 'noop.txt'), 'x') } })]
    const first = new Workspace({ root: workspace, parameters: { version: '1.0.0-dev.20260101.1' }, stages })
    await first.enter()
    await runStages(first, { log: quiet })

    const other = new Workspace({ root: workspace, parameters: { version: '1.0.0-dev.20260102.1' }, stages })
    await assert.rejects(() => other.enter(), /different pipeline arguments/)
  } finally { await cleanup() }
})

test('a mutable output may be appended to by a later stage without failing verification', async () => {
  const { workspace, cleanup } = await sandbox('eduwork-stages-mutable-')
  try {
    // The desktop product is created once and later stages add native resources
    // and Host modules into it. Its own digest would change, so it is declared
    // mutable; the appended paths are declared strictly by their own stage.
    const stages = [
      stage({
        name: 'product',
        outputs: ['product/assembly.json'],
        mutableOutputs: ['product'],
        run: async (ws) => {
          await mkdir(join(ws.root, 'product'), { recursive: true })
          await writeFile(join(ws.root, 'product/assembly.json'), '{}')
        },
      }),
      stage({
        name: 'runtime-resources',
        dependsOn: ['product'],
        outputs: ['product/resources.json'],
        run: async (ws) => {
          await writeFile(join(ws.root, 'product/resources.json'), '{"node":"..."}')
        },
      }),
    ]
    const first = new Workspace({ root: workspace, parameters: {}, stages })
    await first.enter()
    await runStages(first, { log: quiet })

    const second = new Workspace({ root: workspace, parameters: {}, stages })
    await second.enter()
    await runStages(second, { log: quiet })
    assert.deepEqual(second.executed, [], 'a satisfied run redoes nothing')
    assert.deepEqual(second.skipped.sort(), ['product', 'runtime-resources'])
  } finally { await cleanup() }
})

test('a mutable output that vanished is still a hard failure', async () => {
  const { workspace, cleanup } = await sandbox('eduwork-stages-mutable-vanish-')
  try {
    const stages = [
      stage({
        name: 'product',
        mutableOutputs: ['product'],
        run: async (ws) => { await mkdir(join(ws.root, 'product'), { recursive: true }) },
      }),
    ]
    const first = new Workspace({ root: workspace, parameters: {}, stages })
    await first.enter()
    await runStages(first, { log: quiet })

    await rm(join(workspace, 'product'), { recursive: true, force: true })
    const second = new Workspace({ root: workspace, parameters: {}, stages })
    await second.enter()
    await assert.rejects(() => runStages(second, { log: quiet }), (error) => {
      assert.equal(error.code, 'EDUWORK_VANISHED_ARTIFACT')
      return true
    })
  } finally { await cleanup() }
})

test('a rerun clears what the stage owned, so its new-directory guard never trips', async () => {
  const { workspace, cleanup } = await sandbox('eduwork-stages-clean-')
  try {
    // Every stage entry point refuses to write into an existing directory. The
    // runner owns these paths, so it removes them first and the guard only ever
    // protects a direct CLI invocation.
    let runs = 0
    const stages = [
      stage({
        name: 'inputs',
        outputs: ['inputs'],
        inputs: () => ({ token: runs }),
        run: async (ws) => {
          runs += 1
          const output = join(ws.root, 'inputs')
          if (await pathExists(output)) throw new Error('Use a new input directory')
          await mkdir(output, { recursive: true })
          await writeFile(join(output, 'inputs.json'), `{"run":${runs}}`)
        },
      }),
    ]
    const first = new Workspace({ root: workspace, parameters: {}, stages })
    await first.enter()
    await runStages(first, { log: quiet })

    // A changed input invalidates the stage; the directory it left behind must
    // not make the rerun fail.
    const second = new Workspace({ root: workspace, parameters: {}, stages })
    await second.enter()
    await runStages(second, { log: quiet })
    assert.deepEqual(second.executed, ['inputs'])
    assert.equal(JSON.parse(await readFile(join(workspace, 'inputs/inputs.json'), 'utf8')).run, 2)
  } finally { await cleanup() }
})

test('a rerun clears declared scratch paths that are not artifacts', async () => {
  const { workspace, cleanup } = await sandbox('eduwork-stages-clean-scratch-')
  try {
    // The scratch tree is not an artifact, so nothing would otherwise remove it;
    // it is declared only so a rerun starts clean.
    let generation = 0
    const stages = [
      stage({
        name: 'assemble',
        outputs: ['desktop'],
        clean: ['scratch'],
        inputs: () => ({ generation }),
        run: async (ws) => {
          generation += 1
          await mkdir(join(ws.root, 'scratch'), { recursive: true })
          await writeFile(join(ws.root, 'scratch/leftover'), 'previous run')
          if (await pathExists(join(ws.root, 'desktop'))) throw new Error('Desktop output must be a new directory')
          await mkdir(join(ws.root, 'desktop'), { recursive: true })
          await writeFile(join(ws.root, 'desktop/app'), 'binary')
        },
      }),
    ]
    const first = new Workspace({ root: workspace, parameters: {}, stages })
    await first.enter()
    await runStages(first, { log: quiet })
    await writeFile(join(workspace, 'scratch/leftover'), 'stale')

    const second = new Workspace({ root: workspace, parameters: {}, stages })
    await second.enter()
    await runStages(second, { log: quiet })
    assert.deepEqual(second.executed, ['assemble'])
  } finally { await cleanup() }
})

test('two stages may not create the same output', async () => {
  const stages = [
    stage({ name: 'a', outputs: ['shared'], run: async () => {} }),
    stage({ name: 'b', mutableOutputs: ['shared'], run: async () => {} }),
  ]
  assert.throws(() => new Workspace({ root: '/nonexistent', parameters: {}, stages }), /both create shared/)
})

test('a dependency cycle is rejected before anything runs', async () => {
  const stages = [
    stage({ name: 'a', requires: ['b'], run: async () => {} }),
    stage({ name: 'b', requires: ['a'], run: async () => {} }),
  ]
  assert.throws(() => new Workspace({ root: '/nonexistent', parameters: {}, stages }), /dependency cycle/)
})

test('a failing stage does not leave its dependents reported as executed', async () => {
  const { workspace, cleanup } = await sandbox('eduwork-stages-failure-')
  try {
    const stages = [
      stage({ name: 'breaks', outputs: ['x'], run: async () => { throw new Error('synthetic failure') } }),
      stage({ name: 'after', requires: ['breaks'], outputs: ['y'], run: async (ws) => { await writeFile(join(ws.root, 'y'), 'y') } }),
    ]
    const ws = new Workspace({ root: workspace, parameters: {}, stages })
    await ws.enter()
    await assert.rejects(() => runStages(ws, { log: quiet }), /Stage breaks failed: synthetic failure/)
    assert.deepEqual(ws.executed, [])
  } finally { await cleanup() }
})

test('artifact digests are stable across repeated reads of a tree', async () => {
  const { root, cleanup } = await sandbox('eduwork-stages-digest-')
  try {
    const tree = join(root, 'tree')
    await mkdir(join(tree, 'nested'), { recursive: true })
    await writeFile(join(tree, 'b.txt'), 'b')
    await writeFile(join(tree, 'nested', 'a.txt'), 'a')
    const one = await digestPath(tree)
    const two = await digestPath(tree)
    assert.equal(one.sha256, two.sha256)
    assert.deepEqual(one.files.map(file => file.path), ['b.txt', 'nested/a.txt'])
    await writeFile(join(tree, 'nested', 'a.txt'), 'changed')
    assert.notEqual((await digestPath(tree)).sha256, one.sha256)
  } finally { await cleanup() }
})

test('a workspace locked by a live process refuses a second entry', async () => {
  const { workspace, cleanup } = await sandbox('eduwork-stages-lock-')
  try {
    const stages = [stage({ name: 'noop', outputs: ['out.txt'], run: async (ws) => { await writeFile(join(ws.root, 'out.txt'), 'x') } })]
    const lockDir = join(workspace, 'pipeline-checkpoint.json.lock')
    await mkdir(lockDir, { recursive: true })
    // The parent process is certainly alive, so this stands in for a concurrent
    // build holding the workspace.
    await writeFile(join(lockDir, 'owner.json'), JSON.stringify({ pid: process.ppid, startedAt: new Date().toISOString() }))
    const blocked = new Workspace({ root: workspace, parameters: {}, stages, lockWaitMs: 1500 })
    await assert.rejects(() => blocked.enter({ log: quiet }), (error) => {
      assert.equal(error.code, 'EDUWORK_WORKSPACE_LOCKED')
      return true
    })
    // The refused entry must not have removed the live holder's lock.
    assert.equal(await pathExists(join(lockDir, 'owner.json')), true)
    const owner = JSON.parse(await readFile(join(lockDir, 'owner.json'), 'utf8'))
    assert.equal(owner.pid, process.ppid)

    // The same process that holds it may re-enter: the lock keeps a second
    // process out, it does not serialize a process against itself.
    await writeFile(join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }))
    const mine = new Workspace({ root: workspace, parameters: {}, stages })
    await mine.enter({ force: true, log: quiet })
    await mine.release()
    assert.equal(await pathExists(lockDir), false)
  } finally { await cleanup() }
})

test('a lock left by a stopped process is recovered instead of blocking', async () => {
  const { workspace, cleanup } = await sandbox('eduwork-stages-lock-stale-')
  try {
    const stages = [stage({ name: 'noop', outputs: ['out.txt'], run: async (ws) => { await writeFile(join(ws.root, 'out.txt'), 'x') } })]
    const lockDir = join(workspace, 'pipeline-checkpoint.json.lock')
    await mkdir(lockDir, { recursive: true })
    // A pid that cannot be alive: the runner must clear the lock and continue.
    await writeFile(join(lockDir, 'owner.json'), JSON.stringify({ pid: 0x7ffffffe, startedAt: new Date().toISOString() }))
    const ws = new Workspace({ root: workspace, parameters: {}, stages })
    const entered = await ws.enter()
    assert.equal(entered.reused, false)
    assert.equal(await pathExists(join(lockDir, 'owner.json')), true, 'the recovered lock should be ours, not gone')
    const owner = JSON.parse(await readFile(join(lockDir, 'owner.json'), 'utf8'))
    assert.equal(owner.pid, process.pid)
    await ws.release()
    assert.equal(await pathExists(lockDir), false, 'release must remove the lock')
  } finally { await cleanup() }
})

test('a changed stage catalog stops the run instead of silently reusing records', async () => {
  const { workspace, cleanup } = await sandbox('eduwork-stages-catalog-')
  try {
    const one = stage({ name: 'one', outputs: ['one.txt'], run: async (ws) => { await writeFile(join(ws.root, 'one.txt'), '1') } })
    const two = stage({ name: 'two', outputs: ['two.txt'], run: async (ws) => { await writeFile(join(ws.root, 'two.txt'), '2') } })
    const first = new Workspace({ root: workspace, parameters: {}, stages: [one, two] })
    await first.enter()
    await runStages(first, { log: quiet })

    // `two` is gone from the catalog. Its record is still in the checkpoint, and
    // nothing else would notice: the artifacts are on disk and the parameters
    // are unchanged.
    const second = new Workspace({ root: workspace, parameters: {}, stages: [one] })
    await assert.rejects(() => second.enter(), (error) => {
      assert.equal(error.code, 'EDUWORK_CATALOG_CHANGED')
      assert.deepEqual(error.removedStages, ['two'])
      return true
    })

    // An added stage is the same class of mismatch, in the other direction.
    const three = stage({ name: 'three', outputs: ['three.txt'], run: async (ws) => { await writeFile(join(ws.root, 'three.txt'), '3') } })
    const third = new Workspace({ root: workspace, parameters: {}, stages: [one, two, three] })
    await assert.rejects(() => third.enter(), (error) => {
      assert.equal(error.code, 'EDUWORK_CATALOG_CHANGED')
      assert.deepEqual(error.addedStages, ['three'])
      return true
    })

    // A narrowed dependency edge is the case a name-only comparison would miss.
    const four = stage({
      name: 'two',
      requires: ['one'],
      outputs: ['two.txt'],
      run: async (ws) => { await writeFile(join(ws.root, 'two.txt'), '2') },
    })
    const fourth = new Workspace({ root: workspace, parameters: {}, stages: [one, four] })
    await assert.rejects(() => fourth.enter(), (error) => {
      assert.equal(error.code, 'EDUWORK_CATALOG_CHANGED')
      return true
    })
  } finally { await cleanup() }
})

test('a digest budget makes large trees cheaper without weakening small ones', async () => {
  const { root, cleanup } = await sandbox('eduwork-stages-budget-')
  try {
    const tree = join(root, 'tree')
    await mkdir(join(tree, 'nested'), { recursive: true })
    await writeFile(join(tree, 'a.txt'), 'aaaa')
    await writeFile(join(tree, 'nested', 'b.txt'), 'bb')

    // Under the budget: contents are hashed.
    const hashed = await digestPath(tree, { budget: 1024 * 1024 })
    assert.equal(hashed.verify, 'bytes')
    assert.ok(hashed.files.every(file => file.sha256 !== undefined))

    // Over the budget: file list and sizes only, and the fallback is recorded so
    // a reader can tell which check ran.
    const sized = await digestPath(tree, { budget: 1 })
    assert.equal(sized.verify, 'size')
    assert.ok(sized.files.every(file => file.sha256 === undefined))
    assert.equal(sized.bytes, 6)

    // A same-size rewrite is the known blind spot of a size digest; it is the
    // documented cost of not hashing, not a surprise.
    await writeFile(join(tree, 'a.txt'), 'bbbb')
    assert.equal((await digestPath(tree, { budget: 1 })).sha256, sized.sha256)
    // The hashed digest still catches it.
    assert.notEqual((await digestPath(tree, { budget: 1024 * 1024 })).sha256, hashed.sha256)
  } finally { await cleanup() }
})

test('verify: trust records an output without checking it, and says so', async () => {
  const { workspace, cleanup } = await sandbox('eduwork-stages-trust-')
  try {
    const stages = [stage({
      name: 'generated',
      outputs: ['gen'],
      verify: 'trust',
      run: async (ws) => { await mkdir(join(ws.root, 'gen'), { recursive: true }); await writeFile(join(ws.root, 'gen', 'x'), 'x') },
    })]
    const first = new Workspace({ root: workspace, parameters: {}, stages })
    await first.enter()
    await runStages(first, { log: quiet })

    // Rewriting the content does not stop the rerun, because nothing was
    // promised about it.
    await writeFile(join(workspace, 'gen', 'x'), 'tampered')
    const notes = []
    const second = new Workspace({ root: workspace, parameters: {}, stages })
    await second.enter()
    await runStages(second, { log: message => notes.push(message) })
    assert.deepEqual(second.skipped, ['generated'])
    assert.ok(notes.some(note => /recorded unverified \(verify: trust\)/.test(note)), 'the trust record should be reported')

    // Deleting it is still a failure: existence was promised.
    await rm(join(workspace, 'gen'), { recursive: true, force: true })
    const third = new Workspace({ root: workspace, parameters: {}, stages })
    await third.enter()
    await assert.rejects(() => runStages(third, { log: quiet }), (error) => {
      assert.equal(error.code, 'EDUWORK_VANISHED_ARTIFACT')
      return true
    })
  } finally { await cleanup() }
})

test('a failed run releases the workspace so the rerun is possible', async () => {
  const { workspace, cleanup } = await sandbox('eduwork-stages-lock-release-')
  try {
    const stages = [stage({ name: 'breaks', outputs: ['never.txt'], run: async () => { throw new Error('synthetic failure') } })]
    const ws = new Workspace({ root: workspace, parameters: {}, stages })
    await ws.enter()
    await assert.rejects(() => runPipeline(ws, { log: quiet }), /synthetic failure/)
    assert.equal(await pathExists(join(workspace, 'pipeline-checkpoint.json.lock')), false, 'a failed run must not keep the lock')
  } finally { await cleanup() }
})

test('stage timing evidence distinguishes completed, failed, skipped and not-run stages', async () => {
  const { root, cleanup } = await sandbox('eduwork-stage-evidence-')
  try {
    const stages = [
      stage({ name: 'built', outputs: ['built.txt'], run: async ws => writeFile(ws.resolvePath('built.txt'), 'ok') }),
      stage({ name: 'accept', requires: ['built'], outputs: ['accept.txt'], run: async () => { throw new Error('synthetic accept failure') } }),
      stage({ name: 'publish', requires: ['accept'], outputs: ['publish.txt'], run: async ws => writeFile(ws.resolvePath('publish.txt'), 'ok') }),
    ]
    const ws = new Workspace({ root: join(root, 'ws'), stages, parameters: { run: 1 } })
    await ws.enter()
    await assert.rejects(() => runStages(ws), /Stage accept failed/)
    const nativeCache = [{ label: 'openssl 3.5.8', key: 'a'.repeat(12), hit: true, verified: true, rebuilt: false }]
    await writeStageTimingsEvidence(ws, join(root, 'evidence-public'), { nativeCache })
    const evidence = JSON.parse(await readFile(join(root, 'evidence-public/stage-timings.json'), 'utf8'))
    assert.equal(evidence.stages[0].stage, 'built')
    assert.equal(evidence.stages[0].status, 'completed')
    assert.equal(typeof evidence.stages[0].durationMs, 'number')
    assert.equal(evidence.stages[1].stage, 'accept')
    assert.equal(evidence.stages[1].status, 'failed')
    assert.equal(typeof evidence.stages[1].durationMs, 'number')
    assert.deepEqual(evidence.stages[2], { stage: 'publish', durationMs: null, status: 'not-run' })
    assert.deepEqual(evidence.nativeCache, nativeCache)
    assert.doesNotMatch(JSON.stringify(evidence), /[A-Z]:\\|\/Users\/|token/i)

    // A skipped stage reports 0ms for the current invocation rather than an older run's duration.
    const skippedWs = {
      stages: [{ name: 'reused' }],
      executed: [],
      skipped: ['reused'],
      failed: [],
      runDurations: new Map(),
      checkpoint: { stages: { reused: { durationMs: 800 } } },
    }
    await writeStageTimingsEvidence(skippedWs, join(root, 'evidence-skipped'))
    const skippedEvidence = JSON.parse(await readFile(join(root, 'evidence-skipped/stage-timings.json'), 'utf8'))
    assert.deepEqual(skippedEvidence.stages, [{ stage: 'reused', durationMs: 0, status: 'skipped' }])
  } finally { await cleanup() }
})
