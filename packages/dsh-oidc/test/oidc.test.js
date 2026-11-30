import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { WebOidcBackend, sessionRef } from '../src/host/oidc.js'
import { normalizeEnterpriseProfile } from '../src/host/profile.js'
import { resourcesResult, configurationResult } from '../src/host/typert-schemas.js'
import { publicProfile, enterpriseProviderConfig } from '../src/host/profile.js'

const raw = JSON.parse(await readFile(new URL('../examples/identity-only.example.json', import.meta.url), 'utf8'))
const profile = normalizeEnterpriseProfile(raw)

test('host service reads share OIDC renewal, exact destinations and credential-free identity', async () => {
  const endpoint = 'https://school-service.example.test/timetable.ics'
  const seen = []
  const state = harness(async (url, init) => {
    if (String(url).endsWith('/token')) return Response.json({ access_token: 'renewed-for-test', refresh_token: 'rotated-for-test', token_type: 'Bearer', expires_in: 3600 })
    assert.equal(String(url), endpoint)
    assert.equal(init.redirect, 'error')
    seen.push(new Headers(init.headers).get('authorization'))
    return seen.length === 1 ? new Response('', { status: 401 }) : new Response('calendar')
  })
  state.backend.discovery.set(profile.id, { tokenEndpoint: `${profile.oidc.issuer}/token` })
  await state.backend.saveSession(profile, { issuer: profile.oidc.issuer, clientId: profile.oidc.clientId, accessToken: 'initial-for-test', refreshToken: 'refresh-for-test', expiresAt: Math.floor(Date.now() / 1000) + 3600, identity: { sub: 'student-1' } })
  const identity = await state.backend.accountIdentity(profile.id)
  assert.equal(identity.profileID, profile.id)
  assert.deepEqual(Object.keys(identity).sort(), ['accountID', 'profileID'])
  assert.match(identity.accountID, /^[A-Za-z0-9_-]{43}$/)
  await assert.rejects(state.backend.authorizedFetch(profile.id, endpoint), /configured organization origin/)
  await assert.rejects(state.backend.authorizedFetch(profile.id, endpoint + '/other', {}, { serviceURL: endpoint }), /configured organization origin/)
  for (const [target, init, grant] of [
    [endpoint, { method: 'POST' }, endpoint],
    [endpoint, { method: 'GET', body: 'not-a-read' }, endpoint],
    [endpoint + '#fragment', {}, endpoint + '#fragment'],
    ['https://user:password@example.org/timetable.ics', {}, 'https://user:password@example.org/timetable.ics'],
    ['http://127.0.0.1:1234/timetable.ics', {}, 'http://127.0.0.1:1234/timetable.ics'],
  ]) await assert.rejects(state.backend.authorizedFetch(profile.id, target, init, { serviceURL: grant }), /configured organization origin/)
  const response = await state.backend.authorizedFetch(profile.id, endpoint, {}, { serviceURL: endpoint })
  assert.equal(await response.text(), 'calendar')
  assert.deepEqual(seen, ['Bearer initial-for-test', 'Bearer renewed-for-test'])
  await state.backend.logout(profile.id)
  assert.equal(await state.backend.accountIdentity(profile.id), null)
})

test('configuration RPC uses the same closed target schema on Host and Client', async () => {
  const { TYPERT } = await import('../src/host/typert.host.js')
  const { TYPERT_REMOTE } = await import('../src/host/typert.remote-client.js')
  const host = TYPERT.invocations.find(item => item.method === 'openConfiguration')
  const client = TYPERT_REMOTE.descriptors.find(item => item.method === 'openConfiguration')
  assert.equal(host.parameters[0].codec.schema, client.parameters[0].codec.schema)
  assert.equal(host.result.schema, client.result.schema)
  for (const target of ['config', 'examples']) assert.equal(host.parameters[0].codec.schema.parse(target), target)
  for (const target of ['C:/config/eduwork.jsonc', '../config', 'https://example.com', { target: 'config' }]) {
    assert.equal(host.parameters[0].codec.schema.safeParse(target).success, false)
  }
  host.result.schema.parse({ opened: true })
  assert.equal(host.result.schema.safeParse({ opened: false }).success, false)
})

