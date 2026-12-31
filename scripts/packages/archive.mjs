import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'

function paxAttributes(payload) {
  const attrs = new Map()
  for (let pos = 0; pos < payload.length;) {
    const space = payload.indexOf(32, pos)
    if (space <= pos) break
    const len = Number.parseInt(payload.subarray(pos, space).toString('utf8'), 10)
    if (!Number.isSafeInteger(len) || len <= space - pos + 1 || pos + len > payload.length) break
    const record = payload.subarray(space + 1, pos + len - 1).toString('utf8')
    const eq = record.indexOf('=')
    if (eq > 0) attrs.set(record.slice(0, eq), record.slice(eq + 1))
    pos += len
  }
  return attrs
}

export function archiveFiles(bytes) {
  const tar = gunzipSync(bytes, { maxOutputLength: 256 * 1024 * 1024 }), files = new Map()
  const string = buffer => buffer.toString('utf8').replace(/\0.*$/s, '')
  let longPath = ''
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every(byte => byte === 0)) break
    const prefix = string(header.subarray(345, 500))
    const size = parseInt(string(header.subarray(124, 136)).trim() || '0', 8)
    assert.ok(Number.isSafeInteger(size) && size >= 0 && offset + 512 + size <= tar.length, 'Invalid tar entry')
    const type = header[156]
    const payload = tar.subarray(offset + 512, offset + 512 + size)
    // npm produces ordinary files plus optional PAX / GNU LongLink metadata; never follow archive links.
    if (type === 120) {
      const pax = paxAttributes(payload)
      if (pax.has('path')) longPath = pax.get('path')
    } else if (type === 76) {
      longPath = string(payload)
    } else if (type === 0 || type === 48) {
      const name = longPath || ((prefix ? prefix + '/' : '') + string(header.subarray(0, 100)))
      longPath = ''
      assert.ok(name.startsWith('package/') && !name.split('/').includes('..'), `Unsafe archive path: ${name}`)
      assert.ok(!files.has(name.slice(8)), `Duplicate archive file: ${name}`)
      files.set(name.slice(8), payload)
    } else {
      if (type !== 103) longPath = ''
      assert.ok([53, 103].includes(type), `Unsupported tar entry type: ${type}`)
    }
    offset += 512 + Math.ceil(size / 512) * 512
  }
  return files
}

