import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import { basicEvidence, verifyBasicCitation } from '../lib/basic-evidence.js'
import { createEvidenceBundle } from '../lib/evidence-labels.js'

const keep = process.argv.includes('--keep')
const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-knowledge-studio-p0-')))
const workspace = { id: 'ws-1', path: join(root, '中文资料 café 🚀') }
const path = '课程/研究.md'
const text = '# 研究\nTransformer 的注意力机制\n## 实验\n实验代码位于 src/experiment.py'

async function openWorkspace() {
  const ctx = new Context()
  await ctx.plugin(LocalFileSystem, { cwd: workspace.path })
  return ctx.fs
}

try {
  await mkdir(join(workspace.path, '课程'), { recursive: true })
  await mkdir(join(workspace.path, '课程备份'))
  await writeFile(join(workspace.path, path), text)
  await writeFile(join(workspace.path, '课程备份/研究.md'), '注意力机制，不能混入指定范围')
  const before = (await readdir(root, { recursive: true })).sort()

  const fs = await openWorkspace()
  const [focused, map] = await Promise.all([
    basicEvidence(fs, workspace, '注意力机制', { pathPrefix: '课程', limit: 1 }),
    basicEvidence(fs, workspace, '实验', { pathPrefix: path, mindmap: true }),
  ])
  assert.deepEqual(map.map(item => [item.path, item.lineStart, item.content]), [
    [path, 2, 'Transformer 的注意力机制'],
    [path, 4, '实验代码位于 src/experiment.py'],
  ])
  assert.equal(focused.length, 1)
  assert.equal(focused[0].evidenceId, map[0].evidenceId)
  assert.notEqual(map[0].evidenceId, map[1].evidenceId)
  assert.ok(map.every(item => item.evidenceId.startsWith('file_')))

  const bundle = createEvidenceBundle(map, { mindmap: true })
  const draft = { nodes: [{ evidenceIds: ['S2', 'S99'] }] }
  const restored = JSON.parse(bundle.restore('mindmap', JSON.stringify(draft)))
  assert.deepEqual(restored.nodes[0].evidenceIds, [map[1].evidenceId])

  const reopened = await openWorkspace()
  const repeated = await basicEvidence(reopened, workspace, '实验', { pathPrefix: path })
  assert.equal(repeated[0].evidenceId, map[1].evidenceId)
  assert.equal(await verifyBasicCitation(reopened, workspace, map[1]), true)
  await writeFile(join(workspace.path, path), text + '，已修订')
  assert.equal(await verifyBasicCitation(reopened, workspace, map[1]), false)
  const [latest] = await basicEvidence(reopened, workspace, '实验', { pathPrefix: path })
  assert.notEqual(latest.evidenceId, map[1].evidenceId)
  assert.equal(await verifyBasicCitation(reopened, workspace, latest), true)
  assert.deepEqual((await readdir(root, { recursive: true })).sort(), before)

  console.log(JSON.stringify({
    ok: true,
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    checks: ['Unicode workspace', 'scoped concurrent reads', 'source order and ranking',
      'citation labels', 'reread and revision checks', 'no extra workspace files'],
  }, null, 2))
} finally {
  if (!keep) await rm(root, { recursive: true, force: true })
  else console.error(`P0 artifacts kept at ${root}`)
}