test('trusted Host authorization snapshot returns verified identity and granted scopes without credentials or RPC exposure', async () => {
  const state = harness(async () => { throw Error('No network expected') })
  const scopes = ['openid', 'profile', 'example.application']
  await state.backend.saveSession(profile, { issuer: profile.oidc.issuer, clientId: profile.oidc.clientId, accessToken: 'synthetic-secret', refreshToken: 'synthetic-refresh', expiresAt: Math.floor(Date.now() / 1000) + 3600, identity: { sub: 'student-1' }, scopes })
  const snapshot = await state.backend.accountAuthorization(profile.id)
  assert.deepEqual(Object.keys(snapshot).sort(), ['accountID', 'profileID', 'scopes', 'subject'])
  assert.equal(snapshot.accountID, (await state.backend.accountIdentity(profile.id)).accountID)
  assert.equal(snapshot.subject, 'student-1')
  assert.deepEqual(snapshot.scopes, scopes)
  snapshot.scopes.push('ungranted')
  assert.deepEqual((await state.backend.accountAuthorization(profile.id)).scopes, scopes)
  const { TYPERT } = await import('../src/host/typert.host.js')
  const { TYPERT_REMOTE } = await import('../src/host/typert.remote-client.js')
  assert.equal(TYPERT.invocations.some(row => row.method === 'accountAuthorization'), false)
  assert.equal(TYPERT_REMOTE.descriptors.some(row => row.method === 'accountAuthorization'), false)
  await state.backend.logout(profile.id)
  assert.equal(await state.backend.accountAuthorization(profile.id), null)
})

test('Host UserInfo distinguishes a pairwise subject from the verified application username', async () => {
  const endpoint = profile.oidc.issuer + '/userinfo'
  const state = harness(async (url, init) => {
    assert.equal(url, endpoint)
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer synthetic-secret')
    return Response.json({ sub: 'pairwise-subject', preferred_username: 'school-user', userid: 'school-user' })
  })
  state.backend.discovery.set(profile.id, { userInfoEndpoint: endpoint })
  await state.backend.saveSession(profile, { issuer: profile.oidc.issuer, clientId: profile.oidc.clientId, accessToken: 'synthetic-secret', expiresAt: Math.floor(Date.now() / 1000) + 3600, identity: { sub: 'pairwise-subject' } })
  const info = await state.backend.accountUserInfo(profile.id)
  assert.equal(info.subject, 'pairwise-subject'); assert.equal(info.preferredUsername, 'school-user')
  assert.equal(info.accountID, (await state.backend.accountIdentity(profile.id)).accountID)
  assert.deepEqual(Object.keys(info).sort(), ['accountID', 'preferredUsername', 'profileID', 'subject'])
  const { TYPERT } = await import('../src/host/typert.host.js')
  assert.equal(TYPERT.invocations.some(row => row.method === 'accountUserInfo'), false)
  await state.backend.logout(profile.id)
  assert.equal(await state.backend.accountUserInfo(profile.id), null)
})

test('Host UserInfo rejects a different subject and drops a response after logout', async () => {
  let deliver, delay = false
  const state = harness(async () => delay ? new Promise(resolve => { deliver = resolve }) : Response.json({ sub: 'wrong', preferred_username: 'school-user' }))
  state.backend.discovery.set(profile.id, { userInfoEndpoint: profile.oidc.issuer + '/userinfo' })
  await state.backend.saveSession(profile, { issuer: profile.oidc.issuer, clientId: profile.oidc.clientId, accessToken: 'synthetic-secret', expiresAt: Math.floor(Date.now() / 1000) + 3600, identity: { sub: 'pairwise-subject' } })
  await assert.rejects(state.backend.accountUserInfo(profile.id), error => error.code === 'oidc_userinfo_invalid')
  delay = true
  const pending = state.backend.accountUserInfo(profile.id)
  while (!deliver) await new Promise(resolve => setImmediate(resolve))
  await state.backend.logout(profile.id)
  deliver(Response.json({ sub: 'pairwise-subject', preferred_username: 'school-user' }))
  assert.equal(await pending, null)
})

