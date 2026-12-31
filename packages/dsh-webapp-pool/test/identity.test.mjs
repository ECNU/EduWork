import test from 'node:test'
import assert from 'node:assert/strict'
import { findRegisteredAppProcess, matchesRegisteredApp } from '../src/identity.js'

function projectPath(name) {
  return process.platform === 'win32'
    ? `C:\\eduwork-test\\${name}`
    : `/eduwork-test/${name}`
}

function app(overrides = {}) {
  return {
    name: 'Example',
    cwd: projectPath('example'),
    command: 'npm run dev',
    port: 5173,
    ...overrides,
  }
}

function record(overrides = {}) {
  return {
    pid: 100,
    port: 5173,
    cwd: projectPath('example'),
    commandLine: 'npm run dev',
    fromSession: false,
    ...overrides,
  }
}

test('matches a registered app by project directory on the same port', () => {
  assert.equal(matchesRegisteredApp(record({ commandLine: 'node server.js' }), app()), true)
})

test('matches a registered app by its complete startup command', () => {
  const registered = app({ cwd: projectPath('registered') })
  const running = record({ cwd: projectPath('checkout'), commandLine: '  npm   run   dev  ' })
  assert.equal(matchesRegisteredApp(running, registered), true)
  assert.equal(matchesRegisteredApp(record({ commandLine: 'npm run dev-only' }), registered), false)
})

test('normalizes directory separators only at the ends of paths', () => {
  const separator = process.platform === 'win32' ? '\\' : '/'
  const running = record({ cwd: `${projectPath('example')}${separator}` })
  assert.equal(matchesRegisteredApp(running, app()), true)
})

test('a port match alone never identifies a registered app', () => {
  const registered = app()
  assert.equal(matchesRegisteredApp(record({ cwd: projectPath('other'), commandLine: 'npm run other' }), registered), false)
  assert.equal(matchesRegisteredApp(record({ port: 5174 }), registered), false)
  assert.equal(matchesRegisteredApp(null, registered), false)
})

test('selects a session listener over an external directory-only match', () => {
  const registered = app()
  const external = record({ pid: 1, commandLine: 'other command', fromSession: false })
  const session = record({ pid: 2, cwd: '', fromSession: true })
  const selected = findRegisteredAppProcess([external, session], registered)
  assert.equal(selected.pid, 2)
  assert.equal(selected.fromSession, true)
})

test('returns no listener when every candidate lacks a matching identity', () => {
  const registered = app()
  assert.equal(findRegisteredAppProcess([], registered), null)
  assert.equal(findRegisteredAppProcess(null, registered), null)
  assert.equal(
    findRegisteredAppProcess([record({ cwd: projectPath('other'), commandLine: 'npm run other' })], registered),
    null,
  )
})

test('Windows paths and commands compare case-insensitively', { skip: process.platform !== 'win32' }, () => {
  const registered = app({ cwd: 'C:\\Work\\Demo', command: 'npm run dev' })
  assert.equal(matchesRegisteredApp(record({ cwd: 'c:\\work\\demo', commandLine: 'OTHER' }), registered), true)
  assert.equal(matchesRegisteredApp(record({ cwd: '', commandLine: 'NPM RUN DEV' }), registered), true)
})
