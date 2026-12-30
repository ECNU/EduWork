import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

// EDUWORK_TEST_RUNTIME is also used by the legacy Settings test suite.
const current = process.env.EDUWORK_DSH040_RUNTIME
const previous = process.env.EDUWORK_DSH030_RUNTIME
const child = fileURLToPath(new URL('../fixtures/native-profile.mjs', import.meta.url))

function isolatedEnvironment(root) {
  const env = Object.fromEntries(['PATH', 'SystemRoot', 'WINDIR', 'PATHEXT', 'ComSpec', 'LANG']
    .filter(key => process.env[key]).map(key => [key, process.env[key]]))
  return {
    ...env, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
    TMP: root, TEMP: root, TMPDIR: root, DSH_HOME: join(root, 'dsh'),
    DSH_TELEMETRY_DISABLED: '1', DEEPSEEK_BASE_URL: 'http://127.0.0.1:1/v1',
  }
}

async function checkProfile(t, phases) {
  const root = await mkdtemp(join(tmpdir(), 'concurrency-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))
  for (const [runtime, phase, series] of phases) {
    const result = spawnSync(process.execPath, [child, resolve(runtime), phase, series], {
      cwd: root, env: isolatedEnvironment(root), encoding: 'utf8', windowsHide: true,
    })
    if (result.error) throw result.error
    const error = result.stderr.replace(/token=\S+/gu, 'token=[redacted]').slice(-3000)
    assert.equal(result.status, 0, phase + ' ' + error)
    assert.ok(result.stdout.includes('verified ' + phase), 'incomplete profile check: ' + phase)
  }
}

test('native request limit migrates, updates live and survives a 0.4 restart', { skip: !current }, t =>
  checkProfile(t, [[current, 'initial', '0.4'], [current, 'reopen', '0.4']]))

test('a saved 0.3 request limit survives restart and upgrade to 0.4', { skip: !previous || !current }, t =>
  checkProfile(t, [[previous, 'initial', '0.3'], [previous, 'reopen', '0.3'], [current, 'upgrade', '0.4']]))
