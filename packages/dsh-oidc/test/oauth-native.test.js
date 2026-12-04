import assert from 'node:assert/strict'
import test from 'node:test'
import { GatewayDesktopBackend } from '../src/host/gateway-backend.js'
import { normalizeEnterpriseProfile, enterpriseProviderConfig } from '../src/host/profile.js'
import { sessionRef } from '../src/host/oidc.js'
import { detectGatewayProtocol } from '../src/host/gateway-protocol.js'
import { oauthNativeToken } from '../src/host/oauth-native-protocol.js'

const base = 'https://gateway.example.org/tokenhub'
const discoveryUrl = 'https://gateway.example.org/.well-known/oauth-authorization-server/tokenhub'
const rawProfile = () => ({ schemaVersion: 'dsh-oidc/v1alpha1', id: 'gateway', displayName: 'Test gateway', auth: { discoveryUrl, clientId: 'eduwork' }, provider: { models: [{ id: 'model-a', type: 'llm', reasoning: false }] } })
const metadata = () => ({ issuer: base, authorization_endpoint: `${base}/api/oauth/authorize`, token_endpoint: `${base}/api/oauth/token`, revocation_endpoint: `${base}/api/oauth/revoke`, response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'], revocation_endpoint_auth_methods_supported: ['none'], authorization_response_iss_parameter_supported: true })
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const refreshes = calls => calls.filter(call => call.body?.get?.('grant_type') === 'refresh_token').length

async function fixture(t) {
  const profile = normalizeEnterpriseProfile(rawProfile()), records = new Map(), calls = [], routes = []
  let now = Date.now(), counter = 0, authorization
  const controls = { refreshResponse: undefined, revokeStatus: 200 }
  const ctx = { credentials: { resolve: async ref => records.has(ref) ? { value: records.get(ref) } : undefined, set: async (ref, value) => { records.set(ref, value) }, unset: async ref => { records.delete(ref) } }, logger: { warn() {} }, effect() {} }
  const fetcher = async (url, init = {}) => {
    calls.push({ url, ...init })
    assert.equal(init.redirect, 'error')
    if (url === discoveryUrl) return json(metadata())
    if (url === `${base}/api/oauth/token`) {
      assert.equal(init.body.get('client_id'), 'eduwork')
      assert.equal(init.body.has('resource'), false)
      if (init.body.get('grant_type') === 'refresh_token' && controls.refreshResponse) return controls.refreshResponse()
      counter++
      return json({ token_type: 'Bearer', access_token: `synthetic-access-${counter}`, refresh_token: `synthetic-refresh-${counter}`, expires_in: 3600 })
    }
    if (url === `${base}/v1/models`) return json({ data: [{ id: 'model-a' }] })
    if (url === `${base}/api/oauth/revoke`) return new Response(null, { status: controls.revokeStatus })
    throw new Error('Unexpected synthetic endpoint')
  }
  const backend = new GatewayDesktopBackend(ctx, new Map([[profile.id, profile]]), {}, { fetch: fetcher, now: () => now, updateProvider: next => { routes.push(enterpriseProviderConfig(new Map([[next.id, next]]))) }, openExternal: async url => { authorization = new URL(url) } })
  t.after(() => backend.dispose())
  const callback = async params => {
    const attempt = await backend.begin(profile.id)
    const target = new URL(authorization.searchParams.get('redirect_uri'))
    for (const [key, value] of Object.entries({ state: authorization.searchParams.get('state'), ...params })) target.searchParams.set(key, value)
    const response = await fetch(target)
    return { status: response.status, login: backend.loginStatus(attempt.loginID) }
  }
  const login = async () => assert.equal((await callback({ code: 'synthetic-code', iss: base })).login.state, 'completed')
  return { profile, backend, records, calls, routes, controls, callback, login, get authorization() { return authorization }, advance: ms => { now += ms } }
}

test('a registered client ID selects standard OAuth; oidc-llm options still need the experimental opt-in', () => {
  const raw = rawProfile()
  assert.deepEqual(normalizeEnterpriseProfile(raw).auth, { discoveryUrl, clientId: 'eduwork' })
  for (const auth of [{ ...raw.auth, identityMode: 'oauth' }, { ...raw.auth, additionalScopes: ['extra'] }, { ...raw.auth, clientId: '' }, { ...raw.auth, discoveryUrl: 'http://127.0.0.1:8080/.well-known/oauth-authorization-server' }]) {
    assert.throws(() => normalizeEnterpriseProfile({ ...raw, auth }))
  }
})

test('existing gateway profiles serialize auth as before, so their saved sessions stay bound', () => {
  // The session binding hashes this object: another key order would sign every user out.
  const oidcLlm = { discoveryUrl: 'https://models.example.org/.well-known/openid-configuration', expectedIssuer: 'https://models.example.org', experimentalOidcLlm: true, clientId: 'public-client', identityMode: 'oidc', additionalScopes: ['extra'] }
  const liteLLM = { discoveryUrl: 'https://gateway.example.org/.well-known/litellm-cli-auth', expectedIssuer: 'https://gateway.example.org' }
  for (const auth of [oidcLlm, liteLLM]) assert.equal(JSON.stringify(normalizeEnterpriseProfile({ ...rawProfile(), auth }).auth), JSON.stringify(auth))
})

test('discovery follows RFC 8414: issuer location, required capabilities and same-origin endpoints', () => {
  const profile = normalizeEnterpriseProfile(rawProfile())
  assert.deepEqual({ ...detectGatewayProtocol(metadata(), profile) }, {
    protocol: 'oauth-native', issuer: base, clientId: 'eduwork', requireResponseIssuer: true, baseURL: `${base}/v1`,
    authorizationEndpoint: `${base}/api/oauth/authorize`, tokenEndpoint: `${base}/api/oauth/token`, revocationEndpoint: `${base}/api/oauth/revoke`,
  })
  const root = normalizeEnterpriseProfile({ ...rawProfile(), auth: { discoveryUrl: 'https://gateway.example.org/.well-known/oauth-authorization-server', clientId: 'eduwork' } })
  assert.equal(detectGatewayProtocol({ ...metadata(), issuer: 'https://gateway.example.org' }, root).baseURL, 'https://gateway.example.org/v1')
  for (const change of [{ contract_version: 1 }, { oidc_llm: {} }, { issuer: 'https://gateway.example.org' }, { issuer: 'https://other.example.org/tokenhub' },
    { token_endpoint: 'https://other.example.org/token' }, { revocation_endpoint: undefined }, { authorization_endpoint: `${base}/authorize?x=1` },
    { code_challenge_methods_supported: ['plain'] }, { grant_types_supported: ['authorization_code'] }, { revocation_endpoint_auth_methods_supported: undefined }]) {
    assert.throws(() => detectGatewayProtocol({ ...metadata(), ...change }, profile), /gateway|OAuth|Ambiguous/i)
  }
  const pinned = normalizeEnterpriseProfile({ ...rawProfile(), auth: { discoveryUrl, clientId: 'eduwork', expectedIssuer: 'https://gateway.example.org/other' } })
  assert.throws(() => detectGatewayProtocol(metadata(), pinned), /expectedIssuer/)
})

test('sign-in uses the registered client, PKCE and the callback issuer, and sends no scope or resource', async t => {
  const f = await fixture(t)
  await f.login()
  const query = Object.fromEntries(f.authorization.searchParams)
  assert.equal(`${f.authorization.origin}${f.authorization.pathname}`, `${base}/api/oauth/authorize`)
  assert.deepEqual(Object.keys(query).sort(), ['client_id', 'code_challenge', 'code_challenge_method', 'redirect_uri', 'response_type', 'state'])
  assert.equal(query.client_id, 'eduwork')
  assert.equal(query.code_challenge_method, 'S256')
  assert.match(query.redirect_uri, /^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/)
  const exchange = f.calls.find(call => call.body?.get?.('grant_type') === 'authorization_code').body
  assert.equal(exchange.get('redirect_uri'), query.redirect_uri)
  assert.ok(exchange.get('code_verifier'))
  const status = await f.backend.status(f.profile.id)
  assert.equal(status.state, 'connected')
  assert.equal(status.userName, undefined, 'the gateway names no user')
  assert.equal((await f.backend.resolveGatewayCredential(f.profile.id)).value, 'synthetic-access-1')
  assert.equal(f.routes.at(-1).providers.gateway.baseURL, `${base}/v1`)
  assert.equal(f.routes.at(-1).providers.gateway.models[0].id, 'model-a')
})

test('a callback without the advertised issuer is refused before the code is exchanged', async t => {
  const f = await fixture(t)
  const { status, login } = await f.callback({ code: 'synthetic-code' })
  assert.equal(status, 400)
  assert.equal(login.state, 'failed')
  assert.equal(login.errorCode, 'gateway_callback_issuer_missing')
  assert.equal(f.calls.filter(call => call.url.endsWith('/token')).length, 0)
})

test('the rotated pair survives a restart; a rejected or malformed refresh ends the sign-in', async t => {
  const f = await fixture(t)
  await f.login()
  f.advance(1800_000)
  assert.equal((await f.backend.resolveGatewayCredential(f.profile.id)).value, 'synthetic-access-2')
  const restarted = new GatewayDesktopBackend(f.backend.ctx, new Map([[f.profile.id, f.profile]]), {}, { fetch: f.backend.fetch, now: f.backend.now })
  t.after(() => restarted.dispose())
  assert.equal((await restarted.resolveGatewayCredential(f.profile.id)).value, 'synthetic-access-2')
  assert.equal(refreshes(f.calls), 1)

  f.advance(1800_000)
  f.controls.refreshResponse = () => json({ token_type: 'Bearer', access_token: 'synthetic-access-x', refresh_token: 'synthetic-refresh-x' })
  await assert.rejects(f.backend.resolveGatewayCredential(f.profile.id), /sign in again/)
  assert.equal(f.records.size, 0)
  assert.equal(f.calls.at(-1).body.get('token'), 'synthetic-refresh-x', 'the unusable rotated pair is revoked')

  await f.login()
  f.advance(1800_000)
  f.controls.refreshResponse = () => json({ error: 'invalid_grant' }, 400)
  await assert.rejects(f.backend.resolveGatewayCredential(f.profile.id), /sign in again/)
  assert.equal(f.records.size, 0)
  assert.deepEqual(f.routes.at(-1).providers, {})
})

test('logout revokes the refresh token with the client ID and clears the session', async t => {
  const f = await fixture(t)
  await f.login()
  await f.backend.logout(f.profile.id)
  const revoke = f.calls.find(call => call.url === `${base}/api/oauth/revoke`).body
  assert.deepEqual(Object.fromEntries(revoke), { token: 'synthetic-refresh-1', token_type_hint: 'refresh_token', client_id: 'eduwork' })
  assert.equal(f.records.size, 0)
  assert.equal((await f.backend.status(f.profile.id)).state, 'signed_out')
})

test('token responses need a bearer pair and a bounded lifetime', () => {
  const raw = { access_token: 'synthetic-a', refresh_token: 'synthetic-r', token_type: 'Bearer', expires_in: 3600 }
  assert.deepEqual(oauthNativeToken(raw, () => 0), { accessToken: 'synthetic-a', refreshToken: 'synthetic-r', expiresAt: 3600, refreshAt: 1800, teamID: null })
  for (const change of [{ refresh_token: undefined }, { access_token: '' }, { token_type: 'mac' }, { expires_in: '3600' }, { expires_in: 0 }, { expires_in: 366 * 86400 }]) {
    assert.throws(() => oauthNativeToken({ ...raw, ...change }, () => 0), /incomplete or invalid/)
  }
})
