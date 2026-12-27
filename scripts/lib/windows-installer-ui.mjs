// Prepare the locked upstream DSH frameless Windows installer UI resources
// (adapted NSIS scripts, localized strings, brand bitmaps, and x86 window-frame.dll)
// for EduWork's per-user installer with controlled custom directory selection.
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { capture, ensureDir, fullPath, isFile, isWindows, readJSON, run } from './build-util.mjs'

const CORE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..')

const UPSTREAM_CPP_FILES = [
  'window-frame.cpp',
  'directory-report.h',
  'extract-progress.h',
  'extract-report.h',
  'extract.h',
  'progress.h',
  'restart-banner.h',
  'restart-status.h',
  'restart-text.h',
  'uninstall-data.h',
  'uninstall-report.h',
]

const UPSTREAM_NSIS_FILES = [
  'theme.nsh',
  'drawing.nsh',
  'path.nsh',
  'pages.nsh',
  'lifecycle.nsh',
]

const UPSTREAM_LOCALE_IDS = ['en_US', 'zh_CN', 'ja_JP', 'es_ES', 'fr_FR', 'de_DE', 'ru_RU', 'pt_BR']

export const BRAND_SPECS = [
  { name: 'brand', width: 600, height: 196, dark: false },
  { name: 'brand-2x', width: 1200, height: 392, dark: false },
  { name: 'brand-dark', width: 600, height: 196, dark: true },
  { name: 'brand-dark-2x', width: 1200, height: 392, dark: true },
]

function requireMatch(condition, message) {
  if (!condition) throw new Error(message)
}

export function replaceOnce(source, target, replacement, label = target) {
  const first = source.indexOf(target)
  requireMatch(first >= 0, `Upstream installer anchor missing: ${label}`)
  requireMatch(source.indexOf(target, first + target.length) < 0, `Upstream installer anchor matched multiple times: ${label}`)
  return source.slice(0, first) + replacement + source.slice(first + target.length)
}

export function escapeCppWideLiteral(text) {
  requireMatch(typeof text === 'string' && text.trim().length > 0, 'Product name must be nonempty text')
  requireMatch(!/[\u0000-\u001f]/.test(text), 'Product name must not contain control characters')
  return text.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
}

export function safeAsciiFilenamePrefix(productName) {
  const sanitized = String(productName ?? '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
  return sanitized || 'EduWork'
}

export async function resolveLockedUpstreamCommit(coreRoot = CORE_ROOT) {
  const { sourceLock } = await readJSON(join(coreRoot, 'config/desktop-build.json'))
  requireMatch(typeof sourceLock === 'string' && sourceLock.length > 0, 'Desktop build config is missing sourceLock')
  const { commit } = await readJSON(join(coreRoot, sourceLock))
  requireMatch(/^[a-f0-9]{40}$/.test(commit ?? ''), 'Locked upstream commit is invalid')
  return commit
}

export function patchUpstreamCppSource(filename, source, { productName }) {
  const normalized = source.replaceAll('\r\n', '\n')
  const escaped = escapeCppWideLiteral(productName)
  const filePrefix = safeAsciiFilenamePrefix(productName)
  if (filename === 'extract-report.h') {
    return replaceOnce(
      normalized,
      '    std::wstring report = L"DeepSeek Harness installer: extraction failed\\r\\n";',
      `    std::wstring report = L"${escaped} installer: extraction failed\\r\\n";`,
      'extract-report.h header',
    )
  }
  if (filename === 'restart-banner.h') {
    return replaceOnce(
      normalized,
      '    SetWindowTextW(title, L"DeepSeek Harness");',
      `    SetWindowTextW(title, L"${escaped}");`,
      'restart-banner.h title',
    )
  }
  if (filename === 'restart-status.h') {
    return replaceOnce(
      normalized,
      '    SetWindowTextW(window, L"DeepSeek Harness");',
      `    SetWindowTextW(window, L"${escaped}");`,
      'restart-status.h window title',
    )
  }
  if (filename === 'uninstall-report.h') {
    let patched = replaceOnce(
      normalized,
      '    std::wstring text = L"DeepSeek Harness uninstall report\\r\\n";',
      `    std::wstring text = L"${escaped} uninstall report\\r\\n";`,
      'uninstall-report.h header',
    )
    patched = replaceOnce(
      patched,
      '        WCHAR filename[32768] = L"DeepSeek-Harness-uninstall-report.txt";',
      `        WCHAR filename[32768] = L"${filePrefix}-uninstall-report.txt";`,
      'uninstall-report.h filename',
    )
    return patched
  }
  if (filename === 'window-frame.cpp') {
    return replaceOnce(
      normalized,
      '    SendMessageW(page->launch,BM_SETCHECK,BST_CHECKED,0);',
      '    SendMessageW(page->launch,BM_SETCHECK,BST_UNCHECKED,0);',
      'window-frame.cpp launch checkbox default',
    )
  }
  return normalized
}

export function adaptInstallerLocales(locales, { productName, productVersion, distribution }) {
  requireMatch(typeof productName === 'string' && productName.trim().length > 0, 'Product name is required')
  requireMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(productVersion ?? ''), 'Product version is invalid')
  requireMatch(/^[a-z0-9][a-z0-9-]*$/.test(distribution ?? ''), 'Distribution identifier is invalid')
  const selected = ['zh_CN', 'en_US'].map(id => {
    const locale = locales.find(entry => entry.id === id)
    requireMatch(locale, `Locked upstream installer locales are missing ${id}`)
    const strings = { ...locale.strings }
    for (const key of ['INSTALLER_LAUNCH_FAILED', 'INSTALLER_RUNNING', 'INSTALLER_UNINSTALL_OWNER', 'INSTALLER_PATH_OWNERSHIP']) {
      strings[key] = replaceOnce(strings[key], 'DeepSeek Harness', productName, `${id}.${key}`)
    }
    if (id === 'zh_CN') {
      strings.INSTALLER_CANCEL = '取消'
      strings.INSTALLER_VERSION_LINE = `版本 ${productVersion}`
      strings.INSTALLER_UPDATE_LAUNCH_FAILED = `${productName} 更新已完成，但无法自动重新启动应用。请关闭此窗口后从开始菜单手动打开 ${productName}。`
      strings.INSTALLER_INIT_VERIFY_FAILED = '无法核实当前的安装位置或系统登记状态，安装已停止且尚未替换现有程序。请保留现有目录和备份文件，记录下方路径并联系支持协助排查。'
      strings.INSTALLER_RELOCATION_CONFLICT_RUNNING = `检测到其他 ${productName} 或同系列应用正在运行。移动安装位置前请先全部退出，然后重试。`
      strings.INSTALLER_RELOCATION_OLD_FAILED = `更换安装位置未完成，未完成新版登记，个人数据已保留。请保留新旧目录及备份中的文件。退出所有 ${productName} 后，可尝试运行下方新版程序，修复前请勿发起自动更新。若安装页仍显示原位置，请在原位置覆盖重装；若无法进入安装页，请记录下方两处路径并联系支持。`
      strings.INSTALLER_RELOCATION_REG_FAILED = `旧版本已移除，但新版未能完成系统登记，个人数据已保留。退出所有 ${productName} 后，可尝试运行下方目录中的程序，修复前请勿发起自动更新。若重跑安装器可进入选目录页，请选择另一个空文件夹重新安装；若无法进入安装页，请保留该目录、记录路径并联系支持。`
    } else {
      strings.INSTALLER_CANCEL = 'Cancel'
      strings.INSTALLER_VERSION_LINE = `Version ${productVersion}`
      strings.INSTALLER_UPDATE_LAUNCH_FAILED = `${productName} finished updating, but could not restart automatically. Close this window and open ${productName} from the Start menu.`
      strings.INSTALLER_INIT_VERIFY_FAILED = 'Could not verify the current installation location or Windows registration. Setup stopped before replacing the installed app. Keep existing folders and backups, note the path below, and contact support.'
      strings.INSTALLER_RELOCATION_CONFLICT_RUNNING = `Another ${productName} or sibling app instance is running. Quit all running instances before moving the installation folder, then try again.`
      strings.INSTALLER_RELOCATION_OLD_FAILED = `Moving the install folder did not finish; Setup did not finish registering the new version and personal data is safe. Keep both folders and any backups. Quit all ${productName} instances to run the new app below (do not auto-update before repair). If Setup opens at the old folder, reinstall in place; otherwise record both paths and contact support.`
      strings.INSTALLER_RELOCATION_REG_FAILED = `The previous version was removed, but Windows registration failed. Your personal data is safe. Quit all ${productName} instances to run the app below (do not auto-update before repair). If Setup can open the folder step, reinstall into another empty folder; otherwise keep this folder, record its path, and contact support.`
    }
    return { ...locale, strings }
  })
  return selected
}