test('identity-only OIDC completes login and logout without touching personal model credentials', async () => {
  const identityProfile = profile
  const provider = providerFetch()
  const state = harness(provider.fetch)
  state.backend.profiles = new Map([[identityProfile.id, identityProfile]])
  state.secrets.set('PERSONAL_API_KEY', 'personal-test-key')
  const authorization = new URL((await state.backend.begin(identityProfile.id)).authorizationURL)
  provider.setNonce(authorization.searchParams.get('nonce'))
  const response = callbackResponse()
  await state.route().handler({ url: `/oauth/callback?code=x&state=${authorization.searchParams.get('state')}` }, response)
  assert.match(response.headers.location, /dsh_oidc=connected/)
  assert.equal((await state.backend.status(identityProfile.id)).state, 'connected')
  assert.deepEqual(enterpriseProviderConfig(new Map([[identityProfile.id, identityProfile]])), { providers: {} })
  configurationResult.schema.parse({ schemaVersion: 'dsh-oidc/v1alpha1', uiMode: 'standard', profiles: [publicProfile(identityProfile)] })
  const resources = await state.backend.resources(identityProfile.id)
  resourcesResult.schema.parse(resources)
  assert.equal(Object.hasOwn(resources, 'quota'), false)
  await state.backend.logout(identityProfile.id)
  assert.equal(state.secrets.get('PERSONAL_API_KEY'), 'personal-test-key')
  assert.ok(!provider.calls.some(call => /bootstrap|runtime-credential|\/quota|\/models/.test(call.target)))
})

test('concurrent host requests share one rotating refresh operation', async () => {
  let refreshes = 0
  const state = harness(async () => { refreshes++; return Response.json({ access_token: 'renewed', refresh_token: 'rotated', token_type: 'Bearer', expires_in: 3600 }) })
  state.backend.discovery.set(profile.id, { tokenEndpoint: `${profile.oidc.issuer}/token` })
  const session = { issuer: profile.oidc.issuer, clientId: profile.oidc.clientId, accessToken: 'old', refreshToken: 'initial-refresh', expiresAt: 1, identity: { sub: 'user-1' } }
  await state.backend.saveSession(profile, session)
  const values = await Promise.all([state.backend.refresh(profile, session), state.backend.refresh(profile, session)])
  assert.equal(values[0].accessToken, 'renewed')
  assert.equal(values[1].refreshToken, 'rotated')
  assert.equal(refreshes, 1)
  await state.backend.refresh(profile, session)
  assert.equal(refreshes, 1, 'a late request must reuse the saved refreshed token')
})

test('legacy OIDC upgrades saved sessions to thirty-minute refresh with short-token protection', async () => {
  let refreshes = 0, now = 1000_000
  const state = harness(async () => {
    refreshes++
    return Response.json({ access_token: 'renewed-' + refreshes, refresh_token: 'rotated-' + refreshes, token_type: 'Bearer', expires_in: 10 })
  })
  state.backend.now = () => now
  state.backend.discovery.set(profile.id, { tokenEndpoint: `${profile.oidc.issuer}/token` })
  const session = { issuer: profile.oidc.issuer, clientId: profile.oidc.clientId, accessToken: 'old', refreshToken: 'initial-refresh', expiresAt: 2801, identity: { sub: 'user-1' } }
  await state.backend.saveSession(profile, session)
  assert.equal((await state.backend.activeSession(profile)).accessToken, 'old')
  now += 1000
  const first = await state.backend.activeSession(profile)
  assert.equal(first.accessToken, 'renewed-1')
  assert.equal(first.expiresAt, 1011, 'do not inflate a ten-second token to sixty seconds')
  assert.equal((await state.backend.activeSession(profile)).accessToken, 'renewed-1')
  now += 5000
  assert.equal((await state.backend.activeSession(profile)).accessToken, 'renewed-2')
  await state.backend.refresh(profile, session)
  assert.equal(refreshes, 2, 'a late caller reuses the rotated pair')
})

