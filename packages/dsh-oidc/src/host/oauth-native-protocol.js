import { serviceProtocolAllowed } from './transport.js'
import { accessTokenTiming } from './token-lifetime.js'
import { protocolError } from './litellm-protocol.js'
// OAuth 2.0 for native apps (RFC 8252) with RFC 8414 metadata and a public
// client registered by the gateway administrator. TokenHub is the reference server.

export const OAUTH_NATIVE = 'oauth-native'
const fail = message => { throw protocolError('gateway_discovery_invalid', message) }
const tokenText = value => typeof value === 'string' && value.length > 0 && value.length <= 65536

function endpoint(value, profile, origin) {
  let url
  try { url = new URL(value) } catch { fail('OAuth metadata contains an invalid URL') }
  if (typeof value !== 'string' || value.length > 2048 || !serviceProtocolAllowed(url, profile.allowInsecureDevelopment)
    || url.username || url.password || url.search || url.hash || origin && url.origin !== origin) fail('OAuth metadata URL is outside the configured trust boundary')
  return url
}

export function detectOAuthNative(raw, profile) {
  if (Object.hasOwn(raw, 'contract_version') || Object.hasOwn(raw, 'oidc_llm')) fail('Ambiguous gateway discovery contracts')
  const issuer = endpoint(raw.issuer, profile)
  // RFC 8414 section 3.3: the metadata must be served from its issuer's well-known location.
  if (new URL(`${issuer.origin}/.well-known/oauth-authorization-server${issuer.pathname.replace(/\/+$/, '')}`).href !== new URL(profile.auth.discoveryUrl).href) fail('OAuth metadata location does not match its issuer')
  if (profile.auth.expectedIssuer && raw.issuer !== profile.auth.expectedIssuer) fail('Gateway issuer does not match expectedIssuer')
  for (const [key, values] of Object.entries({
    response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
  })) {
    if (!Array.isArray(raw[key]) || values.some(value => !raw[key].includes(value))) fail(`OAuth metadata lacks required ${key}`)
  }
  const result = {
    protocol: OAUTH_NATIVE, issuer: raw.issuer, clientId: profile.auth.clientId,
    requireResponseIssuer: raw.authorization_response_iss_parameter_supported === true,
  }
  // Tokens only ever go to the issuer's own origin.
  for (const [key, wire] of Object.entries({ authorizationEndpoint: 'authorization_endpoint', tokenEndpoint: 'token_endpoint', revocationEndpoint: 'revocation_endpoint' })) {
    endpoint(raw[wire], profile, issuer.origin)
    result[key] = raw[wire]
  }
  return Object.freeze({ ...result, baseURL: `${raw.issuer.replace(/\/+$/, '')}/v1` })
}

// The response names no user. The refresh token stays bound to the grant the
// user approved, so a refresh cannot switch accounts.
export function oauthNativeToken(raw, now) {
  if (!tokenText(raw.access_token) || !tokenText(raw.refresh_token) || typeof raw.token_type !== 'string'
    || raw.token_type.toLowerCase() !== 'bearer' || !Number.isSafeInteger(raw.expires_in)
    || raw.expires_in <= 0 || raw.expires_in > 365 * 86400) {
    throw protocolError('gateway_token_invalid', 'OAuth token response is incomplete or invalid')
  }
  return { accessToken: raw.access_token, refreshToken: raw.refresh_token, ...accessTokenTiming(raw.expires_in, now), teamID: null }
}
