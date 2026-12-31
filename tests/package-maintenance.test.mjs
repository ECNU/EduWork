import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { gzipSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { packages, selectPackage, changedGroups, needsProductBuild } from '../scripts/packages/catalog.mjs'
import { inspectArchive } from '../scripts/packages/archive.mjs'
import { verifyPublicationSource } from '../scripts/packages/publication-source.mjs'

test('every maintained npm package is selectable in the release workflow', async () => {
  const workflow = await readFile(new URL('../.github/workflows/packages-release.yml', import.meta.url), 'utf8')
  const choices = /package:[\s\S]*?options:\s*\[([^\]]+)\]/.exec(workflow)?.[1]
  assert.ok(choices, 'The package release selector must exist')
  assert.deepEqual(choices.split(',').map(id => id.trim()).sort(), packages.map(p => p.id).sort())
})

test('changes to the Runtime version, installer or verifier recheck all native groups', () => {
  const candidate = 'third_party/dsh/candidate-v0.3.0-rc.5/'
  const native = changedGroups([candidate + 'npm-runtime/package-lock.json'])
  assert.equal(native.length, 8)
  for (const file of [candidate + 'LOCK.json', 'scripts/dsh030/check.mjs', 'dsh-desktop/scripts/prepare-dsh-runtime.mjs']) {
    assert.deepEqual(changedGroups([file]), native, file)
  }
})

test('both package workflows prepare the selected Runtime before packing', async () => {
  for (const [file, id] of [['packages.yml', 'matrix.package'], ['packages-release.yml', 'inputs.package']]) {
    const source = await readFile(new URL('../.github/workflows/' + file, import.meta.url), 'utf8')
    const check = 'node scripts/packages/manage.mjs check ${{ ' + id + ' }} --prepare-runtime'
    assert.ok(source.includes(check), file)
    assert.ok(source.indexOf(check) < source.indexOf('node scripts/packages/manage.mjs pack '), file)
    assert.doesNotMatch(source, /candidate-v[^/]+\/npm-runtime/)
  }
})

test('npm publication requires the reviewed main commit without package tags', () => {
  const commit = 'a'.repeat(40)
  const env = { GITHUB_REPOSITORY: 'ECNU/EduWork', GITHUB_REF: 'refs/heads/main', SOURCE_COMMIT: commit, GITHUB_SHA: commit }
  assert.doesNotThrow(() => verifyPublicationSource(commit, env))
  assert.throws(() => verifyPublicationSource(commit, { ...env, SOURCE_COMMIT: '' }), /full source commit/)
  assert.throws(() => verifyPublicationSource(commit, { ...env, SOURCE_COMMIT: 'b'.repeat(40) }), /Reviewed and checked-out/)
  assert.throws(() => verifyPublicationSource(commit, { ...env, GITHUB_SHA: 'b'.repeat(40) }), /Workflow and checked-out/)
  assert.throws(() => verifyPublicationSource(commit, { ...env, GITHUB_REF: 'refs/tags/dsh-oidc-v1.2.3' }), /from main/)
  assert.throws(() => verifyPublicationSource(commit, { ...env, GITHUB_REF: 'refs/heads/feature' }), /from main/)
  assert.throws(() => verifyPublicationSource(commit, { ...env, GITHUB_REPOSITORY: 'someone/EduWork' }), /Only the source repository/)
})

