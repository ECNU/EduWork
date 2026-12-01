// Object-store signatures belong to the request, not the application's login.
// Recognize their wire format only; the destination still verifies the signature
// and the STS policy. Never substitute or expose the native account credential.
function ossSignature(value) {
  if (typeof value !== 'string' || value.length > 4096 || /[\r\n]/u.test(value)) return false
  if (/^OSS [A-Za-z0-9_-]+:[A-Za-z0-9+/]{27}=$/u.test(value)) return true
  if (!value.startsWith('OSS4-HMAC-SHA256 ')) return false
  const entries = value.slice('OSS4-HMAC-SHA256 '.length).split(',').map(part => part.trim().split('='))
  if (entries.some(([key, val, extra]) => !key || !val || extra !== undefined) || new Set(entries.map(([key]) => key)).size !== entries.length) return false
  const fields = Object.fromEntries(entries)
  return Object.keys(fields).every(key => ['Credential', 'AdditionalHeaders', 'Signature'].includes(key)) &&
    /^[A-Za-z0-9_-]+\/\d{8}\/[a-z0-9-]+\/oss\/aliyun_v4_request$/u.test(fields.Credential ?? '') &&
    /^[a-fA-F0-9]{64}$/u.test(fields.Signature ?? '') &&
    (fields.AdditionalHeaders === undefined || /^[a-z0-9-]+(?:;[a-z0-9-]+)*$/u.test(fields.AdditionalHeaders))
}

export function embeddedRequestHeaders(descriptor, details) {
  const headers = { ...details.requestHeaders }
  let destination
  try { destination = new URL(details.url) } catch { /* Invalid destinations retain no credentials. */ }
  if (destination?.origin === descriptor.origin && !destination.username && !destination.password) return headers
  const token = Object.entries(headers).find(([key]) => key.toLowerCase() === 'x-oss-security-token')?.[1]
  const signedRequest = destination?.protocol === 'https:' && !destination.username && !destination.password &&
    details.resourceType === 'xhr' && ['GET', 'HEAD', 'PUT', 'POST', 'DELETE'].includes(details.method) &&
    typeof token === 'string' && token.trim().length > 0 && !/[\r\n]/u.test(token)
  for (const key of Object.keys(headers)) {
    const name = key.toLowerCase()
    if (name === 'cookie' || /csrf/iu.test(key) || name === 'authorization' && !(signedRequest && ossSignature(headers[key]))) delete headers[key]
  }
  return headers
}
