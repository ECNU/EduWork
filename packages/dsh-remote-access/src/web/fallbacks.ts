/**
 * Built-ins that this client and DSH's client call without checking for them,
 * but that older browsers lack (Safari before iOS 17.4 / 18.4, Chromium before
 * 133); the web client otherwise runs from iOS 16.4 (the Service Worker's
 * DecompressionStream). Where the browser lacks one, install an equivalent
 * built from older ones. The loader page and the preamble import this before
 * anything else, so it runs ahead of every caller in both realms, DSH's own
 * scripts included. When any fallback had to be installed, Blob-backed
 * dedicated Web Workers created via `URL.createObjectURL` (such as DSH's
 * `dsh-pdf`, `dsh-excel` and `dsh-file-upload` workers) receive the same
 * fallback prelude before their own code runs, while URL-backed workers keep
 * their original script URL and relative import/fetch semantics untouched.
 */

export interface Uint8ArrayToBase64Options {
  alphabet?: 'base64' | 'base64url'
  omitPadding?: boolean
}

export interface Uint8ArrayFromBase64Options {
  alphabet?: 'base64' | 'base64url'
  lastChunkHandling?: 'loose' | 'strict' | 'stop-before-partial'
}

export interface Uint8ArraySetResult {
  read: number
  written: number
}

declare global {
  interface Uint8Array<TArrayBuffer extends ArrayBufferLike = ArrayBufferLike> {
    toHex(): string
    toBase64(options?: Uint8ArrayToBase64Options): string
    setFromHex(string: string): Uint8ArraySetResult
    setFromBase64(string: string, options?: Uint8ArrayFromBase64Options): Uint8ArraySetResult
  }
  interface Uint8ArrayConstructor {
    fromHex(string: string): Uint8Array<ArrayBuffer>
    fromBase64(string: string, options?: Uint8ArrayFromBase64Options): Uint8Array<ArrayBuffer>
  }
}

/**
 * Self-contained installer (zero outer closures) so its source can also be
 * serialized into dedicated Web Workers when the browser lacks any of these
 * built-ins. Returns true if at least one fallback was installed.
 */
