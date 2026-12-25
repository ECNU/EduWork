/** Adapt the pinned NSIS template to stage and rename complete application directories. */
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { isFile } from './build-util.mjs'

export const directoryInstallerStagingName = '.nsis-directory-installer'
const patched = Symbol.for('eduwork/directory-installer')

function replaceOnce(source, before, after = before) {
  const text = `\n${source}\n`
  const anchor = `\n${before}\n`
  const start = text.indexOf(anchor)
  if (start < 0 || text.indexOf(anchor, start + anchor.length - 1) >= 0) {
    throw new Error(`Desktop NSIS template changed: ${before}`)
  }
  return (text.slice(0, start + 1) + after + text.slice(start + anchor.length - 1)).slice(1, -1)
}

/**
 * Keep .onInit from creating a caller-supplied /D= directory before welcome confirmation.
 * @param {string} source - Pinned electron-builder installer.nsi contents.
 * @returns {string} Installer script whose .onInit sets output to $PLUGINSDIR instead of $INSTDIR.
 */
export function directoryInstallerInit(source) {
  const normalized = source.replaceAll('\r\n', '\n')
  return replaceOnce(
    normalized,
    'Function .onInit\n  Call setInstallSectionSpaceRequired\n\n  SetOutPath $INSTDIR\n  ${LogSet} on',
    'Function .onInit\n  Call setInstallSectionSpaceRequired\n\n  InitPluginsDir\n  SetOutPath $PLUGINSDIR\n  ${LogSet} on',
  )
}

/**
 * Preserve upstream registration and uninstall UI while replacing payload installation.
 * @param {string} source - Pinned electron-builder installSection.nsh contents.
 * @returns {string} Section with staging before shutdown and directory promotion before registration.
 */
export function directoryInstallSection(source) {
  let result = source.replaceAll('\r\n', '\n')
  result = replaceOnce(result, '!include installer.nsh', `!include installer.nsh
!macroundef extractUsing7za
!macro extractUsing7za FILE
  !insertmacro dshExtractPayload "\${FILE}"
!macroend
!ifmacrodef uninstallOldVersion
  !macroundef uninstallOldVersion
!endif
!macro uninstallOldVersion ROOT_KEY
  StrCpy $EduWorkRelocatedPromoted "0"
  StrCpy $EduWorkOldUninstallCommitted "0"
  !insertmacro readReg $R4 "\${ROOT_KEY}" "\${INSTALL_REGISTRY_KEY}" InstallLocation
  StrLen $R5 $R4
  \${While} $R5 > 3
    StrCpy $R6 $R4 1 -1
    \${If} $R6 != "\\"
      \${ExitWhile}
    \${EndIf}
    StrCpy $R4 $R4 -1
    StrLen $R5 $R4
  \${EndWhile}
  \${If} $R4 == $INSTDIR
  \${OrIf} $R4 == ""
    !ifmacrodef EduWorkVerifyBeforeSideEffects
      !insertmacro EduWorkVerifyBeforeSideEffects
    !endif
    StrCpy $R0 0
    ClearErrors
  \${Else}
    !ifmacrodef EduWorkPrepareRelocation
      !insertmacro EduWorkPrepareRelocation
    !else
      DetailPrint "Aborting installation: registered InstallLocation ($R4) differs from target ($INSTDIR)."
      Call dshCleanupDirectories
      SetErrorLevel 2
      Quit
    !endif
    Push "\${ROOT_KEY}"
    Call uninstallOldVersion
  \${EndIf}
!macroend`)
  result = replaceOnce(result, '!insertmacro setLinkVars', `!insertmacro setLinkVars
!insertmacro dshStageApplication`)
  result = replaceOnce(result, '!insertmacro installApplicationFiles', [
    '${If} $EduWorkRelocatedPromoted == "1"',
    '  SetOutPath $INSTDIR',
    '  !ifmacrodef InstallerPublishStage',
    '    !insertmacro InstallerPublishStage 3',
    '  !endif',
    '  ClearErrors',
    '${Else}',
    '  !ifmacrodef EduWorkSnapshotRegistration',
    '    !insertmacro EduWorkSnapshotRegistration',
    '  !endif',
    '  !ifmacrodef EduWorkVerifyBeforePromote',
    '    !insertmacro EduWorkVerifyBeforePromote',
    '  !endif',
    '  Call dshPromoteDirectories',
    '  ${If} ${Errors}',
    '    SetErrorLevel 2',
    '    Quit',
    '  ${EndIf}',
    '${EndIf}',
  ].join('\n'))
  result = replaceOnce(result, '!ifdef UNINSTALLER_ICON\n  File /oname=uninstallerIcon.ico "${UNINSTALLER_ICON}"\n!endif', '')
  // The staging macro uses the upstream installer macro, including its signed uninstaller.
  return result
}

