import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import test from 'node:test'
import vm from 'node:vm'

// Load the fallbacks into a runtime without the built-ins, as Safari on iOS 16 / Chromium <133 is.
const native = {
  withResolvers: Promise.withResolvers,
  any: AbortSignal.any,
  canParse: URL.canParse,
  toHex: Uint8Array.prototype.toHex,
  fromHex: Uint8Array.fromHex,
  toBase64: Uint8Array.prototype.toBase64,
  fromBase64: Uint8Array.fromBase64,
}
Reflect.deleteProperty(Promise, 'withResolvers')
Reflect.deleteProperty(AbortSignal, 'any')
Reflect.deleteProperty(URL, 'canParse')
Reflect.deleteProperty(Uint8Array.prototype, 'toHex')
Reflect.deleteProperty(Uint8Array, 'fromHex')
Reflect.deleteProperty(Uint8Array.prototype, 'toBase64')
Reflect.deleteProperty(Uint8Array, 'fromBase64')
const { installFallbacks, propagateFallbacksToWorkers } = await import('../../src/web/fallbacks.ts')

test('Promise.withResolvers settles its promise from outside', async () => {
  assert.notEqual(Promise.withResolvers, native.withResolvers)
  const fulfilled = Promise.withResolvers<number>()
  fulfilled.resolve(1)
  assert.equal(await fulfilled.promise, 1)
  const rejected = Promise.withResolvers<number>()
  rejected.reject(new Error('no'))
  await assert.rejects(rejected.promise, /no/)
})

test('AbortSignal.any follows the first source to abort and lets go of the rest', () => {
  const first = new AbortController(), second = new AbortController()
  const signal = AbortSignal.any([first.signal, second.signal])
  let events = 0
  signal.addEventListener('abort', () => events++)
  assert.equal(signal.aborted, false)
  second.abort('second')
  first.abort('first')
  assert.equal(signal.reason, 'second')
  assert.equal(events, 1)
  assert.equal(getEventListeners(first.signal, 'abort').length, 0)
})

test('AbortSignal.any is aborted from the start by an aborted source', () => {
  const signal = AbortSignal.any([new AbortController().signal, AbortSignal.abort('early')])
  assert.equal(signal.aborted, true)
  assert.equal(signal.reason, 'early')
  assert.equal(AbortSignal.any([]).aborted, false)
})

test('URL.canParse resolves against a base like the URL constructor', () => {
  assert.equal(URL.canParse('https://example.edu/a'), true)
  assert.equal(URL.canParse('a/b'), false)
  assert.equal(URL.canParse('a/b', 'https://example.edu/'), true)
  assert.equal(URL.canParse(new URL('https://example.edu/'), undefined), true)
})

test('Uint8Array hex methods roundtrip empty buffers, full 0..255 bytes, uppercase input and subarrays', () => {
  assert.equal(new Uint8Array(0).toHex(), '')
  assert.deepEqual(Uint8Array.fromHex(''), new Uint8Array(0))

  const all = Uint8Array.from({ length: 256 }, (_, byte) => byte)
  const hex = all.toHex()
  assert.equal(hex.length, 512)
  assert.equal(hex.slice(0, 8), '00010203')
  assert.equal(hex.slice(-8), 'fcfdfeff')
  assert.deepEqual(Uint8Array.fromHex(hex), all)
  assert.deepEqual(Uint8Array.fromHex(hex.toUpperCase()), all)
  assert.deepEqual(Uint8Array.fromHex('aB0fFF'), new Uint8Array([0xab, 0x0f, 0xff]))

  const view = all.subarray(10, 15)
  assert.equal(view.toHex(), '0a0b0c0d0e')

  const { fromHex } = Uint8Array
  assert.deepEqual(fromHex('deadbeef'), new Uint8Array([0xde, 0xad, 0xbe, 0xef]))
})

