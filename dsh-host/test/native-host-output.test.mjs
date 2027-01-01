import test from 'node:test'
import assert from 'node:assert/strict'
import {access, mkdtemp, readFile, rm} from 'node:fs/promises'
import {createRequire} from 'node:module'
import {tmpdir} from 'node:os'
import {dirname, join, resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {prepareNative} from '../prepare-native.mjs'

const dsh040 = Boolean(process.env.EDUWORK_DSH040_UPSTREAM)
const upstream = dsh040 ? process.env.EDUWORK_DSH040_UPSTREAM : process.env.EDUWORK_TEST_UPSTREAM
const runtime = dsh040 ? process.env.EDUWORK_DSH040_RUNTIME : process.env.EDUWORK_TEST_RUNTIME

test('prepared Host ships every local module imported by its compiled entry points', {skip: !upstream}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-host-output-'))
  t.after(() => rm(root, {recursive: true, force: true}))
  const output = join(root, 'prepared')
  const receipt = await prepareNative({upstream, output, dsh040})
  for (const file of Object.keys(receipt.outputs).filter(file => /\.(?:mjs|js)$/.test(file))) {
    const content = await readFile(join(output, file), 'utf8')
    for (const [, specifier] of content.matchAll(/(?:from\s*|import\s*)['"](\.[^'"]+)['"]/g)) {
      assert.doesNotMatch(specifier, /\.ts$/, `${file} must refer to emitted JavaScript`)
      await assert.doesNotReject(access(resolve(output, dirname(file), specifier)), `${file} imports missing ${specifier}`)
    }
  }
})

test('update lock blocks requests before an existing profile handler can consume them', {skip: !upstream || !runtime}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-host-admission-'))
  t.after(() => rm(root, {recursive: true, force: true}))
  const output = join(root, 'prepared')
  await prepareNative({upstream, output, dsh040})
  const {installDesktopUpdateTaskControl} = await import(pathToFileURL(join(output, 'desktop-host/lib/update-tasks.js')))
  const require = createRequire(resolve(runtime, 'package.json'))
  const {Context} = await import(pathToFileURL(require.resolve('@deepseek-ai/cordis')))
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.provide('agents', {list: () => []})
  ctx.provide('jobs', {list: () => []})
  let handled = 0
  ctx.on('connection/request', (_request, response) => {
    handled++
    response.writeHead(200)
    response.end()
  })
  const control = installDesktopUpdateTaskControl(ctx)
  async function request() {
    const headers = []
    let ended = false
    const response = {writeHead: status => headers.push(status), end: () => { ended = true }}
    await ctx.waterfall('connection/request', {}, response, () => assert.fail('request was not handled'))
    assert.ok(ended)
    return headers
  }
  assert.deepEqual(await request(), [200])
  await control('lock')
  assert.deepEqual(await request(), [503])
  assert.equal(handled, 1)
  await control('unlock')
  assert.deepEqual(await request(), [200])
  assert.equal(handled, 2)
})