export function safeInstallerFolderName(productName) {
  const isReserved = name => /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)
  const trimmed = String(productName ?? '').trim()
  if (
    trimmed.length > 0
    && !/[<>:"/\\|?*\u0000-\u001f]/.test(trimmed)
    && !/[. ]$/.test(trimmed)
    && !isReserved(trimmed)
  ) {
    return trimmed
  }
  const fallback = safeAsciiFilenamePrefix(productName)
  return isReserved(fallback) ? 'EduWork' : fallback
}

export function adaptPagesNsh(source, { productName = 'EduWork' } = {}) {
  const folderName = safeInstallerFolderName(productName).replaceAll('$', '$$$$')
  let result = source.replaceAll('\r\n', '\n')
  result = replaceOnce(
    result,
    'Var InstallerButton\n',
    'Var InstallerButton\nVar InstallerCancelButton\nVar InstallerVersionLabel\n',
    'pages.nsh InstallerButton var',
  )
  result = replaceOnce(
    result,
    [
      '    ${If} $InstallerDialog == error',
      '        Abort',
      '    ${EndIf}',
    ].join('\n'),
    [
      '    ${If} $InstallerDialog == error',
      '        MessageBox MB_OK|MB_ICONSTOP "$(INSTALLER_UI_ERROR)" /SD IDOK',
      '        SetErrorLevel 2',
      '        Quit',
      '    ${EndIf}',
    ].join('\n'),
    'pages.nsh dialog creation error',
  )
  result = replaceOnce(
    result,
    '        MessageBox MB_OK|MB_ICONSTOP "$(INSTALLER_UI_ERROR)"\n',
    '        MessageBox MB_OK|MB_ICONSTOP "$(INSTALLER_UI_ERROR)" /SD IDOK\n',
    'pages.nsh GDI+ startup error',
  )
  result = replaceOnce(
    result,
    [
      '    ${If} $InstallerDpi <= 96',
      '        ${NSD_SetStretchedImage} $4 "$PLUGINSDIR\\$5.bmp" $InstallerImage',
      '    ${Else}',
      '        ${NSD_SetStretchedImage} $4 "$PLUGINSDIR\\$5-2x.bmp" $InstallerImage',
      '    ${EndIf}',
    ].join('\n'),
    [
      '    ${If} $InstallerDpi <= 96',
      '        ${NSD_SetStretchedImage} $4 "$PLUGINSDIR\\$5.bmp" $InstallerImage',
      '    ${Else}',
      '        ${NSD_SetStretchedImage} $4 "$PLUGINSDIR\\$5-2x.bmp" $InstallerImage',
      '    ${EndIf}',
      '',
      '    ${NSD_CreateLabel} 0 0 0 0 "$(INSTALLER_VERSION_LINE)"',
      '    Pop $InstallerVersionLabel',
      '    !insertmacro InstallerPlace $InstallerVersionLabel 48 382 504 24',
      '    ${NSD_AddStyle} $InstallerVersionLabel ${SS_CENTER}|${SS_NOPREFIX}',
      '    SendMessage $InstallerVersionLabel ${WM_SETFONT} $InstallerSmallFont 1',
      '    !insertmacro InstallerControlColors $InstallerVersionLabel',
    ].join('\n'),
    'pages.nsh version label',
  )
  result = replaceOnce(
    result,
    '    ${NSD_AddStyle} $InstallerStatus ${SS_CENTER}|${SS_CENTERIMAGE}\n',
    '    ${NSD_AddStyle} $InstallerStatus ${SS_CENTER}|${SS_NOPREFIX}|${SS_EDITCONTROL}\n',
    'pages.nsh multiline status wrap',
  )
  result = replaceOnce(
    result,
    [
      '    ${NSD_CreateButton} 0 0 0 0 "$(INSTALLER_INSTALL)"',
      '    Pop $InstallerButton',
      '    !insertmacro InstallerPlace $InstallerButton ${INSTALLER_BUTTON_X} ${INSTALLER_BUTTON_Y} ${INSTALLER_BUTTON_WIDTH} ${INSTALLER_BUTTON_HEIGHT}',
      '    SendMessage $InstallerButton ${WM_SETFONT} $InstallerFont 1',
      '    ${NSD_OnClick} $InstallerButton InstallerStart',
      '    ${NSD_OnNotify} $InstallerButton InstallerPaintButton',
    ].join('\n'),
    [
      '    ${NSD_CreateButton} 0 0 0 0 "$(INSTALLER_INSTALL)"',
      '    Pop $InstallerButton',
      '    !insertmacro InstallerPlace $InstallerButton 168 ${INSTALLER_BUTTON_Y} 132 ${INSTALLER_BUTTON_HEIGHT}',
      '    SendMessage $InstallerButton ${WM_SETFONT} $InstallerFont 1',
      '    ${NSD_OnClick} $InstallerButton InstallerStart',
      '    ${NSD_OnNotify} $InstallerButton InstallerPaintButton',
      '    ${NSD_CreateButton} 0 0 0 0 "$(INSTALLER_CANCEL)"',
      '    Pop $InstallerCancelButton',
      '    !insertmacro InstallerPlace $InstallerCancelButton 316 ${INSTALLER_BUTTON_Y} 116 ${INSTALLER_BUTTON_HEIGHT}',
      '    SendMessage $InstallerCancelButton ${WM_SETFONT} $InstallerFont 1',
      '    ${NSD_OnClick} $InstallerCancelButton InstallerClose',
      '    ${NSD_OnNotify} $InstallerCancelButton InstallerPaintButton',
    ].join('\n'),
    'pages.nsh install and cancel buttons',
  )
  result = replaceOnce(
    result,
    '        MessageBox MB_OK|MB_ICONEXCLAMATION "$InstallerError"\n',
    '        MessageBox MB_OK|MB_ICONEXCLAMATION "$InstallerError" /SD IDOK\n',
    'pages.nsh welcome leave error',
  )
  result = replaceOnce(
    result,
    '            MessageBox MB_OK|MB_ICONEXCLAMATION "$(INSTALLER_LAUNCH_FAILED)"\n',
    '            MessageBox MB_OK|MB_ICONEXCLAMATION "$(INSTALLER_LAUNCH_FAILED)" /SD IDOK\n',
    'pages.nsh finish launch error',
  )
  result = replaceOnce(
    result,
    [
      '    ${NSD_GetText} $InstallerEdit $InstallerPath',
      '    Call InstallerValidatePath',
      '    ${NSD_SetText} $InstallerStatus "$InstallerError"',
    ].join('\n'),
    [
      '    ${NSD_GetText} $InstallerEdit $InstallerPath',
      '    Call InstallerValidatePath',
      '    ${If} $InstallerError == ""',
      '        Call EduWorkValidateTargetPath',
      '    ${EndIf}',
      '    ${NSD_SetText} $InstallerStatus "$InstallerError"',
    ].join('\n'),
    'pages.nsh edited path validation hook',
  )
  result = replaceOnce(
    result,
    [
      'Function InstallerBrowsePath',
      '    Pop $0',
      '    nsDialogs::SelectFolderDialog "$(INSTALLER_CHOOSE_PATH)" "$InstallerPath"',
      '    Pop $0',
      '    ${If} $0 != "error"',
      '        ${NSD_SetText} $InstallerEdit "$0"',
      '        Call InstallerValidateEditedPath',
      '    ${EndIf}',
      'FunctionEnd',
    ].join('\n'),
    [
      'Function InstallerBrowsePath',
      '    Pop $0',
      '    nsDialogs::SelectFolderDialog "$(INSTALLER_CHOOSE_PATH)" "$InstallerPath"',
      '    Pop $0',
      '    ${If} $0 != "error"',
      '        StrLen $2 $0',
      '        ${While} $2 > 3',
      '            StrCpy $1 $0 1 -1',
      '            ${If} $1 != "\\"',
      '                ${ExitWhile}',
      '            ${EndIf}',
      '            StrCpy $0 $0 -1',
      '            StrLen $2 $0',
      '        ${EndWhile}',
      '        ; Append product subfolder on Browse (e.g. D:\\Software -> D:\\Software\\EduWork) unless already',
      '        ; ending with the product folder or equal to the active registered directory; manual typing stays verbatim.',
      '        ${If} $EduWorkInitialRegisteredDir == ""',
      '        ${OrIf} $0 != $EduWorkInitialRegisteredDir',
      '            StrLen $2 $0',
      '            ${If} $2 == 3',
      '                StrCpy $1 $0 1 -1',
      '                ${If} $1 == "\\"',
      `                    StrCpy $0 "$0${folderName}"`,
      '                ${EndIf}',
      '            ${ElseIf} $2 > 3',
      '                ${GetFileName} $0 $1',
      `                \${If} $1 != "${folderName}"`,
      `                    StrCpy $0 "$0\\${folderName}"`,
      '                ${EndIf}',
      '            ${EndIf}',
      '        ${EndIf}',
      '        ${NSD_SetText} $InstallerEdit "$0"',
      '        Call InstallerValidateEditedPath',
      '    ${EndIf}',
      'FunctionEnd',
    ].join('\n'),
    'pages.nsh browse auto-append product subfolder',
  )
  result = replaceOnce(
    result,
    [
      '        ${If} $R0 == $InstallerMinimizeButton',
      '        ${OrIf} $R0 == $InstallerCloseButton',
    ].join('\n'),
    [
      '        ${If} $R0 == $InstallerMinimizeButton',
      '        ${OrIf} $R0 == $InstallerCloseButton',
      '        ${OrIf} $R0 == $InstallerCancelButton',
    ].join('\n'),
    'pages.nsh cancel button pressed state',
  )
  result = replaceOnce(
    result,
    [
      '    ${If} $R0 == $InstallerBrowse',
      '        System::Call \'gdiplus::GdipCreatePen1(i $InstallerBorder, i 0x40000000, i 2, *p .r2)\'',
      '        System::Call \'gdiplus::GdipDrawPath(p R5, p r2, p R6)\'',
      '        System::Call \'gdiplus::GdipDeletePen(p r2)\'',
      '    ${EndIf}',
    ].join('\n'),
    [
      '    ${If} $R0 == $InstallerBrowse',
      '    ${OrIf} $R0 == $InstallerCancelButton',
      '        System::Call \'gdiplus::GdipCreatePen1(i $InstallerBorder, i 0x40000000, i 2, *p .r2)\'',
      '        System::Call \'gdiplus::GdipDrawPath(p R5, p r2, p R6)\'',
      '        System::Call \'gdiplus::GdipDeletePen(p r2)\'',
      '    ${EndIf}',
    ].join('\n'),
    'pages.nsh cancel button border',
  )
  return result.trimEnd() + '\n'
}

