import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { nativeEntryIds } from '../../../dsh-host/native-profile.mjs'
import { genericMarkSVG, productDocumentTitle, productIdentity } from '../src/identity.js'

const upstream = process.env.EDUWORK_TEST_UPSTREAM

test('the desktop profile covers only the reviewed upstream welcome notice', { skip: !upstream }, async () => {
  const { brand } = JSON.parse(await readFile(new URL('../../../config/distributions/generic.json', import.meta.url), 'utf8'))
  const notice = await import(pathToFileURL(join(upstream, 'packages/client/ui-settings-models/src/onboarding-copy.ts')))
  const entries = nativeEntryIds([{ id: 'eduwork-brand-settings', config: brand }])
  const settings = entries.find(entry => entry.id === notice.WELCOME_NOTICE_SETTINGS_NAMESPACE)
  assert.ok(brand.upstreamWelcomeNoticeVersion)
  assert.equal(settings?.config?.[notice.WELCOME_NOTICE_ACK_FIELD], notice.WELCOME_NOTICE_VERSION,
    'Review the pinned upstream welcome text before changing the distribution notice version')
})

test('official navigation restores the product title and preserves session names', () => {
  assert.equal(productDocumentTitle('DeepSeek Harness', 'EduWork@Example'), 'EduWork@Example')
  assert.equal(productDocumentTitle('我的课程 — DeepSeek Harness', 'EduWork'), '我的课程 — EduWork')
  for (const title of ['我的课程 — EduWork', '关于 DeepSeek Harness', 'Other page']) {
    assert.equal(productDocumentTitle(title, 'EduWork'), title)
  }
})

test('new public profiles have a neutral identity without institution configuration', () => {
  assert.deepEqual(productIdentity(), { name: 'EduWork', logoUrl: '', styleLabels: { dsh: '蓝色', 'ecnu-liwa': '红色' } })
})

test('edition identity comes from composition while historical user branding cannot replace it', () => {
  const snapshot = {
    base: { product: { name: 'EduWork@Example', logoUrl: '/brand/example.svg', styleLabels: { 'ecnu-liwa': '学校红' } } },
    value: { product: { name: 'Old product', logoUrl: '/old.svg' }, visualStyle: 'dsh' },
    user: { product: { name: 'Old product' } },
  }
  assert.deepEqual(productIdentity(snapshot), {
    name: 'EduWork@Example', logoUrl: '/brand/example.svg', styleLabels: { dsh: '蓝色', 'ecnu-liwa': '学校红' },
  })
  assert.equal(snapshot.value.visualStyle, 'dsh')
})

test('logos admit explicit image assets without arbitrary protocols or implicit remote origins', () => {
  for (const logoUrl of ['javascript:alert(1)', 'file:///private/logo.svg', '//unknown.example/logo.svg', 'relative.svg']) {
    assert.equal(productIdentity({ base: { product: { logoUrl } } }).logoUrl, '')
  }
  for (const logoUrl of ['/brand/logo.svg', 'https://example.test/logo.png', 'data:image/svg+xml,%3Csvg/%3E']) {
    assert.equal(productIdentity({ base: { product: { logoUrl } } }).logoUrl, logoUrl)
  }
  assert.doesNotMatch(genericMarkSVG('" onload="alert(1)'), /onload|alert/)
  assert.match(genericMarkSVG('#9f2636'), /#9f2636/)
})