test('Uint8Array.fromHex rejects non-strings, odd lengths and non-hex characters', () => {
  for (const invalid of [null, undefined, 123, {}, new Uint8Array([0]), new String('00')]) {
    assert.throws(() => Uint8Array.fromHex(invalid as unknown as string), TypeError)
  }
  for (const invalid of ['a', 'abc', '0g', 'zz', '0x00', ' 00 ', '00\n', '\uFF10\uFF10', '0\uD800']) {
    assert.throws(() => Uint8Array.fromHex(invalid), SyntaxError)
  }
})

test('Uint8Array base64 methods support standard/base64url alphabets, padding, whitespace and lastChunkHandling', () => {
  assert.equal(new Uint8Array(0).toBase64(), '')
  assert.equal(new Uint8Array(0).toBase64({ alphabet: 'base64url', omitPadding: true }), '')
  assert.deepEqual(Uint8Array.fromBase64(''), new Uint8Array(0))
  assert.deepEqual(Uint8Array.fromBase64(' \t\r\n\f '), new Uint8Array(0))

  const all = Uint8Array.from({ length: 256 }, (_, byte) => byte)
  const std = all.toBase64()
  assert.ok(std.includes('+') && std.includes('/'))
  assert.deepEqual(Uint8Array.fromBase64(std), all)
  assert.deepEqual(Uint8Array.fromBase64(std, { lastChunkHandling: 'strict' }), all)

  const url = all.toBase64({ alphabet: 'base64url' })
  assert.ok(url.includes('-') && url.includes('_') && !url.includes('+') && !url.includes('/'))
  assert.deepEqual(Uint8Array.fromBase64(url, { alphabet: 'base64url', lastChunkHandling: 'strict' }), all)

  const unpadded = all.toBase64({ alphabet: 'base64url', omitPadding: true })
  assert.ok(!unpadded.includes('='))
  assert.deepEqual(Uint8Array.fromBase64(unpadded, { alphabet: 'base64url' }), all)

  assert.equal(new Uint8Array([0x66]).toBase64(), 'Zg==')
  assert.equal(new Uint8Array([0x66]).toBase64({ omitPadding: true }), 'Zg')
  assert.equal(new Uint8Array([0x66, 0x6f]).toBase64(), 'Zm8=')
  assert.equal(new Uint8Array([0x66, 0x6f]).toBase64({ omitPadding: true }), 'Zm8')
  assert.equal(new Uint8Array([0x66, 0x6f, 0x6f]).toBase64(), 'Zm9v')
  assert.equal(new Uint8Array([0xfb, 0xff, 0xfe]).toBase64(), '+//+')
  assert.equal(new Uint8Array([0xfb, 0xff, 0xfe]).toBase64({ alphabet: 'base64url' }), '-__-')
  assert.equal(all.subarray(0xfb, 0xff).toBase64({ alphabet: 'base64url' }), '-_z9_g==')

  assert.deepEqual(Uint8Array.fromBase64(' Zg = = \r\n\t\f', { lastChunkHandling: 'strict' }), new Uint8Array([0x66]))
  assert.deepEqual(Uint8Array.fromBase64('Zg'), new Uint8Array([0x66]))
  assert.deepEqual(Uint8Array.fromBase64('Zm8'), new Uint8Array([0x66, 0x6f]))
  assert.deepEqual(Uint8Array.fromBase64('Zh=='), new Uint8Array([0x66]))
  assert.deepEqual(Uint8Array.fromBase64('Zm9vZg==', { lastChunkHandling: 'stop-before-partial' }), new Uint8Array([0x66, 0x6f, 0x6f, 0x66]))
  assert.deepEqual(Uint8Array.fromBase64('Zm9vZh==', { lastChunkHandling: 'stop-before-partial' }), new Uint8Array([0x66, 0x6f, 0x6f, 0x66]))
  assert.deepEqual(Uint8Array.fromBase64('Zm9vA', { lastChunkHandling: 'stop-before-partial' }), new Uint8Array([0x66, 0x6f, 0x6f]))
  assert.deepEqual(Uint8Array.fromBase64('Zm9vZg', { lastChunkHandling: 'stop-before-partial' }), new Uint8Array([0x66, 0x6f, 0x6f]))
  assert.deepEqual(Uint8Array.fromBase64('Zm9vZm8', { lastChunkHandling: 'stop-before-partial' }), new Uint8Array([0x66, 0x6f, 0x6f]))
  assert.deepEqual(Uint8Array.fromBase64('Zm9vZg=', { lastChunkHandling: 'stop-before-partial' }), new Uint8Array([0x66, 0x6f, 0x6f]))

  const { fromBase64 } = Uint8Array
  assert.deepEqual(fromBase64('Zm9v'), new Uint8Array([0x66, 0x6f, 0x6f]))
})