export function adaptPathNsh(source) {
  let result = source.replaceAll('\r\n', '\n')
  result = replaceOnce(
    result,
    [
      'Function InstallerPreflight',
      '    Call InstallerValidatePath',
      '    ${If} $InstallerError != ""',
      '        Return',
      '    ${EndIf}',
      '    StrCpy $INSTDIR $InstallerPath',
    ].join('\n'),
    [
      'Function InstallerPreflight',
      '    Call InstallerValidatePath',
      '    ${If} $InstallerError != ""',
      '        Return',
      '    ${EndIf}',
      '    Call EduWorkValidateTargetPath',
      '    ${If} $InstallerError != ""',
      '        Return',
      '    ${EndIf}',
      '    StrCpy $INSTDIR $InstallerPath',
    ].join('\n'),
    'path.nsh product validation hook',
  )
  result = replaceOnce(
    result,
    '    ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation"\n    ${If} $0 != $INSTDIR',
    [
      '    ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation"',
      '    StrLen $2 $0',
      '    ${While} $2 > 3',
      '        StrCpy $1 $0 1 -1',
      '        ${If} $1 != "\\"',
      '            ${ExitWhile}',
      '        ${EndIf}',
      '        StrCpy $0 $0 -1',
      '        StrLen $2 $0',
      '    ${EndWhile}',
      '    ${If} $0 != $INSTDIR',
    ].join('\n'),
    'path.nsh InstallLocation normalization',
  )
  return replaceOnce(
    result,
    [
      '    System::Call \'kernel32::GetTempFileNameW(w r2, w "HIL", i 0, w .r3) i.r0\'',
      '    ${If} $0 == 0',
      '        StrCpy $InstallerError "$(INSTALLER_PATH_WRITABLE)"',
      '        Return',
      '    ${EndIf}',
      '    System::Call \'kernel32::DeleteFileW(w r3)\'',
    ].join('\n'),
    [
      '    System::Call \'kernel32::GetTempFileNameW(w r2, w "HIL", i 0, w .r3) i.r0\'',
      '    ${If} $0 == 0',
      '        StrCpy $InstallerError "$(INSTALLER_PATH_WRITABLE)"',
      '        Return',
      '    ${EndIf}',
      '    System::Call \'kernel32::DeleteFileW(w r3)\'',
      '    ; Staging creates sibling "$INSTDIR.new-GUID", so parent directory must also be writable when $INSTDIR exists.',
      '    ${If} $2 == $INSTDIR',
      '        ${GetParent} $INSTDIR $1',
      '        System::Call \'kernel32::GetTempFileNameW(w r1, w "HIL", i 0, w .r3) i.r0\'',
      '        ${If} $0 == 0',
      '            StrCpy $InstallerError "$(INSTALLER_PATH_WRITABLE)"',
      '            Return',
      '        ${EndIf}',
      '        System::Call \'kernel32::DeleteFileW(w r3)\'',
      '    ${EndIf}',
    ].join('\n'),
    'path.nsh parent staging writability check',
  )
}