export function installFallbacks(): boolean {
  let installed = false

  // Safari 17.4.
  if (typeof Promise.withResolvers !== 'function') {
    installed = true
    Promise.withResolvers = <T>(): PromiseWithResolvers<T> => {
      let resolve!: (value: T | PromiseLike<T>) => void, reject!: (reason?: unknown) => void
      const promise = new Promise<T>((res, rej) => {
        resolve = res
        reject = rej
      })
      return { promise, resolve, reject }
    }
  }

  // Safari 17.4. Unlike the native one, the result stays referenced by its sources' listeners until one of them aborts.
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any !== 'function') {
    installed = true
    AbortSignal.any = (signals: Iterable<AbortSignal>): AbortSignal => {
      const sources = [...signals], controller = new AbortController()
      const aborted = sources.find(signal => signal.aborted)
      if (aborted !== undefined) {
        controller.abort(aborted.reason)
        return controller.signal
      }
      const onAbort = (event: Event): void => {
        for (const signal of sources) signal.removeEventListener('abort', onAbort)
        controller.abort((event.target as AbortSignal).reason)
      }
      for (const signal of sources) signal.addEventListener('abort', onAbort)
      return controller.signal
    }
  }

  // Safari 17.
  if (typeof URL !== 'undefined' && typeof URL.canParse !== 'function') {
    installed = true
    URL.canParse = (url: string | URL, base?: string | URL): boolean => {
      try {
        new URL(url, base)
        return true
      } catch {
        return false
      }
    }
  }

  // Safari 18.4, Chromium 133 (ES2025). Needed by pdfjs-dist in document preview (both window and dsh-pdf worker).
  const needsHexOrBase64 =
    typeof Uint8Array.prototype.toHex !== 'function'
    || typeof Uint8Array.fromHex !== 'function'
    || typeof Uint8Array.prototype.setFromHex !== 'function'
    || typeof Uint8Array.prototype.toBase64 !== 'function'
    || typeof Uint8Array.fromBase64 !== 'function'
    || typeof Uint8Array.prototype.setFromBase64 !== 'function'

  if (needsHexOrBase64) {
    const HEX_BYTES = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, '0'))
    const BASE64_STANDARD = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
    const BASE64_URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
    const HEX_CHUNK_BYTES = 4096
    const BASE64_CHUNK_BYTES = 3072

    const buildBase64Map = (alphabet: string): Int8Array => {
      const map = new Int8Array(128).fill(-1)
      for (let i = 0; i < alphabet.length; i++) map[alphabet.charCodeAt(i)] = i
      return map
    }

    const BASE64_STANDARD_MAP = buildBase64Map(BASE64_STANDARD)
    const BASE64_URL_MAP = buildBase64Map(BASE64_URL)

    const TYPED_ARRAY_PROTO = Object.getPrototypeOf(Uint8Array.prototype) as object
    const typedArrayTag = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, Symbol.toStringTag)!.get as (this: unknown) => string | undefined
    const typedArrayLength = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, 'length')!.get as (this: Uint8Array) => number
    const typedArrayAt = Uint8Array.prototype.at

    const assertUint8Array = (value: unknown, method: string): Uint8Array => {
      if (typedArrayTag.call(value) !== 'Uint8Array') {
        throw new TypeError(`Uint8Array.prototype.${method} requires a Uint8Array receiver`)
      }
      return value as Uint8Array
    }

    const assertAttached = (bytes: Uint8Array): number => {
      typedArrayAt.call(bytes, 0)
      return typedArrayLength.call(bytes)
    }

    const getOptions = (options: unknown): Record<string, unknown> => {
      if (options === undefined) return {}
      if (options === null || (typeof options !== 'object' && typeof options !== 'function')) {
        throw new TypeError('Options must be an object')
      }
      return options as Record<string, unknown>
    }

    const parseBase64DecodeOptions = (options: unknown): {
      alphabet: 'base64' | 'base64url'
      lastChunkHandling: 'loose' | 'strict' | 'stop-before-partial'
    } => {
      const opts = getOptions(options)
      const rawAlphabet = opts.alphabet
      const alphabet = rawAlphabet === undefined ? 'base64' : rawAlphabet
      if (alphabet !== 'base64' && alphabet !== 'base64url') {
        throw new TypeError(`Invalid base64 alphabet: ${String(alphabet)}`)
      }
      const rawHandling = opts.lastChunkHandling
      const lastChunkHandling = rawHandling === undefined ? 'loose' : rawHandling
      if (lastChunkHandling !== 'loose' && lastChunkHandling !== 'strict' && lastChunkHandling !== 'stop-before-partial') {
        throw new TypeError(`Invalid lastChunkHandling: ${String(lastChunkHandling)}`)
      }
      return { alphabet, lastChunkHandling }
    }

    const hexNibble = (code: number): number => {
      if (code >= 0x30 && code <= 0x39) return code - 0x30
      if (code >= 0x41 && code <= 0x46) return code - 0x37
      if (code >= 0x61 && code <= 0x66) return code - 0x57
      return -1
    }

    const isAsciiWhitespace = (code: number): boolean =>
      code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d

    const decodeHexInto = (string: string, target: Uint8Array, maxLength: number): Uint8ArraySetResult => {
      if (string.length % 2 !== 0) throw new SyntaxError('Hex string must have an even length')
      const limit = Math.min(maxLength, string.length / 2)
      let written = 0
      for (; written < limit; written++) {
        const hi = hexNibble(string.charCodeAt(written * 2))
        const lo = hexNibble(string.charCodeAt(written * 2 + 1))
        if (hi < 0 || lo < 0) throw new SyntaxError('Invalid hexadecimal character')
        target[written] = (hi << 4) | lo
      }
      return { read: written * 2, written }
    }

    const decodeBase64Into = (
      string: string,
      alphabet: 'base64' | 'base64url',
      lastChunkHandling: 'loose' | 'strict' | 'stop-before-partial',
      target: Uint8Array,
      maxLength: number,
    ): Uint8ArraySetResult => {
      if (maxLength === 0) return { read: 0, written: 0 }
      const map = alphabet === 'base64' ? BASE64_STANDARD_MAP : BASE64_URL_MAP
      const chunk = [0, 0, 0, 0]
      let chunkLength = 0
      const length = string.length
      let index = 0
      let read = 0
      let written = 0

      const skipWhitespace = (): void => {
        while (index < length && isAsciiWhitespace(string.charCodeAt(index))) index++
      }

      while (true) {
        skipWhitespace()
        if (index >= length) break
        const code = string.charCodeAt(index++)
        if (code === 0x3d /* '=' */) {
          if (chunkLength < 2) throw new SyntaxError('Unexpected base64 padding')
          if (chunkLength === 2) {
            skipWhitespace()
            if (index >= length) {
              if (lastChunkHandling === 'stop-before-partial') return { read, written }
              throw new SyntaxError('Incomplete base64 padding')
            }
            if (string.charCodeAt(index++) !== 0x3d) throw new SyntaxError('Incomplete base64 padding')
          }
          skipWhitespace()
          if (index < length) throw new SyntaxError('Unexpected data after base64 padding')
          if (lastChunkHandling === 'strict') {
            if (chunkLength === 2 && (chunk[1]! & 0x0f) !== 0) {
              throw new SyntaxError('Non-zero padding bits in strict base64 decoding')
            }
            if (chunkLength === 3 && (chunk[2]! & 0x03) !== 0) {
              throw new SyntaxError('Non-zero padding bits in strict base64 decoding')
            }
          }
          const need = chunkLength === 2 ? 1 : 2
          if (maxLength - written < need) return { read, written }
          if (chunkLength === 2) {
            target[written++] = (chunk[0]! << 2) | (chunk[1]! >> 4)
          } else {
            target[written++] = (chunk[0]! << 2) | (chunk[1]! >> 4)
            target[written++] = ((chunk[1]! & 0x0f) << 4) | (chunk[2]! >> 2)
          }
          return { read: length, written }
        }
        const value = code < 128 ? map[code]! : -1
        if (value < 0) throw new SyntaxError('Invalid base64 character')
        chunk[chunkLength++] = value
        if (chunkLength === 4) {
          if (maxLength - written < 3) return { read, written }
          target[written++] = (chunk[0]! << 2) | (chunk[1]! >> 4)
          target[written++] = ((chunk[1]! & 0x0f) << 4) | (chunk[2]! >> 2)
          target[written++] = ((chunk[2]! & 0x03) << 6) | chunk[3]!
          read = index
          chunkLength = 0
        }
      }

      if (chunkLength > 0) {
        if (lastChunkHandling === 'stop-before-partial') return { read, written }
        if (chunkLength === 1 || lastChunkHandling === 'strict') throw new SyntaxError('Invalid final base64 chunk')
        const need = chunkLength === 2 ? 1 : 2
        if (maxLength - written < need) return { read, written }
        if (chunkLength === 2) {
          target[written++] = (chunk[0]! << 2) | (chunk[1]! >> 4)
        } else {
          target[written++] = (chunk[0]! << 2) | (chunk[1]! >> 4)
          target[written++] = ((chunk[1]! & 0x0f) << 4) | (chunk[2]! >> 2)
        }
      }

      return { read: length, written }
    }

    function toHex(this: Uint8Array): string {
      const bytes = assertUint8Array(this, 'toHex')
      const length = assertAttached(bytes)
      if (length <= HEX_CHUNK_BYTES) {
        let result = ''
        for (let i = 0; i < length; i++) result += HEX_BYTES[bytes[i]!]!
        return result
      }
      const parts: string[] = []
      for (let start = 0; start < length; start += HEX_CHUNK_BYTES) {
        const end = Math.min(start + HEX_CHUNK_BYTES, length)
        let chunk = ''
        for (let i = start; i < end; i++) chunk += HEX_BYTES[bytes[i]!]!
        parts.push(chunk)
      }
      return parts.join('')
    }

    function fromHex(string: string): Uint8Array<ArrayBuffer> {
      if (typeof string !== 'string') throw new TypeError('Uint8Array.fromHex requires a string')
      if (string.length % 2 !== 0) throw new SyntaxError('Hex string must have an even length')
      const bytes = new Uint8Array(string.length / 2)
      decodeHexInto(string, bytes, bytes.length)
      return bytes
    }

    function setFromHex(this: Uint8Array, string: string): Uint8ArraySetResult {
      const bytes = assertUint8Array(this, 'setFromHex')
      if (typeof string !== 'string') throw new TypeError('Uint8Array.prototype.setFromHex requires a string')
      const maxLength = assertAttached(bytes)
      return decodeHexInto(string, bytes, maxLength)
    }

    function toBase64(this: Uint8Array, options: Uint8ArrayToBase64Options | undefined = undefined): string {
      const bytes = assertUint8Array(this, 'toBase64')
      const opts = getOptions(options)
      const rawAlphabet = opts.alphabet
      const alphabet = rawAlphabet === undefined ? 'base64' : rawAlphabet
      if (alphabet !== 'base64' && alphabet !== 'base64url') {
        throw new TypeError(`Invalid base64 alphabet: ${String(alphabet)}`)
      }
      const omitPadding = Boolean(opts.omitPadding)
      const length = assertAttached(bytes)
      const table = alphabet === 'base64' ? BASE64_STANDARD : BASE64_URL

      const encodeTail = (start: number): string => {
        const remaining = length - start
        if (remaining === 1) {
          const b0 = bytes[start]!
          return table[b0 >> 2]! + table[(b0 & 3) << 4]! + (omitPadding ? '' : '==')
        }
        if (remaining === 2) {
          const b0 = bytes[start]!, b1 = bytes[start + 1]!
          return table[b0 >> 2]! + table[((b0 & 3) << 4) | (b1 >> 4)]! + table[(b1 & 15) << 2]! + (omitPadding ? '' : '=')
        }
        return ''
      }

      if (length <= BASE64_CHUNK_BYTES) {
        let result = ''
        let i = 0
        for (; i + 2 < length; i += 3) {
          const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!
          result += table[(n >> 18) & 63]! + table[(n >> 12) & 63]! + table[(n >> 6) & 63]! + table[n & 63]!
        }
        return result + encodeTail(i)
      }

      const parts: string[] = []
      const fullEnd = length - (length % 3)
      for (let start = 0; start < fullEnd; start += BASE64_CHUNK_BYTES) {
        const end = Math.min(start + BASE64_CHUNK_BYTES, fullEnd)
        let chunk = ''
        for (let i = start; i < end; i += 3) {
          const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!
          chunk += table[(n >> 18) & 63]! + table[(n >> 12) & 63]! + table[(n >> 6) & 63]! + table[n & 63]!
        }
        parts.push(chunk)
      }
      const tail = encodeTail(fullEnd)
      if (tail.length > 0) parts.push(tail)
      return parts.join('')
    }

    function fromBase64(string: string, options: Uint8ArrayFromBase64Options | undefined = undefined): Uint8Array<ArrayBuffer> {
      if (typeof string !== 'string') throw new TypeError('Uint8Array.fromBase64 requires a string')
      const { alphabet, lastChunkHandling } = parseBase64DecodeOptions(options)
      const capacity = Math.floor((string.length * 3) / 4)
      const buffer = new Uint8Array(capacity)
      const { written } = decodeBase64Into(string, alphabet, lastChunkHandling, buffer, Infinity)
      return written === capacity ? buffer : buffer.slice(0, written)
    }

    function setFromBase64(
      this: Uint8Array,
      string: string,
      options: Uint8ArrayFromBase64Options | undefined = undefined,
    ): Uint8ArraySetResult {
      const bytes = assertUint8Array(this, 'setFromBase64')
      if (typeof string !== 'string') throw new TypeError('Uint8Array.prototype.setFromBase64 requires a string')
      const { alphabet, lastChunkHandling } = parseBase64DecodeOptions(options)
      const maxLength = assertAttached(bytes)
      return decodeBase64Into(string, alphabet, lastChunkHandling, bytes, maxLength)
    }

    const defineIfMissing = (target: object, name: string, value: (...args: never[]) => unknown): void => {
      if (typeof Reflect.get(target, name) === 'function') return
      installed = true
      Object.defineProperty(target, name, { value, writable: true, enumerable: false, configurable: true })
    }

    defineIfMissing(Uint8Array.prototype, 'toHex', toHex)
    defineIfMissing(Uint8Array, 'fromHex', fromHex)
    defineIfMissing(Uint8Array.prototype, 'setFromHex', setFromHex)
    defineIfMissing(Uint8Array.prototype, 'toBase64', toBase64)
    defineIfMissing(Uint8Array, 'fromBase64', fromBase64)
    defineIfMissing(Uint8Array.prototype, 'setFromBase64', setFromBase64)
  }

  return installed
}