test('Uint8Array base64 methods reject invalid inputs, options and strict padding violations', () => {
  for (const invalid of [null, undefined, 123, {}]) {
    assert.throws(() => Uint8Array.fromBase64(invalid as unknown as string), TypeError)
  }
  for (const badOpts of [null, 'base64', 1, { alphabet: 'hex' }, { alphabet: null }]) {
    assert.throws(() => new Uint8Array([1]).toBase64(badOpts as never), TypeError)
    assert.throws(() => Uint8Array.fromBase64('AQ==', badOpts as never), TypeError)
  }
  for (const badHandling of [{ lastChunkHandling: 'invalid' }, { lastChunkHandling: null }]) {
    assert.throws(() => Uint8Array.fromBase64('AQ==', badHandling as never), TypeError)
  }
  for (const invalid of ['=', 'A=', 'A', 'Zm9vA', 'Zg=', 'Zg===', 'Zg==a', 'Zm8==', '!!!!', '-_==', 'Zm9v\v', 'Zm9v\u00A0']) {
    assert.throws(() => Uint8Array.fromBase64(invalid), SyntaxError)
  }
  assert.throws(() => Uint8Array.fromBase64('+/==', { alphabet: 'base64url' }), SyntaxError)
  for (const strictFail of ['Zg', 'Zm8', 'Zg=', 'Zh==', 'Zm9=']) {
    assert.throws(() => Uint8Array.fromBase64(strictFail, { lastChunkHandling: 'strict' }), SyntaxError)
  }
  for (const stopFail of ['Zg=a', 'Zg==a', 'A=']) {
    assert.throws(() => Uint8Array.fromBase64(stopFail, { lastChunkHandling: 'stop-before-partial' }), SyntaxError)
  }
})

