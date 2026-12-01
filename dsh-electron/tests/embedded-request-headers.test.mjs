import test from 'node:test'
import assert from 'node:assert/strict'
import { embeddedRequestHeaders } from '../src/embedded-request-headers.mjs'
const descriptor = { origin: 'https://studio.example.test' }
const v1 = 'OSS synthetic-id:' + 'a'.repeat(27) + '='
const v4 = 'OSS4-HMAC-SHA256 Credential=synthetic/20261201/test-region/oss/aliyun_v4_request, AdditionalHeaders=host;x-oss-security-token, Signature=' + 'a'.repeat(64)
const request = (Authorization = v1) => ({ url: 'https://storage.example.test/paper.pdf', resourceType: 'xhr', method: 'PUT', requestHeaders: {
  Authorization, 'x-oss-security-token': 'synthetic-sts', Cookie: 'application-session=synthetic', 'X-CSRF-Token': 'synthetic-csrf', 'Content-Type': 'application/pdf',
} })

test('same-origin login headers remain intact and the input is not mutated', () => {
  const input = { ...request('Bearer synthetic-login'), url: descriptor.origin + '/api/upload' }, before = structuredClone(input)
  assert.deepEqual(embeddedRequestHeaders(descriptor, input), input.requestHeaders)
  assert.deepEqual(input, before)
})

for (const signature of [v1, v4, v4.replace(' AdditionalHeaders=host;x-oss-security-token,', '')]) {
  test(`HTTPS object-store request keeps ${signature.startsWith('OSS ')?'V1':'V4'} signature and STS token, not application login headers`, () => {
    const input = request(signature), before = structuredClone(input), out = embeddedRequestHeaders(descriptor, input)
    assert.equal(out.Authorization, signature); assert.equal(out['x-oss-security-token'], 'synthetic-sts')
    assert.equal(out.Cookie, undefined); assert.equal(out['X-CSRF-Token'], undefined); assert.equal(out['Content-Type'], 'application/pdf')
    assert.deepEqual(input, before)
  })
}

test('all multipart lifecycle methods use the same request-signature policy', () => {
  for (const method of ['GET', 'HEAD', 'PUT', 'POST', 'DELETE']) assert.equal(embeddedRequestHeaders(descriptor, { ...request(), method }).Authorization, v1)
})

test('header names are case insensitive', () => {
  const input = request(); input.requestHeaders = { authorization: v1, 'X-OSS-SECURITY-TOKEN': 'synthetic-sts', cOoKiE: 'synthetic', 'x-CsRf-Token': 'synthetic' }
  assert.deepEqual(embeddedRequestHeaders(descriptor, input), { authorization: v1, 'X-OSS-SECURITY-TOKEN': 'synthetic-sts' })
})

test('cross-origin bearer, basic, unknown and malformed credentials are still stripped', () => {
  for (const auth of ['Bearer synthetic-login', 'Basic c3ludGhldGlj', 'Unknown synthetic', 'OSS fake', 'OSS id:' + 'a'.repeat(26) + '=',
    v1 + '\r\nX-Test: bad', v4.replace('Signature=', 'Signature=x'), v4 + ', Credential=other', v4.replace('aliyun_v4_request', 'aws4_request'),
    v4.replace('host;x-oss-security-token', ''), ['OSS fake']]) assert.equal(embeddedRequestHeaders(descriptor, request(auth)).Authorization, undefined)
})

test('no signature exception for insecure URLs, navigation, absent STS tokens or malformed URLs', () => {
  for (const patch of [{ url: 'http://storage.example.test/paper.pdf' }, { url: 'https://user:password@storage.example.test/file' },
    { url: 'not a URL' }, { resourceType: 'mainFrame' }, { resourceType: 'image' }, { method: 'OPTIONS' }]) {
    const out = embeddedRequestHeaders(descriptor, { ...request(), ...patch }); assert.equal(out.Authorization, undefined); assert.equal(out.Cookie, undefined)
  }
  for (const token of [undefined, '', '   ', 'bad\r\ntoken']) {
    const input = request(); input.requestHeaders['x-oss-security-token'] = token
    assert.equal(embeddedRequestHeaders(descriptor, input).Authorization, undefined)
  }
})