/**
 * Preserve data but clean old registrations when replacing another installation directory,
 * and never keep old shortcuts when relocating (even when the new target is promoted first).
 * @param {string} source - Pinned NSIS installUtil.nsh contents.
 * @returns {string} Helper reserving --updated and --keep-shortcuts for same-path replacement.
 */
export function directoryInstallUtil(source) {
  let result = source.replaceAll('\r\n', '\n')
  result = replaceOnce(
    result,
    [
      '  ${if} $installationDir == ""',
      '  ${andIf} $uninstallerFileName == ""',
      '    ClearErrors',
      '    Return',
      '  ${endif}',
    ].join('\n'),
    [
      '  ${if} $installationDir == ""',
      '  ${andIf} $uninstallerFileName == ""',
      '    ClearErrors',
      '    Return',
      '  ${endif}',
      '  StrLen $R5 $installationDir',
      '  ${While} $R5 > 3',
      '    StrCpy $0 $installationDir 1 -1',
      '    ${If} $0 != "\\"',
      '      ${ExitWhile}',
      '    ${EndIf}',
      '    StrCpy $installationDir $installationDir -1',
      '    StrLen $R5 $installationDir',
      '  ${EndWhile}',
    ].join('\n'),
  )
  result = replaceOnce(
    result,
    [
      '    ${if} $R5 == "true"',
      '    ${andIf} ${FileExists} "$appExe"',
      '      StrCpy $0 "$0 --keep-shortcuts"',
      '    ${endIf}',
    ].join('\n'),
    [
      '    ${if} $R5 == "true"',
      '    ${andIf} $installationDir == $INSTDIR',
      '    ${andIf} ${FileExists} "$appExe"',
      '      StrCpy $0 "$0 --keep-shortcuts"',
      '    ${endIf}',
    ].join('\n'),
  )
  return replaceOnce(
    result,
    '    # always pass --updated flag - to ensure that if DELETE_APP_DATA_ON_UNINSTALL is defined, user data will be not removed\n    StrCpy $0 "$0 --updated"',
    '    # /KEEP_APP_DATA retains data during relocation; old path registrations must be removed.\n    ${if} $installationDir == $INSTDIR\n      StrCpy $0 "$0 --updated"\n    ${endif}',
  )
}

/**
 * Clean staged directories on upstream Quit paths, including silent installers.
 * @param {string} source - Pinned NSIS helper source.
 * @returns {string} Helper with cleanup before installer exits.
 */
