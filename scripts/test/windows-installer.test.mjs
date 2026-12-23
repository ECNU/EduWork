import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { desktopAppPackage, installedUpdateFeed, installedUpdateYAML, portableMigrationConfiguration } from '../../dsh-electron/scripts/assemble-windows.mjs'
import { installedToastActivatorClsid, installerInclude, installerProject, packWindowsInstaller, verifyElectronBuilderVersion, verifyInstalledCandidate } from '../pack-windows-installer.mjs'
import { desktopBuildTargets } from '../desktop-build-targets.mjs'
import { directoryInstallSection, directoryInstallerExits, directoryUninstaller } from '../lib/windows-directory-installer.mjs'
import { verifyInstalledPayload } from '../lib/installed-payload-verify.mjs'

test('candidate release passes both installer switches only to the Windows entry point', async () => {
  const workflow = await readFile(new URL('../../.github/workflows/desktop-candidates.yml', import.meta.url), 'utf8')
  const argsScript = workflow.match(/^ {10}args=\(--core-root[\s\S]+?^ {10}"\$\{runner\[@\]\}" node core\/scripts\/ci-eduwork-[^\r\n]+/m)?.[0]
  assert.ok(argsScript)
  const gitExecPath = process.platform === 'win32' ? spawnSync('git', ['--exec-path'], { encoding: 'utf8' }) : null
  if (gitExecPath) assert.equal(gitExecPath.status, 0, gitExecPath.stderr)
  const bash = gitExecPath ? join(gitExecPath.stdout.trim(), '../../..', 'bin', 'bash.exe') : 'bash'
  const targets = desktopBuildTargets('both', 'node')
  assert.deepEqual(targets.map(target => target.platform), ['windows', 'macos', 'macos-x64'])
  for (const target of desktopBuildTargets('with-linux', 'node')) {
    for (const [open, same] of [['true','false'], ['false','false'], ['false','true']]) {
      const script = argsScript.replaceAll('${{ matrix.script }}', target.script).replace(/\r/g, '')
      const result = spawnSync(bash, ['-c', `node() { printf '%s\\n' "$@"; }
${script}`], { encoding: 'utf8', env: { ...process.env, WINDOWS_INSTALLER: 'true', OPEN_PORTABLE_MIGRATION: open, SAME_VERSION_MIGRATION: same } })
      assert.equal(result.status, 0, result.error?.message ?? result.stderr)
      const args = result.stdout.trim().split(/\r?\n/)
      assert.equal(args[0], `core/scripts/ci-eduwork-${target.script}-release.mjs`)
      assert.equal(args.includes('--delta-bases'), target.script !== 'linux')
      assert.equal(args.includes('--windows-installer'), target.script === 'windows')
      assert.equal(args.includes('--open-portable-migration'), target.script === 'windows' && open === 'true')
      assert.equal(args.includes('--same-version-migration'), target.script === 'windows' && same === 'true')
    }
  }
})

test('opt-in NSIS migration cleanup gates data deletion on claims and pins verified stages', () => {
  const include = installerInclude(desktop)
  const section = name => include.match(new RegExp(`^Function un\\.${name}\\n([\\s\\S]*?)^FunctionEnd`, 'm'))[1]
  assert.match(include, /!insertmacro EduWorkIfDeleteRequested\s+Call un\.DeletePersonalData/)
  assert.match(section('DeletePersonalData'), /Call un\.OpenEduWorkAncestor[\s\S]+Call un\.RevokeEduWorkMigrationIntent\s+\$\{if\} \$9 == 0\s+StrCpy \$0 "\$6\\EduWork\\eduwork"\s+Call un\.DeleteEduWorkTree\s+\$\{endif\}\s+Call un\.CleanEduWorkImportStages/)
  assert.match(section('ScanEduWorkMigrationClaims'), /eduwork\.migration-\*[\s\S]+Call un\.EduWorkMigrationUUID[\s\S]+Call un\.EduWorkMigrationNumber[\s\S]+Call un\.EduWorkMigrationUUID[\s\S]+Call un\.EduWorkMigrationOwnerExited\s+\$\{if\} \$R4 == 0\s+\$\{andIf\} \$3 != 0\s+StrCpy \$2 \$3\s+Goto claimsDone/)
  assert.match(section('EduWorkMigrationOwnerExited'), /OpenProcess\(i 0x1000[^\n]+\n  Pop \$2\n  StrCpy \$3 170[\s\S]+\$2 == 87\n      StrCpy \$3 0[\s\S]+GetExitCodeProcess[^\n]+\n[^\n]+CloseHandle[^\n]+\n  \$\{if\} \$0 != 0\n  \$\{andIf\} \$2 != 259\n    StrCpy \$3 0/)
  assert.match(section('CleanEduWorkImportStages'), /StrCmpS \$1 "\.eduwork-import-eduwork-"[\s\S]+StrCmp \$2 53[\s\S]+StrCmpS \$1 "-"[\s\S]+Call un\.EduWorkMigrationHex[\s\S]+Call un\.EduWorkMigrationUUID[\s\S]+IntOp \$2 \$2 & 0x410\s+StrCmp \$2 16/)
  assert.match(section('CleanEduWorkImportStages'), /Call un\.ReadEduWorkImportProgress\s+Call un\.CheckEduWorkImportProgress\s+StrCmp \$3 0 remove\s+StrCmp \$3 -1 closeStage[\s\S]+StrCpy \$EduWorkPinnedCleanupHandle \$R3[\s\S]+Call un\.DeleteEduWorkTree/)
  assert.match(section('ReadEduWorkImportProgress'), /IntOp \$2 \$2 & 0x410[\s\S]+IntCmp \$3 4096[\s\S]+ReadFile\(p r1/)
  const target = section('GetEduWorkImportTarget')
  assert.ok(target.includes(String.raw`StrCmpS $3 '\\?\UNC\' unc`))
  assert.ok(target.includes(String.raw`StrCmpS $3 '\\?\' 0 free`))
  assert.match(target, /GetFinalPathNameByHandleW\(p r8, p r1, i \$\{NSIS_MAX_STRLEN\}, i 0\)i\.r3 \?e'\n  Pop \$2\n  StrCmp \$3 0 queryFailed\n  StrCpy \$2 206\n  IntCmp \$3 \$\{NSIS_MAX_STRLEN\} free 0 free/)
  const progress = section('CheckEduWorkImportProgress')
  assert.match(progress, /"schemaVersion":1,"state":"copying"[\s\S]+"stage":"\$R1","ownerPid":/)
  assert.ok(progress.includes(String.raw`StrCmpS $1 '\' 0 appendTarget`))
  assert.ok(progress.includes(String.raw`StrCmpS $1 '\' 0 done`))
  assert.match(progress, /IntCmp \$2 \$\{NSIS_MAX_STRLEN\} done 0 done\n  StrCpy \$R9 "\$R9\$1"\n  Goto target\ndistribution:\n  StrCmp \$R9 "" done/)
  assert.match(progress, /StrCmpS \$R4 "eduwork" checkTarget\s+StrCmp \$R2 0 0 invalid\nforeign:\n  StrCpy \$3 -1\n  Return\ncheckTarget:\n  System::Call 'kernel32::CompareStringOrdinal\(w r19, i -1, w r18, i -1, i 1\)i\.r2'\n  StrCmp \$2 0 invalid\n  StrCmp \$2 2 0 foreign\n  StrCpy \$4 \$R5\n  Call un\.EduWorkMigrationOwnerExited\n  Return\ninvalid:\n  StrCpy \$3 13/)
})

test('NSIS rechecks claims after atomically renaming the intent on a fixed handle', () => {
  const include = installerInclude(desktop)
  const section = name => include.match(new RegExp(`^Function un\\.${name}\\n([\\s\\S]*?)^FunctionEnd`, 'm'))[1]
  const revoke = section('RevokeEduWorkMigrationIntent')
  assert.match(revoke, /Call un\.ScanEduWorkMigrationClaims\n  StrCmp \$9 0 0 done[\s\S]+eduwork\.portable-migration\.json"\n  System::Call 'kernel32::CreateFileW\(w r0, i 0x10080, i 3, p 0, i 3, i 0x00200000, p 0\)p\.r1 \?e'\n  Pop \$2\n  StrCpy \$R3 \$1/)
  assert.match(revoke, /\$\{if\} \$R3 == -1\n    StrCmp \$2 2 rescan\n    StrCmp \$2 3 rescan\n    StrCpy \$9 \$2\n    Goto done/)
  assert.match(revoke, /Call un\.ReadEduWorkEntryAttributes\n  StrCpy \$9 \$3\n  StrCmp \$9 0 0 close\n  IntOp \$2 \$2 & 0x410\n  \$\{if\} \$2 != 0\n    StrCpy \$9 13\n    Goto close/)
  assert.match(revoke, /GetCurrentProcessId\(\)i\.r1'\n  IntFmt \$1 "%u" \$1\n  StrCpy \$0 "eduwork\.portable-migration\.revoking-\$1\.json"\n  Call un\.RenameEduWorkMigrationIntent\n  StrCpy \$9 \$2\n  StrCmp \$9 0 0 close\n\nrescan:[^\n]*\n[^\n]*\n  Call un\.ScanEduWorkMigrationClaims\n  StrCmp \$R3 -1 finish\n  StrCmp \$9 0 removeRevoking/)
  assert.match(revoke, /rescan:[\s\S]+StrCpy \$0 "eduwork\.portable-migration\.json"\n  Call un\.RenameEduWorkMigrationIntent\n  StrCmp \$2 0 close[\s\S]+StrCmp \$2 183 removeRevoking\n  StrCmp \$2 80 removeRevoking\n  !insertmacro EduWorkRecordCleanupError \$2\n  Goto close/)
  assert.match(revoke, /removeRevoking:\n  System::Call 'kernel32::SetFileInformationByHandle\(p r13, i 21, \*i 0x13, i 4\)i\.r3 \?e'[\s\S]+close:\n  System::Call 'kernel32::CloseHandle\(p r13\)'\nfinish:\n  StrCmp \$9 0 0 done\n  StrCpy \$R4 1\n  Call un\.ScanEduWorkMigrationClaims\n  Call un\.CleanEduWorkMigrationBackups/)
  const rename = section('RenameEduWorkMigrationIntent')
  assert.match(rename, /StrLen \$1 \$0\n  IntOp \$1 \$1 \* 2\n  IntOp \$5 \$1 \+ 14\n  System::Alloc \$5\n  Pop \$4\n  StrCpy \$2 8\n  StrCmp \$4 0 done\n[^\n]+\n  System::Alloc 8\n  Pop \$R5\n  StrCmp \$R5 0 freeRename\n  System::Call '\*\$4\(i 0, p 0, i r1\)'\n  IntOp \$1 \$4 \+ 12\n  System::Call 'kernel32::lstrcpyW\(p r1, w r0\)p'/)
  assert.match(rename, /System::Call 'ntdll::NtSetInformationFile\(p r13, p r15, p r4, i r5, i 10\)i\.r3'\n  StrCpy \$2 0\n  \$\{if\} \$3 != 0\n    System::Call 'ntdll::RtlNtStatusToDosError\(i r3\)i\.r2'\n  \$\{endif\}\n  System::Free \$R5\nfreeRename:\n  System::Free \$4\ndone:\n$/)
  assert.match(section('OpenEduWorkAncestor'), /!insertmacro EduWorkOpenEntry 1/)
  assert.match(include, /!macro EduWorkOpenEntry ACCESS\n  System::Call 'kernel32::CreateFileW\(w r0, i \$\{ACCESS\}, i 1, p 0, i 3, i 0x02200000, p 0\)/)
  assert.match(section('CleanEduWorkMigrationBackups'), /eduwork\.portable-migration\.revoking-\*\.json"\n  Call un\.FirstEduWorkMigrationEntry[\s\S]+StrCmpS \$0 "\.json" 0 nextRevoking[\s\S]+!insertmacro EduWorkOpenEntry 0x10001[\s\S]+Push \$1\n  Call un\.EduWorkMigrationOwnerExited\n  Pop \$1\n  \$\{if\} \$3 == 0\n    Call un\.DeletePinnedEduWorkMigrationFile\n  \$\{else\}\n    !insertmacro EduWorkRecordCleanupError \$3\n  \$\{endif\}\n  System::Call 'kernel32::CloseHandle\(p r1\)'/)
})

test('NSIS distinguishes no matches and normal exhaustion from migration enumeration errors', () => {
  const include = installerInclude(desktop)
  const section = name => include.match(new RegExp(`^Function un\\.${name}\\n([\\s\\S]*?)^FunctionEnd`, 'm'))[1]
  assert.match(section('FirstEduWorkMigrationEntry'), /System::Alloc 592\n  Pop \$R7[\s\S]+FindFirstFileW\(w r0, p r17\)p\.r10 \?e'\n  Pop \$2\n  StrCmp \$R0 -1 noEntry\n  Call un\.ReadEduWorkMigrationEntryName\n  Return\nnoEntry:\n  StrCmp \$2 2 noMatch\n  StrCmp \$2 3 noMatch\n  StrCmp \$2 0 0 done\n  StrCpy \$2 13\n  Return\nnoMatch:\n  StrCpy \$2 0/)
  assert.match(section('NextEduWorkMigrationEntry'), /FindNextFileW\(p r10, p r17\)i\.r1 \?e'\n  Pop \$2\n  StrCmp \$1 0 noEntry\n  Call un\.ReadEduWorkMigrationEntryName\n  Return\nnoEntry:\n  StrCmp \$2 18 exhausted\n  StrCmp \$2 0 0 done\n  StrCpy \$2 13\n  Return\nexhausted:\n  StrCpy \$2 0/)
  assert.match(section('ReadEduWorkMigrationEntryName'), /IntOp \$1 \$R7 \+ 44\n  System::Call '\*\$1\(&w260 \.r11\)'\n  StrCpy \$2 0/)
  assert.match(section('CloseEduWorkMigrationEnumeration'), /StrCmp \$R0 -1 free\n  System::Call 'kernel32::FindClose\(p r10\)'\nfree:\n  StrCmp \$R7 0 done\n  System::Free \$R7/)
  const claims = section('ScanEduWorkMigrationClaims')
  assert.match(claims, /migration-\*"\n  Call un\.FirstEduWorkMigrationEntry\nclaim:\n  StrCmp \$R1 "" claimsDone/)
  assert.match(claims, /Call un\.NextEduWorkMigrationEntry\n  Goto claim\nclaimsDone:\n  \$\{if\} \$2 != 0\n    \$\{if\} \$R4 == 0\n      StrCpy \$9 \$2\n    \$\{else\}\n      !insertmacro EduWorkRecordCleanupError \$2\n    \$\{endif\}\n  \$\{endif\}\n  Call un\.CloseEduWorkMigrationEnumeration/)
  const backups = section('CleanEduWorkMigrationBackups')
  assert.match(backups, /invalid-\*\.json"\n  Call un\.FirstEduWorkMigrationEntry\ninvalidIntent:\n  StrCmp \$R1 "" invalidDone/)
  for (const name of ['invalid', 'revoking']) {
    assert.ok(backups.includes(`Call un.NextEduWorkMigrationEntry\n  Goto ${name}Intent\n${name}Done:\n  !insertmacro EduWorkRecordCleanupError $2\n  Call un.CloseEduWorkMigrationEnumeration`))
  }
  const stages = section('CleanEduWorkImportStages')
  assert.match(stages, /Call un\.GetEduWorkImportTarget\n  \$\{if\} \$2 != 0\n    !insertmacro EduWorkRecordCleanupError \$2\n    Return\n  \$\{endif\}[\s\S]+Call un\.FirstEduWorkMigrationEntry\nentry:\n  StrCmp \$R1 "" done/)
  assert.match(stages, /Call un\.NextEduWorkMigrationEntry\n  Goto entry\ndone:\n  !insertmacro EduWorkRecordCleanupError \$2\n  Call un\.CloseEduWorkMigrationEnumeration/)
})

test('NSIS reserves the complete migration suffix and extended UNC prefix in UTF-16 units', async () => {
  const source = await readFile(new URL('../pack-windows-installer.mjs', import.meta.url), 'utf8')
  // The longer claim suffix would otherwise mask a missing revocation entry in Math.max.
  assert.match(source, /const rootSuffixLength = Math\.max\([\s\S]+`\$\{dataSuffix\}\.portable-migration\.revoking-`\.length \+ 10 \+ '\.json'\.length,/)
  const stringLimit = 8192
  for (const distribution of ['eduwork', 'eduwork-beta', `eduwork-${'a'.repeat(92)}`]) {
    const include = installerInclude({ ...desktop, distribution, appId: `org.eduwork.${distribution}.electron` })
    const budget = Number(include.match(/StrCpy \$0 \$LOCALAPPDATA\n  StrCpy \$1 (\d+)\n  Call un\.ExtendEduWorkPath/)[1])
    const uuid = '12345678-1234-4234-8234-123456789abc'
    const dataSuffix = `\\EduWork\\${distribution}`
    const suffixes = [dataSuffix, `\\eduwork-installer-${distribution}-updater`,
      `${dataSuffix}.portable-migration.json`,
      `${dataSuffix}.portable-migration.revoking-4294967295.json`,
      String.raw`\EduWork\.eduwork-import-${distribution}-${'f'.repeat(16)}-${uuid}\.eduwork-import-progress.json`,
      `${dataSuffix}.portable-migration.invalid-${'9'.repeat(16)}-${uuid}.json`,
      `${dataSuffix}.migration-${uuid}-2147483647-${uuid}`]
    assert.equal(budget, Math.max(...suffixes.map(path => path.length)))
    assert.match(include, /Function un\.ExtendEduWorkPath\n  StrLen \$2 \$0\n  IntOp \$2 \$2 \+ \$1\n  IntOp \$2 \$2 \+ 6\n  \$\{if\} \$2 >= \$\{NSIS_MAX_STRLEN\}/)
    assert.ok(include.includes(String.raw`StrCpy $0 "\\?\UNC\$0"`))
    const root = String.raw`\\server\share\😀`.padEnd(stringLimit - budget - 6 - 1, 'a')
    const extended = `\\\\?\\UNC\\${root.slice(2)}`
    assert.equal(Math.max(...suffixes.map(path => (extended + path).length)), stringLimit - 1)
    assert.equal(Math.max(...suffixes.map(path => (extended + 'a' + path).length)), stringLimit)
  }
})

test('portable migration is opt-in and never changes the baseline config when disabled', () => {
  const baseline = { schemaVersion: 1, shell: 'electron', updateChannel: 'github' }
  for (const options of [
    { dataLayout: 'portable' },
    { dataLayout: 'portable', portableMigration: false },
    { dataLayout: 'portable', portableMigration: 'true' },
    { dataLayout: 'installed', portableMigration: true },
    { dataLayout: 'portable', portableMigration: true, identity: { sourceAlpha: true } },
  ]) {
    assert.equal(JSON.stringify({ ...baseline, ...portableMigrationConfiguration(options) }), JSON.stringify(baseline))
  }
  assert.deepEqual(portableMigrationConfiguration({ dataLayout: 'portable', portableMigration: true }), { portableMigration: true })
  // Development candidates are source builds with automatic updates.
  assert.deepEqual(portableMigrationConfiguration({ dataLayout: 'portable', portableMigration: true,
    identity: { sourceAlpha: true, automaticUpdates: true } }), { portableMigration: true })
})

const version = '0.4.13-dev.20261116.1'
const desktop = {
  schemaVersion: 1, shell: 'electron', appId: 'org.eduwork.eduwork.electron', distribution: 'eduwork',
  productName: 'EduWork', productVersion: version, dataLayout: 'installed',
}
const release = { schemaVersion: 1, shell: 'electron', version, distribution: 'eduwork', productName: 'EduWork' }
const receipt = { kind: 'eduwork-windows-installed-candidate', version, distribution: 'eduwork', coreCommit: 'a'.repeat(40), checks: { installedAssembly: 'passed' } }
const valid = { desktop, release, receipt, appPackage: { version }, executableExists: true }

test('electron-builder must match the resolved version in the DSH desktop importer', () => {
  const upstreamLock = `
importers:
  apps/desktop:
    devDependencies:
      electron-builder:
        specifier: ^26.17.0
        version: 26.18.0(electron-builder-squirrel-windows@26.18.0)(supports-color@9.4.0)
  apps/other:
    devDependencies:
      electron-builder:
        specifier: ^26.17.0
        version: 26.17.0
`
  assert.doesNotThrow(() => verifyElectronBuilderVersion(upstreamLock, '26.18.0'))
  assert.throws(() => verifyElectronBuilderVersion(upstreamLock, '26.17.0'), /EduWork.*26\.17\.0.*DSH.*26\.18\.0/)
  assert.throws(() => verifyElectronBuilderVersion(upstreamLock.replace('apps/desktop', 'apps/web'), '26.17.0'), /apps\/desktop.*missing/)
  assert.throws(() => verifyElectronBuilderVersion(upstreamLock.replace(/26\.18\.0\(.*\)/, '26.18.0('), '26.18.0'), /apps\/desktop.*invalid/)
  assert.throws(() => verifyElectronBuilderVersion(upstreamLock.replace(/26\.18\.0\(.*\)/, '26.17.0(supports-color@)'), '26.17.0'), /apps\/desktop.*invalid/)
})

test('installed update metadata uses the same GitHub repository as the installer', () => {
  const updates = { provider: 'github', repository: 'ecnu/EduWork' }
  assert.deepEqual(installedUpdateFeed(updates), { provider: 'github', owner: 'ecnu', repo: 'EduWork' })
  assert.equal(installedUpdateFeed({ provider: 'static', manifestURL: 'https://example.test/update.json' }), null)
  assert.throws(() => installedUpdateFeed({ provider: 'github', repository: 'bad/repo\npublisherName: override' }), /owner\/repo/)
  const project = installerProject({ desktop: { ...desktop, updates }, release, electronVersion: '44.0.0' })
  const { config } = project
  assert.deepEqual(config.publish, { ...installedUpdateFeed(updates), channel: 'dev' })
  assert.equal(project.packageJSON.name, 'eduwork-installer-eduwork')
  assert.equal(installedUpdateYAML(installedUpdateFeed(updates), desktop.distribution),
    'provider: github\nowner: "ecnu"\nrepo: "EduWork"\nupdaterCacheDirName: "eduwork-installer-eduwork-updater"\n')
  const stable = installerProject({ desktop: { ...desktop, updates }, release: { ...release, version: '0.4.13' }, electronVersion: '44.0.0' })
  assert.equal(stable.config.publish.channel, 'latest')
  assert.equal(config.nsis.differentialPackage, true)
})

test('installed HTTPS source uses single ranges in app-update.yml and installer metadata', () => {
  assert.equal(installedUpdateFeed(undefined), null)
  const updates = { provider: 'generic', url: 'https://localhost:18443' }
  const feed = installedUpdateFeed(updates)
  assert.deepEqual(feed, { provider: 'generic', url: 'https://localhost:18443', useMultipleRangeRequest: false })
  assert.equal(installedUpdateYAML(feed, desktop.distribution), 'provider: generic\nurl: "https://localhost:18443"\nuseMultipleRangeRequest: false\nupdaterCacheDirName: "eduwork-installer-eduwork-updater"\n')
  const { config } = installerProject({ desktop: { ...desktop, updates }, release, electronVersion: '44.0.0' })
  assert.deepEqual(config.publish, { ...feed, channel: 'dev' })
  const stable = installerProject({ desktop: { ...desktop, updates }, release: { ...release, version: '0.4.16' }, electronVersion: '44.0.0' })
  assert.deepEqual(stable.config.publish, { ...feed, channel: 'latest' })
  assert.equal(installedUpdateYAML(stable.config.publish, desktop.distribution), installedUpdateYAML(feed, desktop.distribution))
  assert.equal(config.nsis.differentialPackage, true)
  for (const url of ['http://localhost:18443', 'https://user:secret@example.test']) {
    assert.throws(() => installedUpdateFeed({ provider: 'generic', url }), /HTTPS/)
  }
})

test('installed app manifest carries the product version and keeps the DSH version', () => {
  const installed = desktopAppPackage({ identity: { dshVersion: '0.2.2-rc.1' }, version, dataLayout: 'installed' })
  assert.equal(installed.version, version)
  assert.equal(installed.dshVersion, '0.2.2-rc.1')
  const portable = desktopAppPackage({ identity: { dshVersion: '0.2.2-rc.1' }, version, dataLayout: 'portable' })
  assert.equal(portable.version, '0.2.2-rc.1')
  assert.equal(portable.dshVersion, undefined)
})

test('installer candidate verification accepts the installed identity', () => {
  assert.doesNotThrow(() => verifyInstalledCandidate(valid))
})

test('installer candidate verification rejects a portable build', () => {
  assert.throws(() => verifyInstalledCandidate({ ...valid, desktop: { ...desktop, dataLayout: 'portable' } }), /installed-layout/)
})

test('installer candidate verification rejects the DSH component version in the app manifest', () => {
  assert.throws(() => verifyInstalledCandidate({ ...valid, appPackage: { version: '0.2.2-rc.1' } }), /product version/)
})

test('installer candidate verification rejects a mismatched receipt', () => {
  assert.throws(() => verifyInstalledCandidate({ ...valid, receipt: undefined }), /receipt is required/)
  assert.throws(() => verifyInstalledCandidate({ ...valid, receipt: { ...receipt, version: '0.4.12' } }), /does not match/)
  assert.throws(() => verifyInstalledCandidate({ ...valid, receipt: { ...receipt, coreCommit: undefined } }), /source commit/)
  assert.throws(() => verifyInstalledCandidate({ ...valid, receipt: { ...receipt, checks: { installedAssembly: 'not-run' } } }), /not passed/)
})

test('installer candidate verification rejects Source Alpha and mismatched identities', () => {
  assert.throws(() => verifyInstalledCandidate({ ...valid, desktop: { ...desktop, sourceAlpha: true } }), /Source Alpha/)
  assert.throws(() => verifyInstalledCandidate({ ...valid, desktop: { ...desktop, appId: 'org.eduwork.other.electron' } }), /does not match the distribution/)
  assert.throws(() => verifyInstalledCandidate({ ...valid, desktop: { ...desktop, distribution: '../escape' }, release: { ...release, distribution: '../escape' } }), /Distribution identifier/)
})

test('NSIS include pins the per-user program directory per distribution', () => {
  assert.throws(() => installerInclude({ distribution: '../escape' }), /Distribution identifier/)
  const include = installerInclude(desktop)
  assert.match(include, /!macro customInit/)
  assert.match(include, /StrCpy \$INSTDIR "\$LOCALAPPDATA\\Programs\\EduWork\\eduwork"/)
  assert.match(include, /!macro customInstallMode/)
  assert.match(include, /StrCpy \$installMode CurrentUser/)
  assert.match(include, /StrCpy \$INSTDIR "\$LOCALAPPDATA\\Programs\\EduWork\\eduwork"/)
  assert.match(include, /!macro customInstall/)
  assert.match(include, /WriteRegStr SHELL_CONTEXT "\$\{UNINSTALL_REGISTRY_KEY\}" InstallLocation "\$INSTDIR"/)
})

test('installed Toast CLSIDs are deterministic RFC 4122 UUIDv5 values per app ID', () => {
  const eduwork = installedToastActivatorClsid('org.eduwork.eduwork.electron')
  assert.match(eduwork, /^\{[0-9A-F]{8}-[0-9A-F]{4}-5[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}\}$/)
  assert.equal(eduwork, '{EDDC6656-2084-598B-8742-CD6D8831D998}')
  assert.equal(installedToastActivatorClsid('org.eduwork.eduwork.electron'), eduwork)
  assert.notEqual(installedToastActivatorClsid('org.eduwork.eduwork-chatecnu.electron'), eduwork)
  assert.throws(() => installedToastActivatorClsid(''), /app ID/)
})

test('NSIS writes the Toast CLSID after creating the AUMID shortcut and removes only its own server after detaching files', () => {
  const clsid = installedToastActivatorClsid(desktop.appId)
  const include = installerInclude(desktop)
  const install = include.match(/!macro customInstall\n([\s\S]*?)\n!macroend/)?.[1] ?? ''
  const uninstall = include.match(/!macro customUnInstall\n([\s\S]*?)\n!macroend/)?.[1] ?? ''
  const unregister = include.match(/!macro unregisterFileAssociations\n([\s\S]*?)\n!macroend/)?.[1] ?? ''
  assert.ok(install.indexOf('WriteRegStr SHELL_CONTEXT') < install.indexOf('ole32::CoInitializeEx'))
  assert.ok(install.indexOf('IfFileExists "$newStartMenuLink"') < install.indexOf('CoInitializeEx'))
  assert.match(install, /0000010B-0000-0000-C000-000000000046/)
  assert.match(install, /886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99/)
  assert.ok(install.includes(clsid))
  assert.match(install, /PKEY_AppUserModel_ToastActivatorCLSID/)
  assert.match(install, /9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3.*i 26/)
  assert.match(install, /\$newStartMenuLink/)
  assert.match(install, /IfFileExists "\$newStartMenuLink" 0 installedToastNoShortcut/)
  assert.match(install, /installedToastNoShortcut:/)
  assert.match(install, /\$2->5\(w "\$newStartMenuLink", i 2\)/)
  assert.match(install, /\$2->6\(w "\$newStartMenuLink", i 1\)/)
  assert.equal((install.match(/System::Alloc /g) ?? []).length, 3)
  assert.equal((install.match(/Pop \$[456]\n\s+\$\{if\} \$[456] == 0\n\s+Goto installedToastAllocationFailed\n\s+\$\{endif\}/g) ?? []).length, 3)
  assert.match(install, /installedToastAllocationFailed:[\s\S]*Abort "Unable to allocate the Toast activation identity\."/)
  assert.doesNotMatch(install, /CreateShortCut|SetDescription|SetIconLocation|SetPath|SetArguments/)
  assert.match(unregister, /\$\{ifNot\}\s+\$\{isUpdated\}/)
  assert.match(unregister, /\$installMode == "CurrentUser"/)
  assert.match(unregister, /HKCU "Software\\Classes\\CLSID\\\{[0-9A-F-]+\}\\LocalServer32"/)
  assert.match(unregister, /\$INSTDIR\\EduWork-Electron\.exe/)
  assert.ok(unregister.includes(clsid))
  assert.match(unregister, /DeleteRegKey HKCU/)
  assert.match(unregister, /ClearErrors/)
  assert.doesNotMatch(uninstall, /DeleteRegKey|ReadRegStr .*LocalServer32/)
  assert.ok(include.indexOf('!macro unregisterFileAssociations') > include.indexOf('!macro customUnInstall'))
})

test('NSIS keeps customUnInstall read-only and performs destructive cleanup in unregisterFileAssociations', () => {
  const clsid = installedToastActivatorClsid(desktop.appId)
  const include = installerInclude(desktop)
  assert.equal([...include.matchAll(/^!macro customUnInstall$/gm)].length, 1)
  assert.equal([...include.matchAll(/^!macro unregisterFileAssociations$/gm)].length, 1)
  const uninstall = include.match(/!macro customUnInstall\n([\s\S]*?)\n!macroend/)?.[1] ?? ''
  const unregister = include.match(/!macro unregisterFileAssociations\n([\s\S]*?)\n!macroend/)?.[1] ?? ''
  assert.match(uninstall, /!insertmacro EduWorkIfDeleteRequested\n\s+Call un\.BindEduWorkInstall\n\s+\$\{endif\}/)
  assert.doesNotMatch(uninstall, /DeleteRegKey|ReadRegStr .*LocalServer32/)
  assert.match(unregister, /\$\{ifNot\} \$\{isUpdated\}\n\s+\$\{andIf\} \$installMode == "CurrentUser"\n\s+ReadRegStr \$R0 HKCU "Software\\Classes\\CLSID\\\{[0-9A-F-]+\}\\LocalServer32" ""\n\s+\$\{if\} \$R0 == "\$INSTDIR\\EduWork-Electron\.exe"\n\s+DeleteRegKey HKCU "Software\\Classes\\CLSID\\\{[0-9A-F-]+\}"\n\s+\$\{endif\}\n\s+ClearErrors\n\s+\$\{endif\}/)
  assert.ok(unregister.includes(clsid))
  assert.ok(unregister.indexOf('DeleteRegKey HKCU') < unregister.indexOf('Call un.DeletePersonalData'))
})

test('NSIS include checks the installer cache path per distribution', () => {
  assert.ok(installerInclude({ ...desktop, distribution: 'test-edition', appId: 'org.eduwork.test-edition.electron' }).includes([
    '!if "${APP_INSTALLER_STORE_FILE}" S!= "eduwork-installer-test-edition-updater\\installer.exe"',
    '  !error "NSIS installer cache path differs from the EduWork updater cache path"',
    '!endif',
  ].join('\n')))
})

test('NSIS finish page relaunches a forced update but leaves manual installation unchanged', () => {
  const include = installerInclude(desktop)
  const finishPage = include.match(/!macro customFinishPage\n([\s\S]*?)\n!macroend/)?.[1] ?? ''
  assert.match(finishPage, /\$\{if\} \$\{isUpdated\}\s+\$\{andIf\} \$\{isForceRun\}\s+HideWindow\s+\$\{if\} \$EduWorkMigrationDigest != ""\s+StrCpy \$R1 \$EduWorkMigrationDigest\s+System::Call .*EDUWORK_APPROVED_MIGRATION_SHA256.*\s+\$\{endif\}\s+Exec '"\$appExe" --updated'\s+Abort\s+\$\{endif\}/)
  assert.match(finishPage, /!define MUI_PAGE_CUSTOMFUNCTION_PRE (\w+)\n\s+!insertmacro MUI_PAGE_FINISH/)
  const [, callback] = finishPage.match(/!define MUI_PAGE_CUSTOMFUNCTION_PRE (\w+)/)
  assert.ok(finishPage.includes(`Function ${callback}\n`))
  assert.doesNotMatch(finishPage, /MUI_FINISHPAGE_RUN/)
})

test('NSIS migration guard proceeds only on an explicit no-process result and leaves ordinary operations on the stock guard', () => {
  const guard = installerInclude(desktop).match(/!macro customCheckAppRunning\n([\s\S]*?)\n!macroend/)?.[1] ?? ''
  const [setup, branches] = guard.split('\n  ${ifNot} ${Errors}\n')
  assert.match(setup, /\$\{GetOptions\} .* "--eduwork-portable-migration"/)
  const [migration, ordinary] = branches.split('\n  ${else}\n')
  // The stock availability precheck fails under an inherited PowerShell 7 module path; the probe must not depend on it.
  assert.doesNotMatch(guard.split('\n  ${else}\n')[0], /IS_POWERSHELL_AVAILABLE|IsPowerShellAvailable/)
  assert.match(migration, /StrCpy \$R0 2\n.*\n\s*System::Call 'kernel32::SetEnvironmentVariableW\(w "PSModulePath", p 0\)i'\n[\s\S]*nsExec::Exec/)
  assert.match(migration, /nsExec::Exec \/TIMEOUT=60000 /)
  assert.match(migration, /\$\$result = 1.*Get-CimInstance -ClassName Win32_Process -Property Name,ExecutablePath -ErrorAction Stop.*exit 0.*exit \$\$result.*catch \{ exit 2 \}/)
  assert.match(migration, /\[IO\.Path\]::GetFullPath\(\$\$env:EDUWORK_MIGRATION_INSTALL_DIR\)/)
  assert.ok(migration.includes(String.raw`'\\?\UNC\' + $$root.Substring(2)`))
  assert.ok(migration.includes(String.raw`'\\?\' + $$root`))
  assert.match(migration, /\[IO\.File\]::GetAttributes\(\$\$ext\).*catch \[IO\.FileNotFoundException\], \[IO\.DirectoryNotFoundException\]/)
  assert.ok(migration.includes('if ($$null -ne $$attr) { if (($$attr -band 0x410) -ne 0x10) { exit 2 }'))
  assert.ok(migration.includes('$$pending = [Collections.Generic.Stack[IO.DirectoryInfo]]::new(); $$pending.Push([IO.DirectoryInfo]::new($$ext))'))
  assert.ok(migration.includes('while ($$pending.Count) { $$directory = $$pending.Pop();'))
  assert.ok(migration.includes('foreach ($$child in $$directory.EnumerateDirectories()) { if ($$child.Attributes -band [IO.FileAttributes]::ReparsePoint) { exit 2 }; $$pending.Push($$child) }'))
  assert.ok(migration.includes("foreach ($$file in $$directory.EnumerateFiles('*.exe')) { if ($$file.Attributes -band [IO.FileAttributes]::ReparsePoint) { exit 2 }; if ($$file.Name.EndsWith('.exe', $$comparison)) { [void]$$names.Add($$file.Name) }"))
  assert.doesNotMatch(migration, /AllDirectories/)
  assert.match(migration, /\$\$names\.Contains\(\$\$process\.Name\)/)
  assert.doesNotMatch(migration, /Get-ChildItem|Test-Path|Add-Type/)
  const blocked = migration.slice(migration.indexOf('${if} $R0 != 1'))
  assert.match(blocked, /\$\{if\} \$R0 == "timeout"\s+MessageBox[^\n]*timed out/)
  assert.match(blocked, /\$\{elseIf\} \$R0 == "0"\s+MessageBox[^\n]*A program is using/)
  assert.match(blocked, /\$\{else\}\s+MessageBox[^\n]*Could not verify/)
  assert.match(blocked, /\$\{endif\}\n\s*!ifndef BUILD_UNINSTALLER\n\s*Call dshCleanupDirectories\n\s*!endif\n\s*Quit\n\s*\$\{endif\}$/)
  assert.doesNotMatch(migration, /FIND_PROCESS/)
  assert.doesNotMatch(migration, /KILL_PROCESS|Stop-Process|taskkill|_CHECK_APP_RUNNING/)
  assert.match(ordinary, /^    !insertmacro IS_POWERSHELL_AVAILABLE\n    !insertmacro _CHECK_APP_RUNNING\n  \$\{endif\}$/)
})

test('NSIS migration probe rejects unreadable paths for matching installed executable names', { skip: process.platform !== 'win32' }, async t => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'eduwork-nsis-probe-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const root = join(directory, "EduWork's install")
  const host = join(root, 'resources', 'runtime', 'Node.exe')
  await mkdir(join(root, 'resources', 'runtime'), { recursive: true })
  await writeFile(host, '')
  const probe = installerInclude(desktop).match(/nsExec::Exec .* -Command "(try \{.*\})"`/)?.[1]
  assert.ok(probe, 'generated PowerShell probe')
  for (const [label, processPath, name, expected] of [
    ['target process', host, 'node.exe', 0],
    ['adjacent directory', join(`${root}-other`, 'Node.exe'), 'node.exe', 1],
    ['unreadable path and matching name', '', 'NODE.EXE', 2],
    ['unreadable path and unrelated name', '', 'system.exe', 1],
  ]) {
    const fixture = 'function Get-CimInstance { [pscustomobject]@{ ExecutablePath = $env:TEST_PROCESS_PATH; Path = $env:TEST_PROCESS_PATH; Name = $env:TEST_PROCESS_NAME } }'
    const script = `${fixture}; ${probe.replaceAll('$$', '$')}`
    const result = spawnSync(join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
        encoding: 'utf8', timeout: 15000, windowsHide: true,
        env: { ...process.env, EDUWORK_MIGRATION_INSTALL_DIR: root, TEST_PROCESS_PATH: processPath, TEST_PROCESS_NAME: name },
      })
    assert.ifError(result.error)
    assert.equal(result.status, expected, `${label}: ${result.stderr}`)
  }
})

test('NSIS offers a bilingual uninstall choice without preselecting personal data deletion', () => {
  const include = installerInclude(desktop)
  assert.match(include, /!macro customUnWelcomePage\s+!insertmacro MUI_UNPAGE_WELCOME\s+UninstPage custom un\.PersonalDataPage un\.PersonalDataPageLeave/)
  assert.match(include, /\$LANGUAGE == 2052/)
  assert.match(include, /MUI_HEADER_TEXT "个人数据选项"/)
  assert.match(include, /MUI_HEADER_TEXT "Personal Data"/)
  assert.match(include, /GetDlgItem \$0 \$HWNDPARENT 1[\s\S]*WM_SETTEXT.*"STR:卸载\(&U\)"[\s\S]*WM_SETTEXT.*"STR:&Uninstall"/)
  assert.match(include, /同时删除本机个人数据（会话记录、设置、模型凭据与内置工作区）/)
  assert.match(include, /Also delete local personal data \(sessions, settings, credentials, and built-in workspaces\)/)
  assert.match(include, /\$\{NSD_SetState\} .*\$\{BST_UNCHECKED\}/)
  assert.match(include, /\$\{NSD_GetState\} .*\$DeleteEduWorkUserData/)
  assert.match(include, /\$\{if\} \$\{Silent\}\s+\$\{orIf\} \$KeepEduWorkUserData == "1"\s+Abort/)
})

test('NSIS only accepts the edition-specific data deletion switch for a non-upgrade silent uninstall', () => {
  const include = installerInclude(desktop)
  const parser = include.match(/Function un\.ParseUninstallFlags\n([\s\S]*?)\nFunctionEnd/)?.[1] ?? ''
  assert.match(parser, /GetCommandLineW[\s\S]*lstrlenW[\s\S]*\$\{NSIS_MAX_STRLEN\}[\s\S]*CompareStringOrdinal\(.*w " _\?=".*i 0\)[\s\S]*CommandLineToArgvW[\s\S]*lstrlenW[\s\S]*\$\{NSIS_MAX_STRLEN\}[\s\S]*LocalFree/)
  assert.match(parser, /CompareStringOrdinal\(.*w "_\?=".*i 0\)/)
  for (const [flag, ignoreCase] of [['/KEEP_APP_DATA', 1], ['--updated', 1], ['/S', 0], ['--eduwork-delete-user-data', 0]]) {
    assert.ok(parser.includes(`CompareStringOrdinal(p r3, i -1, w "${flag}", i -1, i ${ignoreCase})i.r6`), flag)
  }
  assert.match(parser, /\$\{if\} \$6 = 2/)
  assert.match(parser, /\$\{andIfNot\} \$\{isUpdated\}/)
  assert.match(parser, /\$\{andIf\} \$\{Silent\}[\s\S]*StrCpy \$DeleteEduWorkUserData "1"/)
  assert.doesNotMatch(parser, /GetOptions|TestParameter|\bS?==\s+"(?:\/|--|_\?=)/)
  assert.match(include, /!ifdef BUILD_UNINSTALLER\n[\s\S]*!if "\$\{OPTION\}" S== "--delete-app-data"\s+SetErrors\s+!else\s+!insertmacro GetOptionsCall/)
})

test('NSIS binds install identity before stock removal and verifies it before data cleanup', () => {
  const include = installerInclude(desktop)
  assert.match(include, /!macro customUnInstall\n[\s\S]*Call un\.BindEduWorkInstall/)
  assert.match(include, /Function un\.BindEduWorkInstall\n[\s\S]*\$installMode[\s\S]*InstallLocation[\s\S]*GetFileAttributesW[\s\S]*StrCpy \$EduWorkVerifiedInstDir \$INSTDIR/)
  assert.match(include, /!macro unregisterFileAssociations\n[\s\S]*!insertmacro EduWorkIfDeleteRequested\s+Call un\.DeletePersonalData/)
  assert.match(include, /Function un\.DeletePersonalData\n[\s\S]*verify-install[\s\S]*\$EduWorkVerifiedInstDir[\s\S]*GetFileAttributesW[\s\S]*"cleanup"[\s\S]*Call un\.DeleteEduWorkTree/)
  assert.equal([...include.matchAll(/CompareStringOrdinal\(w "\$(?:INSTDIR|0|EduWorkVerifiedInstDir)", i -1, w "\$(?:INSTDIR|LOCALAPPDATA[^\n"]+)", i -1, i 1\)i\.r2'\n\s+\$\{if\} \$2 <> 2/g)].length, 3)
  assert.match(include, /DetailPrint .*\$EduWorkDataCleanupStage.*\$EduWorkDataCleanupError[\s\S]*MessageBox .* \/SD IDOK\s+SetErrorLevel 1/)
})

test('only an interactive portable migration may proceed past Setup initialization with consent', () => {
  const include = installerInclude(desktop, 'C:\\test path\\Updater.exe')
  assert.match(include, /!macro customInit\s+!insertmacro EduWorkConfirmPortableMigration\s+StrCpy \$INSTDIR/)
  const prompt = include.match(/!macro EduWorkConfirmPortableMigration\n([\s\S]*?)\n!macroend/)[1]
  assert.match(prompt, /\$\{GetOptions\} .* "--eduwork-portable-migration" .*\s+\$\{ifNot\} \$\{Errors\}/)
  assert.match(prompt, /\$\{Silent\}\s+\$\{orIf\} .*S!= "--updated --force-run --eduwork-portable-migration"\s+SetErrorLevel 1\s+Quit/)
  assert.ok(prompt.includes('File "/oname=$PLUGINSDIR\\EduWork-Updater.exe" "C:\\test path\\Updater.exe"'))
  assert.ok(prompt.includes(`portable-migration confirm-install ${desktop.distribution} ${desktop.productVersion} "$EXEPATH"`))
  assert.match(prompt, /S== "cancelled"\s+;[^\n]*\s+SetErrorLevel 0\s+Quit/)
  assert.match(prompt, /\$R0 S!= "0"\s+\$\{orIf\} \$R2 != 64\s+SetErrorLevel 1\s+Quit/)
})

test('NSIS binds deletion to the current edition and never follows reparse points', () => {
  const include = installerInclude({ ...desktop, distribution: 'test-edition', appId: 'org.eduwork.test-edition.electron' })
  assert.ok(include.includes('\\EduWork\\test-edition'))
  assert.ok(include.includes('\\eduwork-installer-test-edition-updater'))
  assert.ok(include.includes('\\\\?\\'))
  assert.doesNotMatch(include, /RMDir\s+\/r/i)
  assert.match(include, /CreateFileW\([^\n]*0x02200000/)
  assert.match(include, /GetFileInformationByHandleEx\(p r1, i 9, p r5, i 8\)[\s\S]*System::Call '\*\$5\(i \.r2\)'/)
  assert.doesNotMatch(include, /GetFileInformationByHandleEx[^\n]*\*l/)
  assert.match(include, /IntOp \$\w+ \$\w+ & 0x400/)
  assert.match(include, /RemoveDirectoryW/)
  assert.match(include, /DeleteFileW/)
  assert.match(include, /\$\{NSIS_MAX_STRLEN\}/)
  assert.match(include, /SetErrorLevel 1/)
})

test('installer project fixes per-user, no-elevation and data-preserving behavior', () => {
  const project = installerProject({ desktop, release, electronVersion: '44.0.0', artifactsDir: 'C:/out/artifacts', icon: 'C:/icon.ico', includePath: 'C:/out/installer.nsh' })
  assert.equal(project.packageJSON.version, version)
  assert.equal(project.packageJSON.productName, 'EduWork')
  assert.equal(project.config.appId, desktop.appId)
  assert.equal(project.config.executableName, 'EduWork-Electron')
  assert.equal(project.config.electronVersion, '44.0.0')
  assert.deepEqual(project.config.win.target, ['nsis'])
  assert.equal(project.config.win.icon, 'C:/icon.ico')
  assert.equal(project.config.nsis.oneClick, false)
  assert.equal(project.config.nsis.perMachine, false)
  assert.equal(project.config.nsis.allowElevation, false)
  assert.equal(project.config.nsis.packElevateHelper, false)
  assert.equal(project.config.nsis.allowToChangeInstallationDirectory, false)
  assert.equal(project.config.nsis.createDesktopShortcut, false)
  assert.equal(project.config.nsis.createStartMenuShortcut, true)
  assert.equal(project.config.nsis.runAfterFinish, false)
  assert.equal(project.config.nsis.uninstallDisplayName, 'EduWork')
  assert.equal(project.config.nsis.deleteAppDataOnUninstall, false)
  assert.equal(project.config.nsis.differentialPackage, false)
  assert.equal(project.config.nsis.include, 'C:/out/installer.nsh')
  assert.equal(project.config.nsis.artifactName, 'EduWork-Setup-0.4.13-dev.20261116.1-${arch}.${ext}')
  assert.equal(project.config.publish, null)
  assert.equal(project.config.directories.output, 'C:/out/artifacts')
})

test('installer packaging requires a receipt and never reuses an output directory', async t => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-installer-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await assert.rejects(packWindowsInstaller({ candidate: root, output: join(root, 'out'), installedReceipt: '', electronBuilderCli: 'x', icon: 'x' }), /receipt is required/)
  await assert.rejects(packWindowsInstaller({ candidate: root, output: root, installedReceipt: 'receipt.json', electronBuilderCli: 'x', icon: 'x' }), /must be a new directory/)
})

test('installer packaging reads the version-specific channel artifact', async t => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-installer-channel-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const candidate = join(root, 'candidate'), resources = join(candidate, 'resources'), app = join(resources, 'app')
  await mkdir(app, { recursive: true })
  await writeFile(join(candidate, 'EduWork-Electron.exe'), 'candidate')
  await mkdir(join(resources, 'update'))
  await writeFile(join(resources, 'update/EduWork-Updater.exe'), 'candidate updater')
  await writeFile(join(candidate, 'version'), '44.0.0\n')
  const icon = join(root, 'icon.ico'), installedReceipt = join(root, 'installed-receipt.json')
  const electronBuilderCli = join(root, 'mock-electron-builder.mjs')
  await writeFile(icon, 'icon')
  await writeFile(electronBuilderCli, '')
  let metadata
  const runBuilder = async (node, args, { cwd, env }) => {
    assert.equal(node, process.execPath)
    assert.deepEqual(args.slice(0, 3), [
      '--import', new URL('../lib/register-windows-directory-installer.mjs', import.meta.url).href, electronBuilderCli,
    ])
    assert.deepEqual(env, {
      CSC_IDENTITY_AUTO_DISCOVERY: 'false', EDUWORK_ELECTRON_BUILDER_CLI: electronBuilderCli, EDUWORK_INSTALLER_STAGING: cwd,
    })
    assert.equal(args[args.indexOf('--projectDir') + 1], cwd)
    const config = JSON.parse(await readFile(args[args.indexOf('--config') + 1], 'utf8'))
    const pkg = JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8'))
    const installer = `${pkg.productName}-Setup-${pkg.version}-x64.exe`
    const staging = join(cwd, '.nsis-directory-installer')
    await mkdir(staging)
    await writeFile(join(staging, 'installSection.nsh'), '')
    await writeFile(join(staging, '7za.exe'), '')
    const artifacts = config.directories.output
    await writeFile(join(artifacts, installer), 'installer')
    const info = [
      'version: '+metadata.version, 'files:',
      '  - url: '+metadata.files[0].url, '    sha512: '+metadata.files[0].sha512,
      '    size: '+metadata.files[0].size, 'path: '+metadata.path,
      'sha512: '+metadata.sha512, "releaseDate: '2026-11-20T00:00:00.000Z'",
    ].join('\n') + '\n'
    await writeFile(join(artifacts, `${config.publish.channel}.yml`), info)
    await writeFile(join(artifacts, `${installer}.blockmap`), 'blockmap')
  }

  for (const [releaseVersion, channel] of [['0.4.13-dev.20261116.1', 'dev'], ['0.4.13', 'latest']]) {
    const updates = { provider: 'github', repository: 'ecnu/EduWork' }
    const candidateRelease = { ...release, version: releaseVersion }
    await writeFile(installedReceipt, JSON.stringify({ ...receipt, version: releaseVersion }))
    await writeFile(join(resources, 'app-update.yml'), installedUpdateYAML(installedUpdateFeed(updates), desktop.distribution))
    await writeFile(join(resources, 'app/eduwork.desktop.json'), JSON.stringify({ ...desktop, updates,
      productVersion: releaseVersion, dataLayout: 'installed' }))
    await writeFile(join(resources, 'app/package.json'), JSON.stringify({ version: releaseVersion }))
    await writeFile(join(candidate, 'release.json'), JSON.stringify(candidateRelease))
    const output = join(root, channel)
    const installerName = `EduWork-Setup-${releaseVersion}-x64.exe`
    const installerSHA512 = createHash('sha512').update('installer').digest('base64')
    metadata = { version: releaseVersion, files: [{ url: installerName, sha512: installerSHA512, size: 9 }], path: installerName, sha512: installerSHA512 }
    const result = await packWindowsInstaller({ candidate, output, installedReceipt, electronBuilderCli, icon, runBuilder })
    assert.deepEqual(result.updateArtifacts.map(item => item.file), [
      `${channel}.yml`, `EduWork-Setup-${releaseVersion}-x64.exe.blockmap`,
    ])
    for (const artifact of result.updateArtifacts) assert.ok((await readFile(join(output, 'artifacts', artifact.file))).length > 0)
    assert.ok(!(await readdir(join(output, 'artifacts'))).includes('.nsis-directory-installer'))
  }
  const invalidInstaller = 'EduWork-Setup-0.4.13-x64.exe'
  const invalidSHA512 = createHash('sha512').update('installer').digest('base64')
  const validMetadata = { version: '0.4.13', files: [{ url: invalidInstaller, sha512: invalidSHA512, size: 9 }], path: invalidInstaller, sha512: invalidSHA512 }
  for (const [kind, invalid, message] of [
    ['version', { ...validMetadata, version: '0.4.12' }, /differs from/],
    ['sha512', { ...validMetadata, sha512: 'wrong' }, /differs from/],
    ['size', { ...validMetadata, files: [{ ...validMetadata.files[0], size: 10 }] }, /does not identify/],
  ]) {
    metadata = invalid
    await assert.rejects(packWindowsInstaller({ candidate, output: join(root, `invalid-${kind}`), installedReceipt, electronBuilderCli, icon, runBuilder }), message)
  }
  await assert.rejects(packWindowsInstaller({ candidate, output: join(root, 'unpatched'), installedReceipt, electronBuilderCli, icon, runBuilder: async () => {} }), /adapter did not run/)
})

test('directory installation adapts the locked 26.17.0 templates and fails on anchor drift', async () => {
  const builder = new URL('../electron-builder/node_modules/app-builder-lib/', import.meta.url)
  const readTemplate = name => readFile(new URL(`templates/nsis/${name}`, builder), 'utf8')
  assert.equal(JSON.parse(await readFile(new URL('package.json', builder), 'utf8')).version, '26.17.0')

  const install = await readTemplate('installSection.nsh')
  const section = directoryInstallSection(install)
  assert.ok(section.indexOf('!insertmacro dshStageApplication') < section.indexOf('!insertmacro CHECK_APP_RUNNING'))
  assert.ok(section.indexOf('Call dshPromoteDirectories') < section.indexOf('!insertmacro registryAddInstallInfo'))
  assert.match(section, /\$R4 == \$INSTDIR[\s\S]+Call uninstallOldVersion/)
  assert.doesNotMatch(section, /!insertmacro installApplicationFiles|File \/oname=uninstallerIcon\.ico/)
  for (const anchor of ['!include installer.nsh', '!insertmacro installApplicationFiles', '!insertmacro setLinkVars']) {
    assert.throws(() => directoryInstallSection(install.replace(anchor, '')), /template changed/)
    assert.throws(() => directoryInstallSection(`${install}\n${anchor}`), /template changed/)
  }

  for (const [name, count] of [['allowOnlyOneInstallerInstance.nsh', 2], ['installUtil.nsh', 2]]) {
    const helper = await readTemplate(`include/${name}`)
    const patched = directoryInstallerExits(helper)
    assert.equal([...patched.matchAll(/!ifndef BUILD_UNINSTALLER\n +Call dshCleanupDirectories\n +!endif\n +Quit/g)].length, count)
    if (name === 'installUtil.nsh') {
      assert.match(patched, /\$\{if\} \$\{Errors\}[\s\S]+MessageBox MB_OK\|MB_ICONEXCLAMATION "\$\(uninstallFailed\)" \/SD IDOK[\s\S]+SetErrorLevel 2[\s\S]+Call dshCleanupDirectories[\s\S]+Quit/)
      assert.match(patched, /MessageBox MB_OK\|MB_ICONEXCLAMATION "\$\(uninstallFailed\): \$R0" \/SD IDOK/)
      assert.doesNotMatch(patched, /IfErrors 0 \+3/)
    }
    assert.throws(() => directoryInstallerExits(helper.replace(/^ +Quit$/m, '')), /template changed/)
    assert.throws(() => directoryInstallerExits(`${helper}\n    Quit`), /template changed/)
  }
  assert.throws(() => directoryInstallerExits('Abort'), /template changed/)

  const uninstall = (await readTemplate('uninstaller.nsh')).replaceAll('\r\n', '\n')
  const uninstaller = directoryUninstaller(uninstall)
  assert.equal(directoryUninstaller(uninstall.replaceAll('\n', '\r\n')), uninstaller)
  const programRemoval = uninstaller.slice(uninstaller.indexOf('!ifmacrodef customRemoveFiles'))
  assert.match(programRemoval, /SetOutPath \$TEMP[\s\S]+GetFileAttributesW\(w "\$R1"\)i\.R0 \?e[\s\S]+IntOp \$R3 \$R0 & 0x410\n\s+\$\{if\} \$R3 != 16[\s\S]+Abort "The installation path is not a regular directory\."[\s\S]+MoveFileExW\(w "\$R1", w "\$R2", i 0\) i\.R0 \?e/)
  assert.match(programRemoval, /IntOp \$R3 \$R3 \+ 6[\s\S]+IntOp \$R3 \$R3 \+ 4[\s\S]+\$R3 >= \$\{NSIS_MAX_STRLEN\}[\s\S]+Abort "The extended installation path is too long to uninstall\."/)
  assert.ok(programRemoval.indexOf('The extended installation path is too long') < programRemoval.indexOf(String.raw`StrCpy $R1 "\\?\UNC\$R1"`))
  assert.ok(programRemoval.includes(String.raw`StrCpy $R1 "\\?\$INSTDIR"`))
  assert.match(programRemoval, /CoCreateGuid\(g \.R0\) i\.R3[\s\S]+IntOp \$R3 \$R3 \+ 5\n\s+\$\{if\} \$R3 >= \$\{NSIS_MAX_STRLEN\}[\s\S]+Abort "The uninstall backup path is too long\."[\s\S]+StrCpy \$R2 "\$R1\.old-\$R0"/)
  assert.match(programRemoval, /\$R5 == 5[\s\S]+\$R5 == 32[\s\S]+\$R5 == 33[\s\S]+Sleep \$R3[\s\S]+Goto eduworkDirectoryUninstallMove/)
  assert.match(programRemoval, /Windows error \$R5[\s\S]+SetErrorLevel 2[\s\S]+Abort "Could not remove the installation directory\."/)
  assert.match(programRemoval, /RMDir \/r "\$R2"[\s\S]+GetFileAttributesW\(w "\$R2"\)i\.R0 \?e[\s\S]+Uninstall backup directory remains[\s\S]+\$\{elseif\} \$R3 != 2\n\s+\$\{andIf\} \$R3 != 3[\s\S]+Could not verify removal of uninstall backup directory \(Windows error \$R3\): \$R2/)
  assert.doesNotMatch(uninstaller.slice(uninstaller.indexOf('Section "un.')), /Call un\.atomicRMDir|--delete-app-data/)
  const anchorBlocks = [
    '  !ifmacrodef customUnInstall\n    !insertmacro customUnInstall\n  !endif',
    '  !ifmacrodef unregisterFileAssociations\n    !insertmacro unregisterFileAssociations\n  !endif',
    '  DeleteRegKey SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}"\n  !ifdef UNINSTALL_REGISTRY_KEY_2\n    DeleteRegKey SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY_2}"\n  !endif\n  DeleteRegKey SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}"',
  ]
  for (const anchor of anchorBlocks) {
    assert.ok(uninstaller.includes(anchor))
    assert.throws(() => directoryUninstaller(uninstall.replace(anchor, '')), /template changed/)
    assert.throws(() => directoryUninstaller(`${uninstall}\n${anchor}`), /template changed/)
  }
  assert.throws(() => directoryUninstaller(uninstall.replace('    RMDir /r $INSTDIR', '')), /template changed/)
  assert.throws(() => directoryUninstaller(uninstall.replace('  Var /GLOBAL isDeleteAppData', '')), /template changed/)
})

test('the Node preloader patches the builder CLI’s own NSIS module', async t => {
  const staging = await mkdtemp(join(tmpdir(), 'eduwork-nsis-preload-'))
  t.after(() => rm(staging, { recursive: true, force: true }))
  const builderCli = fileURLToPath(new URL('../electron-builder/node_modules/electron-builder/cli.js', import.meta.url))
  const preload = new URL('../lib/register-windows-directory-installer.mjs', import.meta.url).href
  const result = spawnSync(process.execPath, ['--import', preload, '--eval', `
    const assert = require('node:assert/strict')
    const { readFileSync } = require('node:fs')
    const { createRequire } = require('node:module')
    const { dirname, join } = require('node:path')
    const builderRequire = createRequire(process.env.EDUWORK_ELECTRON_BUILDER_CLI)
    const { NsisTarget } = builderRequire('app-builder-lib/out/targets/nsis/NsisTarget.js')
    const builder = dirname(builderRequire.resolve('app-builder-lib/package.json'))
    const template = readFileSync(join(builder, 'templates/nsis/installer.nsi'), 'utf8')
    const target = {
      packager: { info: { cancellationToken: { cancelled: false } }, fileAssociations: [] },
      options: {}, getPreCompressedFileExtensions: () => null,
    }
    NsisTarget.prototype.computeFinalScript.call(target, template, false, new Map()).then(script => {
      const stage = join(process.env.EDUWORK_INSTALLER_STAGING, '.nsis-directory-installer')
      for (const name of ['installSection.nsh', 'allowOnlyOneInstallerInstance.nsh', 'installUtil.nsh', 'uninstaller.nsh']) {
        assert.ok(script.includes('!include "' + join(stage, name) + '"'))
      }
    })
  `], { encoding: 'utf8', env: { ...process.env, EDUWORK_ELECTRON_BUILDER_CLI: builderCli, EDUWORK_INSTALLER_STAGING: staging } })
  assert.equal(result.status, 0, result.stderr || result.error?.message)
})

test('NSIS finishes directory promotion before the custom registration and Toast updates', () => {
  const include = installerInclude(desktop)
  assert.match(include, /!ifndef BUILD_UNINSTALLER\n!define DSH_UPDATER_CACHE_NAME .+\n!ifndef DSH_INSTALLER_LOG_DIR/)
  assert.match(include, /!macro customInstallerDirectoryFailed[\s\S]+CopyFiles \/SILENT[\s\S]+DetailPrint[\s\S]+MessageBox .*\/SD IDOK[\s\S]+!include ".*installer-directories\.nsh"\n!endif/)
  const install = include.match(/!macro customInstall\n([\s\S]*?)\n!macroend/)?.[1] ?? ''
  assert.match(install, /Push \$0[\s\S]+\$\{if\} \$\{Errors\}[\s\S]+!insertmacro dshFinishDirectories/)
  assert.ok(install.includes(String.raw`GetFileAttributesW(w "\\?\$dshOldDirectory")i.r1 ?e`))
  assert.ok(install.includes('finish: previous installation directory remains: $dshOldDirectory'))
  assert.ok(install.includes('finish: could not verify removal of previous installation directory (Windows error $2): $dshOldDirectory'))
  assert.ok(install.includes('FileOpen $1 "$dshDirectoryLogDirectory\\stale-old-directory.log" a'))
  assert.ok(install.includes('FileWriteUTF16LE $1 "$3$\\r$\\n"'))
  assert.match(install, /GetFileAttributesW[\s\S]+\$\{if\} \$1 != -1[\s\S]+\$\{elseif\} \$2 != 2\n\s+\$\{andIf\} \$2 != 3[\s\S]+\$\{if\} \$3 != ""[\s\S]+\$\{if\} \$0 == 1[\s\S]+SetErrors[\s\S]+Pop \$0[\s\S]+WriteRegStr/)
  assert.doesNotMatch(include, /RMDir\s+\/r/i)
})

test('installed payload requires every source file and exactly the four installer-added files', async t => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-installed-payload-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'source'), installDir = join(root, 'installed')
  const relativeFile = join('resources', '中文路径', 'payload.txt')
  const payload = join(installDir, relativeFile)
  for (const directory of [source, installDir]) {
    await mkdir(join(directory, 'resources', '中文路径'), { recursive: true })
    await writeFile(join(directory, relativeFile), 'intact')
  }
  const extras = ['Uninstall EduWork-Electron.exe', '7zip-installer-LICENSE.txt', '7zip-installer-COPYING.txt', 'uninstallerIcon.ico']
  for (const file of extras) await writeFile(join(installDir, file), 'installer fixture')
  const verify = () => verifyInstalledPayload({ source, installDir })
  assert.deepEqual(await verify(), { files: 1, installerFiles: 4 })

  await unlink(payload)
  await assert.rejects(verify(), /Installed payload is missing:.*payload\.txt/)
  await writeFile(payload, 'x')
  await assert.rejects(verify(), /size differs:.*payload\.txt/)
  await writeFile(payload, 'tamper')
  await assert.rejects(verify(), /SHA-256 differs:.*payload\.txt/)
  await writeFile(payload, 'intact')
  for (const file of extras) {
    await unlink(join(installDir, file))
    await assert.rejects(verify(), /missing an installer file/)
    await writeFile(join(installDir, file), 'installer fixture')
  }
  const extra = join(installDir, 'resources', '7zip-installer-LICENSE.txt')
  await writeFile(extra, '')
  await assert.rejects(verify(), /Unexpected installed file:.*7zip-installer-LICENSE\.txt/)
  await unlink(extra)
  for (const directory of [source, installDir]) {
    const link = join(directory, 'linked')
    await symlink(join(directory, 'resources'), link, process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(verify(), /not a regular file or directory:.*linked/)
    await unlink(link)
  }
})