const WORKER_WRAPPED = Symbol.for('eduwork.remote.workerFallbacks')
const MAX_TRACKED_BLOBS = 64
const WORKER_SCRIPT_MIMES = new Set([
  '',
  'text/javascript',
  'application/javascript',
  'application/x-javascript',
  'text/ecmascript',
  'application/ecmascript',
  'module',
])

function isWorkerScriptBlob(obj: unknown): obj is Blob {
  if (!(obj instanceof Blob)) return false
  const mime = obj.type.split(';', 1)[0]!.trim().toLowerCase()
  return WORKER_SCRIPT_MIMES.has(mime)
}

/**
 * Propagate the fallback prelude into Blob-backed dedicated Web Workers created
 * via `URL.createObjectURL` (such as DSH's `dsh-pdf`, `dsh-excel` and
 * `dsh-file-upload` workers) when the current browser lacked at least one
 * built-in. URL-backed workers (both classic and module) are passed through
 * untouched so `self.location`, relative `importScripts`, relative `import`,
 * and relative `fetch` keep their original base URL. Modern browsers with
 * native support never wrap `Worker` or `URL`.
 */
export function propagateFallbacksToWorkers(): void {
  if (
    typeof Worker !== 'function'
    || typeof Blob !== 'function'
    || typeof URL === 'undefined'
    || typeof URL.createObjectURL !== 'function'
    || typeof URL.revokeObjectURL !== 'function'
  ) return
  if (Reflect.get(Worker, WORKER_WRAPPED) === true) return

  const NativeWorker = Worker
  const nativeCreateObjectURL = URL.createObjectURL.bind(URL)
  const nativeRevokeObjectURL = URL.revokeObjectURL.bind(URL)
  const trackedBlobs = new Map<string, Blob>()
  const wrappedUrls = new Map<string, string[]>()
  const preludeSource = `(${installFallbacks.toString()})();\n`
  let preludeUrl: string | undefined

  const getPreludeUrl = (): string => {
    preludeUrl ??= nativeCreateObjectURL(new Blob([preludeSource], { type: 'text/javascript' }))
    return preludeUrl
  }

  URL.createObjectURL = (obj: Blob | MediaSource): string => {
    const url = nativeCreateObjectURL(obj)
    if (isWorkerScriptBlob(obj)) {
      if (trackedBlobs.size >= MAX_TRACKED_BLOBS) {
        const oldest = trackedBlobs.keys().next().value
        if (oldest !== undefined) trackedBlobs.delete(oldest)
      }
      trackedBlobs.set(url, obj)
    }
    return url
  }

  URL.revokeObjectURL = (url: string): void => {
    const key = typeof url === 'string' ? url : String(url)
    trackedBlobs.delete(key)
    const derived = wrappedUrls.get(key)
    if (derived !== undefined) {
      wrappedUrls.delete(key)
      for (const extra of derived) nativeRevokeObjectURL(extra)
    }
    nativeRevokeObjectURL(url)
  }

  const WrappedWorker = function Worker(
    this: unknown,
    scriptURL: string | URL,
    options: WorkerOptions | undefined = undefined,
  ): Worker {
    if (new.target === undefined) {
      throw new TypeError("Failed to construct 'Worker': Please use the 'new' operator")
    }
    const rawUrl = typeof scriptURL === 'string' ? scriptURL : scriptURL instanceof URL ? scriptURL.href : String(scriptURL)
    const tracked = trackedBlobs.get(rawUrl)
    if (tracked !== undefined) {
      if (options?.type === 'module') {
        const wrappedBlob = new Blob([`import ${JSON.stringify(getPreludeUrl())};\n`, tracked], { type: 'text/javascript' })
        const wrappedUrl = nativeCreateObjectURL(wrappedBlob)
        try {
          const worker = Reflect.construct(NativeWorker, [wrappedUrl, options], new.target) as Worker
          const list = wrappedUrls.get(rawUrl)
          if (list !== undefined) list.push(wrappedUrl)
          else wrappedUrls.set(rawUrl, [wrappedUrl])
          return worker
        } catch (error) {
          nativeRevokeObjectURL(wrappedUrl)
          throw error
        }
      }
      // Execute the original classic Blob via importScripts so it keeps its own
      // directive prologue ("use strict" vs sloppy mode). The worker revokes
      // scriptUrl itself in finally so immediate main-thread URL.revokeObjectURL
      // on rawUrl cannot race against the worker's async bootstrap load.
      const scriptUrl = nativeCreateObjectURL(new Blob([tracked], { type: 'text/javascript' }))
      const quotedScriptUrl = JSON.stringify(scriptUrl)
      const wrappedBlob = new Blob(
        [`${preludeSource}(()=>{const r=typeof URL!=='undefined'&&typeof URL.revokeObjectURL==='function'?URL.revokeObjectURL.bind(URL):null;try{importScripts(${quotedScriptUrl})}finally{if(r)r(${quotedScriptUrl})}})();\n`],
        { type: 'text/javascript' },
      )
      const wrappedUrl = nativeCreateObjectURL(wrappedBlob)
      try {
        const worker = Reflect.construct(NativeWorker, options === undefined ? [wrappedUrl] : [wrappedUrl, options], new.target) as Worker
        const list = wrappedUrls.get(rawUrl)
        if (list !== undefined) list.push(wrappedUrl)
        else wrappedUrls.set(rawUrl, [wrappedUrl])
        return worker
      } catch (error) {
        nativeRevokeObjectURL(wrappedUrl)
        nativeRevokeObjectURL(scriptUrl)
        throw error
      }
    }
    return Reflect.construct(NativeWorker, options === undefined ? [scriptURL] : [scriptURL, options], new.target) as Worker
  } as unknown as typeof Worker

  WrappedWorker.prototype = NativeWorker.prototype
  Object.setPrototypeOf(WrappedWorker, NativeWorker)
  Object.defineProperty(WrappedWorker, WORKER_WRAPPED, { value: true })
  globalThis.Worker = WrappedWorker
}

export const fallbacksInstalled = installFallbacks()
if (fallbacksInstalled) propagateFallbacksToWorkers()
