import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, link } from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { inflateRawSync, crc32 } from 'node:zlib'
import { exportDiagnostics, redactDiagnostic } from '../diagnostics.mjs'
import { desktopLogger } from '../desktop-log.mjs'
import { EXIT, watchHost } from '../host-health.mjs'

function unzip(base64) {
  const archive = Buffer.from(base64,'base64'), result = new Map(); let offset = 0
  while (archive.readUInt32LE(offset) === 0x04034b50) {
    const length = archive.readUInt32LE(offset+18), nameLength = archive.readUInt16LE(offset+26), extra = archive.readUInt16LE(offset+28)
    const name = archive.subarray(offset+30,offset+30+nameLength).toString('utf8'), start=offset+30+nameLength+extra
    const bytes = inflateRawSync(archive.subarray(start,start+length))
    assert.equal(crc32(bytes), archive.readUInt32LE(offset+14)); assert.equal(bytes.length, archive.readUInt32LE(offset+22))
    result.set(name,bytes.toString('utf8'));offset=start+length
  }
  assert.equal(archive.readUInt32LE(offset),0x02014b50)
  return result
}
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(),'eduwork-diagnostic-中文 '))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const logs=join(root,'logs'),product=join(root,'product'),home=join(root,'data/dsh'),config=join(root,'config/eduwork.jsonc')
  for(const path of [logs,product,home,join(root,'config'),join(product,'d/node_modules/@eduwork/example')])await mkdir(path,{recursive:true})
  await writeFile(config,JSON.stringify({schemaVersion:1,organizations:[]}))
  await writeFile(join(product,'assembly.json'),JSON.stringify({version:'0.3.5',dshVersion:'0.1.5-rc.2',distribution:'eduwork',secret:'do-not-copy'}))
  await writeFile(join(product,'d/package.json'),JSON.stringify({dependencies:{'@eduwork/example':'1.2.3'}}))
  await writeFile(join(product,'d/node_modules/@eduwork/example/package.json'),JSON.stringify({name:'@eduwork/example',version:'1.2.3',private:'do-not-copy'}))
  return {root,logs,product,home,config,version:'0.3.5',shell:'electron'}
}

