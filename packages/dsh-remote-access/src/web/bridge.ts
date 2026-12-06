/**
 * What the three parts of the web client say to each other. The loader page
 * at `h/<hostId>/` owns the encrypted tunnel; the DSH interface runs in its
 * iframe at `h/<hostId>/app/`, whose preamble sends RPCs and streams through
 * the parent's tunnel; the Service Worker answers the iframe's other requests
 * (the document, static files, file downloads and uploads) through the loader.
 * Paths are below the relay's base URL.
 */

export const hostPath = (hostId: string): string => `h/${hostId}/`
export const appPath = (hostId: string): string => `h/${hostId}/app/`

/** The host id of a path below the base, `h/<hostId>/…`, and the rest of it. */
export function parseHostPath(path: string): { hostId: string; rest: string } | undefined {
  const match = /^h\/([A-Za-z0-9_-]{43})\/(.*)$/.exec(path)
  return match === null ? undefined : { hostId: match[1]!, rest: match[2]! }
}

export interface BridgeRequest {
  readonly method: string
  /** Path and query on the Host, e.g. `/api/file?path=…`. */
  readonly url: string
  readonly headers: [string, string][]
  readonly body?: ArrayBuffer
}

export type BridgeResponse =
  | { readonly status: number; readonly headers: [string, string][]; readonly body: ArrayBuffer }
  /** The tunnel is down; the caller fails as on a network error so DSH retries. */
  | { readonly error: string }

/** Posted by the Service Worker to the loader, with a reply port. */
export interface FetchMessage { readonly kind: 'fetch'; readonly request: BridgeRequest }

/** `window.remoteTunnel` on the loader page, used by the preamble in its iframe. */
export interface RemoteTunnel {
  fetch(request: BridgeRequest, signal?: AbortSignal | null): Promise<BridgeResponse>
  /** Values come from the loader's realm; the preamble clones them into its own. */
  openStream(endpoint: string, payload: unknown, signal: AbortSignal, uplink?: AsyncIterable<unknown>): AsyncIterable<unknown>
}

/** Posted by the Service Worker to the loader pages: a test notice arrived, or a notice about a conversation was tapped. */
export type WorkerMessage =
  | { readonly kind: 'push-test'; readonly nonce: string }
  | { readonly kind: 'open-session'; readonly sessionId: string }

/**
 * Whether this device gets the computer's notices. install: an iPhone or iPad
 * gets them only once the page is on the Home Screen; denied: notifications
 * are blocked in the system or browser settings.
 */
export type PushState = 'on' | 'off' | 'install' | 'denied' | 'unsupported'

/** `window.remotePush` on the loader page, for the settings section in its iframe. */
export interface RemotePush {
  /** guide: whether there are Home Screen steps for this browser to show. */
  status(): Promise<{ readonly state: PushState; readonly guide: boolean }>
  /**
   * Once the frame has notification permission: give the computer where to push,
   * and wait for its test notice. offline: the computer is not connected;
   * unpaired: the computer was removed on this device since the page opened;
   * unreachable: the browser's push service did not take or deliver it.
   */
  enable(): Promise<{ readonly state: PushState; readonly failure?: 'offline' | 'unpaired' | 'unreachable' }>
  disable(): Promise<{ readonly state: PushState }>
  /** Show the Home Screen steps over the page. */
  guide(): void
  /** The conversation the interface shows: no notices about it while it is on screen. */
  viewing(sessionId: string | undefined): void
  /** Called with the conversation of a tapped notice, also one tapped before this was set; returns a function that stops it. */
  onOpenSession(open: (sessionId: string) => void): () => void
}