export function adaptLifecycleNsh(source) {
  const normalized = source.replaceAll('\r\n', '\n')
  let result = replaceOnce(
    normalized,
    [
      '    System::Call \'$PLUGINSDIR\\window-frame.dll::InstallerApplyFrame(p $HWNDPARENT) i.r0 ?c\'',
      '    ${If} $0 < 0',
      '        MessageBox MB_OK|MB_ICONSTOP "$(INSTALLER_UI_ERROR)"',
    ].join('\n'),
    [
      '    System::Call \'$PLUGINSDIR\\window-frame.dll::InstallerApplyFrame(p $HWNDPARENT) i.r0 ?c\'',
      '    ${If} $0 < 0',
      '        MessageBox MB_OK|MB_ICONSTOP "$(INSTALLER_UI_ERROR)" /SD IDOK',
    ].join('\n'),
    'lifecycle.nsh InstallerGuiInit UI error',
  )
  result = replaceOnce(
    result,
    [
      '    Pop $InstallerProgressWindow',
      '    ${If} $InstallerProgressWindow == 0',
      '        MessageBox MB_OK|MB_ICONSTOP "$(INSTALLER_UI_ERROR)"',
    ].join('\n'),
    [
      '    Pop $InstallerProgressWindow',
      '    ${If} $InstallerProgressWindow == 0',
      '        MessageBox MB_OK|MB_ICONSTOP "$(INSTALLER_UI_ERROR)" /SD IDOK',
    ].join('\n'),
    'lifecycle.nsh InstallerProgressShow UI error',
  )
  result = replaceOnce(
    result,
    [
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
    ].join('\n'),
    [
      'Function InstallerBeforeInstall',
      '    SetAutoClose true',
      '    ${If} ${Silent}',
      '    ${OrIf} ${isUpdated}',
      '        StrCpy $InstallerPath $INSTDIR',
      '    ${EndIf}',
      '    Call InstallerPreflight',
      '    ${If} $InstallerError != ""',
      '        MessageBox MB_OK|MB_ICONEXCLAMATION "$InstallerError$\\r$\\n$\\r$\\n$InstallerPath" /SD IDOK',
      '        SetErrorLevel 2',
      '        Quit',
      '    ${EndIf}',
      '    Call InstallerCheckAppRunning',
      'FunctionEnd',
    ].join('\n'),
    'lifecycle.nsh InstallerBeforeInstall',
  )
  result = replaceOnce(
    result,
    [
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
    ].join('\n'),
    [
      'Function InstallerProgressLeave',
      '    IfAbort failed',
      '    ${If} ${isUpdated}',
      '        ${If} ${isForceRun}',
      '            HideWindow',
      '            ${If} $EduWorkMigrationDigest != ""',
      '                StrCpy $R1 $EduWorkMigrationDigest',
      '                System::Call \'kernel32::SetEnvironmentVariableW(w "EDUWORK_APPROVED_MIGRATION_SHA256", w R1) i.r0\'',
      '                ${If} $0 == 0',
      '                    ShowWindow $HWNDPARENT 5',
      '                    MessageBox MB_OK|MB_ICONEXCLAMATION "$(INSTALLER_UPDATE_LAUNCH_FAILED)" /SD IDOK',
      '                    SetErrorLevel 2',
      '                    Return',
      '                ${EndIf}',
      '            ${EndIf}',
      '            ClearErrors',
      '            Exec \'"$appExe" --updated\'',
      '            ${If} ${Errors}',
      '                ShowWindow $HWNDPARENT 5',
      '                MessageBox MB_OK|MB_ICONEXCLAMATION "$(INSTALLER_UPDATE_LAUNCH_FAILED)" /SD IDOK',
      '                SetErrorLevel 2',
      '            ${EndIf}',
      '        ${EndIf}',
      '        Return',
      '    ${EndIf}',
      '    ${If} $InstallerPhase == "installing"',
      '        System::Call \'$PLUGINSDIR\\window-frame.dll::InstallerFinishProgress(p $InstallerProgressWindow, w "$(INSTALLER_FINISH)", w "$(INSTALLER_LAUNCH)") i.r0 ?c\'',
      '        ${If} $0 == 0',
      '            MessageBox MB_OK|MB_ICONSTOP "$(INSTALLER_UI_ERROR)" /SD IDOK',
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
    ].join('\n'),
    'lifecycle.nsh InstallerProgressLeave',
  )
  return result.trimEnd() + '\n'
}

