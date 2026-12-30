import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

// The official visible webview and the background Agent must pass the same
// account to DesktopBrowserGuests. Keep ungrouped Sessions separate.
export const browserStoragePatch = Object.freeze({
  id: 'eduwork-sidebar-workspace-storage-v1',
  package: '@deepseek-ai/dsh-client-ui-sidebar-browser',
  version: '0.4.0-rc.2',
  file: 'lib/client.js',
  beforeSHA256: '5e1c5ec2005d56ec581f09453bc86ce38b6709da6f24361919c7a0e45042fc00',
  afterSHA256: '11dce739cc945206e0edf4753be94f542a9f2881518e13145131f61ed6227ff8',
})

const before = 'const workspace=source.getSnapshot().items.find(item=>item.sessionIds.some(id=>id===sessionId));return workspace===void 0?`session:${sessionId}`:`cwd:${workspace.path}`'
const after = 'const owners=source.getSnapshot().items.filter(item=>item.sessionIds.includes(sessionId));const id=owners.length===1?owners[0].workspaceId:void 0;return typeof id==="string"&&id.length>0?`workspace:${id}`:`session:${sessionId}`'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

export function adaptBrowserStorage(bytes) {
  assert.equal(sha(bytes), browserStoragePatch.beforeSHA256, 'Unexpected DSH Sidebar client')
  const source = bytes.toString('utf8')
  assert.equal(source.split(before).length, 2, 'Expected one workspace resolver')
  const adapted = source.replace(before, after)
  assert.equal(sha(adapted), browserStoragePatch.afterSHA256, 'Unexpected Sidebar workspace adaptation')
  return adapted
}