test('shared-service changes select Studio integration; unrelated packages and docs do not rebuild', () => {
  assert.deepEqual(changedGroups(['packages/dsh-knowledge-studio/packages/artifact-services/lib/speech.js']), ['dsh-knowledge-studio'])
  assert.deepEqual(changedGroups(['packages/dsh-oidc/src/host/model-provider.ts']), ['dsh-oidc'])
  assert.deepEqual(changedGroups(['packages/dsh-mail/README.md', 'README.md']), [])
  assert.equal(changedGroups(['scripts/packages/release.mjs']).length, 19)
  assert.deepEqual(changedGroups(['packages/dsh-decision/src/core.js']), ['dsh-decision'])
  assert.deepEqual(changedGroups(['packages/dsh-annotation/src/client/selection-actions.js']), ['dsh-annotation', 'dsh-side-chat'])
  assert.equal(needsProductBuild(['packages/dsh-oidc/src/host/model-provider.ts', 'docs/PACKAGES.md']), false)
  assert.equal(needsProductBuild(['third_party/npm-015-rc1/dsh-oidc/LOCK.json']), true)
  assert.equal(needsProductBuild(['dsh-host/entry.mjs']), true)
  assert.throws(() => selectPackage('../../private'), /Unknown package/)
})
test('independent package identities retain registry dependency contracts and product npm locks', async () => {
  assert.equal(new Set(packages.map(p => p.name)).size, 20)
  for (const selected of packages) {
    const pkg = JSON.parse(await readFile(new URL(`../${selected.directory}/package.json`, import.meta.url)))
    assert.equal(pkg.name, selected.name)
    assert.equal(pkg.repository.directory, selected.directory)
    assert.equal(pkg.repository.url, 'git+https://github.com/ECNU/EduWork.git')
    assert.equal(pkg.publishConfig.access, 'public')
    for (const version of Object.values(pkg.dependencies || {})) assert.ok(!/^(file:|link:|workspace:)/.test(version))
  }
  const assembly = JSON.parse(await readFile(new URL('../config/assembly.eduwork.json', import.meta.url)))
  for (const selected of packages) {
    const declaration = assembly.externalPackages.find(p => p.name === selected.name)
    if (['dsh-calendar', 'dsh-calendar-subscriptions', 'dsh-academic-calendar', 'dsh-external-agents', 'dsh-decision', 'dsh-auto-approval', 'dsh-desktop-pet', 'dsh-annotation', 'dsh-side-chat', 'dsh-message-edit', 'dsh-remote-access', 'dsh-verymath', 'dsh-diagram', 'dsh-webapp-pool'].includes(selected.id)) {
      // DSH 0.2 packages; never add them to the legacy 0.1.x product.
      assert.equal(declaration, undefined)
      continue
    }
    if (selected.id === 'dsh-literature') {
      // The DSH 0.2 fork is independent of the current 0.1.7 client assembly.
      // Publishing it must not replace an incompatible legacy release dependency.
      assert.equal(declaration, undefined)
      assert.ok(assembly.externalPackages.some(p => p.name === '@shlv/dsh-literature'))
      continue
    }
    assert.ok(declaration, `${selected.name} still uses the npm assembly boundary`)
    const lock = JSON.parse(await readFile(new URL(`../${declaration.lock}`, import.meta.url)))
    assert.equal(lock.publicationStatus, 'published')
    assert.ok(lock.npm.tarball.startsWith('https://registry.npmjs.org/'))
    assert.ok(lock.npm.integrity.startsWith('sha512-'))
  }
})
function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`
  let len = Buffer.byteLength(body) + String(Buffer.byteLength(body)).length
  while (len !== Buffer.byteLength(body) + String(len).length) len = Buffer.byteLength(body) + String(len).length
  return Buffer.from(`${len}${body}`, 'utf8')
}

function tarball(files) {
  const records = []
  for (const [file, content] of Object.entries(files)) {
    if (Buffer.byteLength(file) > 99) {
      const paxBytes = paxRecord('path', file), paxHeader = Buffer.alloc(512)
      paxHeader.write('PaxHeader/entry')
      paxHeader.write(paxBytes.length.toString(8).padStart(11, '0') + '\0', 124)
      paxHeader[156] = 120
      records.push(paxHeader, paxBytes, Buffer.alloc((512 - paxBytes.length % 512) % 512))
    }
    const bytes = Buffer.from(content), header = Buffer.alloc(512)
    header.write(file.slice(0, 99))
    header.write(bytes.length.toString(8).padStart(11, '0') + '\0', 124)
    header[156] = 48
    records.push(header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512))
  }
  return gzipSync(Buffer.concat([...records, Buffer.alloc(1024)]))
}

test('VeryMath preserves complete upstream resources and rejects altered or unlisted test payloads', () => {
  const selected = selectPackage('dsh-verymath')
  const manifest = {
    name: selected.name,
    version: '0.1.0-dev',
    repository: { url: 'git+https://github.com/ECNU/EduWork.git', directory: selected.directory },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }
  const content = 'official synthetic fixture', path = `tests/${'deep-segment-'.repeat(8)}example.txt`
  const upstream = { patches: [], sources: [{ repository: 'VeryMath/Example', commit: 'a'.repeat(40), files: [{ path, size: Buffer.byteLength(content), sha256: createHash('sha256').update(content).digest('hex') }] }] }
  const files = {
    'package/package.json': JSON.stringify(manifest),
    'package/UPSTREAM.json': JSON.stringify(upstream),
    [`package/skills/Example/${path}`]: content,
    'package/LICENSE': '木兰宽松许可证，第2版',
    'package/LICENSE-MIT': 'MIT License',
  }
  for (const name of ['SKILLS.json', 'LICENSING.md', 'NOTICE.md', 'README.md', 'README_EN.md', 'cordis.patch.yml', 'lib/index.js', 'lib/client.js']) files['package/' + name] = ''
  assert.doesNotThrow(() => inspectArchive(tarball(files), selected, manifest.version))
  assert.throws(() => inspectArchive(tarball({ ...files, [`package/skills/Example/${path}`]: 'changed' }), selected, manifest.version), /Official resource changed/)
  assert.throws(() => inspectArchive(tarball({ ...files, 'package/skills/Example/tests/extra.txt': 'not inventoried' }), selected, manifest.version), /Unexpected packed file/)
  const missing = { ...files }; delete missing[`package/skills/Example/${path}`]
  assert.throws(() => inspectArchive(tarball(missing), selected, manifest.version), /Missing official/)
})

test('migrated archives retain both the new license and historical MIT grant', async () => {
  const selected = selectPackage('dsh-oidc')
  const manifest = { name: selected.name, version: '1.2.3', license: 'MulanPSL-2.0 AND MIT', repository: { url: 'git+https://github.com/ECNU/EduWork.git', directory: selected.directory } }
  const files = { 'package/package.json': JSON.stringify(manifest) }
  for (const name of ['LICENSE', 'LICENSE-MIT', 'LICENSING.md']) files['package/' + name] = await readFile(new URL(`../packages/dsh-oidc/${name}`, import.meta.url), 'utf8')
  assert.doesNotThrow(() => inspectArchive(tarball(files), selected, '1.2.3'))
  for (const name of ['LICENSE', 'LICENSE-MIT', 'LICENSING.md']) {
    const incomplete = { ...files }
    delete incomplete['package/' + name]
    assert.throws(() => inspectArchive(tarball(incomplete), selected, '1.2.3'), /Missing licensing document/)
  }
  assert.throws(() => inspectArchive(tarball({ ...files, 'package/LICENSE-MIT': 'License notice removed' }), selected, '1.2.3'))
})
test('mail publication binds the dependency inventory to every shipped JS chunk', () => {
  const selected = selectPackage('dsh-mail')
  const manifest = { name: selected.name, version: '0.2.3', repository: { url: 'git+https://github.com/ECNU/EduWork.git', directory: selected.directory }, exports: { '.': './lib/index.js' } }
  const output = { 'lib/index.js': 'export const name = "mail"', 'lib/mail-client-abc.js': 'export const parser = true' }
  const inventory = {
    schemaVersion: 1, package: { name: manifest.name, version: manifest.version },
    outputs: Object.entries(output).map(([path, content]) => ({ path, sha256: createHash('sha256').update(content).digest('hex') })),
    dependencies: ['imapflow', 'mailparser', 'nodemailer'].map(name => ({ name, version: '1.0.0', integrity: 'synthetic' })),
  }
  const files = { 'package/package.json': JSON.stringify(manifest), 'package/lib/bundled-dependencies.json': JSON.stringify(inventory), ...Object.fromEntries(Object.entries(output).map(([path, content]) => ['package/' + path, content])) }
  assert.doesNotThrow(() => inspectArchive(tarball(files), selected, '0.2.3'))
  assert.throws(() => inspectArchive(tarball({ ...files, 'package/lib/mail-client-abc.js': 'stale parser' }), selected, '0.2.3'), /hash mismatch/)
  assert.throws(() => inspectArchive(tarball({ ...files, 'package/lib/forgotten.js': 'unscanned' }), selected, '0.2.3'), /every packed JS/)
  const missing = { ...files }
  delete missing['package/lib/bundled-dependencies.json']
  assert.throws(() => inspectArchive(tarball(missing), selected, '0.2.3'), /Missing mail bundle inventory/)
})
test('publication rejects the wrong package, missing entry points and archive traversal', () => {
  const selected = selectPackage('dsh-oidc')
  const manifest = { name: selected.name, version: '1.2.3', repository: { url: 'git+https://github.com/ECNU/EduWork.git', directory: selected.directory }, exports: { '.': './lib/index.js' } }
  const files = { 'package/package.json': JSON.stringify(manifest), 'package/lib/index.js': 'export default {}' }
  assert.equal(inspectArchive(tarball(files), selected, '1.2.3').manifest.name, selected.name)
  const wrongCasing = { ...manifest, repository: { ...manifest.repository, url: 'git+https://github.com/ecnu/EduWork.git' } }
  assert.throws(() => inspectArchive(tarball({ ...files, 'package/package.json': JSON.stringify(wrongCasing) }), selected, '1.2.3'))
  assert.throws(() => inspectArchive(tarball(files), selectPackage('dsh-mail'), '1.2.3'))
  assert.throws(() => inspectArchive(tarball(files), selected, '9.9.9'))
  assert.throws(() => inspectArchive(tarball({ 'package/package.json': files['package/package.json'] }), selected, '1.2.3'), /Missing packed export/)
  assert.throws(() => inspectArchive(tarball({ ...files, 'package/../escape.js': 'bad' }), selected, '1.2.3'), /Unsafe archive path/)
  assert.throws(() => inspectArchive(tarball({ ...files, 'package/node_modules/dependency.js': 'bad' }), selected, '1.2.3'), /Unexpected packed file/)
})

test('conversation packages need their native bundle entry and client in the archive', () => {
  for (const id of ['dsh-side-chat', 'dsh-message-edit', 'dsh-annotation']) {
    const selected = selectPackage(id)
    const manifest = { name: selected.name, version: '0.1.0', repository: { url: 'git+https://github.com/ECNU/EduWork.git', directory: selected.directory }, dsh: { bundle: { patch: './cordis.patch.yml' } } }
    const files = Object.fromEntries(['lib/index.js', 'lib/client.js', 'cordis.patch.yml', 'README.md', 'README_EN.md', 'LICENSE'].map(file => ['package/' + file, 'fixture']))
    files['package/package.json'] = JSON.stringify(manifest)
    assert.doesNotThrow(() => inspectArchive(tarball(files), selected, '0.1.0'))
    for (const name of ['cordis.patch.yml', 'lib/client.js']) {
      const missing = { ...files }; delete missing['package/' + name]
      assert.throws(() => inspectArchive(tarball(missing), selected, '0.1.0'), /Missing conversation plugin file/)
    }
    const noBundle = { ...files, 'package/package.json': JSON.stringify({ ...manifest, dsh: {} }) }
    assert.throws(() => inspectArchive(tarball(noBundle), selected, '0.1.0'), /Missing native plugin bundle/)
  }
})

test('decision publication requires both the native bundle and packaged skill', () => {
  const selected = selectPackage('dsh-decision')
  const manifest = { name: selected.name, version: '0.1.0', repository: { url: 'git+https://github.com/ECNU/EduWork.git', directory: selected.directory }, dsh: { bundle: { patch: './cordis.patch.yml' } } }
  const files = Object.fromEntries(['lib/index.js', 'lib/core.js', 'skills/decision/SKILL.md', 'cordis.patch.yml', 'README.md', 'README_EN.md', 'LICENSE'].map(file => ['package/' + file, 'fixture']))
  files['package/package.json'] = JSON.stringify(manifest)
  assert.doesNotThrow(() => inspectArchive(tarball(files), selected, '0.1.0'))
  for (const name of ['lib/core.js', 'skills/decision/SKILL.md', 'cordis.patch.yml']) {
    const incomplete = { ...files }; delete incomplete['package/' + name]
    assert.throws(() => inspectArchive(tarball(incomplete), selected, '0.1.0'), /Missing decision plugin file/)
  }
  const noBundle = { ...files, 'package/package.json': JSON.stringify({ ...manifest, dsh: {} }) }
  assert.throws(() => inspectArchive(tarball(noBundle), selected, '0.1.0'), /Missing decision plugin bundle/)
})

test('diagram publication requires the native bundle, the renderer and the vendored draw.io', () => {
  const selected = selectPackage('dsh-diagram')
  const manifest = {
    name: selected.name, version: '0.1.0', repository: { url: 'git+https://github.com/ECNU/EduWork.git', directory: selected.directory },
    exports: { '.': './src/index.js', './locale/*.json': './locale/*.json' }, dsh: { bundle: { patch: './cordis.patch.yml' } },
  }
  const lock = { version: '31.4.5', war: { sha256: 'a'.repeat(64) } }
  const vendor = { 'index.html': '<html>', 'js/app.min.js': 'this.baseUrl+"/users/"+id+"/projects"', 'js/libavoid-js/libavoid.min.js': 'avoid', 'js/libavoid-js/LICENSE': 'LGPL', LICENSE: 'Apache' }
  const sha256 = text => createHash('sha256').update(text).digest('hex')
  const files = Object.fromEntries(['src/index.js', 'src/figure.js', 'src/renderer.js', 'src/host/host.html', 'src/host/host.js', 'src/host/check.js', 'src/host/route.js', 'lib/client.js', 'skills/diagram/SKILL.md', 'cordis.patch.yml', 'NOTICE', 'THIRD_PARTY_NOTICES.md', 'README.md', 'README_EN.md', 'LICENSE', 'locale/en.json'].map(file => ['package/' + file, 'fixture']))
  for (const [path, text] of Object.entries(vendor)) files[`package/vendor/drawio/${path}`] = text
  files['package/drawio.lock.json'] = JSON.stringify(lock)
  files['package/vendor/drawio/.vendored.json'] = JSON.stringify({ recipe: { lock }, files: Object.fromEntries(Object.entries(vendor).map(([path, text]) => [path, sha256(text)])) })
  files['package/package.json'] = JSON.stringify(manifest)
  assert.doesNotThrow(() => inspectArchive(tarball(files), selected, '0.1.0'), 'upstream code is checked by its inventory, not as our source')
  for (const name of ['src/host/route.js', 'vendor/drawio/js/libavoid-js/LICENSE', 'vendor/drawio/LICENSE']) {
    const incomplete = { ...files }; delete incomplete['package/' + name]
    assert.throws(() => inspectArchive(tarball(incomplete), selected, '0.1.0'), /Missing diagram plugin file/)
  }
  const noLocale = { ...files }; delete noLocale['package/locale/en.json']
  assert.throws(() => inspectArchive(tarball(noLocale), selected, '0.1.0'), /Missing packed export \.\/locale\/\*\.json/)
  assert.throws(() => inspectArchive(tarball({ ...files, 'package/vendor/drawio/index.html': '<html>changed' }), selected, '0.1.0'), /Vendored draw.io file changed/)
  assert.throws(() => inspectArchive(tarball({ ...files, 'package/vendor/drawio/extra.js': 'x' }), selected, '0.1.0'), /Unlisted vendored file/)
  assert.throws(() => inspectArchive(tarball({ ...files, 'package/drawio.lock.json': JSON.stringify({ ...lock, version: '32.0.0' }) }), selected, '0.1.0'), /differs from drawio.lock.json/)
  const noBundle = { ...files, 'package/package.json': JSON.stringify({ ...manifest, dsh: {} }) }
  assert.throws(() => inspectArchive(tarball(noBundle), selected, '0.1.0'), /Missing diagram plugin bundle/)
})

test('auto-approval publication requires the native bundle and every review module', () => {
  const selected = selectPackage('dsh-auto-approval')
  const manifest = { name: selected.name, version: '0.1.0', repository: { url: 'git+https://github.com/ECNU/EduWork.git', directory: selected.directory }, dsh: { bundle: { patch: './cordis.patch.yml' } } }
  const files = Object.fromEntries(['lib/index.js', 'lib/review.js', 'lib/rules.js', 'lib/questions.js', 'cordis.patch.yml', 'README.md', 'README_EN.md', 'LICENSE'].map(file => ['package/' + file, 'fixture']))
  files['package/package.json'] = JSON.stringify(manifest)
  assert.doesNotThrow(() => inspectArchive(tarball(files), selected, '0.1.0'))
  for (const name of ['lib/rules.js', 'lib/questions.js', 'cordis.patch.yml']) {
    const incomplete = { ...files }; delete incomplete['package/' + name]
    assert.throws(() => inspectArchive(tarball(incomplete), selected, '0.1.0'), /Missing auto-approval plugin file/)
  }
  const noBundle = { ...files, 'package/package.json': JSON.stringify({ ...manifest, dsh: {} }) }
  assert.throws(() => inspectArchive(tarball(noBundle), selected, '0.1.0'), /Missing auto-approval plugin bundle/)
})

test('web app pool publication requires both bundles, the scan helper and the license', () => {
  const selected = selectPackage('dsh-webapp-pool')
  const manifest = {
    name: selected.name, version: '0.1.0', repository: { url: 'git+https://github.com/ECNU/EduWork.git', directory: selected.directory },
    exports: { '.': './lib/index.js', './client': './lib/client.js' }, dsh: { bundle: { patch: './cordis.patch.yml' } },
  }
  const files = Object.fromEntries(['lib/index.js', 'lib/client.js', 'lib/scan.ps1', 'cordis.patch.yml',
    'README.md', 'README_EN.md', 'LICENSE'].map(file => ['package/' + file, 'fixture']))
  files['package/package.json'] = JSON.stringify(manifest)
  assert.doesNotThrow(() => inspectArchive(tarball(files), selected, '0.1.0'))
  for (const name of ['lib/scan.ps1', 'cordis.patch.yml']) {
    const incomplete = { ...files }; delete incomplete['package/' + name]
    assert.throws(() => inspectArchive(tarball(incomplete), selected, '0.1.0'), /Missing web app pool file/)
  }
  const noBundle = { ...files, 'package/package.json': JSON.stringify({ ...manifest, dsh: {} }) }
  assert.throws(() => inspectArchive(tarball(noBundle), selected, '0.1.0'), /Missing web app pool bundle/)
})

test('desktop pet publication rejects a package missing a referenced character image', () => {
  const selected = selectPackage('dsh-desktop-pet')
  const manifest = { name: selected.name, version: '0.1.0', repository: { url: 'git+https://github.com/ECNU/EduWork.git', directory: selected.directory }, exports: { '.': './lib/index.js' } }
  const files = Object.fromEntries(['LICENSE', 'skins/LICENSE', 'README.md', 'README_EN.md', 'cordis.patch.yml',
    'lib/index.js', 'lib/client.js', 'lib/page/pet.html', 'lib/page/pet.js', 'lib/page/pet.css', 'lib/pet-state.js', 'lib/skin-files.js']
    .map(file => ['package/' + file, 'fixture']))
  files['package/package.json'] = JSON.stringify(manifest)
  for (const id of ['eduwork-page', 'eduwork-page-blue', 'dafeiyu', 'ecnu-huashi', 'ecnu-huashi-boy', 'ecnu-huashi-dumpling', 'ecnu-huashi-girl']) {
    files[`package/skins/${id}/skin.json`] = JSON.stringify({ animations: { idle: { image: 'idle.svg' } } })
    files[`package/skins/${id}/idle.svg`] = '<svg/>'
  }
  assert.doesNotThrow(() => inspectArchive(tarball(files), selected, '0.1.0'))
  delete files['package/skins/ecnu-huashi-dumpling/idle.svg']
  assert.throws(() => inspectArchive(tarball(files), selected, '0.1.0'), /Missing packed character image ecnu-huashi-dumpling\/idle\.svg/)
})

test('remote publication rejects a missing relay command, browser runtime or protocol', () => {
  const selected = selectPackage('dsh-remote-access')
  const manifest = { name: selected.name, version: '0.1.0', repository: { url: 'git+https://github.com/ECNU/EduWork.git', directory: selected.directory }, exports: { '.': './lib/index.js' }, bin: { 'eduwork-remote-relay': 'lib/relay.js' } }
  const files = Object.fromEntries(['lib/index.js', 'lib/relay.js', 'lib/web/index.html', 'lib/web/loader.js', 'lib/web/loader.css',
    'lib/web/sw.js', 'lib/web/preamble.js', 'lib/web/manifest.webmanifest', 'lib/web/icon.svg', 'lib/web/icon.png',
    'lib/THIRD_PARTY_LICENSES.txt', 'docs/PROTOCOL.md', 'cordis.patch.yml', 'README.md', 'README_EN.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md']
    .map(file => ['package/' + file, 'fixture']))
  files['package/package.json'] = JSON.stringify(manifest)
  assert.doesNotThrow(() => inspectArchive(tarball(files), selected, '0.1.0'))
  for (const file of ['lib/relay.js', 'lib/web/sw.js', 'docs/PROTOCOL.md']) {
    const incomplete = { ...files }
    delete incomplete['package/' + file]
    assert.throws(() => inspectArchive(tarball(incomplete), selected, '0.1.0'), /Missing remote runtime, protocol or license file/)
  }
  files['package/package.json'] = JSON.stringify({ ...manifest, bin: {} })
  assert.throws(() => inspectArchive(tarball(files), selected, '0.1.0'), /Missing remote relay command/)
})