test('both shells export a readable ZIP with versions, redacted real log text and explicit missing markers',async t=>{
  const args=await fixture(t)
  await writeFile(join(args.logs,'desktop-host.log'), '模型接口失败：duplicate field `reasoning`\nAuthorization: Bearer <synthetic-secret>\n'+JSON.stringify({message:'HTTP 400',requestBody:{messages:['private-prompt']},access_token:'synthetic-secret'})+'\n')
  await writeFile(join(args.home,'.eduwork-migration.json'),JSON.stringify({schemaVersion:1,completedAt:'2026-01-01',imported:12,source:'/private/source'}))
  await writeFile(join(args.logs,'credentials.json'),'must-not-read')
  for(const shell of ['wails','electron']) {
    const result=await exportDiagnostics({...args,shell}), files=unzip(result.archive)
    assert.match(result.filename,/^EduWork-diagnostics-[\w-]+\.zip$/)
    assert.equal(JSON.parse(files.get('summary.json')).shell,shell)
    assert.match(files.get('logs/desktop-host.log'),/duplicate field `reasoning`/)
    assert.match(files.get('logs/desktop-host.log'),/HTTP 400/)
    assert.deepEqual(JSON.parse(files.get('components.json')),[{name:'@eduwork/example',version:'1.2.3'}])
    assert.equal(JSON.parse(files.get('metadata/migration.json')).imported,12)
    assert.doesNotMatch([...files.values()].join('\n'),/synthetic-secret|private-prompt|do-not-copy|must-not-read|\/private\/source/)
    assert.equal(JSON.parse(result.report).files.find(f=>f.name==='logs/startup-error.log').status,'missing')
    assert.ok(files.has('README.txt'))
  }
})
test('diagnostics survives broken configuration, oversized logs and redirected directories',async t=>{
  const args=await fixture(t)
  await writeFile(args.config,'{"schemaVersion":1, BROKEN')
  await writeFile(join(args.logs,'desktop-host.log'),'x'.repeat(700*1024)+'\n最后一条：中文错误\n')
  await mkdir(join(args.logs,'host.log'))
  const output=await exportDiagnostics(args), files=unzip(output.archive), report=JSON.parse(output.report)
  assert.equal(JSON.parse(files.get('configuration.json')).valid,false)
  assert.match(files.get('logs/desktop-host.log'),/最后一条：中文错误/)
  assert.ok(report.files.find(f=>f.name==='logs/desktop-host.log').truncated)
  assert.equal(report.files.find(f=>f.name==='logs/host.log').status,'not-regular')
  const outside=await mkdtemp(join(tmpdir(),'eduwork-outside-'))
  t.after(()=>rm(outside,{recursive:true,force:true}))
  await writeFile(join(outside,'release.json'),'sensitive-test')
  await symlink(outside,join(args.root,'redirect'),process.platform==='win32'?'junction':'dir')
  // A product nested path through a junction must never escape the owned root.
  await mkdir(join(args.product,'d'),{recursive:true})
  await symlink(outside,join(args.product,'d/node_modules/outside'),process.platform==='win32'?'junction':'dir')
  await writeFile(join(args.product,'d/package.json'),JSON.stringify({dependencies:{outside:'1'}}))
  await writeFile(join(outside,'package.json'),JSON.stringify({version:'sensitive-test'}))
  assert.doesNotMatch([...unzip((await exportDiagnostics(args)).archive).values()].join('\n'),/sensitive-test/)
})
test('diagnostics reads update preferences from the installed user data root',async t=>{
  const args=await fixture(t)
  const userRoot=await mkdtemp(join(tmpdir(),'eduwork-installed-user-'))
  t.after(()=>rm(userRoot,{recursive:true,force:true}))
  await mkdir(join(userRoot,'state'),{recursive:true})
  await writeFile(join(userRoot,'state/update-preferences.json'),JSON.stringify({schemaVersion:1,policy:'development',source:'user'}))
  await mkdir(join(args.root,'data/state'),{recursive:true})
  await writeFile(join(args.root,'data/state/update-preferences.json'),JSON.stringify({schemaVersion:1,policy:'stable',source:'legacy-program'}))
  const installed=unzip((await exportDiagnostics({...args,updateDataRoot:userRoot})).archive)
  assert.equal(JSON.parse(installed.get('metadata/update-preferences.json')).policy,'development')
  const portable=unzip((await exportDiagnostics(args)).archive)
  assert.equal(JSON.parse(portable.get('metadata/update-preferences.json')).policy,'stable')
})
test('log redaction handles header, multiline JSON, callback URL, JWT and UTF-8 paths',()=>{
  const text='Authorization: Bearer abc-example\n"refresh_token": "def-example",\nhttps://id.example/cb?code=code-example&state=state-example\nBearer xyz-example\n'+JSON.stringify({message:'invalid_request_error',messages:[{content:'private text'}],api_key:'key-example'})+'\nC:\\Users\\Test\\项目\\app.js'
  const result=redactDiagnostic(text,{PROGRAM:'C:\\Users\\Test\\项目'})
  assert.doesNotMatch(result,/abc-example|def-example|code-example|state-example|xyz-example|key-example|private text/)
  assert.match(result,/invalid_request_error/); assert.match(result,/<PROGRAM>/)
})
test('desktop logger persists startup/Host text and rotates bounded files',async t=>{
  const {logs}=await fixture(t), file=join(logs,'desktop-host.log'), log=desktopLogger(file)
  log('启动完成\n'); assert.match(await readFile(file,'utf8'),/启动完成/)
  await writeFile(file,'x'.repeat(2*1024*1024+1)); log('new entry\n')
  assert.equal(await readFile(file,'utf8'),'new entry\n')
  assert.ok((await readFile(file+'.1')).length>2*1024*1024)
})
test('diagnostics records runtimeLayout and reads package manifests from app.asar/dsh',async t=>{
  const root=await mkdtemp(join(tmpdir(),'eduwork-diag-asar-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const logs=join(root,'logs'),product=join(root,'product'),home=join(root,'home')
  for(const path of [logs,home,join(root,'config'),join(product,'app.asar/dsh/node_modules/@eduwork/example')])await mkdir(path,{recursive:true})
  await writeFile(join(root,'config/eduwork.jsonc'),'{"schemaVersion":1}')
  await writeFile(join(product,'assembly.json'),JSON.stringify({version:'0.5.0-dev.fixture',dshVersion:'0.3.0-rc.5',distribution:'eduwork',runtimeLayout:'asar-dsh'}))
  await writeFile(join(product,'app.asar/dsh/package.json'),JSON.stringify({dependencies:{'@eduwork/example':'1.2.3'}}))
  await writeFile(join(product,'app.asar/dsh/node_modules/@eduwork/example/package.json'),JSON.stringify({name:'@eduwork/example',version:'1.2.3'}))
  const files=unzip((await exportDiagnostics({root,product,home,logs,config:join(root,'config/eduwork.jsonc')})).archive)
  assert.equal(JSON.parse(files.get('metadata/assembly.json')).runtimeLayout,'asar-dsh')
  assert.deepEqual(JSON.parse(files.get('components.json')),[{name:'@eduwork/example',version:'1.2.3'}])
})

function crashName(ms, source = 'host') {
  return 'crash-' + new Date(ms).toISOString().replace(/[:.]/gu, '-') + '-' + source + '.log'
}
function report(ms, source = 'host', error = 'Error: dsh desktop host exited with 5') {
  return ['time: ' + new Date(ms).toISOString(), 'source: ' + source, 'phase: running', 'app: private-app 0.4.16',
    'platform: win32 x64', 'electron: 41.0.0', 'node: 24.0.0', 'locale: zh-CN', 'shell pid: 5678',
    '', '--- error ---', error, 'at private-path', '', '--- renderer console (error level, oldest first) ---',
    'private-content FATAL ERROR: heap out of memory', ''].join('\r\n')
}
const failures = files => JSON.parse(files.get('metadata/crashes.json'))

test('diagnostic export keeps product and DSH crash versions separate without copying free text', async t => {
  const { crashReportVersion } = await import('../../dsh-electron/src/startup-failure.mjs')
  const args = await fixture(t)
  const versions = ['0.5.1', crashReportVersion('0.5.2', '0.3.0-rc.5'),
    crashReportVersion(undefined, '0.3.0-rc.5'), '0.5.2 (DSH private-secret)', 'private-value']
  for (const [index, value] of versions.entries()) {
    const body = report(index, 'host', 'Error: dsh desktop host exited with 134: heap out of memory')
    await writeFile(join(args.logs, crashName(index)), body.replace('private-app 0.4.16', 'private app ' + value))
  }
  const { reports } = failures(unzip((await exportDiagnostics(args)).archive))
  assert.deepEqual(reports.map(({ version, dshVersion }) => [version, dshVersion]).reverse(), [
    ['0.5.1', undefined], ['0.5.2', '0.3.0-rc.5'], [undefined, '0.3.0-rc.5'],
    ['0.5.2', undefined], [undefined, undefined],
  ])
  assert.ok(reports.every(row => row.code === 134 && row.indicators.includes('heap-out-of-memory')))
  assert.doesNotMatch(JSON.stringify(reports), /private/)
})

test('recovery reports export typed facts only, separate from legacy exit lines without timestamps', async t => {
  const args = await fixture(t)
  await writeFile(join(args.logs, crashName(1)), report(1))
  await writeFile(join(args.logs, crashName(2, 'renderer')), report(2, 'renderer', 'Error: private-title'))
  await writeFile(join(args.logs, crashName(3)), report(3, 'host',
    'Error: dsh desktop host exited with -1073741819: FATAL ERROR: JavaScript heap out of memory\nprivate-prompt Bearer private-token'))
  await writeFile(join(args.logs, 'desktop-host.log.1'), '[desktop] Starting 0.4.15 (electron) 2026-12-01T11:00:00.000Z\n[desktop:host] dsh desktop host exited with 1073741845: tail\n')
  await writeFile(join(args.logs, 'desktop-host.log'), '[desktop:host] dsh desktop host exited with 5\n')
  const output = await exportDiagnostics(args), files = unzip(output.archive)
  const { reports, legacyHostExits } = failures(files)
  assert.deepEqual(reports[2], { time: new Date(1).toISOString(), source: 'host', phase: 'running', version: '0.4.16',
    electron: '41.0.0', shellNode: '24.0.0', shellPid: 5678, code: 5, hex: '0x00000005', indicators: [] })
  assert.equal(reports[1].source, 'renderer')
  assert.equal(reports[0].hex, '0xC0000005')
  assert.deepEqual(reports[0].indicators, ['fatal-error', 'heap-out-of-memory'])
  assert.deepEqual(legacyHostExits, [
    { version: '0.4.15', startedAt: '2026-12-01T11:00:00.000Z', code: 1073741845, hex: '0x40000015' },
    { code: 5, hex: '0x00000005' },
  ])
  assert.equal(JSON.parse(output.report).crashes.reports, 3)
  assert.doesNotMatch([...files].flat().join('\n'), /private-|crash-1970/)
})

test('only recent regular exact-name reports qualify, invalid and oversized files are isolated', async t => {
  const args = await fixture(t)
  for (let i = 0; i < 12; i++) await writeFile(join(args.logs, crashName(i)), report(i))
  await writeFile(join(args.logs, 'crash-random.log'), 'private-data')
  await writeFile(join(args.logs, crashName(12)), 'private-data'.repeat(12000))
  await writeFile(join(args.logs, crashName(13)), report(0))
  await link(join(args.logs, crashName(1)), join(args.logs, crashName(14)))
  await mkdir(join(args.logs, crashName(15)))
  const files = unzip((await exportDiagnostics(args)).archive)
  const { reports, omitted, skipped } = failures(files)
  assert.equal(omitted, 6)
  assert.deepEqual(reports.map(row => Date.parse(row.time)), [11, 10, 9, 8, 7, 6])
  assert.deepEqual(skipped.map(row => row.status), ['not-regular', 'not-regular', 'invalid-report', 'too-large'])
  assert.doesNotMatch([...files.values()].join('\n'), /private-|crash-random/)
  assert.equal(failures(unzip((await exportDiagnostics({ ...args, logs: undefined })).archive)).status, 'unavailable')
})

test('child signals survive export, expected stops and untyped sample values do not', async t => {
  const args = await fixture(t)
  const onLog = desktopLogger(join(args.logs, 'desktop-host.log'))
  for (const stopping of [true, false]) {
    const child = Object.assign(new EventEmitter(), { pid: 51 })
    const receive = watchHost(child, { onLog, electronNode: true }, () => stopping, () => 'private-token FATAL ERROR: allocation failed')
    for (const type of ['ready', 'fatal', 'shutdown-complete', 'unknown']) assert.equal(receive({ type }), false)
    assert.equal(receive({ type: 'eduwork-host-health', sample: { at: 42, node: 'private-unknown' } }), true)
    receive({ type: 'eduwork-host-health', sample: { at: 45, node: '24.1.1', rss: 8, heapTotal: 7,
      heapUsed: 6, external: 5, arrayBuffers: 4, heapLimit: 9, secret: 'private-token' } })
    child.emit('exit', null, 'SIGTERM')
  }
  const files = unzip((await exportDiagnostics(args)).archive)
  const { hostExits } = failures(files)
  assert.equal(hostExits.length, 1)
  assert.equal(hostExits[0].signal, 'SIGTERM')
  assert.equal(hostExits[0].code, null)
  assert.equal(hostExits[0].sample.heapUsed, 6)
  assert.equal(hostExits[0].pid, 51)
  assert.deepEqual(hostExits[0].stderrIndicators, ['fatal-error', 'allocation-failed'])
  assert.doesNotMatch([...files.values()].join('\n'), /private-|eduwork-host-health/)
  onLog(EXIT + JSON.stringify({ ...hostExits[0], signal: 'private-signal' }) + '\n')
  assert.equal(failures(unzip((await exportDiagnostics(args)).archive)).hostExits.length, 1)
})

const upstream = process.env.EDUWORK_TEST_UPSTREAM || process.env.EDUWORK_TEST_DSH030_UPSTREAM
test('pinned DesktopHostProcess records a real unexpected child exit and still reports the original failure', {
  skip: !upstream || !process.env.EDUWORK_TEST_RUNTIME,
}, async t => {
  const args = await fixture(t), output = join(args.root, 'native')
  const { prepareNative } = await import('../prepare-native.mjs')
  await prepareNative({ upstream, output })
  await symlink(join(process.env.EDUWORK_TEST_RUNTIME, 'node_modules'), join(output, 'node_modules'), 'junction')
  const { DesktopHostProcess } = await import(pathToFileURL(join(output, 'host-process.mjs')))
  const hostEntry = join(output, 'desktop-host/lib/synthetic.mjs')
  await writeFile(hostEntry, "import { startHostHealth } from './host-health.mjs'\nstartHostHealth()\nprocess.stdout.write('ready\\n', () => process.exit(5))")
  const host = new DesktopHostProcess(process.execPath, args.root, args.root, {}, {
    hostEntry, onLog: desktopLogger(join(args.logs, 'desktop-host.log')),
  })
  t.after(() => host.stop())
  await assert.rejects(host.start(), /host exited with 5/)
  const files = unzip((await exportDiagnostics(args)).archive)
  const { hostExits } = failures(files)
  assert.equal(hostExits.length, 1)
  const [event] = hostExits
  assert.equal(event.code, 5)
  assert.ok(event.durationMs >= 0 && event.totalBytes >= event.freeBytes && event.pid !== process.pid)
  assert.equal(event.sample.node, process.versions.node)
  assert.ok(event.sample.rss > 0 && event.sample.heapLimit >= event.sample.heapUsed)
  assert.match(files.get('logs/desktop-host.log'), /ready/)
})
