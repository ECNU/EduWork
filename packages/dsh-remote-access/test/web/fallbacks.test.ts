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
  setFromHex: Uint8Array.prototype.setFromHex,
  toBase64: Uint8Array.prototype.toBase64,
  fromBase64: Uint8Array.fromBase64,
  setFromBase64: Uint8Array.prototype.setFromBase64,
}
Reflect.deleteProperty(Promise, 'withResolvers')
Reflect.deleteProperty(AbortSignal, 'any')
Reflect.deleteProperty(URL, 'canParse')
Reflect.deleteProperty(Uint8Array.prototype, 'toHex')
Reflect.deleteProperty(Uint8Array, 'fromHex')
Reflect.deleteProperty(Uint8Array.prototype, 'setFromHex')
Reflect.deleteProperty(Uint8Array.prototype, 'toBase64')
Reflect.deleteProperty(Uint8Array, 'fromBase64')
Reflect.deleteProperty(Uint8Array.prototype, 'setFromBase64')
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

test('Uint8Array hex methods roundtrip empty buffers, full 0..255 bytes, large chunked buffers, uppercase input and subarrays', () => {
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

  // Exercise chunked toHex path (> 4096 bytes).
  const large = Uint8Array.from({ length: 9001 }, (_, i) => (i * 37) & 0xff)
  const largeHex = large.toHex()
  assert.equal(largeHex.length, 9001 * 2)
  assert.deepEqual(Uint8Array.fromHex(largeHex), large)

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

test('Uint8Array base64 methods support standard/base64url alphabets, padding, whitespace, large buffers and lastChunkHandling', () => {
  assert.equal(new Uint8Array(0).toBase64(), '')
  assert.equal(new Uint8Array(0).toBase64({ alphabet: 'base64url', omitPadding: true }), '')
  assert.deepEqual(Uint8Array.fromBase64(''), new Uint8Array(0))
  assert.deepEqual(Uint8Array.fromBase64(' \t\r\n\f '), new Uint8Array(0))

  const all = Uint8Array.from({ length: 256 }, (_, byte) => byte)
  const std = all.toBase64()
  assert.ok(std.includes('+') && std.includes('/'))
  const decodedAll = Uint8Array.fromBase64(std)
  assert.deepEqual(decodedAll, all)
  assert.equal(decodedAll.buffer.byteLength, decodedAll.byteLength)
  assert.deepEqual(Uint8Array.fromBase64(std, { lastChunkHandling: 'strict' }), all)

  // Exercise chunked toBase64 path (> 3072 bytes) across 0/1/2 remainder byte lengths.
  for (const size of [6144, 6145, 6146]) {
    const large = Uint8Array.from({ length: size }, (_, i) => (i * 53 + 11) & 0xff)
    const encoded = large.toBase64()
    const roundtrip = Uint8Array.fromBase64(encoded, { lastChunkHandling: 'strict' })
    assert.deepEqual(roundtrip, large)
    assert.equal(roundtrip.buffer.byteLength, size)
  }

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
  for (const invalid of ['!', '=', 'A=', 'A', 'Zm9vA', 'Zg=', 'Zg===', 'Zg==a', 'Zm8==', '!!!!', '-_==', 'Zm9v\v', 'Zm9v\u00A0']) {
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

test('Uint8Array.prototype.setFromHex and setFromBase64 follow ES2025 capacity, read/written and partial-write semantics', () => {
  const hexExact = new Uint8Array(3)
  assert.deepEqual(hexExact.setFromHex('0a1B'), { read: 4, written: 2 })
  assert.deepEqual([...hexExact], [0x0a, 0x1b, 0])

  // Stops at capacity without validating unconsumed trailing characters.
  const hexCap1 = new Uint8Array(1)
  assert.deepEqual(hexCap1.setFromHex('abzz'), { read: 2, written: 1 })
  assert.deepEqual([...hexCap1], [0xab])

  // Odd length always throws SyntaxError, even on 0-length target.
  assert.throws(() => new Uint8Array(0).setFromHex('abc'), SyntaxError)
  assert.throws(() => new Uint8Array(1).setFromHex('abc'), SyntaxError)

  // Writes decoded prefix bytes before throwing SyntaxError on bad hex pair.
  const hexPartial = new Uint8Array(2)
  assert.throws(() => hexPartial.setFromHex('abzz'), SyntaxError)
  assert.deepEqual([...hexPartial], [0xab, 0])

  // setFromBase64 capacity and chunk boundaries.
  const b64Cap2Of3 = new Uint8Array(2)
  assert.deepEqual(b64Cap2Of3.setFromBase64('QUJD'), { read: 0, written: 0 })
  assert.deepEqual([...b64Cap2Of3], [0, 0])
  assert.deepEqual(b64Cap2Of3.setFromBase64('QUJD!!!'), { read: 0, written: 0 })

  const b64Cap3Of6 = new Uint8Array(3)
  assert.deepEqual(b64Cap3Of6.setFromBase64('QUJD  REVG  '), { read: 4, written: 3 })
  assert.deepEqual([...b64Cap3Of6], [65, 66, 67])

  const b64Cap3TrailWs = new Uint8Array(3)
  assert.deepEqual(b64Cap3TrailWs.setFromBase64('QUJD   '), { read: 7, written: 3 })
  assert.deepEqual([...b64Cap3TrailWs], [65, 66, 67])

  const b64Cap3TrailBad = new Uint8Array(3)
  assert.throws(() => b64Cap3TrailBad.setFromBase64('QUJD!!!'), SyntaxError)
  assert.deepEqual([...b64Cap3TrailBad], [65, 66, 67])

  const b64Cap0 = new Uint8Array(0)
  assert.deepEqual(b64Cap0.setFromBase64('!!!'), { read: 0, written: 0 })
  assert.deepEqual(b64Cap0.setFromBase64('   '), { read: 0, written: 0 })

  const b64StopPartial = new Uint8Array(10)
  assert.deepEqual(b64StopPartial.setFromBase64('QUJD  RQ', { lastChunkHandling: 'stop-before-partial' }), { read: 4, written: 3 })
  assert.deepEqual(b64StopPartial.setFromBase64('QUJD RQ=', { lastChunkHandling: 'stop-before-partial' }), { read: 4, written: 3 })

  const b64PartialPad = new Uint8Array(2)
  assert.deepEqual(b64PartialPad.setFromBase64('QUI='), { read: 4, written: 2 })
  assert.deepEqual([...b64PartialPad], [65, 66])
  assert.deepEqual(new Uint8Array(1).setFromBase64('QUI='), { read: 0, written: 0 })
  assert.deepEqual(new Uint8Array(1).setFromBase64('QQ  '), { read: 4, written: 1 })
  assert.deepEqual(new Uint8Array(1).setFromBase64('QQ==  '), { read: 6, written: 1 })
  assert.throws(() => new Uint8Array(1).setFromBase64('QQ==QQ=='), SyntaxError)

  const b64StrictPartial = new Uint8Array(4)
  assert.throws(() => b64StrictPartial.setFromBase64('QUJD QR==', { lastChunkHandling: 'strict' }), SyntaxError)
  assert.deepEqual([...b64StrictPartial], [65, 66, 67, 0])

  // Strict non-zero padding bits reject even when remaining buffer capacity is smaller than the final chunk.
  assert.throws(() => new Uint8Array(1).setFromBase64('Zm9=', { lastChunkHandling: 'strict' }), SyntaxError)
  const b64StrictCap3 = new Uint8Array(3)
  assert.throws(() => b64StrictCap3.setFromBase64('QUJDZh==', { lastChunkHandling: 'strict' }), SyntaxError)
  assert.deepEqual([...b64StrictCap3], [65, 66, 67])

  // Option properties are read once per call (observable via getters).
  let alphabetReads = 0, handlingReads = 0
  new Uint8Array([0x66]).toBase64({ get alphabet() { alphabetReads++; return 'base64url' as const } })
  assert.equal(alphabetReads, 1)
  alphabetReads = 0
  Uint8Array.fromBase64('Zg==', {
    get alphabet() { alphabetReads++; return 'base64' as const },
    get lastChunkHandling() { handlingReads++; return 'strict' as const },
  })
  assert.equal(alphabetReads, 1)
  assert.equal(handlingReads, 1)

  assert.throws(() => new Uint8Array(2).setFromHex(123 as unknown as string), TypeError)
  assert.throws(() => new Uint8Array(2).setFromBase64(123 as unknown as string), TypeError)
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
    assert.throws(() => Uint8Array.prototype.setFromHex.call(receiver as never, '00'), TypeError)
    assert.throws(() => Uint8Array.prototype.toBase64.call(receiver as never), TypeError)
    assert.throws(() => Uint8Array.prototype.setFromBase64.call(receiver as never, 'AA=='), TypeError)
  }

  const crossRealm = vm.runInNewContext('new Uint8Array([0xab, 0xcd])') as Uint8Array
  assert.equal(crossRealm instanceof Uint8Array, false)
  assert.equal(Uint8Array.prototype.toHex.call(crossRealm), 'abcd')
  assert.equal(Uint8Array.prototype.toBase64.call(crossRealm), 'q80=')
  assert.deepEqual(Uint8Array.prototype.setFromHex.call(crossRealm, '1234'), { read: 4, written: 2 })
  assert.equal(Uint8Array.prototype.toHex.call(crossRealm), '1234')
  assert.deepEqual(Uint8Array.prototype.setFromBase64.call(crossRealm, 'q80='), { read: 4, written: 2 })
  assert.equal(Uint8Array.prototype.toHex.call(crossRealm), 'abcd')

  const buffer = new ArrayBuffer(4)
  const view = new Uint8Array(buffer)
  buffer.transfer()
  assert.throws(() => view.toHex(), TypeError)
  assert.throws(() => view.setFromHex('00'), TypeError)
  assert.throws(() => view.toBase64(), TypeError)
  assert.throws(() => view.setFromBase64('AA=='), TypeError)

  const resizable = new ArrayBuffer(10, { maxByteLength: 20 })
  const oobView = new Uint8Array(resizable, 4, 4)
  resizable.resize(2)
  assert.throws(() => oobView.toHex(), TypeError)
  assert.throws(() => oobView.setFromHex('00'), TypeError)
  assert.throws(() => oobView.toBase64(), TypeError)
  assert.throws(() => oobView.setFromBase64('AA=='), TypeError)

  const shrinkDuringOpts = new ArrayBuffer(10, { maxByteLength: 20 })
  const shrinkView = new Uint8Array(shrinkDuringOpts, 4, 4)
  assert.throws(() => shrinkView.toBase64({
    get omitPadding() {
      shrinkDuringOpts.resize(2)
      return false
    },
  }), TypeError)

  const shrinkDuringSetOpts = new ArrayBuffer(10, { maxByteLength: 20 })
  const shrinkSetView = new Uint8Array(shrinkDuringSetOpts, 4, 4)
  assert.throws(() => shrinkSetView.setFromBase64('AQ==', {
    get lastChunkHandling() {
      shrinkDuringSetOpts.resize(2)
      return 'loose' as const
    },
  }), TypeError)

  for (const [target, name, expectedLength] of [
    [Uint8Array.prototype, 'toHex', 0],
    [Uint8Array, 'fromHex', 1],
    [Uint8Array.prototype, 'setFromHex', 1],
    [Uint8Array.prototype, 'toBase64', 0],
    [Uint8Array, 'fromBase64', 1],
    [Uint8Array.prototype, 'setFromBase64', 1],
  ] as const) {
    const desc = Object.getOwnPropertyDescriptor(target, name)
    assert.ok(desc !== undefined)
    assert.equal(desc.writable, true)
    assert.equal(desc.enumerable, false)
    assert.equal(desc.configurable, true)
    assert.equal((desc.value as { length: number }).length, expectedLength)
  }
})

test('installFallbacks serializes cleanly for isolated Worker realms and propagates only to tracked JS Blob workers while keeping URL-backed workers untouched', async () => {
  const sandbox = vm.createContext({
    Promise: class SandboxPromise<T> extends Promise<T> {},
    AbortController,
    AbortSignal: class SandboxAbortSignal {},
    URL: class SandboxURL extends URL {},
  })
  const result = vm.runInContext(`(() => {
    delete Uint8Array.prototype.toHex
    delete Uint8Array.fromHex
    delete Uint8Array.prototype.setFromHex
    delete Uint8Array.prototype.toBase64
    delete Uint8Array.fromBase64
    delete Uint8Array.prototype.setFromBase64
    const installed = (${installFallbacks.toString()})()
    const bytes = Uint8Array.fromHex('deadbeef')
    const dst = new Uint8Array(2)
    const setHex = dst.setFromHex('cafe')
    const setB64 = dst.setFromBase64('q80=')
    return {
      installed,
      hex: bytes.toHex(),
      b64url: bytes.toBase64({ alphabet: 'base64url', omitPadding: true }),
      roundtrip: Uint8Array.fromBase64('3q2-7w', { alphabet: 'base64url' }).toHex(),
      setOk: setHex.written === 2 && setB64.written === 2 && dst.toHex() === 'abcd',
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
    setOk: true,
    hasWithResolvers: true,
    hasCanParse: true,
    secondRunInstalled: false,
  })

  const origWorker = Reflect.get(globalThis, 'Worker')
  const origLocation = Reflect.get(globalThis, 'location')
  const origCreate = URL.createObjectURL
  const origRevoke = URL.revokeObjectURL
  const created = new Map<string, Blob>()
  const revoked: string[] = []
  const launched: { scriptURL: string | URL; url: string; options?: WorkerOptions }[] = []
  let failNextConstruct = false
  let seq = 0
  class FakeWorker {
    readonly url: string
    readonly options?: WorkerOptions
    constructor(url: string | URL, options?: WorkerOptions) {
      if (failNextConstruct) {
        failNextConstruct = false
        throw new Error('worker launch rejected')
      }
      this.url = String(url)
      this.options = options
      launched.push({ scriptURL: url, url: this.url, options })
    }
  }
  try {
    Reflect.set(globalThis, 'Worker', FakeWorker)
    Reflect.set(globalThis, 'location', { href: 'https://remote.example.edu/h/host1/app/', origin: 'https://remote.example.edu' })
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

    // Module JS Blob worker is wrapped and derived URL is revoked on revokeObjectURL.
    const modUrl = URL.createObjectURL(new Blob(['console.log("pdf-worker")'], { type: 'text/javascript; charset=utf-8' }))
    const modWorker = new Worker(modUrl, { type: 'module', name: 'dsh-pdf' })
    assert.ok(modWorker instanceof FakeWorker)
    assert.notEqual(launched[0]!.url, modUrl)
    const modSource = await created.get(launched[0]!.url)!.text()
    assert.match(modSource, /^import "blob:test\/\d+";\nconsole\.log\("pdf-worker"\)$/)

    // Classic untyped Blob worker runs the fallback prelude and loads the original
    // Blob separately via importScripts so its directive prologue ("use strict") stays intact.
    const classicUrl = URL.createObjectURL(new Blob(['"use strict"; self.postMessage(1)']))
    new Worker(classicUrl)
    const classicSource = await created.get(launched[1]!.url)!.text()
    const importMatch = /importScripts\("(blob:test\/\d+)"\)/.exec(classicSource)
    assert.ok(classicSource.includes('toHex') && importMatch !== null)
    const classicScriptUrl = importMatch[1]!
    assert.equal(await created.get(classicScriptUrl)!.text(), '"use strict"; self.postMessage(1)')
    assert.ok(classicSource.includes(`finally{if(r)r(${JSON.stringify(classicScriptUrl)})}`))
    // Immediate main-thread revocation revokes the caller URL and bootstrap URL without
    // revoking classicScriptUrl prematurely (the worker revokes classicScriptUrl in finally).
    URL.revokeObjectURL(classicUrl)
    assert.ok(revoked.includes(classicUrl))
    assert.ok(revoked.includes(launched[1]!.url))
    assert.equal(revoked.includes(classicScriptUrl), false)

    // Non-JS media/PDF Blobs are NOT tracked in trackedBlobs (prevents RAM retention).
    const pdfBlobUrl = URL.createObjectURL(new Blob(['%PDF-1.4'], { type: 'application/pdf' }))
    const imgBlobUrl = URL.createObjectURL(new Blob([new Uint8Array(8)], { type: 'image/png' }))
    new Worker(pdfBlobUrl)
    assert.equal(launched[2]!.url, pdfBlobUrl)
    new Worker(imgBlobUrl)
    assert.equal(launched[3]!.url, imgBlobUrl)

    // Same-origin HTTP(S) workers (module & classic, string & URL) pass through untouched
    // so relative importScripts('./dep.js'), import './dep.mjs', fetch('./data') and self.location stay intact.
    new Worker('./assets/pdf.worker.mjs', { type: 'module' })
    assert.equal(launched[4]!.scriptURL, './assets/pdf.worker.mjs')
    assert.equal(launched[4]!.url, './assets/pdf.worker.mjs')

    new Worker('/workers/legacy.js')
    assert.equal(launched[5]!.scriptURL, '/workers/legacy.js')
    assert.equal(launched[5]!.url, '/workers/legacy.js')

    const sameOriginUrlObj = new URL('/workers/relative.js', 'https://remote.example.edu/')
    new Worker(sameOriginUrlObj)
    assert.equal(launched[6]!.scriptURL, sameOriginUrlObj)

    // Cross-origin worker URLs also pass through untouched.
    new Worker('https://cdn.other.edu/plain-worker.js')
    assert.equal(launched[7]!.url, 'https://cdn.other.edu/plain-worker.js')

    // URL instance wrapping a tracked JS Blob URL is still wrapped, and failed construction revokes both derived Blob URLs.
    const urlObjBlob = URL.createObjectURL(new Blob(['self.postMessage("ok")'], { type: 'text/javascript' }))
    const revokedBeforeFail = revoked.length
    failNextConstruct = true
    assert.throws(() => new Worker(new URL(urlObjBlob)), /worker launch rejected/)
    assert.equal(revoked.length - revokedBeforeFail, 2, 'failed classic construction revokes bootstrap and script Blob URLs')
    new Worker(new URL(urlObjBlob))
    assert.notEqual(launched[8]!.url, urlObjBlob)

    // Bounded FIFO cap evicts oldest unrevoked JS Blob URLs (> 64).
    const firstCapped = URL.createObjectURL(new Blob(['self.first = 1'], { type: 'application/javascript' }))
    for (let i = 0; i < 65; i++) {
      URL.createObjectURL(new Blob([`self.n = ${i}`], { type: 'application/javascript' }))
    }
    new Worker(firstCapped)
    assert.equal(launched[9]!.url, firstCapped, 'oldest JS Blob beyond FIFO cap was evicted')

    URL.revokeObjectURL(modUrl)
    assert.ok(revoked.includes(modUrl))
    assert.ok(revoked.includes(launched[0]!.url))

    // URL.revokeObjectURL coerces non-string URL objects, and Worker preserves constructor/subclass semantics.
    URL.revokeObjectURL(new URL(urlObjBlob) as unknown as string)
    assert.ok(revoked.includes(launched[8]!.url))
    assert.equal(Worker.length, 1)
    assert.throws(() => (Worker as unknown as (u: string) => unknown)('/workers/legacy.js'), TypeError)
    class SubWorker extends Worker {}
    const sub = new SubWorker('/workers/sub.js')
    assert.ok(sub instanceof SubWorker && sub instanceof FakeWorker)
  } finally {
    if (origWorker === undefined) Reflect.deleteProperty(globalThis, 'Worker')
    else Reflect.set(globalThis, 'Worker', origWorker)
    if (origLocation === undefined) Reflect.deleteProperty(globalThis, 'location')
    else Reflect.set(globalThis, 'location', origLocation)
    URL.createObjectURL = origCreate
    URL.revokeObjectURL = origRevoke
  }
})

test('a browser\'s own built-ins are kept', async () => {
  const sentinelToHex = function toHex(): string { return 'native-hex' }
  const sentinelFromHex = function fromHex(): Uint8Array<ArrayBuffer> { return new Uint8Array([1]) }
  const sentinelSetFromHex = function setFromHex(): { read: number; written: number } { return { read: 0, written: 0 } }
  const sentinelToBase64 = function toBase64(): string { return 'native-b64' }
  const sentinelFromBase64 = function fromBase64(): Uint8Array<ArrayBuffer> { return new Uint8Array([2]) }
  const sentinelSetFromBase64 = function setFromBase64(): { read: number; written: number } { return { read: 0, written: 0 } }
  Object.assign(Promise, { withResolvers: native.withResolvers })
  Object.assign(AbortSignal, { any: native.any })
  Object.assign(URL, { canParse: native.canParse })
  Object.defineProperty(Uint8Array.prototype, 'toHex', { value: native.toHex ?? sentinelToHex, writable: true, enumerable: false, configurable: true })
  Object.defineProperty(Uint8Array, 'fromHex', { value: native.fromHex ?? sentinelFromHex, writable: true, enumerable: false, configurable: true })
  Object.defineProperty(Uint8Array.prototype, 'setFromHex', { value: native.setFromHex ?? sentinelSetFromHex, writable: true, enumerable: false, configurable: true })
  Object.defineProperty(Uint8Array.prototype, 'toBase64', { value: native.toBase64 ?? sentinelToBase64, writable: true, enumerable: false, configurable: true })
  Object.defineProperty(Uint8Array, 'fromBase64', { value: native.fromBase64 ?? sentinelFromBase64, writable: true, enumerable: false, configurable: true })
  Object.defineProperty(Uint8Array.prototype, 'setFromBase64', { value: native.setFromBase64 ?? sentinelSetFromBase64, writable: true, enumerable: false, configurable: true })
  const expectedToHex = Uint8Array.prototype.toHex
  const expectedFromHex = Uint8Array.fromHex
  const expectedSetFromHex = Uint8Array.prototype.setFromHex
  const expectedToBase64 = Uint8Array.prototype.toBase64
  const expectedFromBase64 = Uint8Array.fromBase64
  const expectedSetFromBase64 = Uint8Array.prototype.setFromBase64
  // A second copy of the module, loaded while the built-ins exist.
  await import(new URL('../../src/web/fallbacks.ts?again', import.meta.url).href)
  assert.equal(Promise.withResolvers, native.withResolvers)
  assert.equal(AbortSignal.any, native.any)
  assert.equal(URL.canParse, native.canParse)
  assert.equal(Uint8Array.prototype.toHex, expectedToHex)
  assert.equal(Uint8Array.fromHex, expectedFromHex)
  assert.equal(Uint8Array.prototype.setFromHex, expectedSetFromHex)
  assert.equal(Uint8Array.prototype.toBase64, expectedToBase64)
  assert.equal(Uint8Array.fromBase64, expectedFromBase64)
  assert.equal(Uint8Array.prototype.setFromBase64, expectedSetFromBase64)
})