test('a non-refreshable legacy session remains usable until its actual expiry', async () => {
  let now = 1000_000
  const state = harness(async () => { throw new Error('a session without a refresh token must not call the token endpoint') })
  state.backend.now = () => now
  const session = { issuer: profile.oidc.issuer, clientId: profile.oidc.clientId, accessToken: 'old', refreshToken: '', expiresAt: 1100, identity: { sub: 'user-1' } }
  await state.backend.saveSession(profile, session)
  assert.equal((await state.backend.activeSession(profile)).accessToken, 'old')
  now = 1100_000
  assert.equal(await state.backend.activeSession(profile), undefined)
  assert.equal(await state.backend.loadSession(profile), undefined)
})

function harness(fetch, config = {}) {
  const secrets = new Map()
  let route
  const ctx = {
    credentials: {
      async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref) } : undefined },
      async set(ref, value) { secrets.set(ref, value) },
      async unset(ref) { secrets.delete(ref) },
    },
    webServer: {
      host: '127.0.0.1', port: 3080,
      register(value) { route = value; return () => { route = undefined } },
    },
    effect(install) { return install() },
    logger: { warn() {}, error() {} },
  }
  return { ctx, secrets, route: () => route, backend: new WebOidcBackend(ctx, new Map([[profile.id, profile]]), config, { fetch }) }
}

function jwt(privateKey, claims, headerClaims = {}) {
  const encoded = value => Buffer.from(JSON.stringify(value)).toString('base64url')
  const header = encoded({ alg: 'RS256', kid: 'acceptance-key', ...headerClaims })
  const body = encoded(claims)
  const signature = sign('RSA-SHA256', Buffer.from(`${header}.${body}`), privateKey).toString('base64url')
  return `${header}.${body}.${signature}`
}

function callbackResponse() {
  return {
    status: 0, headers: {}, ended: false,
    writeHead(status, headers) { this.status = status; this.headers = headers },
    end() { this.ended = true },
  }
}

function providerFetch(options = {}) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = publicKey.export({ format: 'jwk' })
  const calls = []
  let currentNonce = ''
  let subject = options.subject ?? 'user-1'
  const fetch = async (url, init = {}) => {
    const target = String(url)
    calls.push({ target, init })
    // Requests carrying codes, tokens or provider metadata never follow redirects.
    assert.equal(init.redirect, 'error', target)
    if (target.endsWith('/.well-known/openid-configuration')) return Response.json({
      issuer: profile.oidc.issuer,
      authorization_endpoint: 'https://authorize.example.net/oauth/authorize?tenant=example',
      token_endpoint: 'https://tokens.example.net/oauth/token',
      userinfo_endpoint: 'https://userinfo.example.net/oauth/userinfo',
      jwks_uri: 'https://keys.example.net/oauth/jwks.json',
      revocation_endpoint: 'https://tokens.example.net/oauth/revoke',
      code_challenge_methods_supported: ['S256'], id_token_signing_alg_values_supported: ['RS256'],
      authorization_response_iss_parameter_supported: options.requireIssuer === true,
    })
    if (target.startsWith('https://tokens.example.net/oauth/token')) {
      const accessToken = 'access-token'
      const atHash = createHash('sha256').update(accessToken).digest().subarray(0, 16).toString('base64url')
      return Response.json({
        access_token: accessToken, refresh_token: 'refresh-token', token_type: 'Bearer', expires_in: 3600,
        ...(options.tokenResponse ?? {}),
        id_token: jwt(privateKey, {
          iss: profile.oidc.issuer, aud: options.audience ?? profile.oidc.clientId,
          ...(options.azp === undefined ? {} : { azp: options.azp }), sub: subject, nonce: currentNonce, at_hash: atHash,
          iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600,
        }),
      })
    }
    if (target === 'https://keys.example.net/oauth/jwks.json') return Response.json({ keys: [{ ...jwk, kid: 'acceptance-key', use: 'sig', alg: 'RS256' }] })
    if (target === 'https://userinfo.example.net/oauth/userinfo') return Response.json({ sub: options.userInfoSubject ?? subject, name: options.name })
    if (target.endsWith('/oauth/revoke')) return new Response('', { status: 200 })
    throw new Error(`unexpected fetch ${target}`)
  }
  return { calls, fetch, setNonce(value) { currentNonce = value } }
}

