import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const workflowNames = [
  'packages.yml', 'development-desktop.yml', 'desktop-candidates.yml',
  'validate-pinned-dsh-source.yml', 'validate-local-web.yml',
  'validate-desktop-publisher.yml', 'validate-portable-extractor.yml',
  'validate-macos-updates.yml', 'validate-macos-speech.yml',
  'publish-desktop-candidate.yml',
]

function jobsFrom(source) {
  const lines = source.split(/\r?\n/)
  const start = lines.findIndex(line => line === 'jobs:')
  assert.notEqual(start, -1, 'workflow must declare jobs')
  const starts = []
  for (let index = start + 1; index < lines.length; index += 1) {
    const match = /^  ([a-z0-9_-]+):\s*$/.exec(lines[index])
    if (match) starts.push({ name: match[1], index })
  }
  return starts.map((entry, position) => ({
    name: entry.name,
    text: lines.slice(entry.index, starts[position + 1]?.index ?? lines.length).join('\n'),
  }))
}

function stepsFrom(job) {
  const lines = job.text.split('\n')
  const starts = []
  for (let index = 0; index < lines.length; index += 1) {
    if (/^      - /.test(lines[index])) starts.push(index)
  }
  return starts.map((start, position) => lines.slice(start, starts[position + 1] ?? lines.length).join('\n'))
}

async function workflows() {
  return Promise.all(workflowNames.map(async name => ({
    name,
    source: await readFile(join(root, '.github/workflows', name), 'utf8'),
  })))
}

test('all executable workflow jobs have explicit timeouts', async () => {
  for (const workflow of await workflows()) {
    for (const job of jobsFrom(workflow.source)) {
      if (/^\s+uses:\s+\.\/\.github\/workflows\//m.test(job.text)) continue
      assert.match(job.text, /^    timeout-minutes:\s*\S+/m, `${workflow.name}:${job.name} needs a timeout`)
      const jobLimit = /^    timeout-minutes:\s*(\d+)\s*$/m.exec(job.text)?.[1]
      if (!jobLimit) continue
      for (const step of stepsFrom(job)) {
        const stepLimit = /^        timeout-minutes:\s*(\d+)\s*$/m.exec(step)?.[1]
        if (stepLimit) assert.ok(Number(stepLimit) < Number(jobLimit), `${workflow.name}:${job.name} step timeout must be below its job timeout`)
      }
    }
  }
})

test('desktop build timeouts stay below their matrix job limits', async () => {
  const contents = Object.fromEntries((await workflows()).map(entry => [entry.name, entry.source]))
  const cases = [
    { workflow: 'development-desktop.yml', job: 'build', jobExpression: "${{ matrix.script == 'windows' && 35 || matrix.platform == 'macos-x64' && 90 || matrix.script == 'linux' && 30 || 45 }}", stepName: 'Build and accept desktop app', stepExpression: "${{ matrix.script == 'windows' && 25 || matrix.platform == 'macos-x64' && 75 || matrix.script == 'linux' && 20 || 35 }}", pairs: [[35, 25], [45, 35], [90, 75], [30, 20]] },
    { workflow: 'desktop-candidates.yml', job: 'build', jobExpression: "${{ matrix.script == 'windows' && 50 || matrix.platform == 'macos-x64' && 120 || 60 }}", stepName: 'Build and validate the exact desktop archive', stepExpression: "${{ matrix.script == 'windows' && 38 || matrix.platform == 'macos-x64' && 105 || 48 }}", pairs: [[50, 38], [60, 48], [120, 105]] },
  ]
  for (const item of cases) {
    const job = jobsFrom(contents[item.workflow]).find(entry => entry.name === item.job)
    assert.ok(job, `${item.workflow}:${item.job} exists`)
    assert.ok(job.text.includes(`timeout-minutes: ${item.jobExpression}`), `${item.workflow}:${item.job} timeout expression is present`)
    const step = stepsFrom(job).find(entry => entry.includes(`- name: ${item.stepName}`))
    assert.ok(step, `${item.workflow}:${item.stepName} exists`)
    assert.ok(step.includes(`timeout-minutes: ${item.stepExpression}`), `${item.workflow}:${item.stepName} timeout expression is present`)
    for (const [jobLimit, stepLimit] of item.pairs) assert.ok(stepLimit < jobLimit)
  }
  const candidateBuild = jobsFrom(contents['desktop-candidates.yml']).find(entry => entry.name === 'build')
  const secondLongStep = stepsFrom(candidateBuild).find(entry => entry.includes('- name: Build and validate the Node stage desktop archive'))
  assert.ok(secondLongStep.includes("timeout-minutes: ${{ matrix.script == 'windows' && 38 || matrix.platform == 'macos-x64' && 105 || 48 }}"))
})

test('cache saves are non-PR writes and native cache restores require exact keys', async () => {
  for (const workflow of await workflows()) {
    for (const job of jobsFrom(workflow.source)) {
      for (const step of stepsFrom(job)) {
        if (!step.includes('uses: actions/cache/save@')) continue
        assert.match(step, /^        if:.*github\.event_name != 'pull_request'/m, `${workflow.name}:${job.name} cache save is read-only on PRs`)
      }
    }
  }
  for (const workflowName of ['development-desktop.yml', 'desktop-candidates.yml']) {
    const source = (await workflows()).find(entry => entry.name === workflowName).source
    const nativeRestore = jobsFrom(source).flatMap(stepsFrom).find(step => step.includes('- name: Restore macOS native compile cache'))
    assert.ok(nativeRestore, `${workflowName} restores the macOS native cache`)
    assert.ok(nativeRestore.includes('uses: actions/cache/restore@v6'))
    assert.doesNotMatch(nativeRestore, /restore-keys:/)
  }
})

test('workflows use Node 24 native Actions and packages isolate npm caches', async () => {
  const oldVersions = /actions\/(?:checkout@v4|setup-node@v4|setup-go@v5|setup-python@v5|upload-artifact@v4|download-artifact@v4|cache\/(?:restore|save)@v5)/
  for (const workflow of await workflows()) {
    assert.doesNotMatch(workflow.source, oldVersions, `${workflow.name} retains an old Actions runtime`)
    assert.match(workflow.source, /actions\/checkout@v7/)
    assert.match(workflow.source, /actions\/setup-node@v6/)
    const nodeSteps = workflow.source.split(/^      - uses: actions\/setup-node@v6\s*$/m).slice(1)
    for (const block of nodeSteps) {
      assert.match(block.split(/^      - /m)[0], /package-manager-cache: false/)
    }
  }
  const packages = (await workflows()).find(entry => entry.name === 'packages.yml').source
  assert.doesNotMatch(packages, /cache:\s*npm/)
  assert.match(packages, /pkg-npm-cache/)
  assert.match(packages, /dsh-runtime-npm-cache/)
})