export function readPngDimensions(bytes) {
  requireMatch(bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    && bytes.subarray(12, 16).toString('ascii') === 'IHDR', 'Brand asset must be a valid PNG image')
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
}

export function readBmpInfo(bytes) {
  requireMatch(bytes.length >= 54 && bytes.subarray(0, 2).toString('ascii') === 'BM', 'Brand bitmap must be a valid BMP image')
  return {
    width: bytes.readInt32LE(18),
    height: Math.abs(bytes.readInt32LE(22)),
    bitsPerPixel: bytes.readUInt16LE(28),
  }
}

export function extractLargestIconPng(icoBytes) {
  if (icoBytes.length < 6 || icoBytes.readUInt16LE(0) !== 0 || icoBytes.readUInt16LE(2) !== 1) return null
  const count = icoBytes.readUInt16LE(4)
  let best = null
  for (let i = 0; i < count; i += 1) {
    const base = 6 + i * 16
    if (base + 16 > icoBytes.length) break
    const width = icoBytes[base] || 256
    const height = icoBytes[base + 1] || 256
    const bpp = icoBytes.readUInt16LE(base + 6)
    const size = icoBytes.readUInt32LE(base + 8)
    const offset = icoBytes.readUInt32LE(base + 12)
    if (offset + size > icoBytes.length) continue
    const slice = icoBytes.subarray(offset, offset + size)
    if (slice.length >= 8 && slice.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
      const score = width * height * 100 + bpp
      if (!best || score > best.score) best = { score, data: slice }
    }
  }
  return best?.data ?? null
}

