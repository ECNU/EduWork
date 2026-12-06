/**
 * Phone notices: what the computer shows on its desktop (approvals, questions,
 * finished or failed tasks, plugin notices) pushed to each paired device that
 * turned them on, unless that device has the conversation open on screen.
 * Only the kind of notice and the computer's name go out, never its content;
 * the device words them in its own language.
 */
import type { HostStore } from '../devices/store.ts'
import { sendPush, type PushOutcome, type PushTarget } from './web-push.ts'

/** One of the computer's current notices, as its desktop notices list them. */
export interface Notice {
  readonly key: string
  /** approval, question, completed, failed or plugin. */
  readonly kind: string
  readonly sessionId?: string
  /** A plugin notice's event name, such as 收到新邮件. */
  readonly label?: string
  /** How many times a plugin notice has alerted; an update that does not alert again keeps it. */
  readonly alert?: number
}

/** The owner's desktop notice settings for each kind, which phone notices follow; not whether the desktop pops them up. */
export interface NoticePreferences {
  readonly attention?: boolean
  readonly completed?: boolean
  readonly failed?: boolean
}

/** What a device shows: whether its page is on screen, and which conversation. */
export interface Presence { readonly visible: boolean; readonly sessionId?: string }

/** A device says what it shows every 20 s while on screen; a page the phone suspended cannot say it went away. */
const PRESENCE_MS = 45_000

export interface PushMessage {
  readonly v: 1
  readonly hostId: string
  /** The computer's name. */
  readonly host: string
  readonly kind: 'approval' | 'question' | 'completed' | 'failed' | 'plugin' | 'test'
  /** A plugin notice's event name. */
  readonly label?: string
  /** One notification per tag: a later one replaces it. */
  readonly tag: string
  readonly sessionId?: string
  /** The nonce a test message names, for the device to confirm it arrived. */
  readonly test?: string
}

/** The desktop notice setting each kind follows. */
const SETTING: Record<string, keyof NoticePreferences> = { approval: 'attention', question: 'attention', completed: 'completed', failed: 'failed' }

export interface PushNotifierOptions {
  readonly store: HostStore
  readonly hostName: string
  /** The relay's address, which push services get as the sender's contact. */
  readonly relay: string
  readonly warn: (message: string) => void
  readonly send?: typeof sendPush
}

export class PushNotifier {
  readonly #options: PushNotifierOptions
  readonly #send: typeof sendPush
  readonly #presence = new Map<string, Map<object, Presence & { readonly at: number }>>()
  /** The notices already seen; unset until the first list, which only marks what is there. */
  #known: Set<string> | undefined

  constructor(options: PushNotifierOptions) {
    this.#options = options
    this.#send = options.send ?? sendPush
  }

  get #hostId(): string { return this.#options.store.identity.hostId }

  /** The computer's current notices: each new one goes out once to every device that asked. */
  notices(notices: readonly Notice[], preferences: NoticePreferences): void {
    const current = new Map(notices.map(notice => [notice.kind === 'plugin' ? `${notice.key}#${notice.alert ?? 1}` : notice.key, notice]))
    const known = this.#known
    this.#known = new Set(current.keys())
    if (known === undefined) return
    for (const [tag, notice] of current) {
      if (known.has(tag)) continue
      const setting = SETTING[notice.kind]
      if (setting !== undefined ? preferences[setting] === false : notice.kind !== 'plugin') continue
      const message: PushMessage = {
        v: 1, hostId: this.#hostId, host: this.#options.hostName, kind: notice.kind as PushMessage['kind'], tag,
        ...notice.label !== undefined && { label: notice.label }, ...notice.sessionId !== undefined && { sessionId: notice.sessionId },
      }
      for (const device of this.#options.store.devices) {
        if (device.push === undefined || this.#viewing(device.key, notice)) continue
        this.#deliver(device.key, device.push, message)
          .catch((error: unknown) => this.#options.warn(`could not drop a device's push target: ${String(error)}`))
      }
    }
  }

  /** What one of the device's connections shows; undefined when it closed. */
  presence(deviceKey: string, connection: object, presence: Presence | undefined): void {
    const shown = this.#presence.get(deviceKey) ?? new Map<object, Presence & { readonly at: number }>()
    if (presence === undefined) shown.delete(connection)
    else shown.set(connection, { ...presence, at: Date.now() })
    if (shown.size === 0) this.#presence.delete(deviceKey)
    else this.#presence.set(deviceKey, shown)
  }

  /** Keep where to push the device's notices. */
  keep(deviceKey: string, target: PushTarget): Promise<void> {
    return this.#options.store.setPush(deviceKey, target)
  }

  /** Send the device a message that names `nonce`, for the device to confirm it arrived. */
  async test(deviceKey: string, nonce: string): Promise<PushOutcome> {
    const target = this.#options.store.device(deviceKey)?.push
    if (target === undefined) return { outcome: 'gone' }
    return this.#deliver(deviceKey, target, { v: 1, hostId: this.#hostId, host: this.#options.hostName, kind: 'test', tag: `test:${nonce}`, test: nonce })
  }

  disable(deviceKey: string): Promise<void> {
    return this.#options.store.setPush(deviceKey, undefined)
  }

  // A device looking at the conversation sees it there; one looking at the app sees plugin notices there too.
  #viewing(deviceKey: string, notice: Notice): boolean {
    for (const shown of this.#presence.get(deviceKey)?.values() ?? []) {
      if (shown.visible && Date.now() - shown.at < PRESENCE_MS && (notice.sessionId === undefined || shown.sessionId === notice.sessionId)) return true
    }
    return false
  }

  async #deliver(deviceKey: string, target: PushTarget, message: PushMessage): Promise<PushOutcome> {
    const outcome = await this.#send(target, message, { subject: this.#options.relay, topic: this.#hostId })
    if (outcome.outcome === 'failed') this.#options.warn(`push to a device failed: ${outcome.reason}`)
    // The push service forgot the subscription; drop it unless the device has given a new one meanwhile.
    if (outcome.outcome === 'gone' && this.#options.store.device(deviceKey)?.push?.subscription.endpoint === target.subscription.endpoint) {
      await this.#options.store.setPush(deviceKey, undefined)
    }
    return outcome
  }
}
