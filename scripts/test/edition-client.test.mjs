import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { editionClientExternals } from '../lib/edition-client.mjs'

test('client injections remain runtime dependencies without externalizing unrelated modules', () => {
  const external = editionClientExternals({ dsh: { client: { inject: ['@deepseek-ai/dsh-client-ui-primitives', '@example/companion'] } } })
  assert.ok(external.includes('@deepseek-ai/dsh-client-ui-primitives'))
  assert.ok(external.includes('@example/companion'))
  assert.ok(!external.includes('@deepseek-ai/*'))
  assert.ok(!external.includes('zod'))
  assert.throws(() => editionClientExternals({ dsh: { client: { inject: [{}] } } }))
})

test('runtime-only build leaves injected UI code to the loader', { skip: !process.env.EDUWORK_TEST_RUNTIME }, async () => {
  const { build } = createRequire(join(process.env.EDUWORK_TEST_RUNTIME, 'package.json'))('esbuild')
  const external = editionClientExternals({ dsh: { client: { inject: ['@example/ui-not-installed'] } } })
  const result = await build({ stdin: { contents: 'export { Button } from "@example/ui-not-installed"', resolveDir: process.cwd() },
    bundle: true, write: false, platform: 'browser', format: 'cjs', external })
  assert.match(result.outputFiles[0].text, /require\("@example\/ui-not-installed"\)/)
})