export function directoryInstallerExits(source) {
  let result = source.replaceAll('\r\n', '\n')
  const exits = result.match(/^[ \t]*Quit[ \t]*$/gm) ?? []
  if (result.startsWith('!macro moveFile FROM TO\n')) {
    if (exits.length !== 1) {
      throw new Error('Desktop NSIS template changed: unexpected number of Quit instructions')
    }
    result = directoryInstallUtil(result)
    result = replaceOnce(
      result,
      [
        '  IfErrors 0 +3',
        '  DetailPrint `Uninstall was not successful. Not able to launch uninstaller!`',
        '  Return',
      ].join('\n'),
      [
        '  ${if} ${Errors}',
        '    DetailPrint `Uninstall was not successful. Not able to launch uninstaller!`',
        '    MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed)" /SD IDOK',
        '    SetErrorLevel 2',
        '    !ifndef BUILD_UNINSTALLER',
        '    Call dshCleanupDirectories',
        '    !endif',
        '    Quit',
        '  ${endif}',
      ].join('\n'),
    )
    return replaceOnce(
      result,
      [
        '    MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0"',
        '    DetailPrint `Uninstall was not successful. Uninstaller error code: $R0.`',
        '    SetErrorLevel 2',
        '    Quit',
      ].join('\n'),
      [
        '    MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0" /SD IDOK',
        '    DetailPrint `Uninstall was not successful. Uninstaller error code: $R0.`',
        '    SetErrorLevel 2',
        '    !ifndef BUILD_UNINSTALLER',
        '    Call dshCleanupDirectories',
        '    !endif',
        '    Quit',
      ].join('\n'),
    )
  }
  const anchors = [
    '      MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDOK doStopProcess\n      Quit',
    '          MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY loop\n          Quit',
  ]
  if (exits.length === 0 || exits.length !== anchors.length) {
    throw new Error('Desktop NSIS template changed: unexpected number of Quit instructions')
  }
  for (const anchor of anchors) {
    const indent = /\n( +)Quit$/.exec(anchor)[1]
    result = replaceOnce(result, anchor, anchor.replace(/ +Quit$/, [
      '!ifndef BUILD_UNINSTALLER', 'Call dshCleanupDirectories', '!endif', 'Quit',
    ].map(line => indent + line).join('\n')))
  }
  return result
}

/** Install the build-only NSIS adapter without replacing electron-builder's signed bootstrap path. */
export function installWindowsDirectoryInstaller({ builderCli, staging, uiDir = '' }) {
  const require = createRequire(builderCli)
  const builderManifest = require.resolve('app-builder-lib/package.json')
  if (require(builderManifest).version !== '26.17.0') throw new Error('Directory installer requires app-builder-lib@26.17.0')
  const templates = join(dirname(builderManifest), 'templates/nsis')
  // The package entry initializes the platform classes before their mutually dependent leaves.
  require('app-builder-lib')
  const { NsisTarget } = require('app-builder-lib/out/targets/nsis/NsisTarget.js')
  const { getPath7za } = require('app-builder-lib/out/toolsets/7zip.js')
  const prototype = NsisTarget.prototype
  if (prototype[patched]) return
  prototype[patched] = true
  const compute = prototype.computeFinalScript
  prototype.computeFinalScript = async function (source, isInstaller, ...args) {
    const directory = join(staging, directoryInstallerStagingName)
    await mkdir(directory, { recursive: true })
    const section = join(directory, 'installSection.nsh')
    await writeFile(section, directoryInstallSection(await readFile(join(templates, 'installSection.nsh'), 'utf8')))
    let adapted = replaceOnce(source.replaceAll('\r\n', '\n'), '    !include "installSection.nsh"', `    !include "${section}"`)
    for (const helper of ['allowOnlyOneInstallerInstance.nsh', 'installUtil.nsh']) {
      const path = join(directory, helper)
      await writeFile(path, directoryInstallerExits(await readFile(join(templates, 'include', helper), 'utf8')))
      const indent = helper === 'installUtil.nsh' ? '  ' : ''
      adapted = replaceOnce(adapted, `${indent}!include "${helper}"`, `${indent}!include "${path}"`)
    }
    const uninstaller = join(directory, 'uninstaller.nsh')
    await writeFile(uninstaller, directoryUninstaller(await readFile(join(templates, 'uninstaller.nsh'), 'utf8')))
    adapted = replaceOnce(adapted, '  !include "uninstaller.nsh"', `  !include "${uninstaller}"`)
    if (!isInstaller) return compute.call(this, adapted, isInstaller, ...args)
    adapted = directoryInstallerInit(adapted)

    const sourceTool = await getPath7za()
    if (basename(sourceTool).toLowerCase() !== '7za.exe' || !await isFile(sourceTool)) {
      throw new Error(`Installer 7za.exe is missing: ${sourceTool}`)
    }
    const licenseDir = dirname(dirname(sourceTool))
    for (const name of ['LICENSE.txt', 'COPYING']) {
      if (!await isFile(join(licenseDir, name))) throw new Error(`Installer 7-Zip license is missing: ${join(licenseDir, name)}`)
    }
    const tool = join(directory, '7za.exe')
    await copyFile(sourceTool, tool)
    await this.packager.signIf(tool)
    const defines = [
      `!define DSH_SEVENZIP_PATH "${tool}"`,
      `!define DSH_SEVENZIP_LICENSE_DIR "${licenseDir}"`,
    ]
    if (uiDir) {
      const sourceFrameDll = join(uiDir, 'window-frame.dll')
      if (!await isFile(sourceFrameDll)) {
        throw new Error(`Installer UI helper window-frame.dll is missing: ${sourceFrameDll}`)
      }
      const frameDll = join(directory, 'window-frame.dll')
      await copyFile(sourceFrameDll, frameDll)
      await this.packager.signIf(frameDll)
      defines.push(`!define EDUWORK_WINDOW_FRAME_DLL "${frameDll}"`)
    }
    return `${defines.join('\n')}\n${await compute.call(this, adapted, isInstaller, ...args)}`
  }
}

