/**
 * The computers this browser is paired with through this relay, in IndexedDB.
 * Each has its own device key, generated non-extractable: page scripts can
 * sign with it but cannot read it out.
 */
import { generateDeviceKey } from '../protocol/auth.ts'

export interface PairedHost {
  readonly hostId: string
  /** The Host's Noise static key from the pairing link. */
  readonly hostKey: Uint8Array
  /** As the Host named itself. */
  readonly name: string
  readonly device: CryptoKeyPair
  readonly pairedAt: string
}

const STORE = 'hosts'
/** One database per relay, so that relays below different paths of one domain each list only their own computers. */
const DATABASE = `eduwork-remote ${new URL(document.baseURI).pathname}`

function settle<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

function database(name = DATABASE): Promise<IDBDatabase> {
  const request = indexedDB.open(name, 1)
  request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'hostId' })
  return settle(request)
}

/** Resolves once the transaction is committed: a write can succeed and still be lost, as when storage is full. */
function committed(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onabort = () => reject(transaction.error)
  })
}

async function run<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>, name?: string): Promise<T> {
  const db = await database(name)
  try {
    const transaction = db.transaction(STORE, mode)
    const [result] = await Promise.all([settle(operation(transaction.objectStore(STORE))), committed(transaction)])
    return result
  } finally {
    db.close()
  }
}

/** Keeps a new device key as pairing will, in a database of its own that is then deleted; throws where this browser cannot. */
export async function canKeepDeviceKey(): Promise<void> {
  const name = `${DATABASE} check`
  const device = await generateDeviceKey()
  try {
    await run('readwrite', store => store.put({ hostId: 'check', device }), name)
  } finally {
    indexedDB.deleteDatabase(name)
  }
}

export const pairedHosts = (): Promise<PairedHost[]> => run('readonly', store => store.getAll() as IDBRequest<PairedHost[]>)
export const pairedHost = (hostId: string): Promise<PairedHost | undefined> => run('readonly', store => store.get(hostId) as IDBRequest<PairedHost | undefined>)
export const rememberHost = async (host: PairedHost): Promise<void> => { await run('readwrite', store => store.put(host)) }
export const forgetHost = async (hostId: string): Promise<void> => { await run('readwrite', store => store.delete(hostId)) }
