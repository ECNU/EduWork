import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const checker = fileURLToPath(new URL('../scripts/check-source-docs.mjs', import.meta.url))

test('links in prose are checked, including those whose text is code, and links shown as code are not', async t => {
  const root = await mkdtemp(join(tmpdir(), 'source-docs-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'guide.md'), [
    '[`guide.md`](guide.md) shows an image with `![说明](<路径.png>)` or ``[a](`b`.md)``.',
    '`` is not closed by one backtick: [d](missing-1.md) `',
    '\\` is not code: [e](missing-2.md) and `f`',
    '',
    '```md',
    '[c](block.md)',
    '```',
    '',
    '[g](missing.md)',
    '',
  ].join('\n'))
  const error = await run(process.execPath, [checker, root]).then(() => assert.fail('a missing link passed'), error => error)
  assert.equal(error.code, 1)
  const report = JSON.parse(error.stdout)
  assert.deepEqual(report.broken, ['missing-1.md', 'missing-2.md', 'missing.md'].map(target => ({ file: 'guide.md', target })))
  assert.equal(report.links, 4)
})