export function verifyX86PeDll(bytes) {
  requireMatch(bytes.length >= 0x40 && bytes.subarray(0, 2).toString('ascii') === 'MZ', 'window-frame.dll is not a valid PE executable')
  const peOffset = bytes.readUInt32LE(0x3c)
  requireMatch(peOffset + 24 <= bytes.length && bytes.subarray(peOffset, peOffset + 4).toString('ascii') === 'PE\0\0',
    'window-frame.dll is missing a valid PE signature')
  const machine = bytes.readUInt16LE(peOffset + 4)
  requireMatch(machine === 0x014c, `window-frame.dll must target x86 (0x014c) for NSIS, got 0x${machine.toString(16)}`)
  const characteristics = bytes.readUInt16LE(peOffset + 22)
  requireMatch((characteristics & 0x2000) !== 0, 'window-frame.dll must be a DLL image')
}

async function resolveIconArtSource(icon, stagingDir) {
  // Prefer a sibling icon-512.png from the caller's own icon directory; never fall back to public EduWork art.
  const siblingPng = join(dirname(icon), 'icon-512.png')
  if (await isFile(siblingPng)) {
    return { path: siblingPng, isIcon: false }
  }
  const icoBytes = await readFile(icon)
  const embeddedPng = extractLargestIconPng(icoBytes)
  if (embeddedPng) {
    const extracted = join(stagingDir, 'brand-icon.png')
    await writeFile(extracted, embeddedPng)
    return { path: extracted, isIcon: false }
  }
  return { path: icon, isIcon: true }
}

