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
import { directoryInstallSection, directoryInstallerExits, directoryInstallerInit, directoryUninstaller } from '../lib/windows-directory-installer.mjs'
import {
  BRAND_SPECS, adaptDirectoriesNsh, adaptInstallerLocales, adaptLifecycleNsh, adaptPagesNsh, adaptPathNsh,
  escapeCppWideLiteral, extractLargestIconPng, installerMacros, patchUpstreamCppSource, prepareWindowsInstallerUi,
  readBmpInfo, readPngDimensions, safeAsciiFilenamePrefix, safeInstallerFolderName, verifyX86PeDll,
} from '../lib/windows-installer-ui.mjs'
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

test('NSIS include pins per-user mode and resolves authoritative registered location with default fallback', () => {
  assert.throws(() => installerInclude({ distribution: '../escape' }), /Distribution identifier/)
  const include = installerInclude(desktop)
  assert.match(include, /!macro customInit/)
  assert.match(include, /ReadRegStr \$0 HKCU "\$\{INSTALL_REGISTRY_KEY\}" InstallLocation/)
  assert.match(include, /inspect-install --mode installer-init --distribution eduwork --target "\$INSTDIR" --initial-mode "\$EduWorkInitialInstallMode"/)
  assert.match(include, /inspect-install --mode installer-pre-promote --distribution eduwork --target "\$INSTDIR" --initial-mode "\$EduWorkInitialInstallMode"/)
  assert.match(include, /StrCpy \$INSTDIR "\$LOCALAPPDATA\\Programs\\EduWork\\eduwork"/)
  const modeMacro = include.match(/!macro customInstallMode\n([\s\S]*?)\n!macroend/)[1]
  assert.match(modeMacro, /StrCpy \$installMode CurrentUser/)
  assert.doesNotMatch(modeMacro, /StrCpy \$INSTDIR/)
  const customInstall = include.match(/!macro customInstall\n([\s\S]*?)\n!macroend/)[1]
  assert.match(customInstall, /WriteRegStr SHELL_CONTEXT "\$\{UNINSTALL_REGISTRY_KEY\}" InstallLocation "\$INSTDIR"/)
  assert.ok(customInstall.includes(`inspect-install --mode verify-registration --distribution eduwork --target "$INSTDIR" --expected-version ${desktop.productVersion}`))
  assert.match(customInstall, /DeleteRegKey SHELL_CONTEXT "\$\{INSTALL_REGISTRY_KEY\}"[\s\S]+UninstallString[\s\S]+DeleteRegKey SHELL_CONTEXT "\$\{UNINSTALL_REGISTRY_KEY\}"[\s\S]+WriteRegStr SHELL_CONTEXT "\$\{UNINSTALL_REGISTRY_KEY\}" DisplayVersion "\$EduWorkPrevArpVer"/)
  assert.ok(customInstall.indexOf('inspect-install --mode verify-registration') < customInstall.indexOf('!insertmacro dshFinishDirectories'))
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
  assert.match(install, /INSTALLER_RELOCATION_REG_FAILED[^\n]*\n\s+SetErrorLevel 2\n\s+Quit/)
  assert.match(install, /Call dshCleanupDirectories\n\s+MessageBox [^\n]*INSTALLER_FAILED[^\n]*\n\s+SetErrorLevel 2\n\s+Quit/)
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

test('NSIS only removes verified imported desktop links after detach, outside updates and relocation', () => {
  const include = installerInclude(desktop)
  const cleanup = include.match(/!macro unregisterFileAssociations\n([\s\S]*?)\n!macroend/)?.[1] ?? ''
  assert.ok(cleanup.startsWith([
    '  ${ifNot} ${isUpdated}',
    '  ${andIfNot} ${isKeepShortcuts}',
    '  ${andIf} $installMode == "CurrentUser"',
  ].join('\n')))
  for (const link of ['$newDesktopLink', '$DESKTOP\\${SHORTCUT_NAME}（标准安装版）.lnk']) {
    assert.ok(cleanup.includes([
      `inspect-install --mode imported-shortcut --distribution eduwork --target "$INSTDIR" --shortcut "${link}"'`,
      '      Pop $R0',
      '      ${if} $R0 S== "0"',
      `        WinShell::UninstShortcut "${link}"`,
      `        Delete "${link}"`,
    ].join('\n')))
  }
  assert.equal(include.match(/--mode imported-shortcut/g)?.length, 2)
})

test('NSIS include checks the installer cache path per distribution', () => {
  assert.ok(installerInclude({ ...desktop, distribution: 'test-edition', appId: 'org.eduwork.test-edition.electron' }).includes([
    '!if "${APP_INSTALLER_STORE_FILE}" S!= "eduwork-installer-test-edition-updater\\installer.exe"',
    '  !error "NSIS installer cache path differs from the EduWork updater cache path"',
    '!endif',
  ].join('\n')))
})

test('installer callbacks are included before staging and only on the install pass', () => {
  const include = installerInclude(desktop)
  const macros = '!include "${EDUWORK_INSTALLER_UI_DIR}\\installer-macros.nsh"'
  assert.equal(include.split(macros).length, 2)
  assert.ok(include.includes('!define DSH_INSTALLER_LOG_DIR'))
  assert.ok(include.indexOf('!define DSH_INSTALLER_LOG_DIR') < include.indexOf(macros))
  assert.ok(include.indexOf(macros) < include.indexOf('installer-directories.nsh"'))
  assert.ok(include.indexOf(macros) < include.indexOf('!ifdef BUILD_UNINSTALLER'))
  assert.throws(() => installerMacros(''), /customWelcomePage/)
  assert.throws(() => installerMacros('!macro customWelcomePage\n!macroend\n!macro customWelcomePage\n!macroend'), /customWelcomePage/)
  assert.throws(() => installerMacros('!macro customWelcomePage\n!macro other\n!macroend'), /customWelcomePage/)
  assert.match(include, /ManifestDPIAware true\n!define MUI_CUSTOMFUNCTION_GUIINIT InstallerGuiInit/)
})

function verifyInstallerCallbacks(macros) {
  const include = installerInclude(desktop).replace('!include "${EDUWORK_INSTALLER_UI_DIR}\\installer-macros.nsh"', () => macros)
  assert.equal([...macros.matchAll(/^!macro /gm)].length, 7)
  assert.match(macros, /^!macro InstallerPublishStage Stage$/m)
  assert.match(macros, /^!macro customFinishPage$/m)
  const finishPage = include.match(/!macro customFinishPage\n([\s\S]*?)\n!macroend/)?.[1] ?? ''
  assert.doesNotMatch(finishPage, /MUI_PAGE_FINISH|MUI_FINISHPAGE_RUN|Exec /)
  assert.match(include, /!macro customWelcomePage\n\s+Page custom InstallerWelcome InstallerWelcomeLeave\n!macroend/)
  assert.match(include, /!macro customPageAfterChangeDir\n\s+!define MUI_PAGE_CUSTOMFUNCTION_PRE InstallerBeforeInstall\n\s+!define MUI_PAGE_CUSTOMFUNCTION_SHOW InstallerProgressShow\n\s+!define MUI_PAGE_CUSTOMFUNCTION_LEAVE InstallerProgressLeave\n!macroend/)
  const extractIdx = include.indexOf('!macro customInstallerExtract ')
  const extractFailIdx = include.indexOf('!macro customInstallerExtractFailed ')
  const dirFailIdx = include.indexOf('!macro customInstallerDirectoryFailed')
  const dirIncludeIdx = include.indexOf('installer-directories.nsh"')
  assert.ok(extractIdx > 0 && extractIdx < dirIncludeIdx)
  assert.ok(extractFailIdx > 0 && extractFailIdx < dirIncludeIdx)
  assert.ok(dirFailIdx > 0 && dirFailIdx < dirIncludeIdx)
  assert.match(include, /!macro customInstallerExtract Archive\n\s+!insertmacro InstallerPublishStage 1[\s\S]+window-frame\.dll::InstallerExtract/)
  assert.match(include, /!macro customInstallerExtractFailed Archive[\s\S]+window-frame\.dll::InstallerReportExtractFailure/)
  assert.match(include, /!macro customInstallerDirectoryFailed[\s\S]+window-frame\.dll::InstallerReportDirectoryFailure[\s\S]+!include "\$\{EDUWORK_INSTALLER_UI_DIR\}\\installer-directories\.nsh"/)
}

test('NSIS migration guard proceeds only on an explicit no-process result and ordinary installs use InstallerFindProcess with rollback cleanup', () => {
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
  assert.match(blocked, /\$\{endif\}\n\s*Call dshCleanupDirectories\n\s*SetErrorLevel 2\n\s*Quit\n\s*\$\{endif\}$/)
  assert.doesNotMatch(migration, /FIND_PROCESS/)
  assert.doesNotMatch(migration, /KILL_PROCESS|Stop-Process|taskkill|_CHECK_APP_RUNNING/)
  assert.match(ordinary, /^    ClearErrors\n    !insertmacro EduWorkCheckMainProcessRunning\n  \$\{endif\}$/)
  const mainCheck = installerInclude(desktop).match(/!macro EduWorkCheckMainProcessRunning\n([\s\S]*?)\n!macroend/)?.[1] ?? ''
  assert.match(mainCheck, /window-frame\.dll::InstallerFindProcess\(w "\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}"\)/)
  assert.match(mainCheck, /window-frame\.dll::InstallerFindProcess\(w "\$EduWorkInitialRegisteredDir\\\$\{APP_EXECUTABLE_FILENAME\}"\)/)
  assert.match(mainCheck, /\$\{If\} \$\{isUpdated\}[\s\S]+Sleep 250[\s\S]+\$R1 >= 40/)
  assert.equal([...mainCheck.matchAll(/Call dshCleanupDirectories\n\s+SetErrorLevel 2\n\s+Quit/g)].length, 4)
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
  const bindFn = include.match(/Function un\.BindEduWorkInstall\n([\s\S]*?)\nFunctionEnd/)[1]
  assert.match(bindFn, /\$installMode[\s\S]*INSTALL_REGISTRY_KEY[\s\S]*UNINSTALL_REGISTRY_KEY[\s\S]*GetFileAttributesW[\s\S]*eduwork\.desktop\.json[\s\S]*StrCpy \$EduWorkVerifiedInstDir \$INSTDIR/)
  assert.doesNotMatch(bindFn, /\$LOCALAPPDATA\\Programs\\EduWork/)
  assert.match(include, /!macro unregisterFileAssociations\n[\s\S]*!insertmacro EduWorkIfDeleteRequested\s+Call un\.DeletePersonalData/)
  assert.match(include, /Function un\.DeletePersonalData\n[\s\S]*verify-install[\s\S]*\$EduWorkVerifiedInstDir[\s\S]*GetFileAttributesW[\s\S]*"cleanup"[\s\S]*Call un\.DeleteEduWorkTree/)
  assert.equal([...include.matchAll(/CompareStringOrdinal\(w "\$(?:INSTDIR|0|EduWorkVerifiedInstDir)", i -1, w "\$(?:INSTDIR|LOCALAPPDATA[^\n"]+)", i -1, i 1\)i\.r2'\n\s+\$\{if\} \$2 <> 2/g)].length, 3)
  assert.match(include, /DetailPrint .*\$EduWorkDataCleanupStage.*\$EduWorkDataCleanupError[\s\S]*MessageBox .* \/SD IDOK\s+SetErrorLevel 1/)
})

test('only an interactive portable migration may proceed past Setup initialization with consent', () => {
  const include = installerInclude(desktop, 'C:\\test path\\Updater.exe')
  assert.match(include, /!macro customInit\s+!insertmacro EduWorkConfirmPortableMigration[\s\S]+StrCpy \$INSTDIR "\$LOCALAPPDATA\\Programs\\EduWork\\eduwork"[\s\S]+inspect-install --mode installer-init --distribution eduwork[\s\S]+StrCpy \$InstallerPath \$INSTDIR/)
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
  const stubPrepareUi = async ({ uiDir }) => {
    await mkdir(uiDir, { recursive: true })
    await writeFile(join(uiDir, 'window-frame.dll'), 'stub-dll')
    return { uiDir, dllPath: join(uiDir, 'window-frame.dll'), commit: 'a'.repeat(40) }
  }
  const runBuilder = async (node, args, { cwd, env }) => {
    assert.equal(node, process.execPath)
    assert.deepEqual(args.slice(0, 3), [
      '--import', new URL('../lib/register-windows-directory-installer.mjs', import.meta.url).href, electronBuilderCli,
    ])
    assert.deepEqual(env, {
      CSC_IDENTITY_AUTO_DISCOVERY: 'false',
      EDUWORK_ELECTRON_BUILDER_CLI: electronBuilderCli,
      EDUWORK_INSTALLER_STAGING: cwd,
      EDUWORK_INSTALLER_UI_DIR: join(cwd, 'installer-ui'),
    })
    assert.equal(args[args.indexOf('--projectDir') + 1], cwd)
    const config = JSON.parse(await readFile(args[args.indexOf('--config') + 1], 'utf8'))
    const pkg = JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8'))
    const installer = `${pkg.productName}-Setup-${pkg.version}-x64.exe`
    const staging = join(cwd, '.nsis-directory-installer')
    await mkdir(staging)
    await writeFile(join(staging, 'installSection.nsh'), '')
    await writeFile(join(staging, '7za.exe'), '')
    await writeFile(join(staging, 'window-frame.dll'), '')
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
    await mkdir(join(resources, 'product/d'), { recursive: true })
    await writeFile(join(resources, 'product/assembly.json'), JSON.stringify({ distribution: desktop.distribution, runtimeLayout: 'loose' }))
    await writeFile(join(candidate, 'release.json'), JSON.stringify(candidateRelease))
    const output = join(root, channel)
    const installerName = `EduWork-Setup-${releaseVersion}-x64.exe`
    const installerSHA512 = createHash('sha512').update('installer').digest('base64')
    metadata = { version: releaseVersion, files: [{ url: installerName, sha512: installerSHA512, size: 9 }], path: installerName, sha512: installerSHA512 }
    const result = await packWindowsInstaller({ candidate, output, installedReceipt, electronBuilderCli, icon, runBuilder, prepareInstallerUi: stubPrepareUi })
    assert.deepEqual(result.updateArtifacts.map(item => item.file), [
      `${channel}.yml`, `EduWork-Setup-${releaseVersion}-x64.exe.blockmap`,
    ])
    for (const artifact of result.updateArtifacts) assert.ok((await readFile(join(output, 'artifacts', artifact.file))).length > 0)
    const artifactFiles = await readdir(join(output, 'artifacts'))
    for (const forbidden of ['.nsis-directory-installer', 'installer-ui', 'installer-ui-build']) {
      assert.ok(!artifactFiles.includes(forbidden), `staging leaked: ${forbidden}`)
    }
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
    await assert.rejects(packWindowsInstaller({ candidate, output: join(root, `invalid-${kind}`), installedReceipt, electronBuilderCli, icon, runBuilder, prepareInstallerUi: stubPrepareUi }), message)
  }
  await assert.rejects(packWindowsInstaller({ candidate, output: join(root, 'unpatched'), installedReceipt, electronBuilderCli, icon, runBuilder: async () => {}, prepareInstallerUi: stubPrepareUi }), /adapter did not run/)
  await assert.rejects(packWindowsInstaller({ candidate, output: join(root, 'no-upstream'), installedReceipt, electronBuilderCli, icon, runBuilder }), /upstream DSH checkout is required/)
})

test('directory installation adapts the locked 26.17.0 templates and fails on anchor drift', async () => {
  const builder = new URL('../electron-builder/node_modules/app-builder-lib/', import.meta.url)
  const readTemplate = name => readFile(new URL(`templates/nsis/${name}`, builder), 'utf8')
  assert.equal(JSON.parse(await readFile(new URL('package.json', builder), 'utf8')).version, '26.17.0')

  const installerNsi = await readTemplate('installer.nsi')
  const initAdapted = directoryInstallerInit(installerNsi)
  assert.match(initAdapted, /Function \.onInit\n  Call setInstallSectionSpaceRequired\n\n  InitPluginsDir\n  SetOutPath \$PLUGINSDIR\n  \$\{LogSet\} on/)
  assert.ok(initAdapted.indexOf('SetOutPath $PLUGINSDIR') < initAdapted.indexOf('!ifmacrodef preInit'))
  assert.doesNotMatch(initAdapted.match(/Function \.onInit[\s\S]*?^FunctionEnd/m)[0], /SetOutPath \$INSTDIR/)
  assert.throws(() => directoryInstallerInit(installerNsi.replace('SetOutPath $INSTDIR', 'SetOutPath $TEMP')), /template changed/)
  assert.throws(() => directoryInstallerInit(`${installerNsi}\nFunction .onInit\n  Call setInstallSectionSpaceRequired\n\n  SetOutPath $INSTDIR\n  \${LogSet} on`), /template changed/)

  const install = await readTemplate('installSection.nsh')
  const section = directoryInstallSection(install)
  assert.ok(section.indexOf('!insertmacro dshStageApplication') < section.indexOf('!insertmacro CHECK_APP_RUNNING'))
  assert.ok(section.indexOf('!insertmacro EduWorkVerifyBeforeSideEffects') < section.indexOf('SetOutPath $INSTDIR'))
  assert.ok(section.indexOf('!insertmacro EduWorkExecuteRelocation') < section.indexOf('SetOutPath $INSTDIR'))
  assert.ok(section.indexOf('!insertmacro EduWorkSnapshotRegistration') < section.indexOf('Call dshPromoteDirectories'))
  assert.ok(section.indexOf('Call dshPromoteDirectories') < section.indexOf('!insertmacro registryAddInstallInfo'))
  assert.doesNotMatch(section, /(?:!macro|!insertmacro|Call) (?:uninstallOldVersion|handleUninstallResult)|StrCpy \$R0 0/)
  assert.equal(section.match(/!insertmacro EduWorkExecuteRelocation/g)?.length, 1)
  assert.match(section, /!insertMacro setIsTryToKeepShortcuts[\s\S]+ReadRegStr \$R4 HKCU "\$\{INSTALL_REGISTRY_KEY\}" InstallLocation[\s\S]+\$\{While\} \$R5 > 3[\s\S]+StrCpy \$R4 \$R4 -1[\s\S]+\$\{If\} \$R4 == \$INSTDIR\s+\$\{OrIf\} \$R4 == ""\s+!insertmacro EduWorkVerifyBeforeSideEffects\s+\$\{Else\}\s+!insertmacro EduWorkExecuteRelocation\s+\$\{EndIf\}\s+ClearErrors/)
  assert.equal(directoryInstallSection(install.replaceAll('\r\n', '\n').replaceAll('\n', '\r\n')), section)
  for (const anchor of ['!insertmacro uninstallOldVersion SHELL_CONTEXT', '!insertmacro handleUninstallResult HKEY_CURRENT_USER']) {
    assert.throws(() => directoryInstallSection(install.replace(anchor, '')), /template changed/)
  }
  assert.match(section, /\$\{If\} \$EduWorkOldUninstallCommitted == "1"[\s\S]+!insertmacro InstallerPublishStage 3[\s\S]+\$\{Else\}\s+!insertmacro EduWorkSnapshotRegistration\s+!insertmacro EduWorkVerifyBeforeSideEffects\s+Call dshPromoteDirectories/)
  assert.equal(section.match(/!insertmacro EduWorkVerifyBeforeSideEffects/g).length, 2)
  assert.doesNotMatch(section, /!ifmacrodef EduWork/)
  assert.doesNotMatch(section, /!insertmacro installApplicationFiles|File \/oname=uninstallerIcon\.ico/)
  for (const anchor of ['!include installer.nsh', '!insertmacro installApplicationFiles', '!insertmacro setLinkVars']) {
    assert.throws(() => directoryInstallSection(install.replace(anchor, '')), /template changed/)
    assert.throws(() => directoryInstallSection(`${install}\n${anchor}`), /template changed/)
  }

  for (const [name, count] of [['allowOnlyOneInstallerInstance.nsh', 2], ['installUtil.nsh', 0]]) {
    const helper = await readTemplate(`include/${name}`)
    const patched = directoryInstallerExits(helper)
    assert.equal([...patched.matchAll(/!ifndef BUILD_UNINSTALLER\n +Call dshCleanupDirectories\n +!endif\n +Quit/g)].length, count)
    if (name === 'installUtil.nsh') {
      // The pinned relocation path checks launch, exit and postconditions directly.
      assert.doesNotMatch(patched, /GetInQuotes|GetFileParent|uninstallOldVersion|handleUninstallResult|--delete-app-data|uninstallFailed|\bQuit\b/)
      assert.match(patched, /!macro moveFile FROM TO[\s\S]+!macro copyFile FROM TO[\s\S]+!macro setIsTryToKeepShortcuts/)
      for (const anchor of ['Function handleUninstallResult', 'Function uninstallOldVersion', 'Call uninstallOldVersion']) {
        assert.throws(() => directoryInstallerExits(helper.replace(anchor, '')), /template changed/)
      }
      assert.throws(() => directoryInstallerExits(helper + '\nUnexpected'), /template changed/)
    }
    assert.throws(() => directoryInstallerExits(helper.replace(/^ +Quit$/m, '')), /template changed/)
    assert.throws(() => directoryInstallerExits(`${helper}\n    Quit`), /template changed/)
  }
  assert.throws(() => directoryInstallerExits('Abort'), /template changed/)

  const uninstall = (await readTemplate('uninstaller.nsh')).replaceAll('\r\n', '\n')
  const uninstaller = directoryUninstaller(uninstall)
  assert.equal(directoryUninstaller(uninstall.replaceAll('\n', '\r\n')), uninstaller)
  assert.match(uninstaller, /Var dshUninstallDirectory\nFunction un\.onInit\n  StrCpy \$dshUninstallDirectory \$INSTDIR\n  InitPluginsDir\n  SetOutPath \$PLUGINSDIR/)
  assert.ok(uninstaller.indexOf('"/allusers"') < uninstaller.indexOf('call un.checkAppRunning'))
  assert.equal(uninstaller.match(/!insertmacro EduWorkVerifyUninstallOwner/g).length, 2)
  assert.doesNotMatch(uninstaller, /!ifmacrodef EduWorkVerifyUninstallOwner/)
  assert.ok(uninstaller.indexOf('!insertmacro EduWorkVerifyUninstallOwner') < uninstaller.indexOf('call un.checkAppRunning'))
  assert.match(uninstaller, /!insertmacro initMultiUser\n  StrCpy \$installMode CurrentUser\n  SetShellVarContext current\n  StrCpy \$INSTDIR \$dshUninstallDirectory/)
  const unSection = uninstaller.slice(uninstaller.indexOf('Section "un.'))
  assert.ok(unSection.indexOf('!insertmacro EduWorkVerifyUninstallOwner') < unSection.indexOf('call un.checkAppRunning'))
  assert.throws(() => directoryUninstaller(uninstall.replace('Function un.onInit', 'Function un.other')), /template changed/)
  assert.throws(() => directoryUninstaller(uninstall.replace('  !insertmacro initMultiUser', '  !insertmacro other')), /template changed/)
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

test('only the registered installation can enter the DSH backup branch', () => {
  const exists = '  ${If} ${FileExists} "$dshFinalDirectory\\*.*"\n'
  assert.throws(() => adaptDirectoriesNsh(''), /backup eligibility/)
  assert.throws(() => adaptDirectoriesNsh(exists.repeat(2)), /multiple times/)
  assert.equal(adaptDirectoriesNsh(exists.replace('\n', '\r\n')), [
    '  ${If} $EduWorkInitialInstallMode == "registered"',
    '  ${AndIf} $EduWorkInitialRegisteredDir != ""',
    '  ${AndIf} $EduWorkInitialRegisteredDir == $dshFinalDirectory',
    '  ${AndIf} ${FileExists} "$dshFinalDirectory\\*.*"',
    '',
  ].join('\n'))
})

test('only interactive retries can repair the missing original location', () => {
  const include = installerInclude(desktop)
  const init = include.match(/!macro customInit\n([\s\S]*?)\n!macroend/)[1]
  assert.match(init, /installer-init[\s\S]+\$\{AndIfNot\} \$\{Silent\}\s+\$\{AndIfNot\} \$\{isUpdated\}[\s\S]+StrCpy \$EduWorkInitialInstallMode "repair"[\s\S]+MB_DEFBUTTON2 .*INSTALLER_REPAIR_ORIGINAL.*\/SD IDNO/)
  assert.match(include, /!macro EduWorkSnapshotRegistration[\s\S]+If\} \$EduWorkInitialInstallMode != "fresh"[\s\S]+ReadRegStr \$EduWorkPrevPrivateLoc/)
  assert.match(include, /!macro EduWorkVerifyRepairPayload[\s\S]+--mode installer-pre-register .*--previous-version "\$EduWorkRepairVersion"/)
})

test('NSIS wires 4-stage extraction, verifies registration before releasing backup, and updates Toast shortcut', () => {
  const include = installerInclude(desktop)
  assert.match(include, /\$\{StdUtils\.TestParameter\} \$0 "delete-app-data"/)
  assert.match(include, /\$\{StdUtils\.TestParameter\} \$R2 "eduwork-portable-migration"/)
  assert.match(include, /Function EduWorkValidateTargetPath[\s\S]+inspect-install --mode validate-target/)
  const execReloc = include.match(/!macro EduWorkExecuteRelocation\n([\s\S]*?)\n!macroend/)?.[1] ?? ''
  assert.match(execReloc, /installer-pre-relocate[\s\S]+Call dshPromoteDirectories[\s\S]+installer-pre-old-uninstall[\s\S]+StrCpy \$dshRecoveryStopped "1"\n\s+StrCpy \$dshNewMoved ""[\s\S]+CopyFiles \/SILENT "\$R4\\\$\{UNINSTALL_FILENAME\}" "\$PLUGINSDIR\\old-uninstaller\.exe"[\s\S]+INSTALLER_RELOCATION_OLD_FAILED\)\$\\r\$\\n\$\\r\$\\n\$R4\$\\r\$\\n\$INSTDIR\\EduWork-Electron\.exe" \/SD IDOK\n\s+SetErrorLevel 2\n\s+Quit[\s\S]+ExecWait '"\$PLUGINSDIR\\old-uninstaller\.exe" \/S \/KEEP_APP_DATA --keep-shortcuts \/currentuser _\?=\$R4' \$R0[\s\S]+post-old-uninstall[\s\S]+\$\{If\} \$R1 == 0\n\s+\$\{AndIf\} \$R0 == 0\n\s+\$\{AndIf\} \$R2 S== "0"\n\s+StrCpy \$EduWorkOldUninstallCommitted "1"[\s\S]+\$\{Else\}[\s\S]+INSTALLER_RELOCATION_OLD_FAILED\)\$\\r\$\\n\$\\r\$\\n\$R4\$\\r\$\\n\$INSTDIR\\EduWork-Electron\.exe" \/SD IDOK\n\s+SetErrorLevel 2\n\s+Quit/)
  const afterProtection = execReloc.slice(execReloc.indexOf('StrCpy $dshRecoveryStopped "1"'))
  assert.doesNotMatch(afterProtection, /StrCpy \$dshRecoveryStopped ""|StrCpy \$dshNewMoved "1"|dshRollbackDirectories|dshCleanupDirectories|\$R2 S== "20"|verify-payload|WriteRegStr|CreateShortCut/)
  assert.equal([...execReloc.matchAll(/ExecWait /g)].length, 1)
  assert.doesNotMatch(include, /EduWorkRelocatedPromoted|customUnInstallCheck/)
  assert.equal(include.match(/StrCpy \$EduWorkOldUninstallCommitted "1"/g)?.length, 1)
  assert.match(execReloc, /ExecWait [^\n]+ \$R0\n\s+StrCpy \$R1 0\n\s+\$\{If\} \$\{Errors\}\n\s+StrCpy \$R1 1\n\s+\$\{EndIf\}[\s\S]+post-old-uninstall[\s\S]+Pop \$R2/)
  assert.equal(execReloc.match(/--keep-shortcuts/g)?.length, 1)
  assert.doesNotMatch(execReloc, /--updated|--delete-app-data/)
  const customInit = include.match(/!macro customInit\n([\s\S]*?)\n!macroend/)?.[1] ?? ''
  assert.match(customInit, /inspect-install --mode installer-init[\s\S]+MessageBox MB_OK\|MB_ICONEXCLAMATION "\$\(INSTALLER_INIT_VERIFY_FAILED\)\$\\r\$\\n\$\\r\$\\n\$INSTDIR" \/SD IDOK\n\s+SetErrorLevel 2\n\s+Quit/)
  const verifySideEffects = include.match(/!macro EduWorkVerifyBeforeSideEffects\n([\s\S]*?)\n!macroend/)?.[1] ?? ''
  assert.match(verifySideEffects, /inspect-install --mode installer-pre-promote[\s\S]+MessageBox MB_OK\|MB_ICONEXCLAMATION "\$\(INSTALLER_INIT_VERIFY_FAILED\)\$\\r\$\\n\$\\r\$\\n\$INSTDIR" \/SD IDOK\n\s+Call dshCleanupDirectories\n\s+SetErrorLevel 2\n\s+Quit/)
  const install = include.match(/!macro customInstall\n([\s\S]*?)\n!macroend/)?.[1] ?? ''
  assert.match(install, /WriteRegStr SHELL_CONTEXT "\$\{UNINSTALL_REGISTRY_KEY\}" InstallLocation "\$INSTDIR"[\s\S]+inspect-install --mode verify-registration[\s\S]+\$EduWorkOldUninstallCommitted == "1"[\s\S]+INSTALLER_RELOCATION_REG_FAILED[\s\S]+Call dshCleanupDirectories[\s\S]+Push \$0[\s\S]+\$\{if\} \$\{Errors\}[\s\S]+!insertmacro InstallerPublishStage 4\n\s+!insertmacro dshFinishDirectories/)
  assert.match(install, /installedToastShortcutDone:\n\s+\$\{If\} \$EduWorkOldUninstallCommitted == "1"[\s\S]+refresh-relocated-shortcuts/)
  assert.ok(install.includes(String.raw`GetFileAttributesW(w "\\?\$dshOldDirectory")i.r1 ?e`))
  assert.ok(install.includes('finish: previous installation directory remains: $dshOldDirectory'))
  assert.ok(install.includes('finish: could not verify removal of previous installation directory (Windows error $2): $dshOldDirectory'))
  assert.ok(install.includes('FileOpen $1 "$dshDirectoryLogDirectory\\stale-old-directory.log" a'))
  assert.ok(install.includes('FileWriteUTF16LE $1 "$3$\\r$\\n"'))
  assert.match(install, /GetFileAttributesW[\s\S]+\$\{if\} \$1 != -1[\s\S]+\$\{elseif\} \$2 != 2\n\s+\$\{andIf\} \$2 != 3[\s\S]+\$\{if\} \$3 != ""[\s\S]+\$\{if\} \$0 == 1[\s\S]+SetErrors[\s\S]+Pop \$0[\s\S]+installedToastNoShortcut/)
  assert.doesNotMatch(include, /RMDir\s+\/r/i)
})

test('NSIS isolates installer and uninstaller passes with unique macros and zero UI leakage into uninstaller', () => {
  const include = installerInclude(desktop)
  const uninstIdx = include.indexOf('!ifdef BUILD_UNINSTALLER')
  assert.ok(uninstIdx > 0)
  const installerPart = include.slice(0, uninstIdx)
  const uninstallerPart = include.slice(uninstIdx)
  assert.equal([...installerPart.matchAll(/^!macro customHeader$/gm)].length, 1)
  assert.equal([...uninstallerPart.matchAll(/^!macro customHeader$/gm)].length, 1)
  assert.equal([...include.matchAll(/^!macro customInstallMode$/gm)].length, 1)
  assert.doesNotMatch(include.match(/!macro customInstallMode\n([\s\S]*?)\n!macroend/)[1], /\$InstallerPath/)
  for (const forbidden of ['window-frame.dll', 'EDUWORK_INSTALLER_UI_DIR', 'EDUWORK_WINDOW_FRAME_DLL', 'InstallerGuiInit', 'InstallerWelcome', 'InstallerPath', 'EduWorkMigrationDigest', 'dshCleanupDirectories', '!macro customCheckAppRunning']) {
    assert.ok(!uninstallerPart.includes(forbidden), `uninstaller pass leaked installer symbol: ${forbidden}`)
  }
  assert.match(installerPart, /!ifndef EDUWORK_WINDOW_FRAME_DLL\n\s+!error /)
  assert.match(installerPart, /File "\/oname=\$PLUGINSDIR\\window-frame\.dll" "\$\{EDUWORK_WINDOW_FRAME_DLL\}"/)
  assert.match(installerPart, /\$\{If\} \$\{Silent\}\n\s+Call InstallerPreflight\n\s+\$\{If\} \$InstallerError != ""\n\s+SetErrorLevel 2\n\s+Quit/)
})

test('the Node preloader signs window-frame.dll before NSIS embedding in installer pass only', async t => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-nsis-sign-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const staging = join(root, 'staging')
  const uiDir = join(root, 'installer-ui')
  await mkdir(uiDir, { recursive: true })
  await writeFile(join(uiDir, 'window-frame.dll'), 'mock-frame-dll')
  // This test stages a Windows payload even on Linux. Use the builder's
  // tool override in this child only, without downloading a host binary.
  const toolRoot = join(root, '7zip')
  const sevenZip = join(toolRoot, 'bin', '7za.exe')
  await mkdir(join(toolRoot, 'bin'), { recursive: true })
  await writeFile(sevenZip, 'mock-7za')
  for (const name of ['LICENSE.txt', 'COPYING']) await writeFile(join(toolRoot, name), 'fixture')
  const builderCli = fileURLToPath(new URL('../electron-builder/node_modules/electron-builder/cli.js', import.meta.url))
  const preload = new URL('../lib/register-windows-directory-installer.mjs', import.meta.url).href
  const result = spawnSync(process.execPath, ['--import', preload, '--eval', `
    const assert = require('node:assert/strict')
    const { readFileSync } = require('node:fs')
    const { createRequire } = require('node:module')
    const { basename, dirname, join } = require('node:path')
    const builderRequire = createRequire(process.env.EDUWORK_ELECTRON_BUILDER_CLI)
    const { NsisTarget } = builderRequire('app-builder-lib/out/targets/nsis/NsisTarget.js')
    const builder = dirname(builderRequire.resolve('app-builder-lib/package.json'))
    const template = readFileSync(join(builder, 'templates/nsis/installer.nsi'), 'utf8')
    const signed = []
    const target = {
      packager: {
        info: { cancellationToken: { cancelled: false }, projectDir: process.env.EDUWORK_INSTALLER_STAGING },
        fileAssociations: [],
        resourceList: Promise.resolve([]),
        getResource: async () => null,
        signIf: async file => { signed.push(file) },
      },
      options: {},
      getPreCompressedFileExtensions: () => null,
    }
    ;(async () => {
      const uninst = await NsisTarget.prototype.computeFinalScript.call(target, template, false, new Map())
      assert.equal(signed.length, 0)
      assert.ok(!uninst.includes('EDUWORK_WINDOW_FRAME_DLL'))
      assert.ok(uninst.includes('SetOutPath $INSTDIR'))
      const inst = await NsisTarget.prototype.computeFinalScript.call(target, template, true, new Map())
      assert.deepEqual(signed.map(f => basename(f)), ['7za.exe', 'window-frame.dll'])
      assert.equal(readFileSync(signed[0], 'utf8'), 'mock-7za')
      const expectedDll = join(process.env.EDUWORK_INSTALLER_STAGING, '.nsis-directory-installer', 'window-frame.dll')
      assert.equal(signed[1], expectedDll)
      assert.ok(inst.includes('!define EDUWORK_WINDOW_FRAME_DLL "' + expectedDll + '"'))
      assert.ok(inst.includes('InitPluginsDir\\n  SetOutPath $PLUGINSDIR'))
      assert.doesNotMatch(inst.match(/Function \\.onInit[\\s\\S]*?^FunctionEnd/m)[0], /SetOutPath \\$INSTDIR/)
      assert.equal(readFileSync(expectedDll, 'utf8'), 'mock-frame-dll')
    })().catch(err => { console.error(err); process.exit(1) })
  `], {
    encoding: 'utf8',
    env: {
      ...process.env,
      ELECTRON_BUILDER_7ZIP_PATH: sevenZip,
      EDUWORK_ELECTRON_BUILDER_CLI: builderCli,
      EDUWORK_INSTALLER_STAGING: staging,
      EDUWORK_INSTALLER_UI_DIR: uiDir,
    },
  })
  assert.equal(result.status, 0, result.stderr || result.error?.message)
})

test('windows-stages.mjs passes the pinned upstream checkout to packWindowsInstaller', async () => {
  const source = await readFile(new URL('../lib/windows-stages.mjs', import.meta.url), 'utf8')
  assert.match(source, /const \{ packWindowsInstaller \} = await import\('\.\.\/pack-windows-installer\.mjs'\)\s+const packed = await packWindowsInstaller\(\{[\s\S]+upstream: workspace\.resolvePath\('upstream'\) \}\)/)
})

test('installer UI C++ patching replaces all brand strings, unchecks launch by default, and rejects anchor drift', () => {
  assert.equal(escapeCppWideLiteral('EduWork@ECNU'), 'EduWork@ECNU')
  assert.equal(escapeCppWideLiteral('A\\"B'), 'A\\\\\\"B')
  assert.throws(() => escapeCppWideLiteral('bad\nname'), /control characters/)
  assert.equal(safeAsciiFilenamePrefix('EduWork'), 'EduWork')
  assert.equal(safeAsciiFilenamePrefix('EduWork@ECNU'), 'EduWork-ECNU')
  assert.equal(safeAsciiFilenamePrefix('中文版'), 'EduWork')

  const extractReport = patchUpstreamCppSource('extract-report.h', '    std::wstring report = L"DeepSeek Harness installer: extraction failed\\r\\n";\n', { productName: 'EduWork@ECNU' })
  assert.ok(extractReport.includes('L"EduWork@ECNU installer: extraction failed\\r\\n"'))
  assert.doesNotMatch(extractReport, /DeepSeek Harness/)

  const banner = patchUpstreamCppSource('restart-banner.h', '    SetWindowTextW(title, L"DeepSeek Harness");\n', { productName: 'EduWork@ECNU' })
  assert.ok(banner.includes('SetWindowTextW(title, L"EduWork@ECNU");'))

  const status = patchUpstreamCppSource('restart-status.h', '    SetWindowTextW(window, L"DeepSeek Harness");\n', { productName: 'EduWork' })
  assert.ok(status.includes('SetWindowTextW(window, L"EduWork");'))

  const uninst = patchUpstreamCppSource('uninstall-report.h', '    std::wstring text = L"DeepSeek Harness uninstall report\\r\\n";\n        WCHAR filename[32768] = L"DeepSeek-Harness-uninstall-report.txt";\n', { productName: 'EduWork@ECNU' })
  assert.ok(uninst.includes('L"EduWork@ECNU uninstall report\\r\\n"'))
  assert.ok(uninst.includes('L"EduWork-ECNU-uninstall-report.txt"'))
  assert.doesNotMatch(uninst, /DeepSeek/)

  const frame = patchUpstreamCppSource('window-frame.cpp', '    SendMessageW(page->launch,BM_SETCHECK,BST_CHECKED,0);\n', { productName: 'EduWork' })
  assert.ok(frame.includes('SendMessageW(page->launch,BM_SETCHECK,BST_UNCHECKED,0);'))
  assert.throws(() => patchUpstreamCppSource('window-frame.cpp', 'missing anchor', { productName: 'EduWork' }), /anchor missing/)
  assert.throws(() => patchUpstreamCppSource('window-frame.cpp', '    SendMessageW(page->launch,BM_SETCHECK,BST_CHECKED,0);\n    SendMessageW(page->launch,BM_SETCHECK,BST_CHECKED,0);\n', { productName: 'EduWork' }), /matched multiple times/)
})

test('installer UI locale, pages, lifecycle, and PE verification enforce upstream reuse contracts', async () => {
  const sampleLocales = [
    {
      id: 'zh_CN', nsisLanguage: 'SIMPCHINESE',
      strings: {
        INSTALLER_LAUNCH_FAILED: '无法启动 DeepSeek Harness。',
        INSTALLER_RUNNING: 'DeepSeek Harness 正在运行。',
        INSTALLER_UNINSTALL_OWNER: '多个位置安装了 DeepSeek Harness',
        INSTALLER_PATH_INVALID: '请选择本地磁盘上的完整文件夹路径。',
        INSTALLER_PATH_OWNERSHIP: '请选择空文件夹，或 DeepSeek Harness 原来的安装目录。',
        INSTALLER_PATH_WRITABLE: '无法写入此位置。',
        INSTALLER_DISK_SPACE: '此磁盘的可用空间不足。',
      },
      uninstaller: { welcome: 'w', finished: 'f' },
    },
    {
      id: 'en_US', nsisLanguage: 'ENGLISH',
      strings: {
        INSTALLER_LAUNCH_FAILED: 'DeepSeek Harness could not be launched.',
        INSTALLER_RUNNING: 'DeepSeek Harness is running.',
        INSTALLER_UNINSTALL_OWNER: 'DeepSeek Harness is installed in multiple locations',
        INSTALLER_PATH_INVALID: 'Choose a full local folder path.',
        INSTALLER_PATH_OWNERSHIP: 'Choose an empty folder or the registered DeepSeek Harness installation folder.',
        INSTALLER_PATH_WRITABLE: 'This location is not writable.',
        INSTALLER_DISK_SPACE: 'There is not enough free disk space.',
      },
      uninstaller: { welcome: 'w', finished: 'f' },
    },
  ]
  const adapted = adaptInstallerLocales(sampleLocales, { productName: 'EduWork@ECNU', productVersion: '0.5.0-dev.20261223.1', distribution: 'eduwork-chatecnu' })
  assert.deepEqual(adapted.map(l => l.id), ['zh_CN', 'en_US'])
  for (const locale of adapted) {
    for (const text of Object.values(locale.strings)) {
      assert.doesNotMatch(text, /DeepSeek Harness/)
    }
    assert.ok(locale.strings.INSTALLER_RUNNING.includes('EduWork@ECNU'))
    assert.ok(locale.strings.INSTALLER_PATH_OWNERSHIP.includes('EduWork@ECNU'))
    assert.ok(locale.strings.INSTALLER_VERSION_LINE.includes('0.5.0-dev.20261223.1'))
    assert.ok(locale.strings.INSTALLER_CANCEL)
    assert.ok(locale.strings.INSTALLER_UPDATE_LAUNCH_FAILED.includes('EduWork@ECNU'))
    assert.ok(locale.strings.INSTALLER_INIT_VERIFY_FAILED)
    assert.ok(locale.strings.INSTALLER_RELOCATION_CONFLICT_RUNNING.includes('EduWork@ECNU'))
    assert.ok(locale.strings.INSTALLER_RELOCATION_OLD_FAILED.includes('EduWork@ECNU'))
    assert.ok(locale.strings.INSTALLER_RELOCATION_REG_FAILED.includes('EduWork@ECNU'))
    // Worst-case expanded NSIS MessageBox lengths (max 180 UTF-16 chars per path) must stay safely below NSIS_MAX_STRLEN (1024).
    const maxPath = 180
    assert.ok(locale.strings.INSTALLER_INIT_VERIFY_FAILED.length + 4 + maxPath < 1024)
    assert.ok(locale.strings.INSTALLER_RELOCATION_OLD_FAILED.length + 6 + maxPath * 2 + '\\EduWork-Electron.exe'.length < 1024)
    assert.ok(locale.strings.INSTALLER_RELOCATION_REG_FAILED.length + 4 + maxPath < 1024)
  }

  const fakePagesSource = [
    'Var InstallerButton',
    '    ${If} $InstallerDialog == error',
    '        Abort',
    '    ${EndIf}',
    '        MessageBox MB_OK|MB_ICONSTOP "$(INSTALLER_UI_ERROR)"',
    '    ${If} $InstallerDpi <= 96',
    '        ${NSD_SetStretchedImage} $4 "$PLUGINSDIR\\$5.bmp" $InstallerImage',
    '    ${Else}',
    '        ${NSD_SetStretchedImage} $4 "$PLUGINSDIR\\$5-2x.bmp" $InstallerImage',
    '    ${EndIf}',
    '    ${NSD_AddStyle} $InstallerStatus ${SS_CENTER}|${SS_CENTERIMAGE}',
    '    ${NSD_CreateButton} 0 0 0 0 "$(INSTALLER_INSTALL)"',
    '    Pop $InstallerButton',
    '    !insertmacro InstallerPlace $InstallerButton ${INSTALLER_BUTTON_X} ${INSTALLER_BUTTON_Y} ${INSTALLER_BUTTON_WIDTH} ${INSTALLER_BUTTON_HEIGHT}',
    '    SendMessage $InstallerButton ${WM_SETFONT} $InstallerFont 1',
    '    ${NSD_OnClick} $InstallerButton InstallerStart',
    '    ${NSD_OnNotify} $InstallerButton InstallerPaintButton',
    '        MessageBox MB_OK|MB_ICONEXCLAMATION "$InstallerError"',
    '            MessageBox MB_OK|MB_ICONEXCLAMATION "$(INSTALLER_LAUNCH_FAILED)"',
    '    ${NSD_GetText} $InstallerEdit $InstallerPath',
    '    Call InstallerValidatePath',
    '    ${NSD_SetText} $InstallerStatus "$InstallerError"',
    'Function InstallerBrowsePath',
    '    Pop $0',
    '    nsDialogs::SelectFolderDialog "$(INSTALLER_CHOOSE_PATH)" "$InstallerPath"',
    '    Pop $0',
    '    ${If} $0 != "error"',
    '        ${NSD_SetText} $InstallerEdit "$0"',
    '        Call InstallerValidateEditedPath',
    '    ${EndIf}',
    'FunctionEnd',
    '        ${If} $R0 == $InstallerMinimizeButton',
    '        ${OrIf} $R0 == $InstallerCloseButton',
    '    ${If} $R0 == $InstallerBrowse',
    '        System::Call \'gdiplus::GdipCreatePen1(i $InstallerBorder, i 0x40000000, i 2, *p .r2)\'',
    '        System::Call \'gdiplus::GdipDrawPath(p R5, p r2, p R6)\'',
    '        System::Call \'gdiplus::GdipDeletePen(p r2)\'',
    '    ${EndIf}',
  ].join('\n')
  assert.equal(safeInstallerFolderName('EduWork'), 'EduWork')
  assert.equal(safeInstallerFolderName('EduWork@ECNU'), 'EduWork@ECNU')
  assert.equal(safeInstallerFolderName('CON'), 'EduWork')
  const pages = adaptPagesNsh(fakePagesSource, { productName: 'EduWork@ECNU' })
  assert.match(pages, /\$\{If\} \$InstallerDialog == error\n\s+MessageBox MB_OK\|MB_ICONSTOP "\$\(INSTALLER_UI_ERROR\)" \/SD IDOK\n\s+SetErrorLevel 2\n\s+Quit/)
  assert.match(pages, /\$\(INSTALLER_VERSION_LINE\)/)
  assert.match(pages, /\$\(INSTALLER_CANCEL\)/)
  assert.match(pages, /\$\{NSD_AddStyle\} \$InstallerStatus \$\{SS_CENTER\}\|\$\{SS_NOPREFIX\}\|\$\{SS_EDITCONTROL\}/)
  assert.doesNotMatch(pages, /SS_CENTERIMAGE/)
  assert.match(pages, /Call InstallerValidatePath\n\s+\$\{If\} \$InstallerError == ""\n\s+Call EduWorkValidateTargetPath/)
  assert.match(pages, /Function InstallerBrowsePath[\s\S]+\$EduWorkInitialRegisteredDir[\s\S]+StrCpy \$0 "\$0EduWork@ECNU"[\s\S]+\$\{GetFileName\} \$0 \$1[\s\S]+\$\{If\} \$1 != "EduWork@ECNU"[\s\S]+StrCpy \$0 "\$0\\EduWork@ECNU"/)
  assert.throws(() => adaptPagesNsh('broken'), /anchor missing/)

  const fakeLifecycleSource = [
    'Function InstallerGuiInit',
    '    System::Call \'$PLUGINSDIR\\window-frame.dll::InstallerApplyFrame(p $HWNDPARENT) i.r0 ?c\'',
    '    ${If} $0 < 0',
    '        MessageBox MB_OK|MB_ICONSTOP "$(INSTALLER_UI_ERROR)"',
    '        SetErrorLevel 2',
    '        Quit',
    '    ${EndIf}',
    'FunctionEnd',
    '',
    'Function InstallerBeforeInstall',
    '    SetAutoClose true',
    '    Call InstallerPreflight',
    '    ${If} $InstallerError != ""',
    '        MessageBox MB_OK|MB_ICONEXCLAMATION "$InstallerError" /SD IDOK',
    '        SetErrorLevel 2',
    '        Quit',
    '    ${EndIf}',
    '    Call InstallerCheckAppRunning',
    'FunctionEnd',
    '',
    'Function InstallerProgressShow',
    '    Pop $InstallerProgressWindow',
    '    ${If} $InstallerProgressWindow == 0',
    '        MessageBox MB_OK|MB_ICONSTOP "$(INSTALLER_UI_ERROR)"',
    '        SetErrorLevel 2',
    '        Quit',
    '    ${EndIf}',
    'FunctionEnd',
    '',
    'Function InstallerProgressLeave',
    '    IfAbort failed',
    '    ${If} $InstallerPhase == "installing"',
    '        System::Call \'$PLUGINSDIR\\window-frame.dll::InstallerFinishProgress(p $InstallerProgressWindow, w "$(INSTALLER_FINISH)", w "$(INSTALLER_LAUNCH)") i.r0 ?c\'',
    '        ${If} $0 == 0',
    '            MessageBox MB_OK|MB_ICONSTOP "$(INSTALLER_UI_ERROR)"',
    '            SetErrorLevel 2',
    '            Quit',
    '        ${EndIf}',
    '        StrCpy $InstallerPhase "success"',
    '        Abort',
    '    ${EndIf}',
    '    System::Call \'$PLUGINSDIR\\window-frame.dll::InstallerTakeFinishChoice(p $InstallerProgressWindow) i.r0 ?c\'',
    '    ${If} $0 < 0',
    '        Abort',
    '    ${EndIf}',
    '    Call InstallerFinishLeave',
    '    Return',
    'failed:',
    '    ; NSIS owns installation failure and its exit code.',
    'FunctionEnd',
  ].join('\n')
  const lifecycle = adaptLifecycleNsh(fakeLifecycleSource)
  assert.equal([...lifecycle.matchAll(/MessageBox MB_OK\|MB_ICONSTOP "\$\(INSTALLER_UI_ERROR\)" \/SD IDOK/g)].length, 3)
  const beforeInstall = lifecycle.match(/Function InstallerBeforeInstall\n([\s\S]*?)\nFunctionEnd/)[1]
  assert.match(beforeInstall, /\$\{If\} \$\{Silent\}\n\s+\$\{OrIf\} \$\{isUpdated\}\n\s+StrCpy \$InstallerPath \$INSTDIR\n\s+\$\{EndIf\}/)
  const leave = lifecycle.match(/Function InstallerProgressLeave\n([\s\S]*?)\nFunctionEnd/)[1]
  assert.ok(leave.indexOf('IfAbort failed') < leave.indexOf('${If} ${isUpdated}'))
  assert.match(leave, /\$\{If\} \$\{isUpdated\}\n\s+\$\{If\} \$\{isForceRun\}[\s\S]+EDUWORK_APPROVED_MIGRATION_SHA256[\s\S]+\$\{If\} \$0 == 0[\s\S]+INSTALLER_UPDATE_LAUNCH_FAILED[\s\S]+Exec '"\$appExe" --updated'[\s\S]+\$\{If\} \$\{Errors\}[\s\S]+INSTALLER_UPDATE_LAUNCH_FAILED[\s\S]+\$\{EndIf\}\n\s+Return/)
  assert.match(leave, /InstallerFinishProgress[\s\S]+StrCpy \$InstallerPhase "success"\n\s+Abort[\s\S]+InstallerTakeFinishChoice[\s\S]+Call InstallerFinishLeave/)

  const makePe = (machine, characteristics) => {
    const buf = Buffer.alloc(0x80)
    buf.write('MZ', 0, 'ascii')
    buf.writeUInt32LE(0x40, 0x3c)
    buf.write('PE\0\0', 0x40, 'ascii')
    buf.writeUInt16LE(machine, 0x44)
    buf.writeUInt16LE(characteristics, 0x56)
    return buf
  }
  assert.doesNotThrow(() => verifyX86PeDll(makePe(0x014c, 0x2102)))
  assert.throws(() => verifyX86PeDll(makePe(0x8664, 0x2102)), /must target x86/)
  assert.throws(() => verifyX86PeDll(makePe(0x014c, 0x0102)), /must be a DLL/)

  const makePng = (w, h) => {
    const b = Buffer.alloc(24)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0)
    b.write('IHDR', 12, 'ascii')
    b.writeUInt32BE(w, 16)
    b.writeUInt32BE(h, 20)
    return b
  }
  assert.deepEqual(readPngDimensions(makePng(600, 196)), { width: 600, height: 196 })
  assert.throws(() => readPngDimensions(Buffer.from('not-a-png')), /valid PNG/)
})

test('prepareWindowsInstallerUi stages locked upstream files and renders 24-bit brand bitmaps for both public and school editions', { skip: process.platform !== 'win32' }, async t => {
  const upstreamCandidates = [
    fileURLToPath(new URL('../../../upstream/dsh', import.meta.url)),
    fileURLToPath(new URL('../../../../upstream/dsh', import.meta.url)),
  ]
  // CI already checked out the pinned source. Only local runs may omit it.
  const pinned = process.env.EDUWORK_TEST_UPSTREAM
  if (process.env.GITHUB_ACTIONS === 'true') assert.ok(pinned, 'Windows CI requires EDUWORK_TEST_UPSTREAM')
  const upstreamCandidate = pinned ?? upstreamCandidates.find(candidate =>
    spawnSync('git', ['-C', candidate, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8' }).status === 0)
  if (upstreamCandidate === undefined) {
    t.skip('Local upstream/dsh checkout is not present beside this worktree')
    return
  }
  const root = await mkdtemp(join(tmpdir(), 'eduwork-ui-prep-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const publicIcon = fileURLToPath(new URL('../../assets/eduwork/icon.ico', import.meta.url))
  const stubCompile = async ({ cppDir, uiDir, scriptPath }) => {
    const compiler = await readFile(scriptPath, 'utf8')
    assert.match(compiler, /vcvars32\.bat[\s\S]+cl \/nologo \/LD \/utf-8 [^\n]+\/WX [^\n]+\/link/)
    assert.doesNotMatch(compiler, /Add-Type -AssemblyName System\.Drawing/)
    const frame = await readFile(join(cppDir, 'window-frame.cpp'), 'utf8')
    const extractReport = await readFile(join(cppDir, 'extract-report.h'), 'utf8')
    const uninstallReport = await readFile(join(cppDir, 'uninstall-report.h'), 'utf8')
    assert.ok(frame.includes('BST_UNCHECKED'))
    assert.doesNotMatch(extractReport, /DeepSeek Harness/)
    assert.doesNotMatch(uninstallReport, /DeepSeek/)
    const dll = join(uiDir, 'window-frame.dll')
    await writeFile(dll, 'stub-x86-dll')
    return dll
  }

  // Public edition (uses sibling icon-512.png beside icon.ico)
  const pubUi = join(root, 'pub-ui')
  const { commit } = await prepareWindowsInstallerUi({
    upstream: upstreamCandidate,
    desktop,
    icon: publicIcon,
    uiDir: pubUi,
    stagingDir: join(root, 'pub-stage'),
    compileDll: stubCompile,
  })
  const pubStrings = await readFile(join(pubUi, 'strings.nsh'), 'utf8')
  const pubPath = await readFile(join(pubUi, 'path.nsh'), 'utf8')
  const pubPages = await readFile(join(pubUi, 'pages.nsh'), 'utf8')
  const pubLifecycle = await readFile(join(pubUi, 'lifecycle.nsh'), 'utf8')
  const pubDrawing = await readFile(join(pubUi, 'drawing.nsh'), 'utf8')
  const pubDirs = await readFile(join(pubUi, 'installer-directories.nsh'), 'utf8')
  verifyInstallerCallbacks(await readFile(join(pubUi, 'installer-macros.nsh'), 'utf8'))
  assert.equal([...pubLifecycle.matchAll(/MessageBox MB_OK\|MB_ICONSTOP "\$\(INSTALLER_UI_ERROR\)" \/SD IDOK/g)].length, 3)
  assert.match(pubPath, /Call EduWorkValidateTargetPath[\s\S]+StrLen \$2 \$0[\s\S]+\$\{While\} \$2 > 3[\s\S]+StrCpy \$0 \$0 -1[\s\S]+\$\{If\} \$0 != \$INSTDIR[\s\S]+\$\{If\} \$2 == \$INSTDIR[\s\S]+\$\{GetParent\} \$INSTDIR \$1[\s\S]+GetTempFileNameW\(w r1/)
  assert.match(pubPages, /InstallerEdit[\s\S]+InstallerBrowse[\s\S]+EduWorkValidateTargetPath[\s\S]+SelectFolderDialog/)
  assert.match(pubDrawing, /Function InstallerDrawEditFrame/)
  assert.match(pubDirs, /!macro dshStageApplication[\s\S]+Function dshPromoteDirectories/)
  const promote = pubDirs.match(/Function dshPromoteDirectories\n([\s\S]*?)\nFunctionEnd/)?.[1] ?? ''
  assert.match(promote, /\$\{If\} \$EduWorkInitialInstallMode == "registered"\n  \$\{AndIf\} \$EduWorkInitialRegisteredDir != ""\n  \$\{AndIf\} \$EduWorkInitialRegisteredDir == \$dshFinalDirectory\n  \$\{AndIf\} \$\{FileExists\} "\$dshFinalDirectory\\\*\.\*"[\s\S]+"backup"[\s\S]+StrCpy \$dshOldMoved "1"/)
  const promoteEmpty = promote.split('\n  ${Else}\n')[1] ?? ''
  assert.match(promoteEmpty, /"remove-empty"[\s\S]+Call dshRollbackDirectories[\s\S]+SetErrors\s+Return[\s\S]+"promote"[\s\S]+StrCpy \$dshNewMoved "1"/)
  assert.doesNotMatch(promoteEmpty, /\$dshOldDirectory|\$dshOldMoved|"backup"/)
  assert.match(pubDirs, /StrCpy \$dshFinalDirectory \$INSTDIR/)
  assert.match(pubDirs, /kernel32::RemoveDirectoryW[\s\S]+kernel32::MoveFileExW\(w "\$\{SOURCE\}", w "\$\{DESTINATION\}", i 0\)/)
  assert.throws(() => adaptPathNsh('Function InstallerPreflight\nFunctionEnd'), /path\.nsh product validation hook/)
  assert.match(pubStrings, /!ifdef LANG_SIMPCHINESE/)
  assert.match(pubStrings, /!ifdef LANG_ENGLISH/)
  assert.doesNotMatch(pubStrings, /DeepSeek Harness/)
  for (const spec of BRAND_SPECS) {
    const info = readBmpInfo(await readFile(join(pubUi, `${spec.name}.bmp`)))
    assert.deepEqual(info, { width: spec.width, height: spec.height, bitsPerPixel: 24 })
  }

  // Isolated school edition (.ico only with synthetic crimson PNG frame, proving zero fallback to public icon)
  const schoolIconDir = join(root, 'school-assets')
  await mkdir(schoolIconDir, { recursive: true })
  const schoolIcon = join(schoolIconDir, 'ecnu.ico')
  const { crc32, deflateSync } = await import('node:zlib')
  const pngChunk = (type, data) => {
    const typeBuf = Buffer.from(type, 'ascii')
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length, 0)
    const crcBuf = Buffer.alloc(4)
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
    return Buffer.concat([len, typeBuf, data, crcBuf])
  }
  const size = 64
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const raw = Buffer.alloc(size * (1 + size * 4))
  for (let y = 0; y < size; y += 1) {
    const row = y * (1 + size * 4)
    raw[row] = 0
    for (let x = 0; x < size; x += 1) {
      raw[row + 1 + x * 4] = 0xcc
      raw[row + 1 + x * 4 + 1] = 0x22
      raw[row + 1 + x * 4 + 2] = 0x33
      raw[row + 1 + x * 4 + 3] = 0xff
    }
  }
  const crimsonPng = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
  const icoHeader = Buffer.alloc(22)
  icoHeader.writeUInt16LE(0, 0)
  icoHeader.writeUInt16LE(1, 2)
  icoHeader.writeUInt16LE(1, 4)
  icoHeader[6] = size
  icoHeader[7] = size
  icoHeader.writeUInt16LE(1, 10)
  icoHeader.writeUInt16LE(32, 12)
  icoHeader.writeUInt32LE(crimsonPng.length, 14)
  icoHeader.writeUInt32LE(22, 18)
  await writeFile(schoolIcon, Buffer.concat([icoHeader, crimsonPng]))
  assert.ok(extractLargestIconPng(await readFile(schoolIcon)) !== null)
  const schoolDesktop = {
    ...desktop,
    distribution: 'eduwork-chatecnu',
    appId: 'org.eduwork.eduwork-chatecnu.electron',
    productName: 'EduWork@ECNU',
  }
  const schoolUi = join(root, 'school-ui')
  await prepareWindowsInstallerUi({
    upstream: upstreamCandidate,
    desktop: schoolDesktop,
    icon: schoolIcon,
    uiDir: schoolUi,
    stagingDir: join(root, 'school-stage'),
    compileDll: stubCompile,
  })
  const schoolStrings = await readFile(join(schoolUi, 'strings.nsh'), 'utf8')
  assert.ok(schoolStrings.includes('EduWork@ECNU'))
  assert.doesNotMatch(schoolStrings, /DeepSeek Harness/)
  for (const spec of BRAND_SPECS) {
    const bmpBytes = await readFile(join(schoolUi, `${spec.name}.bmp`))
    const info = readBmpInfo(bmpBytes)
    assert.deepEqual(info, { width: spec.width, height: spec.height, bitsPerPixel: 24 })
    if (spec.name === 'brand') {
      const pixelOffset = bmpBytes.readUInt32LE(10)
      const stride = Math.ceil((info.width * 3) / 4) * 4
      // Icon sits centered at x=256..344, y=20..108 (top-down); BMP rows are bottom-up.
      const bmpRow = info.height - 1 - 64
      const idx = pixelOffset + bmpRow * stride + 300 * 3
      const [b, g, r] = [bmpBytes[idx], bmpBytes[idx + 1], bmpBytes[idx + 2]]
      assert.ok(r > 180 && g < 60 && b < 70, `expected crimson school icon pixel at (300,64), got rgb(${r},${g},${b})`)
    }
  }

  // Exercise the upstream rasterizer with its four original PNGs, without the DSH sidebar.
  const brandDir = join(root, 'custom brand')
  const brandedUi = join(root, 'custom-ui')
  await mkdir(brandDir)
  for (const { name } of BRAND_SPECS) {
    const png = spawnSync('git', ['-C', upstreamCandidate, 'show', `${commit}:apps/desktop/installer/assets/${name}.png`])
    assert.equal(png.status, 0)
    await writeFile(join(brandDir, `${name}.png`), png.stdout)
  }
  await prepareWindowsInstallerUi({
    upstream: upstreamCandidate, desktop, icon: publicIcon, brandDir, uiDir: brandedUi,
    stagingDir: join(root, 'custom-stage'), compileDll: stubCompile,
  })
  for (const { name, width, height } of BRAND_SPECS) {
    const bmp = await readFile(join(brandedUi, `${name}.bmp`))
    assert.deepEqual(readBmpInfo(bmp), { width, height, bitsPerPixel: 24 })
  }
  assert.ok(!(await readdir(brandedUi)).includes('uninstaller-sidebar.bmp'))

  // Explicit --brand-dir missing file validation
  const badBrandDir = join(root, 'bad-brand')
  await mkdir(badBrandDir, { recursive: true })
  await assert.rejects(prepareWindowsInstallerUi({
    upstream: upstreamCandidate,
    desktop,
    icon: publicIcon,
    uiDir: join(root, 'bad-ui'),
    stagingDir: join(root, 'bad-stage'),
    brandDir: badBrandDir,
    compileDll: stubCompile,
  }), /Missing brand image/)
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