/**
 * Keep user-data removal in the native helper, which refuses unsafe roots and never follows links.
 * @param {string} source - Pinned upstream uninstaller source.
 * @returns {string} Uninstaller with long-path application removal and EduWork's data cleanup.
 */
export function directoryUninstaller(source) {
  let result = source.replaceAll('\r\n', '\n')
  result = replaceOnce(
    result,
    'Function un.onInit\n  SetOutPath $INSTDIR',
    'Var dshUninstallDirectory\nFunction un.onInit\n  StrCpy $dshUninstallDirectory $INSTDIR\n  InitPluginsDir\n  SetOutPath $PLUGINSDIR',
  )
  result = replaceOnce(
    result,
    [
      '  ${IfNot} ${Errors}',
      '    SetSilent silent',
      '  ${EndIf}',
    ].join('\n'),
    [
      '  ${IfNot} ${Errors}',
      '    SetSilent silent',
      '  ${EndIf}',
      '  ClearErrors',
      '  ${GetOptions} $R0 "/allusers" $R1',
      '  ${IfNot} ${Errors}',
      '    SetErrorLevel 2',
      '    Quit',
      '  ${EndIf}',
      '  ClearErrors',
      '  !ifmacrodef EduWorkVerifyUninstallOwner',
      '    !insertmacro EduWorkVerifyUninstallOwner',
      '  !endif',
    ].join('\n'),
  )
  result = replaceOnce(
    result,
    '  !insertmacro initMultiUser',
    '  !insertmacro initMultiUser\n  StrCpy $installMode CurrentUser\n  SetShellVarContext current\n  StrCpy $INSTDIR $dshUninstallDirectory',
  )
  result = replaceOnce(
    result,
    '  SectionIn RO',
    '  SectionIn RO\n  !ifmacrodef EduWorkVerifyUninstallOwner\n    !insertmacro EduWorkVerifyUninstallOwner\n  !endif',
  )
  result = replaceOnce(result, stockProgramRemoval, directoryProgramRemoval)
  result = replaceOnce(result, stockDataRemoval, '')
  for (const anchor of [
    '  !ifmacrodef customUnInstall\n    !insertmacro customUnInstall\n  !endif',
    '  !ifmacrodef unregisterFileAssociations\n    !insertmacro unregisterFileAssociations\n  !endif',
    '  DeleteRegKey SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}"\n  !ifdef UNINSTALL_REGISTRY_KEY_2\n    DeleteRegKey SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY_2}"\n  !endif\n  DeleteRegKey SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}"',
  ]) {
    result = replaceOnce(result, anchor)
  }
  return result
}