async function generateBrandBitmaps({ uiDir, stagingDir, icon, brandDir, productName, runTool = run }) {
  requireMatch(isWindows, 'Generating Windows installer brand bitmaps requires Windows')
  const scriptPath = join(stagingDir, 'render-brand.ps1')
  if (brandDir) {
    const resolvedBrandDir = fullPath(brandDir)
    for (const spec of BRAND_SPECS) {
      const pngPath = join(resolvedBrandDir, `${spec.name}.png`)
      requireMatch(await isFile(pngPath), `Missing brand image: ${pngPath}`)
      const dims = readPngDimensions(await readFile(pngPath))
      requireMatch(dims.width === spec.width && dims.height === spec.height,
        `Brand image ${spec.name}.png must be ${spec.width}x${spec.height}, got ${dims.width}x${dims.height}`)
    }
    const script = [
      '$ErrorActionPreference = "Stop"',
      'Add-Type -AssemblyName System.Drawing',
      '$brandDir = $env:EDUWORK_BRAND_DIR',
      '$uiDir = $env:EDUWORK_UI_DIR',
      'foreach ($asset in @("brand", "brand-2x", "brand-dark", "brand-dark-2x")) {',
      '  $image = [Drawing.Image]::FromFile((Join-Path $brandDir "$asset.png"))',
      '  try {',
      '    $bitmap = [Drawing.Bitmap]::new($image.Width, $image.Height, [Drawing.Imaging.PixelFormat]::Format24bppRgb)',
      '    try {',
      '      $graphics = [Drawing.Graphics]::FromImage($bitmap)',
      '      try {',
      '        $background = if ($asset -like "*dark*") { [Drawing.Color]::FromArgb(21, 21, 23) } else { [Drawing.Color]::White }',
      '        $graphics.Clear($background)',
      '        $graphics.DrawImage($image, 0, 0, $image.Width, $image.Height)',
      '      } finally { $graphics.Dispose() }',
      '      $bitmap.Save((Join-Path $uiDir "$asset.bmp"), [Drawing.Imaging.ImageFormat]::Bmp)',
      '    } finally { $bitmap.Dispose() }',
      '  } finally { $image.Dispose() }',
      '}',
    ].join('\r\n') + '\r\n'
    await writeFile(scriptPath, '\ufeff' + script, 'utf8')
    await runTool('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], {
      env: { EDUWORK_BRAND_DIR: resolvedBrandDir, EDUWORK_UI_DIR: uiDir },
    })
  } else {
    const art = await resolveIconArtSource(icon, stagingDir)
    const script = [
      '$ErrorActionPreference = "Stop"',
      'Add-Type -AssemblyName System.Drawing',
      '$artPath = $env:EDUWORK_ART_PATH',
      '$artIsIcon = $env:EDUWORK_ART_IS_ICON -eq "1"',
      '$productName = $env:EDUWORK_PRODUCT_NAME',
      '$uiDir = $env:EDUWORK_UI_DIR',
      'if ($artIsIcon) {',
      '  $iconObj = [Drawing.Icon]::new($artPath, 256, 256)',
      '  try { $sourceImage = $iconObj.ToBitmap() } finally { $iconObj.Dispose() }',
      '} else {',
      '  $sourceImage = [Drawing.Image]::FromFile($artPath)',
      '}',
      'try {',
      '  $specs = @(',
      '    @{ name = "brand"; scale = 1; dark = $false },',
      '    @{ name = "brand-2x"; scale = 2; dark = $false },',
      '    @{ name = "brand-dark"; scale = 1; dark = $true },',
      '    @{ name = "brand-dark-2x"; scale = 2; dark = $true }',
      '  )',
      '  foreach ($spec in $specs) {',
      '    $s = [int]$spec.scale',
      '    $w = 600 * $s',
      '    $h = 196 * $s',
      '    $bitmap = [Drawing.Bitmap]::new($w, $h, [Drawing.Imaging.PixelFormat]::Format24bppRgb)',
      '    try {',
      '      $g = [Drawing.Graphics]::FromImage($bitmap)',
      '      try {',
      '        $bg = if ($spec.dark) { [Drawing.Color]::FromArgb(21, 21, 23) } else { [Drawing.Color]::White }',
      '        $fg = if ($spec.dark) { [Drawing.Color]::White } else { [Drawing.Color]::FromArgb(15, 17, 21) }',
      '        $g.Clear($bg)',
      '        $g.SmoothingMode = [Drawing.Drawing2D.SmoothingMode]::HighQuality',
      '        $g.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic',
      '        $g.PixelOffsetMode = [Drawing.Drawing2D.PixelOffsetMode]::HighQuality',
      '        $g.TextRenderingHint = [Drawing.Text.TextRenderingHint]::ClearTypeGridFit',
      '        $iconSize = 88 * $s',
      '        $iconX = [int](($w - $iconSize) / 2)',
      '        $iconY = 20 * $s',
      '        $g.DrawImage($sourceImage, $iconX, $iconY, $iconSize, $iconSize)',
      '        $fontSize = 26.0 * $s',
      '        $minFont = 16.0 * $s',
      '        $maxWidth = 520.0 * $s',
      '        $font = $null',
      '        while ($fontSize -ge $minFont) {',
      '          $candidate = [Drawing.Font]::new("Microsoft YaHei UI", [float]$fontSize, [Drawing.FontStyle]::Bold, [Drawing.GraphicsUnit]::Pixel)',
      '          $measured = $g.MeasureString($productName, $candidate)',
      '          if ($measured.Width -le $maxWidth -or $fontSize -le $minFont) { $font = $candidate; break }',
      '          $candidate.Dispose()',
      '          $fontSize -= (2.0 * $s)',
      '        }',
      '        try {',
      '          $brush = [Drawing.SolidBrush]::new($fg)',
      '          $fmt = [Drawing.StringFormat]::new()',
      '          try {',
      '            $fmt.Alignment = [Drawing.StringAlignment]::Center',
      '            $fmt.LineAlignment = [Drawing.StringAlignment]::Center',
      '            $fmt.FormatFlags = [Drawing.StringFormatFlags]::NoWrap',
      '            $fmt.Trimming = [Drawing.StringTrimming]::EllipsisCharacter',
      '            $rect = [Drawing.RectangleF]::new([float](24 * $s), [float](120 * $s), [float](552 * $s), [float](56 * $s))',
      '            $g.DrawString($productName, $font, $brush, $rect, $fmt)',
      '          } finally {',
      '            $fmt.Dispose()',
      '            $brush.Dispose()',
      '          }',
      '        } finally { $font.Dispose() }',
      '      } finally { $g.Dispose() }',
      '      $bitmap.Save((Join-Path $uiDir "$($spec.name).bmp"), [Drawing.Imaging.ImageFormat]::Bmp)',
      '    } finally { $bitmap.Dispose() }',
      '  }',
      '} finally { $sourceImage.Dispose() }',
    ].join('\r\n') + '\r\n'
    await writeFile(scriptPath, '\ufeff' + script, 'utf8')
    await runTool('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], {
      env: {
        EDUWORK_ART_PATH: art.path,
        EDUWORK_ART_IS_ICON: art.isIcon ? '1' : '0',
        EDUWORK_PRODUCT_NAME: productName,
        EDUWORK_UI_DIR: uiDir,
      },
    })
  }
  for (const spec of BRAND_SPECS) {
    const bmpPath = join(uiDir, `${spec.name}.bmp`)
    requireMatch(await isFile(bmpPath), `Generated brand bitmap is missing: ${bmpPath}`)
    const info = readBmpInfo(await readFile(bmpPath))
    requireMatch(info.width === spec.width && info.height === spec.height && info.bitsPerPixel === 24,
      `Brand bitmap ${spec.name}.bmp must be ${spec.width}x${spec.height} 24bpp, got ${info.width}x${info.height} ${info.bitsPerPixel}bpp`)
  }
}

