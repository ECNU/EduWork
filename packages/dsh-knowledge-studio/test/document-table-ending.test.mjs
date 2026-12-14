import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import test from 'node:test'

test('a final table has a compact paragraph for legacy DOC export without changing block counts', () => {
  const output = execFileSync(process.env.DSH_OFFICE_PYTHON || 'python', ['-I', '-X', 'utf8', '-c', `
from pathlib import Path
import io, sys
import docx
sys.path.insert(0, sys.argv[1])
from dsh_office.documents.shared import add_blocks
table = {"type":"table","rows":[["EduWork", None]]}
paragraph = {"type":"paragraph","text":"Following paragraph"}

def build(blocks):
    doc = docx.Document()
    counts = add_blocks(doc, blocks, root=Path.cwd(), docx=docx)
    assert sum(counts.values()) == len(blocks)
    buf = io.BytesIO()
    doc.save(buf)
    return docx.Document(buf)

for blocks in ([table], [paragraph,table], [table,table]):
    doc = build(blocks)
    assert len(doc.tables) == blocks.count(table)
    assert [c.text for c in doc.tables[-1].rows[0].cells] == ["EduWork",""]
    assert [p.text for p in doc.paragraphs] == ["Following paragraph"] * blocks.count(paragraph) + [""]
    tail = doc.paragraphs[-1]
    assert tail._p.getprevious().tag == docx.oxml.ns.qn("w:tbl")
    assert tail.paragraph_format.line_spacing.pt == 1
    assert tail.paragraph_format.space_after.pt == 0
doc = build([table,paragraph])
assert [p.text for p in doc.paragraphs] == ["Following paragraph"]
print("ok")
`, resolve('packages/artifact-services/python')], { encoding: 'utf8', windowsHide: true })
  assert.equal(output.trim(), 'ok')
})