const stockProgramRemoval = [
  '  !ifmacrodef customRemoveFiles',
  '    !insertmacro customRemoveFiles',
  '  !else',
  '    ${if} ${isUpdated}',
  '      CreateDirectory "$PLUGINSDIR\\old-install"',
  '',
  '      Push ""',
  '      Call un.atomicRMDir',
  '      Pop $R0',
  '',
  '      ${if} $R0 != 0',
  '        DetailPrint "File is busy, aborting: $R0"',
  '',
  '        # Attempt to restore previous directory',
  '        Push ""',
  '        Call un.restoreFiles',
  '        Pop $R0',
  '',
  '        Abort `Can\'t rename "$INSTDIR" to "$PLUGINSDIR\\old-install".`',
  '      ${endif}',
  '',
  '    ${endif}',
  '',
  '    # Move out of $INSTDIR so it can be removed',
  '    SetOutPath $TEMP',
  '    # Remove all files (or remaining shallow directories from the block above)',
  '    RMDir /r $INSTDIR',
  '  !endif',
].join('\n')

const directoryProgramRemoval = [
  '  !ifmacrodef customRemoveFiles',
  '    !insertmacro customRemoveFiles',
  '  !else',
  '    Push $R0',
  '    Push $R1',
  '    Push $R2',
  '    Push $R3',
  '    Push $R4',
  '    Push $R5',
  '    SetOutPath $TEMP',
  '    StrLen $R3 $INSTDIR',
  '    StrCpy $R0 $INSTDIR 2',
  '    ${if} $R0 == "\\\\"',
  '      IntOp $R3 $R3 + 6',
  '    ${else}',
  '      StrCpy $R1 $INSTDIR 2 1',
  '      ${if} $R1 != ":\\"',
  '        SetErrorLevel 2',
  '        Abort "The installation path is not a valid Windows path."',
  '      ${endif}',
  '      IntOp $R3 $R3 + 4',
  '    ${endif}',
  '    # NSIS truncates strings during expansion, so check before adding the prefix.',
  '    ${if} $R3 >= ${NSIS_MAX_STRLEN}',
  '      SetErrorLevel 2',
  '      Abort "The extended installation path is too long to uninstall."',
  '    ${endif}',
  '    ${if} $R0 == "\\\\"',
  '      StrCpy $R1 $INSTDIR "" 2',
  '      StrCpy $R1 "\\\\?\\UNC\\$R1"',
  '    ${else}',
  '      StrCpy $R1 "\\\\?\\$INSTDIR"',
  '    ${endif}',
  '    ClearErrors',
  '    System::Call \'kernel32::GetFileAttributesW(w "$R1")i.R0 ?e\'',
  '    Pop $R3',
  '    ${if} $R0 == -1',
  '      ${if} $R3 == 2',
  '      ${orIf} $R3 == 3',
  '        Goto eduworkDirectoryUninstallDone',
  '      ${else}',
  '        DetailPrint "Could not inspect the installation directory ($R3): $R1"',
  '        SetErrorLevel 2',
  '        Abort "Could not inspect the installation directory."',
  '      ${endif}',
  '    ${endif}',
  '    IntOp $R3 $R0 & 0x410',
  '    ${if} $R3 != 16',
  '      DetailPrint "Installation path is not a regular directory ($R0): $R1"',
  '      SetErrorLevel 2',
  '      Abort "The installation path is not a regular directory."',
  '    ${endif}',
  '    System::Call \'ole32::CoCreateGuid(g .R0) i.R3\'',
  '    ${if} $R3 != 0',
  '      DetailPrint "Could not create an uninstall backup name ($R3): $R1"',
  '      SetErrorLevel 2',
  '      Abort "Could not prepare the installation directory for removal."',
  '    ${endif}',
  '    StrLen $R3 $R1',
  '    StrLen $R2 $R0',
  '    IntOp $R3 $R3 + $R2',
  '    IntOp $R3 $R3 + 5',
  '    ${if} $R3 >= ${NSIS_MAX_STRLEN}',
  '      SetErrorLevel 2',
  '      Abort "The uninstall backup path is too long."',
  '    ${endif}',
  '    StrCpy $R2 "$R1.old-$R0"',
  '    StrCpy $R4 0',
  'eduworkDirectoryUninstallMove:',
  '    ClearErrors',
  '    System::Call \'kernel32::MoveFileExW(w "$R1", w "$R2", i 0) i.R0 ?e\'',
  '    Pop $R5',
  '    ${if} $R0 != 0',
  '      Goto eduworkDirectoryUninstallMoved',
  '    ${endif}',
  '    ${if} $R5 == 2',
  '    ${orIf} $R5 == 3',
  '      Goto eduworkDirectoryUninstallDone',
  '    ${endif}',
  '    ${if} $R5 == 5',
  '    ${orIf} $R5 == 32',
  '    ${orIf} $R5 == 33',
  '      ${if} $R4 < 5',
  '        IntOp $R4 $R4 + 1',
  '        IntOp $R3 $R4 * 250',
  '        Sleep $R3',
  '        Goto eduworkDirectoryUninstallMove',
  '      ${endif}',
  '    ${endif}',
  '    DetailPrint "Could not remove the installation directory atomically (Windows error $R5): $R1"',
  '    SetErrorLevel 2',
  '    Abort "Could not remove the installation directory."',
  'eduworkDirectoryUninstallMoved:',
  '    RMDir /r "$R2"',
  '    ClearErrors',
  '    System::Call \'kernel32::GetFileAttributesW(w "$R2")i.R0 ?e\'',
  '    Pop $R3',
  '    ${if} $R0 != -1',
  '      DetailPrint "Uninstall backup directory remains: $R2"',
  '    ${elseif} $R3 != 2',
  '    ${andIf} $R3 != 3',
  '      DetailPrint "Could not verify removal of uninstall backup directory (Windows error $R3): $R2"',
  '    ${endif}',
  'eduworkDirectoryUninstallDone:',
  '    Pop $R5',
  '    Pop $R4',
  '    Pop $R3',
  '    Pop $R2',
  '    Pop $R1',
  '    Pop $R0',
  '  !endif',
].join('\n')