export function inspectArchive(bytes, selected, expectedVersion) {
  const files = archiveFiles(bytes)
  const verifiedUpstream = new Set()
  assert.ok(files.has('package.json'), 'Missing packed manifest')
  const manifest = JSON.parse(files.get('package.json'))
  assert.equal(manifest.name, selected.name)
  assert.equal(manifest.version, expectedVersion)
  assert.equal(manifest.repository.url, 'git+https://github.com/ECNU/EduWork.git')
  assert.equal(manifest.repository.directory, selected.directory)
  if (selected.id === 'dsh-verymath') {
    assert.ok(!manifest.private, 'VeryMath plugin archive must be publishable')
    assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml', 'Missing VeryMath plugin bundle registration')
    for (const file of ['UPSTREAM.json', 'SKILLS.json', 'LICENSING.md', 'NOTICE.md', 'LICENSE', 'LICENSE-MIT', 'README.md', 'README_EN.md', 'cordis.patch.yml', 'lib/index.js', 'lib/client.js']) {
      assert.ok(files.has(file), `Missing VeryMath inventory, runtime or license ${file}`)
    }
    assert.match(files.get('LICENSE').toString('utf8'), /木兰宽松许可证/)
    assert.match(files.get('LICENSE-MIT').toString('utf8'), /MIT License/)
    const upstream = JSON.parse(files.get('UPSTREAM.json'))
    const overrides = new Map(upstream.patches.map(patch => [patch.path, patch.sha256]))
    for (const source of upstream.sources) {
      assert.match(source.commit, /^[0-9a-f]{40}$/)
      for (const entry of source.files) {
        const path = `${source.repository.split('/')[1]}/${entry.path}`
        const name = `skills/${path}`, content = files.get(name)
        assert.ok(content, `Missing official VeryMath resource ${name}`)
        assert.equal(createHash('sha256').update(content).digest('hex'), overrides.get(path) ?? entry.sha256, `Official resource changed: ${name}`)
        if (!overrides.has(path)) assert.equal(content.length, entry.size, name)
        verifiedUpstream.add(name)
      }
    }
  }
  if (manifest.license === 'MulanPSL-2.0 AND MIT') {
    // The migration is prospective: retain the historical grant and scope in
    // every standalone archive, not only in the repository's documentation.
    for (const file of ['LICENSE', 'LICENSE-MIT', 'LICENSING.md']) {
      assert.ok(files.has(file), `Missing licensing document ${file}`)
    }
    assert.match(files.get('LICENSE').toString('utf8'), /木兰宽松许可证/)
    assert.match(files.get('LICENSE-MIT').toString('utf8'), /MIT License/)
  }
  for (const entry of Object.values(manifest.exports || {})) {
    assert.equal(typeof entry, 'string', 'Review new conditional exports before publishing')
    // A subpath pattern such as ./locale/*.json needs at least one packed file it matches.
    const [head, tail] = entry.replace(/^\.\//, '').split('*')
    assert.ok(tail === undefined ? files.has(head) : [...files.keys()].some(name => name.length > head.length + tail.length && name.startsWith(head) && name.endsWith(tail)), `Missing packed export ${entry}`)
  }
  const calendarSkills = {
    'dsh-calendar': 'calendar-management',
    'dsh-calendar-subscriptions': 'calendar-subscriptions',
    'dsh-academic-calendar': 'academic-calendar',
  }
  if (calendarSkills[selected.id]) {
    assert.ok(!manifest.private, 'Calendar package must be publishable')
    for (const file of ['LICENSE', 'lib/index.js', 'lib/tools.js', `skills/${calendarSkills[selected.id]}/SKILL.md`]) {
      assert.ok(files.has(file), `Missing calendar package file ${file}`)
    }
    if (selected.id === 'dsh-academic-calendar') {
      assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml')
      assert.ok(files.has('cordis.patch.yml'), 'Missing calendar bundle registration')
    }
  }
  if (selected.id === 'dsh-decision') {
    assert.ok(!manifest.private, 'Decision plugin archive must be publishable')
    assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml', 'Missing decision plugin bundle')
    for (const file of ['lib/index.js', 'lib/core.js', 'skills/decision/SKILL.md', 'cordis.patch.yml', 'README.md', 'README_EN.md', 'LICENSE']) {
      assert.ok(files.has(file), `Missing decision plugin file ${file}`)
    }
  }
  if (selected.id === 'dsh-diagram') {
    assert.ok(!manifest.private, 'Diagram plugin archive must be publishable')
    assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml', 'Missing diagram plugin bundle')
    // The renderer serves draw.io offline from the archive; nothing is fetched at run time.
    for (const file of ['src/index.js', 'src/figure.js', 'src/renderer.js', 'src/host/host.html', 'src/host/host.js', 'src/host/check.js', 'src/host/route.js', 'lib/client.js', 'skills/diagram/SKILL.md', 'drawio.lock.json', 'vendor/drawio/.vendored.json', 'vendor/drawio/index.html', 'vendor/drawio/js/app.min.js', 'vendor/drawio/js/libavoid-js/libavoid.min.js', 'vendor/drawio/js/libavoid-js/LICENSE', 'vendor/drawio/LICENSE', 'cordis.patch.yml', 'NOTICE', 'THIRD_PARTY_NOTICES.md', 'README.md', 'README_EN.md', 'LICENSE']) {
      assert.ok(files.has(file), `Missing diagram plugin file ${file}`)
    }
    // Each draw.io file is the one extracted from the pinned draw.war, or laid over it, as listed when it was vendored.
    const vendored = JSON.parse(files.get('vendor/drawio/.vendored.json'))
    assert.deepEqual(vendored.recipe.lock, JSON.parse(files.get('drawio.lock.json')), 'Vendored draw.io differs from drawio.lock.json')
    for (const [path, sha256] of Object.entries(vendored.files)) {
      const name = `vendor/drawio/${path}`, content = files.get(name)
      assert.ok(content, `Missing vendored draw.io file ${name}`)
      assert.equal(createHash('sha256').update(content).digest('hex'), sha256, `Vendored draw.io file changed: ${name}`)
      verifiedUpstream.add(name)
    }
    for (const name of files.keys()) {
      if (name.startsWith('vendor/') && name !== 'vendor/drawio/.vendored.json') assert.ok(verifiedUpstream.has(name), `Unlisted vendored file ${name}`)
    }
  }
  if (selected.id === 'dsh-webapp-pool') {
    assert.ok(!manifest.private, 'Web app pool archive must be publishable')
    assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml', 'Missing web app pool bundle')
    for (const file of ['lib/index.js', 'lib/client.js', 'lib/scan.ps1', 'cordis.patch.yml', 'README.md', 'README_EN.md', 'LICENSE']) {
      assert.ok(files.has(file), `Missing web app pool file ${file}`)
    }
  }
  if (selected.id === 'dsh-auto-approval') {
    assert.ok(!manifest.private, 'Auto-approval plugin archive must be publishable')
    assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml', 'Missing auto-approval plugin bundle')
    for (const file of ['lib/index.js', 'lib/review.js', 'lib/rules.js', 'lib/questions.js', 'cordis.patch.yml', 'README.md', 'README_EN.md', 'LICENSE']) {
      assert.ok(files.has(file), `Missing auto-approval plugin file ${file}`)
    }
  }
  if (['dsh-side-chat', 'dsh-message-edit', 'dsh-annotation'].includes(selected.id)) {
    assert.ok(!manifest.private, 'Conversation plugin archive must be publishable')
    assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml', 'Missing native plugin bundle registration')
    for (const file of ['lib/index.js', 'lib/client.js', 'cordis.patch.yml', 'README.md', 'README_EN.md', 'LICENSE']) {
      assert.ok(files.has(file), `Missing conversation plugin file ${file}`)
    }
  }
  if (selected.id === 'dsh-mail') {
    // Downstream npm audit cannot see dependencies embedded in JavaScript.
    // Bind the build-time security inventory to the exact bytes being published,
    // including lazy protocol chunks; inspecting only lib/index.js misses them.
    assert.ok(files.has('lib/bundled-dependencies.json'), 'Missing mail bundle inventory')
    const inventory = JSON.parse(files.get('lib/bundled-dependencies.json'))
    assert.equal(inventory.schemaVersion, 1)
    assert.deepEqual(inventory.package, { name: manifest.name, version: manifest.version })
    const outputs = [...files.keys()].filter(file => file.startsWith('lib/') && file.endsWith('.js')).sort()
    assert.deepEqual(inventory.outputs.map(row => row.path).sort(), outputs, 'Mail inventory must cover every packed JS file')
    for (const row of inventory.outputs) {
      assert.equal(createHash('sha256').update(files.get(row.path)).digest('hex'), row.sha256, `Mail inventory hash mismatch: ${row.path}`)
    }
    for (const name of ['imapflow', 'mailparser', 'nodemailer']) {
      assert.ok(inventory.dependencies.some(row => row.name === name && row.version && row.integrity), `Missing bundled mail dependency: ${name}`)
    }
  }
  if (selected.id === 'dsh-literature') {
    for (const file of ['LICENSE', 'NOTICE.md', 'UPSTREAM.json', 'README.md', 'README_EN.md', 'cordis.patch.yml']) {
      assert.ok(files.has(file), `Missing literature provenance or bundle file ${file}`)
    }
    for (const entry of Object.values(manifest.exports).filter(entry => entry.endsWith('.js'))) {
      assert.ok(files.has(entry.slice(2).replace(/\.js$/, '.d.ts')), `Missing literature declaration for ${entry}`)
    }
  }
  if (selected.id === 'dsh-desktop-pet') {
    for (const file of ['LICENSE', 'skins/LICENSE', 'README.md', 'README_EN.md', 'cordis.patch.yml',
      'lib/client.js', 'lib/page/pet.html', 'lib/page/pet.js', 'lib/page/pet.css', 'lib/pet-state.js', 'lib/skin-files.js']) {
      assert.ok(files.has(file), `Missing desktop pet runtime or license file ${file}`)
    }
    for (const id of ['eduwork-page', 'eduwork-page-blue', 'dafeiyu', 'ecnu-huashi', 'ecnu-huashi-boy', 'ecnu-huashi-dumpling', 'ecnu-huashi-girl']) {
      assert.ok(files.has(`skins/${id}/skin.json`), `Missing built-in character ${id}`)
      const references = value => {
        if (typeof value === 'string' && /\.(svg|png|webp)$/i.test(value)) {
          assert.ok(files.has(`skins/${id}/${value}`), `Missing packed character image ${id}/${value}`)
        } else if (value && typeof value === 'object') Object.values(value).forEach(references)
      }
      references(JSON.parse(files.get(`skins/${id}/skin.json`)))
    }
    assert.ok(!manifest.private, 'Desktop pet archive must be publishable')
    assert.ok(!manifest.peerDependencies?.['@eduwork/desktop-services'], 'Host service injection is not an npm dependency')
  }
  if (selected.id === 'dsh-remote-access') {
    assert.equal(manifest.bin?.['eduwork-remote-relay'], 'lib/relay.js', 'Missing remote relay command')
    for (const file of ['lib/relay.js', 'lib/web/index.html', 'lib/web/loader.js', 'lib/web/loader.css',
      'lib/web/sw.js', 'lib/web/preamble.js', 'lib/web/manifest.webmanifest', 'lib/web/icon.svg', 'lib/web/icon.png',
      'lib/THIRD_PARTY_LICENSES.txt', 'docs/PROTOCOL.md', 'cordis.patch.yml', 'README.md', 'README_EN.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md']) {
      assert.ok(files.has(file), `Missing remote runtime, protocol or license file ${file}`)
    }
  }
  for (const [file, content] of files) {
    // Official skills include their own tests/templates. Only exact inventoried
    // bytes qualify, never arbitrary files under a broad vendor prefix.
    if (!verifiedUpstream.has(file)) {
      assert.ok(!/(^|\/)(node_modules|\.git|\.local|dist|test|tests|__pycache__)(\/|$)|\.(tgz|log|map|pyc)$/.test(file), `Unexpected packed file ${file}`)
    }
    if (!/\.(js|mjs|ts|json|md|yml|yaml|py|ps1|txt)$/.test(file)) continue
    const text = content.toString('utf8')
    assert.ok(!/(?:ghp_|github_pat_|npm_)[A-Za-z0-9_]{30,}|-----BEGIN (?:RSA |OPENSSH |EC )?PRIVATE KEY-----/.test(text), `Credential-shaped content in ${file}`)
    if (!verifiedUpstream.has(file)) assert.ok(!/[A-Z]:[\\/]+(?:Users[\\/]+|ECNUDev)|\/Users\/[^/\s]+\//i.test(text), `Machine path in ${file}`)
  }
  return { manifest, files: [...files.keys()] }
}