test('HTTP opt-in also applies to standard OIDC metadata endpoints', async () => {
  const developmentProfile = normalizeEnterpriseProfile({
    ...raw,
    allowInsecureDevelopment: true,
    insecureDevelopmentOrigin: 'http://192.0.2.10',
    oidc: { ...raw.oidc, issuer: 'http://192.0.2.10' },
  })
  const ctx = {
    credentials: {},
    webServer: { host: '127.0.0.1', port: 3080, register() { return () => {} } },
    effect(install) { return install() },
    logger: { warn() {} },
  }
  const metadata = endpointOrigin => ({
    issuer: developmentProfile.oidc.issuer,
    authorization_endpoint: `${endpointOrigin}/oauth/authorize`,
    token_endpoint: `${endpointOrigin}/oauth/token`,
    userinfo_endpoint: `${endpointOrigin}/oauth/userinfo`,
    jwks_uri: `${endpointOrigin}/oauth/jwks`,
    code_challenge_methods_supported: ['S256'],
    id_token_signing_alg_values_supported: ['RS256'],
  })
  const allowed = new WebOidcBackend(ctx, new Map([[developmentProfile.id, developmentProfile]]), {}, {
    fetch: async () => Response.json(metadata('http://192.0.2.10')),
  })
  const begin = await allowed.begin(developmentProfile.id)
  assert.equal(new URL(begin.authorizationURL).origin, 'http://192.0.2.10')

  const rejected = new WebOidcBackend(ctx, new Map([[developmentProfile.id, developmentProfile]]), {}, {
    fetch: async () => Response.json(metadata('http://192.0.2.11')),
  })
  assert.equal(new URL((await rejected.begin(developmentProfile.id)).authorizationURL).origin, 'http://192.0.2.11')
})

test('multi-audience ID Tokens require azp to identify this client', async () => {
  const provider = providerFetch({ audience: [profile.oidc.clientId, 'other-client'], azp: 'other-client' })
  const state = harness(provider.fetch)
  const begin = await state.backend.begin(profile.id)
  const authorization = new URL(begin.authorizationURL)
  provider.setNonce(authorization.searchParams.get('nonce'))
  const response = callbackResponse()
  await state.route().handler({ url: `/oauth/callback?code=x&state=${authorization.searchParams.get('state')}` }, response)
  assert.match(response.headers.location, /oidc_id_token_invalid/)
  assert.equal(state.secrets.size, 0)
})

test('UserInfo subject must match the ID Token subject', async () => {
  const provider = providerFetch({ userInfoSubject: 'attacker' })
  const state = harness(provider.fetch)
  const begin = await state.backend.begin(profile.id)
  const authorization = new URL(begin.authorizationURL)
  provider.setNonce(authorization.searchParams.get('nonce'))
  const response = callbackResponse()
  await state.route().handler({ url: `/oauth/callback?code=x&state=${authorization.searchParams.get('state')}` }, response)
  assert.match(response.headers.location, /oidc_userinfo_invalid/)
  assert.equal(state.secrets.size, 0)
})

test('standard UserInfo name is preferred and management-plane subject data cannot overwrite it', async () => {
  const provider = providerFetch({ name: 'Alice Example' })
  const state = harness(provider.fetch)
  const begin = await state.backend.begin(profile.id)
  const authorization = new URL(begin.authorizationURL)
  provider.setNonce(authorization.searchParams.get('nonce'))
  const response = callbackResponse()
  await state.route().handler({ url: `/oauth/callback?code=x&state=${authorization.searchParams.get('state')}` }, response)
  const session = JSON.parse(state.secrets.get(sessionRef(profile)))
  assert.equal(session.identity.name, 'Alice Example')
  assert.notEqual(session.identity.sub, 'management-subject-must-not-overwrite-oidc')
})