const stockDataRemoval = [
  '  Var /GLOBAL isDeleteAppData',
  '  StrCpy $isDeleteAppData "0"',
  '',
  '  ClearErrors',
  '  ${GetParameters} $R0',
  '  ${GetOptions} $R0 "--delete-app-data" $R1',
  '  ${if} ${Errors}',
  '    !ifdef DELETE_APP_DATA_ON_UNINSTALL',
  '      ${ifNot} ${isUpdated}',
  '        StrCpy $isDeleteAppData "1"',
  '      ${endif}',
  '    !endif',
  '  ${else}',
  '    StrCpy $isDeleteAppData "1"',
  '  ${endIf}',
  '',
  '  ${if} $isDeleteAppData == "1"',
  '    # electron always uses per user app data',
  '    ${if} $installMode == "all"',
  '      SetShellVarContext current',
  '    ${endif}',
  '    RMDir /r "$APPDATA\\${APP_FILENAME}"',
  '    !ifdef APP_PRODUCT_FILENAME',
  '      RMDir /r "$APPDATA\\${APP_PRODUCT_FILENAME}"',
  '    !endif',
  '    # electron use package.json name for cache,indexdb etc.',
  '    !ifdef APP_PACKAGE_NAME',
  '      RMDir /r "$APPDATA\\${APP_PACKAGE_NAME}"',
  '    !endif',
  '    ${if} $installMode == "all"',
  '      SetShellVarContext all',
  '    ${endif}',
  '  ${endif}',
].join('\n')
