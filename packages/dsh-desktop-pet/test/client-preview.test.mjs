import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { Context, Service } from '@deepseek-ai/cordis'
import Typert from '@deepseek-ai/dsh-typert-registry'
import * as Gateway from '@deepseek-ai/dsh-api-gateway/client'
import { readSkin, readActionPreview } from '../lib/skin-files.js'

test('the built settings client previews actions through the real Gateway without saving a selection', async t => {
  const directory = fileURLToPath(new URL('../skins/dafeiyu/', import.meta.url))
  const skin = await readSkin(directory), calls = [], ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const connection = new Service(ctx, 'connection')
  connection.interactions = 'none'
  connection.isLoopback = true
  connection.generation = { getSnapshot: () => undefined }
  connection.rpc = {
    open: async function* () {},
    async call(path, endpoint, payload) {
      calls.push({ path, endpoint, payload })
      assert.equal(path, '/api')
      assert.equal(endpoint, 'desktopPet/previewAction', 'preview must not invoke a settings mutation')
      assert.equal(payload.args.skinId, skin.id)
      assert.deepEqual(Object.keys(payload.args).sort(), ['action', 'skinId'])
      try { return { ok: true, value: await readActionPreview(directory, skin, payload.args.action) } }
      catch { return { ok: false, error: { code: 'unknown_action', message: 'Unknown pet action' } } }
    },
  }
  await ctx.plugin(Typert)
  await ctx.plugin(Gateway)

  // Execute the shipped client entry and take the service actually passed to
  // PetSettings/PetSelector. A direct Host call would miss argument mapping bugs.
  let client, service
  const require = createRequire(import.meta.url)
  const window = { addEventListener() {}, removeEventListener() {},
    __ModuleLoader__: { load(entry) { client = entry.factory(require) } } }
  runInNewContext(await readFile(new URL('../lib/client.js', import.meta.url), 'utf8'), { window, console })
  const surface = {
    remote: ctx.remote,
    locale: { register: () => () => {}, bind: () => key => key },
    configForms: { get: () => ({ set: () => assert.fail('Preview must not save settings') }) },
    effect: () => {},
    inject: (_names, callback) => callback(surface),
    slots: { inject: (_name, callback) => callback(), register(entry) { service = entry.inject().service } },
  }
  const unmount = await client.apply(surface)
  t.after(unmount)
  assert.ok(service, 'the actual settings section must register')
  const preview = await service.previewAction(skin.id, 'work')
  assert.ok(preview.animation.frames.length > 1)
  assert.equal(preview.images.length, 1)
  assert.match(preview.images[0].src, /^data:image\/png;base64,/)
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0].payload)), { args: { skinId: skin.id, action: 'work' } })
  await assert.rejects(service.previewAction(skin.id, 'missing-action'), /Unknown pet action/)
  assert.equal(calls.length, 2)
})
