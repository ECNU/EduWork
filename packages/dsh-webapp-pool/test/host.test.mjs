import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('a listening app is read-only for auto-start and manual start', async () => {
  const home = await mkdtemp(join(tmpdir(), 'eduwork-webapp-pool-'))
  const project = join(home, 'project')
  await mkdir(project, { recursive: true })
  await mkdir(join(home, 'webapp-pool'), { recursive: true })

  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end('<!doctype html><title>Synthetic app</title>')
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const port = address.port
  const id = 'synthetic-app'
  await writeFile(join(home, 'webapp-pool', 'apps.json'), JSON.stringify({
    version: 1,
    apps: [{
      id,
      name: 'Synthetic app',
      cwd: project,
      command: 'node synthetic-server.js',
      port,
      url: `http://127.0.0.1:${port}/`,
      autoStart: true,
    }],
  }))

  const previousHome = process.env.DSH_HOME
  let dispose
  try {
    process.env.DSH_HOME = home
    const { apply } = await import('../src/index.js')
    const services = new Map()
    const spawns = []
    const subprocess = {
      spawn(request) {
        spawns.push(request)
        throw new Error('The app pool must not launch a process for a listening app')
      },
    }
    apply({
      get(name) {
        return name === 'subprocess' ? subprocess : undefined
      },
      provide(name, value) {
        services.set(name, value)
      },
      effect(callback) {
        dispose = callback()
        return dispose
      },
    })
    const pool = services.get('webappPool')
    assert.ok(pool, 'The host service must be registered')
    await pool.loaded
    await pool.autoStartAll()
    assert.equal(spawns.length, 0)

    const app = pool.apps[0]
    app.externalChecked = true
    const started = await pool.start(id)
    assert.equal(spawns.length, 0)
    assert.equal(started.hasProcess, false)
    assert.equal(started.portOpen, true)
    assert.equal(started.status, 'external')

    app.external = { pid: 424242, fromSession: true }
    const session = pool.view(app)
    assert.equal(session.status, 'session')
    assert.equal(session.hasProcess, false)
    assert.equal(session.external.fromSession, true)
    assert.match(session.message, /只读同步/)

    app.external = { pid: 424242, fromSession: false }
    const external = pool.view(app)
    assert.equal(external.status, 'externalApp')
    assert.equal(external.hasProcess, false)

    await pool.stop(id)
    assert.equal(spawns.length, 0)
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (dispose) await dispose()
    await new Promise(resolve => server.close(resolve))
    await rm(home, { recursive: true, force: true })
  }
})
