import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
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
const allWorkflowNames = [...workflowNames, 'packages-release.yml', 'website.yml', 'validate-dsh040.yml']

function unquoteYamlScalar(raw) {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed[0] === "'" || trimmed[0] === '"') {
    const quote = trimmed[0]
    let end = -1
    for (let index = 1; index < trimmed.length; index += 1) {
      if (trimmed[index] === quote && (quote === "'" || trimmed[index - 1] !== '\\')) {
        end = index
        break
      }
    }
    if (end !== -1) return trimmed.slice(1, end)
  }
  return trimmed.replace(/\s+#.*$/, '').trim()
}

function jobsFrom(source) {
  const lines = source.split(/\r?\n/)
  const start = lines.findIndex(line => /^jobs:\s*(?:#.*)?$/.test(line))
  assert.notEqual(start, -1, 'workflow must declare jobs')
  const starts = []
  for (let index = start + 1; index < lines.length; index += 1) {
    const match = /^  ([a-z0-9_-]+):\s*(?:#.*)?$/.exec(lines[index])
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

async function workflows(names = workflowNames) {
  return Promise.all(names.map(async name => ({
    name,
    source: await readFile(join(root, '.github/workflows', name), 'utf8'),
  })))
}

test('all executable workflow jobs have explicit timeouts', async () => {
  for (const workflow of await workflows(allWorkflowNames)) {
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

function evaluateTimeout(expression, matrix) {
  const inner = expression.replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '')
  return Function('matrix', `return (${inner})`)(matrix)
}

function splitTopLevel(expression, operator) {
  const parts = []
  let depth = 0
  let inQuote = false
  let start = 0
  for (let index = 0; index < expression.length; index += 1) {
    const ch = expression[index]
    if (ch === "'" && expression[index - 1] !== '\\') inQuote = !inQuote
    else if (!inQuote && ch === '(') depth += 1
    else if (!inQuote && ch === ')') depth -= 1
    else if (!inQuote && depth === 0 && expression.slice(index, index + operator.length) === operator) {
      parts.push(expression.slice(start, index).trim())
      start = index + operator.length
      index += operator.length - 1
    }
  }
  parts.push(expression.slice(start).trim())
  return parts
}

test('desktop build timeouts stay below their matrix job limits', async () => {
  const contents = Object.fromEntries((await workflows()).map(entry => [entry.name, entry.source]))
  const cases = [
    {
      workflow: 'development-desktop.yml',
      job: 'build',
      steps: ['Build and accept desktop app'],
      matrices: [
        { script: 'windows', platform: 'windows' },
        { script: 'macos', platform: 'macos' },
        { script: 'macos', platform: 'macos-x64' },
        { script: 'linux', platform: 'linux' },
      ],
    },
    {
      workflow: 'desktop-candidates.yml',
      job: 'build',
      steps: ['Build and validate the exact desktop archive', 'Build and validate the Node stage desktop archive'],
      matrices: [
        { script: 'windows', platform: 'windows' },
        { script: 'macos', platform: 'macos' },
        { script: 'macos', platform: 'macos-x64' },
      ],
    },
  ]
  for (const item of cases) {
    const job = jobsFrom(contents[item.workflow]).find(entry => entry.name === item.job)
    assert.ok(job, `${item.workflow}:${item.job} exists`)
    const jobExpr = /^    timeout-minutes:\s*(.+)$/m.exec(job.text)?.[1]?.trim()
    assert.ok(jobExpr, `${item.workflow}:${item.job} has timeout expression`)
    for (const stepName of item.steps) {
      const step = stepsFrom(job).find(entry => entry.includes(`- name: ${stepName}`))
      assert.ok(step, `${item.workflow}:${stepName} exists`)
      const stepExpr = /^        timeout-minutes:\s*(.+)$/m.exec(step)?.[1]?.trim()
      assert.ok(stepExpr, `${item.workflow}:${stepName} has timeout expression`)
      for (const matrix of item.matrices) {
        const jobLimit = evaluateTimeout(jobExpr, matrix)
        const stepLimit = evaluateTimeout(stepExpr, matrix)
        assert.ok(Number.isInteger(jobLimit) && jobLimit > 0, `${item.workflow} ${matrix.platform} job timeout`)
        assert.ok(Number.isInteger(stepLimit) && stepLimit > 0, `${item.workflow} ${matrix.platform} step timeout`)
        assert.ok(stepLimit < jobLimit, `${item.workflow} ${matrix.platform} step timeout (${stepLimit}) must be < job timeout (${jobLimit})`)
      }
    }
  }
})

function compositeStepsFrom(source) {
  const lines = source.split(/\r?\n/)
  const start = lines.findIndex(line => line === '  steps:')
  assert.notEqual(start, -1, 'composite action must declare steps')
  const starts = []
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^    - /.test(lines[index])) starts.push(index)
  }
  return starts.map((entry, position) => lines.slice(entry, starts[position + 1] ?? lines.length).join('\n'))
}

function assertSaveGuard(step, label, indent) {
  const continuePattern = new RegExp(`^${indent}continue-on-error:\\s*true\\s*$`, 'm')
  const ifPattern = new RegExp(`^${indent}if:\\s*(.+)$`, 'm')
  assert.match(step, continuePattern, `${label} cache save must not fail a verified build`)
  const rawCondition = ifPattern.exec(step)?.[1]?.trim()
  assert.ok(rawCondition, `${label} cache save needs an if guard`)
  const condition = rawCondition.replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '')
  assert.equal(splitTopLevel(condition, '||').length, 1, `${label} cache save must not have top-level || bypass`)
  const clauses = splitTopLevel(condition, '&&')
  assert.ok(clauses.includes("github.event_name != 'pull_request'"), `${label} cache save requires non-PR conjunction`)
}

test('cache saves are non-PR writes, non-blocking, and subset workflows never write shared desktop keys', async () => {
  const all = await workflows()
  for (const workflow of all) {
    for (const job of jobsFrom(workflow.source)) {
      for (const step of stepsFrom(job)) {
        if (step.includes('uses: actions/cache/save@')) {
          assertSaveGuard(step, `${workflow.name}:${job.name}`, '        ')
        }
        if (step.includes('uses: ./core/.github/actions/desktop-cache-save')) {
          const condition = /^        if:\s*(.+)$/m.exec(step)?.[1]?.trim()
          assert.ok(condition, `${workflow.name}:${job.name} desktop-cache-save needs an if guard`)
          assert.equal(splitTopLevel(condition, '||').length, 1, `${workflow.name}:${job.name} desktop-cache-save must not have top-level || bypass`)
          const clauses = splitTopLevel(condition, '&&')
          assert.ok(clauses.includes("github.event_name != 'pull_request'"), `${workflow.name}:${job.name} desktop-cache-save requires non-PR conjunction`)
        }
      }
    }
  }
  const restoreAction = await readFile(join(root, '.github/actions/desktop-cache-restore/action.yml'), 'utf8')
  const saveAction = await readFile(join(root, '.github/actions/desktop-cache-save/action.yml'), 'utf8')
  assert.doesNotMatch(restoreAction, /actions\/cache\/(?:restore|save)@v[1-5]/)
  assert.doesNotMatch(saveAction, /actions\/cache\/(?:restore|save)@v[1-5]/)
  assert.doesNotMatch(restoreAction, /uses:\s*actions\/cache\/save@/)
  const saveSteps = compositeStepsFrom(saveAction).filter(step => step.includes('uses: actions/cache/save@'))
  assert.equal(saveSteps.length, 4, 'desktop-cache-save must save downloads, native, npm-runtime, and dsh-source-npm caches')
  for (const step of saveSteps) {
    assertSaveGuard(step, 'desktop-cache-save', '      ')
  }
  const nativeRestore = compositeStepsFrom(restoreAction).find(step => step.includes('- name: Restore macOS native compile cache'))
  assert.ok(nativeRestore, 'desktop-cache-restore restores the macOS native cache')
  assert.ok(nativeRestore.includes('uses: actions/cache/restore@v6'))
  assert.doesNotMatch(nativeRestore, /restore-keys:/)
  for (const subsetWorkflow of ['validate-local-web.yml', 'validate-pinned-dsh-source.yml']) {
    const source = all.find(entry => entry.name === subsetWorkflow).source
    assert.doesNotMatch(source, /uses:\s*actions\/cache\/save@/, `${subsetWorkflow} must only restore shared desktop caches`)
    assert.doesNotMatch(source, /desktop-cache-save/, `${subsetWorkflow} must never invoke desktop-cache-save`)
    assert.match(source, /uses:\s*\.\/core\/\.github\/actions\/desktop-cache-restore/)
  }
  for (const workflowName of ['development-desktop.yml', 'desktop-candidates.yml']) {
    const source = all.find(entry => entry.name === workflowName).source
    assert.match(source, /uses:\s*\.\/core\/\.github\/actions\/desktop-cache-restore/)
    assert.match(source, /uses:\s*\.\/core\/\.github\/actions\/desktop-cache-save/)
  }
  const packages = all.find(entry => entry.name === 'packages.yml').source
  assert.match(packages, /pkg_npm_enabled == 'true'/)
})

test('DSH 0.4 checks main PRs but only compiles desktop inputs on explicit request', async () => {
  const [{ source }] = await workflows(['validate-dsh040.yml'])
  assert.match(source, /pull_request:\s+branches: \[integration\/dsh-0\.4, main\]/)
  assert.match(source, /push:\s+branches: \[integration\/dsh-0\.4\]/)
  assert.match(source, /workflow_dispatch:\s+inputs:\s+desktop:\s+(?:description: .+\s+)?type: boolean\s+default: false/)
  const desktop = jobsFrom(source).find(job => job.name === 'desktop')
  assert.ok(desktop)
  assert.match(desktop.text, /^    if: github\.event_name == 'workflow_dispatch' && inputs\.desktop$/m)
  assert.match(desktop.text, /os: \[windows-latest, macos-26, macos-26-intel\]/)
  assert.ok(desktop.text.includes('node core/scripts/dsh040/desktop-stages.mjs --source-services'))
})

test('workflows pin the Node version for the Runtime each job uses', async () => {
  const manifest = JSON.parse(await readFile(join(root, 'dsh-desktop/internal/productruntime/builtin/node-runtime-manifest.json'), 'utf8'))
  const candidatePath = 'third_party/dsh/candidate-v0.3.0-rc.5/LOCK.json'
  const candidate = JSON.parse(await readFile(join(root, candidatePath), 'utf8'))
  const entries = (await readdir(join(root, '.github/workflows'))).filter(name => /\.ya?ml$/i.test(name)).sort()
  const developmentPath = 'third_party/dsh/candidate-v0.4.0-rc.2/LOCK.json'
  const development = JSON.parse(await readFile(join(root, developmentPath), 'utf8'))
  const candidateJobs = ['packages-release.yml/pack', 'packages.yml/check', 'validate-dsh030.yml/smoke', 'validate-dsh040.yml/desktop', 'validate-dsh040.yml/smoke']
  const verified = []
  const requiredNodeWorkflows = new Set(allWorkflowNames)
  let checked = 0
  for (const name of entries) {
    const source = await readFile(join(root, '.github/workflows', name), 'utf8')
    if (name === 'validate-dsh030.yml') assert.ok(source.includes('--lock ' + candidatePath + ' --output dist/dsh030'))
    if (name === 'validate-dsh040.yml') {
      assert.match(source, /os: \[ubuntu-latest, windows-latest\]/)
      assert.ok(source.includes('--source npm --lock ' + developmentPath + ' --output dist/dsh040'))
      assert.ok(source.includes('node scripts/dsh040/web-smoke.mjs --runtime dist/dsh040 --plugin packages/dsh-decision'))
      assert.ok(source.includes('node --test scripts/dsh040/calendar.test.mjs packages/dsh-desktop-pet/test/host.test.mjs'))
      assert.ok(source.includes('node scripts/dsh040/prepare-agent-runtime.mjs --runtime dist/dsh040 --output dist/dsh040-agents'))
      assert.ok(source.includes('node scripts/dsh040/optional-smoke.mjs --runtime dist/dsh040-agents --plugin packages/dsh-auto-approval --plugin packages/dsh-external-agents'))
    }
    let fileNodes = 0
    for (const job of jobsFrom(source)) {
      const id = name + '/' + job.name
      const usesCandidate = candidateJobs.includes(id)
      const selected = name === 'validate-dsh040.yml' ? development : candidate
      const expected = usesCandidate ? selected.node.version : manifest.nodeVersion
      for (const step of stepsFrom(job)) {
        if (!/^\s*(?:-\s*)?uses:\s*actions\/setup-node@\S+/m.test(step)) continue
        const match = /^\s+node-version:\s*(.+)$/m.exec(step)
        assert.ok(match, `${name}:${job.name} has an actions/setup-node step missing node-version`)
        const version = unquoteYamlScalar(match[1])
        assert.ok(version, `${name}:${job.name} has an empty node-version`)
        fileNodes += 1
        checked += 1
        if (usesCandidate) verified.push(id)
        assert.equal(version, expected, `${name}:${job.name} uses a different build Node (${version} != ${expected})`)
      }
    }
    if (requiredNodeWorkflows.has(name)) assert.ok(fileNodes > 0, `${name} must use actions/setup-node`)
  }
  assert.deepEqual(verified.sort(), candidateJobs)
  assert.ok(checked >= entries.length, 'expected workflow node-version pins to be verified')
})

function actionOutputsFrom(source) {
  const lines = source.split(/\r?\n/)
  const start = lines.findIndex(line => /^outputs:\s*(?:#.*)?$/.test(line))
  assert.notEqual(start, -1, 'composite action must declare outputs')
  const end = lines.findIndex((line, index) => index > start && /^\S/.test(line) && !line.startsWith('#'))
  const section = lines.slice(start + 1, end === -1 ? lines.length : end)
  const outputs = {}
  let current = null
  for (const line of section) {
    const nameMatch = /^  (['"]?)([a-z0-9_]+)\1:\s*(?:#.*)?$/.exec(line)
    if (nameMatch) {
      current = nameMatch[2]
      continue
    }
    const valueMatch = /^    value:\s*(.+)$/.exec(line)
    if (current && valueMatch) outputs[current] = unquoteYamlScalar(valueMatch[1])
  }
  return outputs
}

test('desktop workflows wire split cache restore, save, and summary outputs consistently', async () => {
  const all = await workflows()
  const restoreAction = await readFile(join(root, '.github/actions/desktop-cache-restore/action.yml'), 'utf8')
  const saveAction = await readFile(join(root, '.github/actions/desktop-cache-save/action.yml'), 'utf8')
  const restoreOutputs = actionOutputsFrom(restoreAction)
  const saveOutputs = actionOutputsFrom(saveAction)
  for (const [prefix, stepSuffix] of [
    ['downloads', 'downloads'],
    ['native', 'native'],
    ['npm_runtime', 'npm-runtime'],
    ['dsh_source_npm', 'dsh-source-npm'],
  ]) {
    assert.equal(restoreOutputs[`${prefix}_key`], `\${{ steps.cache-keys.outputs.${prefix}_key }}`, `desktop-cache-restore ${prefix}_key mapping`)
    assert.equal(restoreOutputs[`${prefix}_hit`], `\${{ steps.restore-${stepSuffix}.outputs.cache-hit }}`, `desktop-cache-restore ${prefix}_hit mapping`)
    assert.equal(saveOutputs[`${prefix}_save_outcome`], `\${{ steps.save-${stepSuffix}.outcome }}`, `desktop-cache-save ${prefix}_save_outcome mapping`)
  }
  const saveActionSteps = compositeStepsFrom(saveAction)
  for (const [stepName, prefix, extraClause] of [
    ['Save downloads cache', 'downloads', null],
    ['Save macOS native compile cache', 'native', "inputs.save_native == 'true'"],
    ['Save shared DSH npm runtime cache', 'npm_runtime', null],
    ['Save shared DSH source npm cache', 'dsh_source_npm', null],
  ]) {
    const step = saveActionSteps.find(entry => entry.includes(`- name: ${stepName}`))
    assert.ok(step, `desktop-cache-save defines ${stepName}`)
    const rawIf = /^      if:\s*(.+)$/m.exec(step)?.[1]?.trim()
    const clauses = splitTopLevel(rawIf.replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, ''), '&&')
    assert.ok(clauses.includes(`inputs.${prefix}_hit != 'true'`), `${stepName} must skip on exact cache hit`)
    assert.ok(clauses.includes(`inputs.${prefix}_key != ''`), `${stepName} must require non-empty key`)
    if (extraClause) assert.ok(clauses.includes(extraClause), `${stepName} must enforce ${extraClause}`)
  }

  for (const workflowName of ['development-desktop.yml', 'desktop-candidates.yml']) {
    const source = all.find(entry => entry.name === workflowName).source
    const buildJob = jobsFrom(source).find(entry => entry.name === 'build')
    assert.ok(buildJob, `${workflowName}:build exists`)
    const steps = stepsFrom(buildJob)
    const restoreStep = steps.find(step => step.includes('- name: Restore shared build caches'))
    const saveStep = steps.find(step => step.includes('- name: Save shared build caches'))
    const summaryStep = steps.find(step => step.includes('- name: Record cache summary'))
    assert.ok(restoreStep && saveStep && summaryStep, `${workflowName} has restore, save, and summary steps`)
    if (workflowName === 'desktop-candidates.yml') {
      assert.match(restoreStep, /inputs\.build_mode == 'node'/)
      assert.match(saveStep, /inputs\.build_mode == 'node'/)
      assert.match(summaryStep, /inputs\.build_mode == 'node'/)
    }
    assert.match(restoreStep, /restore_native:\s*\$\{\{\s*matrix\.script == 'macos'\s*\}\}/)
    assert.match(saveStep, /save_native:\s*\$\{\{\s*matrix\.script == 'macos'\s*\}\}/)
    for (const [keyName, envPrefix] of [
      ['downloads', 'DOWNLOADS'],
      ['native', 'NATIVE'],
      ['npm_runtime', 'NPM_RUNTIME'],
      ['dsh_source_npm', 'DSH_SOURCE_NPM'],
    ]) {
      assert.match(saveStep, new RegExp(`${keyName}_key:\\s*\\$\\{\\{\\s*steps\\.restore-caches\\.outputs\\.${keyName}_key\\s*\\}\\}`), `${workflowName} save ${keyName}_key wiring`)
      assert.match(saveStep, new RegExp(`${keyName}_hit:\\s*\\$\\{\\{\\s*steps\\.restore-caches\\.outputs\\.${keyName}_hit\\s*\\}\\}`), `${workflowName} save ${keyName}_hit wiring`)
      assert.match(summaryStep, new RegExp(`${envPrefix}_KEY:\\s*\\$\\{\\{\\s*steps\\.restore-caches\\.outputs\\.${keyName}_key\\s*\\}\\}`), `${workflowName} summary ${envPrefix}_KEY wiring`)
      assert.match(summaryStep, new RegExp(`${envPrefix}_HIT:\\s*\\$\\{\\{\\s*steps\\.restore-caches\\.outputs\\.${keyName}_hit\\s*\\}\\}`), `${workflowName} summary ${envPrefix}_HIT wiring`)
      assert.match(summaryStep, new RegExp(`${envPrefix}_SAVE_OUTCOME:\\s*\\$\\{\\{\\s*steps\\.save-caches\\.outputs\\.${keyName}_save_outcome\\s*\\}\\}`), `${workflowName} summary ${envPrefix}_SAVE_OUTCOME wiring`)
    }
    assert.match(summaryStep, /CACHE_SAVE_STEP_OUTCOME:\s*\$\{\{\s*steps\.save-caches\.outcome\s*\}\}/)
  }
})

test('workflows use Node 24 native Actions and packages isolate npm caches', async () => {
  const all = await workflows(allWorkflowNames)
  const oldVersions = /actions\/(?:checkout@v4|setup-node@v4|setup-go@v5|setup-python@v5|upload-artifact@v4|download-artifact@v4|cache\/(?:restore|save)@v5|upload-pages-artifact@v4|configure-pages@v5|deploy-pages@v4)/
  for (const workflow of all) {
    assert.doesNotMatch(workflow.source, oldVersions, `${workflow.name} retains an old Actions runtime`)
    assert.match(workflow.source, /actions\/checkout@v7/)
    assert.match(workflow.source, /actions\/setup-node@v6/)
    const nodeSteps = workflow.source.split(/^      - uses: actions\/setup-node@v6\s*$/m).slice(1)
    for (const block of nodeSteps) {
      assert.match(block.split(/^      - /m)[0], /package-manager-cache: false/)
    }
  }
  const packages = all.find(entry => entry.name === 'packages.yml').source
  assert.doesNotMatch(packages, /cache:\s*npm/)
  assert.match(packages, /pkg-npm-cache/)
  assert.match(packages, /dsh-runtime-npm-cache/)
})

test('desktop integration installs the calendar test tools before running the suite', async () => {
  const source = await readFile(join(root, '.github/workflows/validate-pinned-dsh-source.yml'), 'utf8')
  const install = source.indexOf('npm --prefix core/dsh-plugins/calendar ci --include=dev --ignore-scripts')
  assert.ok(install >= 0 && install < source.indexOf('npm --prefix core/dsh-plugins/calendar test'))
})

function workflowTriggersFrom(source) {
  const lines = source.split(/\r?\n/)
  const onStart = lines.findIndex(line => /^on:\s*(?:#.*)?$/.test(line))
  assert.notEqual(onStart, -1, 'workflow must declare on')
  const onEnd = lines.findIndex((line, index) => index > onStart && /^\S/.test(line) && !line.startsWith('#'))
  return lines.slice(onStart + 1, onEnd === -1 ? lines.length : onEnd)
}

function workflowDispatchInputFrom(source, inputName) {
  const onLines = workflowTriggersFrom(source)
  const dispatchStart = onLines.findIndex(line => /^  workflow_dispatch:\s*(?:#.*)?$/.test(line))
  assert.notEqual(dispatchStart, -1, 'workflow must declare workflow_dispatch')
  const inputsStart = onLines.findIndex((line, index) => index > dispatchStart && /^    inputs:\s*(?:#.*)?$/.test(line))
  assert.notEqual(inputsStart, -1, 'workflow_dispatch must declare inputs')
  const targetStart = onLines.findIndex((line, index) => index > inputsStart && new RegExp(`^      ${inputName}:\\s*(?:#.*)?$`).test(line))
  assert.notEqual(targetStart, -1, `workflow_dispatch must declare input ${inputName}`)
  const fields = {}
  for (let index = targetStart + 1; index < onLines.length; index += 1) {
    const line = onLines[index]
    if (!line.trim() || /^\s*#/.test(line)) continue
    if (!/^        /.test(line)) break
    const match = /^        ([a-z0-9_-]+):\s*(.+)$/.exec(line)
    if (match) fields[match[1]] = unquoteYamlScalar(match[2])
  }
  return fields
}

function evaluateMacosZipOnlyExpression(expression, { matrix, inputs }) {
  const clauses = splitTopLevel(expression, '&&')
  assert.equal(clauses.length, 2, `MACOS_ZIP_ONLY must be a 2-clause conjunction, got: ${expression}`)
  return clauses.every(clause => {
    const eq = /^matrix\.script\s*==\s*'([^']+)'$/.exec(clause)
    if (eq) return String(matrix.script ?? '').toLowerCase() === eq[1].toLowerCase()
    if (/^!inputs\.macos_dmg$/.test(clause)) return !inputs.macos_dmg
    assert.fail(`Unsupported MACOS_ZIP_ONLY clause: ${clause}`)
  })
}

function pullRequestPathsFrom(source) {
  const onLines = workflowTriggersFrom(source)
  const prStart = onLines.findIndex(line => /^  pull_request:\s*(?:#.*)?$/.test(line))
  assert.notEqual(prStart, -1, 'workflow must declare pull_request')
  const prEnd = onLines.findIndex((line, index) => index > prStart && /^  [a-z0-9_-]+:/.test(line))
  const prLines = onLines.slice(prStart + 1, prEnd === -1 ? onLines.length : prEnd)
  const pathsStart = prLines.findIndex(line => /^    paths:\s*(?:#.*)?$/.test(line))
  assert.notEqual(pathsStart, -1, 'pull_request must declare paths')
  const paths = []
  for (let index = pathsStart + 1; index < prLines.length; index += 1) {
    const line = prLines[index]
    if (!line.trim() || /^\s*#/.test(line)) continue
    if (!/^      - /.test(line)) break
    paths.push(unquoteYamlScalar(line.replace(/^      - /, '')))
  }
  return paths
}

function stepRunCommands(step) {
  const lines = step.split('\n')
  const runIndex = lines.findIndex(line => /^\s*(?:-\s*)?run:\s*/.test(line))
  if (runIndex === -1) return []
  const inline = lines[runIndex].replace(/^\s*(?:-\s*)?run:\s*/, '').trim()
  if (inline && !/^[>|][-+]?$/.test(inline)) return [inline.replace(/\s+#.*$/, '').trim()]
  const commands = []
  for (let index = runIndex + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (!line.trim() || /^\s*#/.test(line)) continue
    if (/^        \S/.test(line) && !/^          /.test(line)) break
    commands.push(line.trim())
  }
  return commands
}

function assertDmgPublisherContract(source) {
  const prPaths = new Set(pullRequestPathsFrom(source))
  for (const path of ['scripts/macos-dmg/**', 'scripts/prepare-macos-dmg.mjs', 'tests/prepare-macos-dmg.test.mjs']) {
    assert.ok(prPaths.has(path), `validate-desktop-publisher.yml on.pull_request.paths must include ${path}`)
  }
  const contractsJob = jobsFrom(source).find(entry => entry.name === 'build-contracts')
  assert.ok(contractsJob, 'validate-desktop-publisher.yml has build-contracts job')
  const dmgSteps = stepsFrom(contractsJob).filter(step => stepRunCommands(step).some(cmd => /\bnode\s+--test\b.*\btests\/prepare-macos-dmg\.test\.mjs\b/.test(cmd)))
  assert.equal(dmgSteps.length, 1, 'build-contracts must have an active step running tests/prepare-macos-dmg.test.mjs')
  assert.doesNotMatch(dmgSteps[0], /^\s+if:/m, 'DMG fixture step must not have a conditional if guard that skips execution')
}

test('desktop builds are manual while PR integration and main source and package checks stay automatic', async () => {
  const [dev, dsh, web, npm] = await workflows([
    'development-desktop.yml', 'validate-pinned-dsh-source.yml', 'validate-local-web.yml', 'packages.yml',
  ])
  const events = workflowTriggersFrom(dev.source).map(line => /^  ([a-z_]+):/.exec(line)?.[1]).filter(Boolean)
  assert.deepEqual(events, ['workflow_dispatch'])
  assert.equal(workflowDispatchInputFrom(dev.source, 'platform').default, 'both')
  assert.match(workflowTriggersFrom(dsh.source).join('\n'), /^  pull_request:/m, dsh.name)
  for (const workflow of [web, npm]) {
    const triggers = workflowTriggersFrom(workflow.source).join('\n')
    assert.match(triggers, /^  pull_request:/m, workflow.name)
    assert.match(triggers, /^  push:\s*\n    branches: \[main\]/m, workflow.name)
  }
})

test('development desktop zip-only flag covers manual default, opt-in DMG, and non-macOS targets', async () => {
  const all = await workflows(['development-desktop.yml', 'desktop-candidates.yml'])
  const devSource = all.find(entry => entry.name === 'development-desktop.yml').source
  const candidateSource = all.find(entry => entry.name === 'desktop-candidates.yml').source
  const macosDmgInput = workflowDispatchInputFrom(devSource, 'macos_dmg')
  assert.equal(macosDmgInput.type, 'boolean', 'macos_dmg input must be boolean')
  assert.equal(macosDmgInput.default, 'false', 'macos_dmg input must default to false')
  const manualDefault = macosDmgInput.default === 'true'
  const buildJob = jobsFrom(devSource).find(entry => entry.name === 'build')
  const buildStep = stepsFrom(buildJob).find(step => step.includes('- name: Build and accept desktop app'))
  assert.ok(buildStep, 'development-desktop.yml has Build and accept desktop app step')
  const exprMatch = /^\s+MACOS_ZIP_ONLY:\s*\$\{\{\s*(.+?)\s*\}\}\s*(?:#.*)?$/m.exec(buildStep)
  assert.ok(exprMatch, 'development-desktop.yml defines MACOS_ZIP_ONLY')
  assert.match(buildStep, /if \[\[ "\$MACOS_ZIP_ONLY" == true \]\]; then options\+=\(--zip-only\); fi/)
  assert.equal(evaluateMacosZipOnlyExpression(exprMatch[1], { matrix: { script: 'macos' }, inputs: { macos_dmg: manualDefault } }), true, 'manual default uses zip-only on macOS')
  assert.equal(evaluateMacosZipOnlyExpression(exprMatch[1], { matrix: { script: 'macos' }, inputs: { macos_dmg: true } }), false, 'manual macos_dmg=true builds full DMG')
  assert.equal(evaluateMacosZipOnlyExpression(exprMatch[1], { matrix: { script: 'windows' }, inputs: { macos_dmg: manualDefault } }), false, 'Windows never sets zip-only')
  assert.equal(evaluateMacosZipOnlyExpression(exprMatch[1], { matrix: { script: 'linux' }, inputs: { macos_dmg: manualDefault } }), false, 'Linux never sets zip-only')
  assert.doesNotMatch(candidateSource, /--zip-only/, 'desktop-candidates.yml must always build full macOS DMG')
})

test('validate-desktop-publisher triggers and runs real macOS DMG fixture verification', async () => {
  const [publisher] = await workflows(['validate-desktop-publisher.yml'])
  assertDmgPublisherContract(publisher.source)
  assert.throws(
    () => assertDmgPublisherContract(publisher.source.replace("      - 'scripts/prepare-macos-dmg.mjs'", "      # 'scripts/prepare-macos-dmg.mjs'")),
    /on\.pull_request\.paths must include scripts\/prepare-macos-dmg\.mjs/,
    'commented-out trigger path must fail contract',
  )
  assert.throws(
    () => assertDmgPublisherContract(publisher.source.replace(
      '      - name: Verify DMG packaging and layout on a small native app\n',
      '      - name: Verify DMG packaging and layout on a small native app\n        if: false\n',
    )),
    /must not have a conditional if guard/,
    'disabled DMG fixture step must fail contract',
  )
  assert.throws(
    () => assertDmgPublisherContract(publisher.source.replace(
      '        run: node --test tests/prepare-macos-dmg.test.mjs',
      '        run: |\n          # node --test tests/prepare-macos-dmg.test.mjs\n          node --version',
    )),
    /must have an active step running tests\/prepare-macos-dmg\.test\.mjs/,
    'commented-out DMG fixture command must fail contract',
  )
})
