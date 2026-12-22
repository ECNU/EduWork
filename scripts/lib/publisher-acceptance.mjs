import assert from 'node:assert/strict'
import { contentUpdateSource } from '../../dsh-host/content-update-protocol.mjs'

// Resolve exactly what the desktop reads, including platform overrides.
// Load the Host only when running acceptance, not when listing build stages.
export async function publisherForAcceptance(product, platform) {
  const { readPublisherBootstrap } = await import('../../dsh-host/publisher-bootstrap.mjs')
  return readPublisherBootstrap({ ownership: 'publisher', product, platform })
}

// The packaged descriptor defines which signed components the first launch
// must activate. Bundled skills do not require a downloaded skill revision.
export function verifyPublisherFirstLaunch(descriptor, started) {
  const source = contentUpdateSource(descriptor?.contentUpdates)
  assert.ok(source && (source.configuration || source.skills), 'Publisher acceptance requires an enabled content source')
  for (const component of ['configuration', 'skills']) {
    if (!source[component]) continue
    const revision = started?.[`${component}Revision`]
    assert.ok(Number.isSafeInteger(revision) && revision > 0,
      `First launch did not activate signed publisher ${component}`)
  }
}