async function compileWindowFrameDll({ cppDir, uiDir, stagingDir, runTool = run }) {
  requireMatch(isWindows, 'Compiling window-frame.dll requires Windows MSVC Build Tools')
  const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
  const vswhere = join(programFilesX86, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe')
  requireMatch(await isFile(vswhere), 'Windows installer preparation requires Visual Studio C++ Build Tools and a Windows SDK.')
  const visualStudio = (await runTool(vswhere, [
    '-latest', '-products', '*',
    '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
    '-property', 'installationPath',
  ], { capture: true })).stdout.trim()
  requireMatch(visualStudio.length > 0, 'Visual Studio C++ Build Tools (VC.Tools.x86.x64) are missing.')
  const vcvars = join(visualStudio, 'VC', 'Auxiliary', 'Build', 'vcvars32.bat')
  requireMatch(await isFile(vcvars), `Visual Studio x86 toolchain script is missing: ${vcvars}`)

  const source = join(cppDir, 'window-frame.cpp')
  const obj = join(stagingDir, 'window-frame.obj')
  const dll = join(uiDir, 'window-frame.dll')
  const lib = join(stagingDir, 'window-frame.lib')
  const compileCmd = join(stagingDir, 'compile-window-frame.cmd')
  const libs = 'user32.lib gdi32.lib comdlg32.lib comctl32.lib dwmapi.lib gdiplus.lib ole32.lib shell32.lib uuid.lib advapi32.lib'
  const lines = [
    '@echo off',
    `call "${vcvars}" >nul`,
    'if errorlevel 1 exit /b %errorlevel%',
    `cl /nologo /LD /MT /O1 /W4 /WX /EHsc /utf-8 "${source}" /Fo"${obj}" /link /OUT:"${dll}" /IMPLIB:"${lib}" ${libs}`,
  ]
  await writeFile(compileCmd, lines.join('\r\n') + '\r\n', 'utf8')
  const comspec = process.env.ComSpec || 'cmd.exe'
  await runTool(comspec, ['/d', '/c', compileCmd], { cwd: stagingDir })
  requireMatch(await isFile(dll), `Compiled native installer helper is missing: ${dll}`)
  verifyX86PeDll(await readFile(dll))
  return dll
}

async function readLockedUpstreamFile(upstream, commit, relativePath, gitCapture = capture) {
  return gitCapture('git', ['-C', fullPath(upstream), 'show', `${commit}:${relativePath}`])
}

export async function prepareWindowsInstallerUi({
  upstream,
  desktop,
  icon,
  uiDir,
  stagingDir,
  brandDir,
  coreRoot = CORE_ROOT,
  gitCapture = capture,
  runTool = run,
  compileDll = compileWindowFrameDll,
  renderBitmaps = generateBrandBitmaps,
}) {
  requireMatch(typeof upstream === 'string' && upstream.length > 0, 'Pinned upstream DSH repository path is required for installer UI')
  uiDir = fullPath(uiDir)
  stagingDir = fullPath(stagingDir)
  icon = fullPath(icon)
  const cppDir = join(stagingDir, 'cpp')
  const localesRoot = join(stagingDir, 'upstream-locales')
  const localesDir = join(localesRoot, 'installer', 'locales')
  const scriptsDir = join(localesRoot, 'scripts')
  await ensureDir(uiDir)
  await ensureDir(cppDir)
  await ensureDir(localesDir)
  await ensureDir(scriptsDir)

  const commit = await resolveLockedUpstreamCommit(coreRoot)

  // Extract and validate all 8 locked upstream locales with upstream's own validator.
  const localesModuleSource = await readLockedUpstreamFile(upstream, commit, 'apps/desktop/scripts/installer-locales.mjs', gitCapture)
  const localesModulePath = join(scriptsDir, 'installer-locales.mjs')
  await writeFile(localesModulePath, localesModuleSource, 'utf8')
  for (const id of UPSTREAM_LOCALE_IDS) {
    const json = await readLockedUpstreamFile(upstream, commit, `apps/desktop/installer/locales/${id}.json`, gitCapture)
    await writeFile(join(localesDir, `${id}.json`), json, 'utf8')
  }
  const { readInstallerLocales, renderInstallerStrings } = await import(pathToFileURL(localesModulePath).href)
  const validatedLocales = readInstallerLocales(localesDir)
  const adaptedLocales = adaptInstallerLocales(validatedLocales, {
    productName: desktop.productName,
    productVersion: desktop.productVersion,
    distribution: desktop.distribution,
  })
  await writeFile(join(uiDir, 'strings.nsh'), renderInstallerStrings(adaptedLocales), 'utf8')

  // Extract locked upstream NSIS files; drawing.nsh and theme.nsh are reused verbatim.
  for (const name of UPSTREAM_NSIS_FILES) {
    const raw = await readLockedUpstreamFile(upstream, commit, `apps/desktop/installer/${name}`, gitCapture)
    let output = raw
    if (name === 'pages.nsh') output = adaptPagesNsh(raw, { productName: desktop.productName })
    else if (name === 'path.nsh') output = adaptPathNsh(raw)
    else if (name === 'lifecycle.nsh') output = adaptLifecycleNsh(raw)
    await writeFile(join(uiDir, name), output, 'utf8')
  }
  const directoriesNsh = await readLockedUpstreamFile(upstream, commit, 'apps/desktop/scripts/installer-directories.nsh', gitCapture)
  await writeFile(join(uiDir, 'installer-directories.nsh'), directoriesNsh, 'utf8')

  // Extract locked upstream C++ sources, patch brand strings and unchecked default launch, then compile x86 DLL.
  for (const name of UPSTREAM_CPP_FILES) {
    const raw = await readLockedUpstreamFile(upstream, commit, `apps/desktop/installer/${name}`, gitCapture)
    const patched = patchUpstreamCppSource(name, raw, { productName: desktop.productName })
    await writeFile(join(cppDir, name), patched, 'utf8')
  }
  const dllPath = await compileDll({ cppDir, uiDir, stagingDir, runTool })

  // Generate 24-bit brand bitmaps for light/dark at 1x and 2x.
  await renderBitmaps({ uiDir, stagingDir, icon, brandDir, productName: desktop.productName, runTool })

  return { uiDir, dllPath, commit }
}