test('callback rejects duplicate security parameters', async () => {
  const provider = providerFetch()
  const state = harness(provider.fetch)
  const begin = await state.backend.begin(profile.id)
  const authorization = new URL(begin.authorizationURL)
  provider.setNonce(authorization.searchParams.get('nonce'))
  const stateValue = authorization.searchParams.get('state')
  const response = callbackResponse()
  await state.route().handler({ url: `/oauth/callback?code=a&code=b&state=${stateValue}` }, response)
  assert.match(response.headers.location, /oidc_callback_invalid/)
})

test('Web callback is fixed to the IPv4 loopback origin and return URLs are fail-closed', () => {
  const ctx = { credentials: {}, webServer: { host: '0.0.0.0', port: 3080 }, effect() {}, logger: { warn() {} } }
  assert.throws(() => new WebOidcBackend(ctx, new Map([[profile.id, profile]]), {}, { fetch: async () => {} }), /exactly 127\.0\.0\.1/)
  const local = { ...ctx, webServer: { host: '127.0.0.1', port: 3080 } }
  assert.throws(() => new WebOidcBackend(local, new Map([[profile.id, profile]]), { publicBaseURL: 'https://dsh.example.edu' }, { fetch: async () => {} }), /does not accept publicBaseURL/)
  assert.throws(() => new WebOidcBackend(local, new Map([[profile.id, profile]]), { returnPath: 'https://evil.example/' }, { fetch: async () => {} }), /same-origin absolute path/)
  assert.throws(() => new WebOidcBackend({ ...ctx, webServer: { host: '127.0.0.1', port: 0 } }, new Map([[profile.id, profile]]), {}, { fetch: async () => {} }), /valid DSH WebServer port/)
})

test('Web management projects the trusted Enterprise Profile as a read-only provider card', async () => {
  const state = harness(providerFetch().fetch)
  const management = await state.backend.management()
  assert.equal(management.schemaVersion, 'dsh-oidc/management/v1alpha1')
  assert.equal(management.mode, 'profile')
  assert.deepEqual(management.capabilities, { manageProfiles: false, manageModels: false, restart: false })
  assert.equal(management.profiles[0].providerID, '')
  assert.equal(management.profiles[0].runtime.modelSource, 'none')
  assert.deepEqual(management.profiles[0].runtime.models, [])
  assert.throws(() => state.backend.configure(profile.id), error => error.code === 'oidc_management_unsupported')
})


for (const suffix of ['', '&iss=', '&iss=https://wrong.example', '&iss=https://id.example.edu&iss=https://id.example.edu']) {
  test('identity callback checks required issuer before exchanging the code: ' + suffix, async () => {
    const provider = providerFetch({ requireIssuer: true }), state = harness(provider.fetch)
    const auth = new URL((await state.backend.begin(profile.id)).authorizationURL)
    const response = callbackResponse()
    await state.route().handler({ url: '/oauth/callback?code=x&state=' + auth.searchParams.get('state') + suffix }, response)
    assert.match(response.headers.location, /oidc_callback_invalid/)
    assert.ok(!provider.calls.some(call => call.target.startsWith('https://tokens.example.net/oauth/token')))
  })
}

async function signInForScopes(state, provider) {
  const authorization = new URL((await state.backend.begin(profile.id)).authorizationURL)
  provider.setNonce(authorization.searchParams.get('nonce'))
  const response = callbackResponse()
  await state.route().handler({ url: `/oauth/callback?code=x&state=${authorization.searchParams.get('state')}` }, response)
  return response
}

for (const scope of ['openid profile offline_access', 'openid']) {
  test('standard login persists the returned grant across backend restart: ' + scope, async () => {
    const provider = providerFetch({ tokenResponse: { scope } }), state = harness(provider.fetch)
    assert.match((await signInForScopes(state, provider)).headers.location, /dsh_oidc=connected/)
    assert.deepEqual(JSON.parse(state.secrets.get(sessionRef(profile))).scopes, scope.split(' '))
    const restarted = new WebOidcBackend(state.ctx, new Map([[profile.id, profile]]), {}, { fetch: provider.fetch })
    assert.deepEqual((await restarted.accountAuthorization(profile.id)).scopes, scope.split(' '))
  })
}