test('Uint8Array prototype fallbacks enforce strict Uint8Array receivers, cross-realm views, attachment, OOB resize and descriptor attributes', () => {
  const nonUint8 = [
    null, undefined, {}, [1, 2], '01',
    new Int8Array([1]), new Uint8ClampedArray([1]), new Uint16Array([1]),
    new DataView(new ArrayBuffer(2)), Object.create(Uint8Array.prototype),
    Object.setPrototypeOf(new Int8Array([-1, 2]), Uint8Array.prototype),
  ]
  for (const receiver of nonUint8) {
    assert.throws(() => Uint8Array.prototype.toHex.call(receiver as never), TypeError)
    assert.throws(() => Uint8Array.prototype.toBase64.call(receiver as never), TypeError)
  }

  const crossRealm = vm.runInNewContext('new Uint8Array([0xab, 0xcd])') as Uint8Array
  assert.equal(crossRealm instanceof Uint8Array, false)
  assert.equal(Uint8Array.prototype.toHex.call(crossRealm), 'abcd')
  assert.equal(Uint8Array.prototype.toBase64.call(crossRealm), 'q80=')

  const buffer = new ArrayBuffer(4)
  const view = new Uint8Array(buffer)
  buffer.transfer()
  assert.throws(() => view.toHex(), TypeError)
  assert.throws(() => view.toBase64(), TypeError)

  const resizable = new ArrayBuffer(10, { maxByteLength: 20 })
  const oobView = new Uint8Array(resizable, 4, 4)
  resizable.resize(2)
  assert.throws(() => oobView.toHex(), TypeError)
  assert.throws(() => oobView.toBase64(), TypeError)

  const shrinkDuringOpts = new ArrayBuffer(10, { maxByteLength: 20 })
  const shrinkView = new Uint8Array(shrinkDuringOpts, 4, 4)
  assert.throws(() => shrinkView.toBase64({
    get omitPadding() {
      shrinkDuringOpts.resize(2)
      return false
    },
  }), TypeError)

  for (const [target, name, expectedLength] of [
    [Uint8Array.prototype, 'toHex', 0],
    [Uint8Array, 'fromHex', 1],
    [Uint8Array.prototype, 'toBase64', 0],
    [Uint8Array, 'fromBase64', 1],
  ] as const) {
    const desc = Object.getOwnPropertyDescriptor(target, name)
    assert.ok(desc !== undefined)
    assert.equal(desc.writable, true)
    assert.equal(desc.enumerable, false)
    assert.equal(desc.configurable, true)
    assert.equal((desc.value as { length: number }).length, expectedLength)
  }
})

test('installFallbacks serializes cleanly for isolated Worker realms and propagates to Blob workers', async () => {
  const sandbox = vm.createContext({
    Promise: class SandboxPromise<T> extends Promise<T> {},
    AbortController,
    AbortSignal: class SandboxAbortSignal {},
    URL: class SandboxURL extends URL {},
  })
  const result = vm.runInContext(`(() => {
    delete Uint8Array.prototype.toHex
    delete Uint8Array.fromHex
    delete Uint8Array.prototype.toBase64
    delete Uint8Array.fromBase64
    const installed = (${installFallbacks.toString()})()
    const bytes = Uint8Array.fromHex('deadbeef')
    return {
      installed,
      hex: bytes.toHex(),
      b64url: bytes.toBase64({ alphabet: 'base64url', omitPadding: true }),
      roundtrip: Uint8Array.fromBase64('3q2-7w', { alphabet: 'base64url' }).toHex(),
      hasWithResolvers: typeof Promise.withResolvers === 'function',
      hasCanParse: typeof URL.canParse === 'function',
      secondRunInstalled: (${installFallbacks.toString()})(),
    }
  })()`, sandbox) as Record<string, unknown>
  assert.deepEqual({ ...result }, {
    installed: true,
    hex: 'deadbeef',
    b64url: '3q2-7w',
    roundtrip: 'deadbeef',
    hasWithResolvers: true,
    hasCanParse: true,
    secondRunInstalled: false,
  })

  // Verify propagateFallbacksToWorkers wraps tracked Blob workers (module & classic),
  // passes non-Blob URLs untouched, and revokes derived URLs on revokeObjectURL.
  const origWorker = Reflect.get(globalThis, 'Worker')
  const origCreate = URL.createObjectURL
  const origRevoke = URL.revokeObjectURL
  const created = new Map<string, Blob>()
  const revoked: string[] = []
  const launched: { url: string; options?: WorkerOptions }[] = []
  let seq = 0
  class FakeWorker {
    readonly url: string
    readonly options?: WorkerOptions
    constructor(url: string | URL, options?: WorkerOptions) {
      this.url = String(url)
      this.options = options
      launched.push({ url: this.url, options })
    }
  }
  try {
    Reflect.set(globalThis, 'Worker', FakeWorker)
    URL.createObjectURL = (blob: Blob | MediaSource): string => {
      const id = `blob:test/${++seq}`
      if (blob instanceof Blob) created.set(id, blob)
      return id
    }
    URL.revokeObjectURL = (url: string): void => {
      revoked.push(url)
      created.delete(url)
    }

    propagateFallbacksToWorkers()
    // Calling twice is a no-op (idempotent).
    const wrappedCtor = Reflect.get(globalThis, 'Worker')
    propagateFallbacksToWorkers()
    assert.equal(Reflect.get(globalThis, 'Worker'), wrappedCtor)

    const modUrl = URL.createObjectURL(new Blob(['console.log("pdf-worker")'], { type: 'text/javascript' }))
    const modWorker = new Worker(modUrl, { type: 'module', name: 'dsh-pdf' })
    assert.ok(modWorker instanceof FakeWorker)
    assert.notEqual(launched[0]!.url, modUrl)
    const modSource = await created.get(launched[0]!.url)!.text()
    assert.match(modSource, /^import "blob:test\/\d+";\nconsole\.log\("pdf-worker"\)$/)

    const classicUrl = URL.createObjectURL(new Blob(['self.postMessage(1)'], { type: 'text/javascript' }))
    new Worker(classicUrl)
    const classicSource = await created.get(launched[1]!.url)!.text()
    assert.ok(classicSource.includes('toHex') && classicSource.endsWith('self.postMessage(1)'))

    new Worker('https://example.edu/plain-worker.js')
    assert.equal(launched[2]!.url, 'https://example.edu/plain-worker.js')

    URL.revokeObjectURL(modUrl)
    assert.ok(revoked.includes(modUrl))
    assert.ok(revoked.includes(launched[0]!.url))
  } finally {
    if (origWorker === undefined) Reflect.deleteProperty(globalThis, 'Worker')
    else Reflect.set(globalThis, 'Worker', origWorker)
    URL.createObjectURL = origCreate
    URL.revokeObjectURL = origRevoke
  }
})

