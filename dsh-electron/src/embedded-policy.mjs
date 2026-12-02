// A trusted Host registers an application; the renderer can only place it.
export const EMBED_MESSAGE = 'eduwork:embedded:message'
const identifier = /^[A-Za-z_$][\w$]{0,63}$/u
export function embeddedDescriptor(raw) {
  const entry = new URL(raw.entryURL)
  if (entry.username || entry.password || entry.search || !(entry.protocol === 'https:' || raw.allowInsecureDevelopment === true && entry.protocol === 'http:')) throw Error('Invalid embedded application URL')
  if (!identifier.test(raw.bridgeName) || !identifier.test(raw.controllerName)) throw Error('Invalid embedded bridge')
  if (!raw.protocol || typeof raw.protocol !== 'string' || raw.protocol.length > 100 || typeof raw.target !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/u.test(raw.target)) throw Error('Invalid embedded protocol')
  if (typeof raw.accountID !== 'string' || !raw.accountID || raw.accountID.length > 256 || typeof raw.subject !== 'string' || !raw.subject || raw.subject.length > 256) throw Error('Missing embedded account')
  const consume = new URL(raw.consumePath, entry.origin)
  if (consume.origin !== entry.origin || consume.search || consume.hash || !raw.consumePath.startsWith('/')) throw Error('Invalid embedded exchange path')
  const downloadOrigins = (raw.downloadOrigins ?? []).map(value => { const url = new URL(value); if (url.origin !== value || url.protocol !== 'https:') throw Error('Invalid download origin'); return url.origin })
  return { entryURL: entry.href, origin: entry.origin, pathname: entry.pathname, hash: entry.hash, consumePath: consume.pathname,
    bridgeName: raw.bridgeName, controllerName: raw.controllerName, protocol: raw.protocol, target: raw.target,
    accountID: raw.accountID, subject: raw.subject, downloadOrigins }
}
export function officialPage(descriptor, raw) {
  try { const url = new URL(raw); return url.origin === descriptor.origin && url.pathname === descriptor.pathname && url.hash === descriptor.hash && !url.search && !url.username && !url.password } catch { return false }
}
export function allowedNavigation(descriptor, raw) {
  if (officialPage(descriptor, raw)) return true
  try { const url = new URL(raw); return url.origin === descriptor.origin && url.pathname === descriptor.consumePath && !url.search && !url.hash && !url.username && !url.password } catch { return false }
}
export function allowedDownload(descriptor, raw) {
  try {
    const url = new URL(raw)
    if (url.username || url.password) return false
    if (url.protocol === 'blob:') return url.origin === descriptor.origin
    return url.origin === descriptor.origin || url.protocol === 'https:' && descriptor.downloadOrigins.includes(url.origin)
  } catch { return false }
}
export function surfaceBounds(raw, [width, height]) {
  if (!raw || !['x', 'y', 'width', 'height'].every(key => Number.isFinite(raw[key]))) throw Error('Invalid embedded surface')
  const x = Math.max(0, Math.min(width, Math.round(raw.x))), y = Math.max(0, Math.min(height, Math.round(raw.y)))
  return { x, y, width: Math.max(0, Math.min(width - x, Math.round(raw.width))), height: Math.max(0, Math.min(height - y, Math.round(raw.height))) }
}