test('a fresh omitted scope uses only the scopes sent in that authorization flow', async () => {
  const provider = providerFetch(), state = harness(provider.fetch)
  const authorization = new URL((await state.backend.begin(profile.id)).authorizationURL)
  provider.setNonce(authorization.searchParams.get('nonce'))
  state.backend.profiles.set(profile.id, normalizeEnterpriseProfile({ ...raw, oidc: { ...raw.oidc, scopes: [...raw.oidc.scopes, 'example.extra'] } }))
  const response = callbackResponse()
  await state.route().handler({ url: `/oauth/callback?code=x&state=${authorization.searchParams.get('state')}` }, response)
  assert.match(response.headers.location, /dsh_oidc=connected/)
  assert.deepEqual((await state.backend.accountAuthorization(profile.id)).scopes, authorization.searchParams.get('scope').split(' '))
})

test('standard refresh replaces a narrowed grant and retains it when a later response omits scope', async () => {
  const options = { tokenResponse: { scope: 'openid profile' } }
  const provider = providerFetch(options), state = harness(provider.fetch)
  assert.match((await signInForScopes(state, provider)).headers.location, /dsh_oidc=connected/)
  options.tokenResponse = { scope: 'openid' }
  state.backend.now = () => Date.now() + 3600_000
  assert.deepEqual((await state.backend.accountAuthorization(profile.id)).scopes, ['openid'])
  assert.deepEqual(JSON.parse(state.secrets.get(sessionRef(profile))).scopes, ['openid'])
  options.tokenResponse = {}
  state.backend.now = () => Date.now() + 7200_000
  assert.deepEqual((await state.backend.accountAuthorization(profile.id)).scopes, ['openid'])
  const refreshes = provider.calls.filter(call => call.init.body?.get('grant_type') === 'refresh_token')
  assert.equal(refreshes.length, 2)
  assert.ok(refreshes.every(call => !call.init.body.has('scope')), 'renewal must not request configured or additional scopes')
})

test('legacy sessions remain usable with unknown scopes until the provider explicitly returns a grant', async () => {
  const options = { tokenResponse: { scope: 'openid' } }
  const provider = providerFetch(options), state = harness(provider.fetch)
  assert.match((await signInForScopes(state, provider)).headers.location, /dsh_oidc=connected/)
  const saved = JSON.parse(state.secrets.get(sessionRef(profile)))
  delete saved.scopes
  state.secrets.set(sessionRef(profile), JSON.stringify(saved))
  assert.deepEqual((await state.backend.accountAuthorization(profile.id)).scopes, [])
  options.tokenResponse = {}
  state.backend.now = () => Date.now() + 3600_000
  assert.deepEqual((await state.backend.accountAuthorization(profile.id)).scopes, [])
  assert.equal(Object.hasOwn(JSON.parse(state.secrets.get(sessionRef(profile))), 'scopes'), false)
  assert.equal((await state.backend.status(profile.id)).state, 'connected')
  options.tokenResponse = { scope: 'openid' }
  state.backend.now = () => Date.now() + 7200_000
  assert.deepEqual((await state.backend.accountAuthorization(profile.id)).scopes, ['openid'])
})

test('invalid token scope is rejected before login or refresh can persist it', async t => {
  for (const scope of [null, ['openid'], '', 'openid\tprofile', 'openid "profile"']) {
    await t.test(JSON.stringify(scope), async () => {
      const options = { tokenResponse: { scope } }
      const provider = providerFetch(options), state = harness(provider.fetch)
      assert.match((await signInForScopes(state, provider)).headers.location, /oidc_token_invalid/)
      assert.equal(state.secrets.size, 0)
      options.tokenResponse = { scope: 'openid profile' }
      assert.match((await signInForScopes(state, provider)).headers.location, /dsh_oidc=connected/)
      const before = state.secrets.get(sessionRef(profile))
      options.tokenResponse = { scope }
      state.backend.now = () => Date.now() + 3600_000
      await assert.rejects(state.backend.accountAuthorization(profile.id), error => error.code === 'oidc_refresh_failed')
      assert.equal(state.secrets.get(sessionRef(profile)), before)
    })
  }
})