test('a browser\'s own built-ins are kept', async () => {
  const sentinelToHex = function toHex(): string { return 'native-hex' }
  const sentinelFromHex = function fromHex(): Uint8Array<ArrayBuffer> { return new Uint8Array([1]) }
  const sentinelToBase64 = function toBase64(): string { return 'native-b64' }
  const sentinelFromBase64 = function fromBase64(): Uint8Array<ArrayBuffer> { return new Uint8Array([2]) }
  Object.assign(Promise, { withResolvers: native.withResolvers })
  Object.assign(AbortSignal, { any: native.any })
  Object.assign(URL, { canParse: native.canParse })
  Object.defineProperty(Uint8Array.prototype, 'toHex', { value: native.toHex ?? sentinelToHex, writable: true, enumerable: false, configurable: true })
  Object.defineProperty(Uint8Array, 'fromHex', { value: native.fromHex ?? sentinelFromHex, writable: true, enumerable: false, configurable: true })
  Object.defineProperty(Uint8Array.prototype, 'toBase64', { value: native.toBase64 ?? sentinelToBase64, writable: true, enumerable: false, configurable: true })
  Object.defineProperty(Uint8Array, 'fromBase64', { value: native.fromBase64 ?? sentinelFromBase64, writable: true, enumerable: false, configurable: true })
  const expectedToHex = Uint8Array.prototype.toHex
  const expectedFromHex = Uint8Array.fromHex
  const expectedToBase64 = Uint8Array.prototype.toBase64
  const expectedFromBase64 = Uint8Array.fromBase64
  // A second copy of the module, loaded while the built-ins exist.
  await import(new URL('../../src/web/fallbacks.ts?again', import.meta.url).href)
  assert.equal(Promise.withResolvers, native.withResolvers)
  assert.equal(AbortSignal.any, native.any)
  assert.equal(URL.canParse, native.canParse)
  assert.equal(Uint8Array.prototype.toHex, expectedToHex)
  assert.equal(Uint8Array.fromHex, expectedFromHex)
  assert.equal(Uint8Array.prototype.toBase64, expectedToBase64)
  assert.equal(Uint8Array.fromBase64, expectedFromBase64)
})
