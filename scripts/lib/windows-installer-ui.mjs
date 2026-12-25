// Prepare the locked upstream DSH frameless Windows installer UI resources
// (adapted NSIS scripts, localized strings, brand bitmaps, and x86 window-frame.dll)
// for EduWork's fixed per-user installer.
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
    for (const key of ['INSTALLER_LAUNCH_FAILED', 'INSTALLER_RUNNING', 'INSTALLER_UNINSTALL_OWNER']) {
      strings[key] = replaceOnce(strings[key], 'DeepSeek Harness', productName, `${id}.${key}`)
    }
    if (id === 'zh_CN') {
      strings.INSTALLER_PATH_INVALID = `无法使用固定安装位置（%LOCALAPPDATA%\\Programs\\EduWork\\${distribution}）：路径无效、过长、包含链接目录或不在本地固定磁盘上。请检查当前用户目录设置后重试。`
      strings.INSTALLER_PATH_OWNERSHIP = `固定安装位置非空且未登记为 ${productName} 的安装目录。为避免覆盖无关文件，已停止安装；请先检查并清理该目录后重试。`
      strings.INSTALLER_PATH_WRITABLE = '无法写入固定安装位置。请检查当前用户对该目录的写入权限后重试；安装程序不会申请管理员权限。'
      strings.INSTALLER_DISK_SPACE = `当前系统盘可用空间不足，无法安装 ${productName}。请释放磁盘空间后重试。`
      strings.INSTALLER_CANCEL = '取消'
      strings.INSTALLER_FIXED_PATH_PREFIX = '安装位置：'
      strings.INSTALLER_VERSION_LINE = `版本 ${productVersion}`
      strings.INSTALLER_UPDATE_LAUNCH_FAILED = `${productName} 更新已完成，但无法自动重新启动应用。请关闭此窗口后从开始菜单手动打开 ${productName}。`
    } else {
      strings.INSTALLER_PATH_INVALID = `Cannot use the fixed installation folder (%LOCALAPPDATA%\\Programs\\EduWork\\${distribution}): the path is invalid, too long, uses a link, or is not on a local fixed drive. Check the current user profile settings and try again.`
      strings.INSTALLER_PATH_OWNERSHIP = `The fixed installation folder is not empty and is not registered as an existing ${productName} installation. Installation stopped to avoid overwriting unrelated files; inspect and clear the folder, then try again.`
      strings.INSTALLER_PATH_WRITABLE = 'Cannot write to the fixed installation folder. Check write permissions for the current user and try again; this installer does not request administrator privileges.'
      strings.INSTALLER_DISK_SPACE = `There is not enough free disk space on the target drive to install ${productName}. Free up disk space and try again.`
      strings.INSTALLER_CANCEL = 'Cancel'
      strings.INSTALLER_FIXED_PATH_PREFIX = 'Install location: '
      strings.INSTALLER_VERSION_LINE = `Version ${productVersion}`
      strings.INSTALLER_UPDATE_LAUNCH_FAILED = `${productName} finished updating, but could not restart automatically. Close this window and open ${productName} from the Start menu.`
    }
    return { ...locale, strings }
  })
  return selected
}

export function adaptDrawingNsh(source) {
  const normalized = source.replaceAll('\r\n', '\n')
  let result = replaceOnce(normalized, '\nVar InstallerEditFrameBitmap\n', '\n', 'drawing.nsh InstallerEditFrameBitmap')
  const drawAnchor = '\nFunction InstallerDrawEditFrame\n'
  const start = result.indexOf(drawAnchor)
  requireMatch(start >= 0, 'Upstream installer anchor missing: drawing.nsh InstallerDrawEditFrame')
  const end = result.indexOf('\nFunctionEnd', start)
  requireMatch(end >= 0, 'Upstream installer anchor missing: drawing.nsh InstallerDrawEditFrame FunctionEnd')
  result = result.slice(0, start) + result.slice(end + '\nFunctionEnd'.length)
  return result.trimEnd() + '\n'
}

export function adaptPagesNsh(source) {
  const normalized = source.replaceAll('\r\n', '\n')
  // Verify upstream layout and callback anchors so future DSH upgrades fail fast on drift.
  for (const anchor of [
    '!define WM_NOTIFY_OUTER_NEXT 0x408',
    'Function InstallerCreate',
    '    nsDialogs::Create 1018',
    'Function InstallerWelcomeLeave',
    'Function InstallerFinishLeave',
    'Function InstallerPaintButton',
    'Function InstallerMinimize',
    'Function InstallerClose',
  ]) {
    replaceOnce(normalized, anchor, anchor, `pages.nsh ${anchor}`)
  }
  return [
    '; Native welcome and finish pages adapted from locked DSH for EduWork fixed per-user installs.',
    '!ifndef HARNESS_INSTALLER_UI',
    '!define HARNESS_INSTALLER_UI',
    '!define WM_NOTIFY_OUTER_NEXT 0x408',
    '',
    'Var InstallerDialog',
    'Var InstallerPhase',
    'Var InstallerDpi',
    'Var InstallerSize',
    'Var InstallerImage',
    'Var InstallerButton',
    'Var InstallerCancelButton',
    'Var InstallerVersionLabel',
    'Var InstallerPathLabel',
    'Var InstallerFont',
    'Var InstallerSmallFont',
    'Var InstallerMinimizeButton',
    'Var InstallerCloseButton',
    '!include "${__FILEDIR__}\\path.nsh"',
    '!include "${__FILEDIR__}\\drawing.nsh"',
    '',
    '; All layout values are 96-DPI logical pixels.',
    '!macro InstallerPlace HWND X Y W H',
    '    System::Call \'kernel32::MulDiv(i ${X}, i $InstallerDpi, i 96) i.r0\'',
    '    System::Call \'kernel32::MulDiv(i ${Y}, i $InstallerDpi, i 96) i.r1\'',
    '    System::Call \'kernel32::MulDiv(i ${W}, i $InstallerDpi, i 96) i.r2\'',
    '    System::Call \'kernel32::MulDiv(i ${H}, i $InstallerDpi, i 96) i.r3\'',
    '    System::Call \'user32::MoveWindow(p ${HWND}, i r0, i r1, i r2, i r3, i 1)\'',
    '!macroend',
    '',
    'Function InstallerCreate',
    '    nsDialogs::Create 1018',
    '    Pop $InstallerDialog',
    '    ${If} $InstallerDialog == error',
    '        MessageBox MB_OK|MB_ICONSTOP "$(INSTALLER_UI_ERROR)" /SD IDOK',
    '        SetErrorLevel 2',
    '        Quit',
    '    ${EndIf}',
    '    !insertmacro InstallerPlace $InstallerDialog 0 0 ${INSTALLER_WINDOW_SIZE} ${INSTALLER_WINDOW_SIZE}',
    '    !insertmacro InstallerControlColors $HWNDPARENT',
    '    !insertmacro InstallerControlColors $InstallerDialog',
    '    !insertmacro InstallerPixelFont $InstallerFont ${INSTALLER_BUTTON_FONT_SIZE} 500',
    '    !insertmacro InstallerPixelFont $InstallerSmallFont ${INSTALLER_STATUS_FONT_SIZE} 400',
    '    System::Call \'*(i 1, p 0, i 0, i 0) p.r0\'',
    '    System::Call \'gdiplus::GdiplusStartup(*p .r1, p r0, p 0) i.r2\'',
    '    StrCpy $InstallerGdiToken $1',
    '    System::Free $0',
    '    ${If} $2 != 0',
    '        MessageBox MB_OK|MB_ICONSTOP "$(INSTALLER_UI_ERROR)" /SD IDOK',
    '        SetErrorLevel 2',
    '        Quit',
    '    ${EndIf}',
    '',
    '    ${NSD_CreateLabel} 0 0 0 0 ""',
    '    Pop $4',
    '    !insertmacro InstallerPlace $4 0 0 504 48',
    '    ${NSD_AddStyle} $4 ${SS_NOTIFY}',
    '    ${NSD_OnClick} $4 InstallerDrag',
    '    !insertmacro InstallerControlColors $4',
    '    ${NSD_CreateButton} 0 0 0 0 "−"',
    '    Pop $4',
    '    StrCpy $InstallerMinimizeButton $4',
    '    !insertmacro InstallerPlace $4 504 8 40 32',
    '    ${NSD_OnClick} $4 InstallerMinimize',
    '    ${NSD_OnNotify} $4 InstallerPaintButton',
    '    ${NSD_CreateButton} 0 0 0 0 "×"',
    '    Pop $4',
    '    StrCpy $InstallerCloseButton $4',
    '    !insertmacro InstallerPlace $4 548 8 40 32',
    '    ${NSD_OnClick} $4 InstallerClose',
    '    ${NSD_OnNotify} $4 InstallerPaintButton',
    '',
    '    ${NSD_CreateBitmap} 0 0 0 0 ""',
    '    Pop $4',
    '    !insertmacro InstallerPlace $4 0 ${INSTALLER_BRAND_Y} ${INSTALLER_WINDOW_SIZE} ${INSTALLER_BRAND_HEIGHT}',
    '    StrCpy $5 "brand"',
    '    ${If} $InstallerTheme == "dark"',
    '        StrCpy $5 "brand-dark"',
    '    ${EndIf}',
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
    '',
    '    ${NSD_CreateLabel} 0 0 0 0 "$(INSTALLER_FIXED_PATH_PREFIX)$INSTDIR"',
    '    Pop $InstallerPathLabel',
    '    !insertmacro InstallerPlace $InstallerPathLabel 48 412 504 52',
    '    ${NSD_AddStyle} $InstallerPathLabel ${SS_CENTER}|${SS_NOPREFIX}|${SS_EDITCONTROL}',
    '    SendMessage $InstallerPathLabel ${WM_SETFONT} $InstallerSmallFont 1',
    '    !insertmacro InstallerControlColors $InstallerPathLabel',
    '',
    '    ${NSD_CreateButton} 0 0 0 0 "$(INSTALLER_INSTALL)"',
    '    Pop $InstallerButton',
    '    !insertmacro InstallerPlace $InstallerButton 168 ${INSTALLER_BUTTON_Y} 132 ${INSTALLER_BUTTON_HEIGHT}',
    '    SendMessage $InstallerButton ${WM_SETFONT} $InstallerFont 1',
    '    ${NSD_OnClick} $InstallerButton InstallerStart',
    '    ${NSD_OnNotify} $InstallerButton InstallerPaintButton',
    '',
    '    ${NSD_CreateButton} 0 0 0 0 "$(INSTALLER_CANCEL)"',
    '    Pop $InstallerCancelButton',
    '    !insertmacro InstallerPlace $InstallerCancelButton 316 ${INSTALLER_BUTTON_Y} 116 ${INSTALLER_BUTTON_HEIGHT}',
    '    SendMessage $InstallerCancelButton ${WM_SETFONT} $InstallerFont 1',
    '    ${NSD_OnClick} $InstallerCancelButton InstallerClose',
    '    ${NSD_OnNotify} $InstallerCancelButton InstallerPaintButton',
    '',
    '    System::Call \'user32::SetPropW(p $HWNDPARENT, w "HarnessInstaller.Ready", p 1)\'',
    '    ShowWindow $InstallerDialog 5',
    '    ShowWindow $HWNDPARENT 5',
    '    ${If} $InstallerPhase == "welcome"',
    '        System::Call \'$PLUGINSDIR\\window-frame.dll::InstallerPresentWelcome(p $HWNDPARENT) i.r0 ?c\'',
    '    ${EndIf}',
    '    nsDialogs::Show',
    '    ${NSD_FreeImage} $InstallerImage',
    '    System::Call \'gdiplus::GdiplusShutdown(p $InstallerGdiToken)\'',
    '    System::Call \'gdi32::DeleteObject(p $InstallerFont)\'',
    '    System::Call \'gdi32::DeleteObject(p $InstallerSmallFont)\'',
    'FunctionEnd',
    '',
    'Function InstallerStart',
    '    Pop $0',
    '    SendMessage $HWNDPARENT ${WM_NOTIFY_OUTER_NEXT} 1 0',
    'FunctionEnd',
    '',
    '; Welcome leave performs zero disk writes; InstallerBeforeInstall runs preflight once after confirmation.',
    'Function InstallerWelcomeLeave',
    '    StrCpy $InstallerPath $INSTDIR',
    'FunctionEnd',
    '',
    '; The completed page requests exit with the user\'s launch choice in $0.',
    'Function InstallerFinishLeave',
    '    HideWindow',
    '    ${If} $0 == ${BST_CHECKED}',
    '        StrCpy $0 ""',
    '        ${If} ${isUpdated}',
    '            StrCpy $0 "--updated"',
    '        ${EndIf}',
    '        ClearErrors',
    '        ${If} ${UAC_IsAdmin}',
    '            ; An explicitly elevated installer must still launch through the user\'s shell.',
    '            ${StdUtils.ExecShellAsUser} $1 "$INSTDIR\\${APP_EXECUTABLE_FILENAME}" "open" "$0"',
    '            ${If} $1 != "ok"',
    '            ${AndIf} $1 != "fallback"',
    '                SetErrors',
    '            ${EndIf}',
    '        ${Else}',
    '            ; Per-user installation can create the process without Explorer/shortcut dispatch.',
    '            Exec \'"$INSTDIR\\${APP_EXECUTABLE_FILENAME}" $0\'',
    '        ${EndIf}',
    '        ${If} ${Errors}',
    '            ShowWindow $HWNDPARENT 5',
    '            MessageBox MB_OK|MB_ICONEXCLAMATION "$(INSTALLER_LAUNCH_FAILED)" /SD IDOK',
    '            Abort',
    '        ${EndIf}',
    '    ${EndIf}',
    'FunctionEnd',
    '',
    'Function InstallerDrag',
    '    Pop $0',
    '    System::Call \'user32::ReleaseCapture()\'',
    '    SendMessage $HWNDPARENT ${WM_NCLBUTTONDOWN} 2 0',
    'FunctionEnd',
    '',
    '; NM_CUSTOMDRAW keeps native button focus, keyboard input and accessible text.',
    '; This NMCUSTOMDRAW layout is for the x86 NSIS stub, including on x64 Windows.',
    'Function InstallerPaintButton',
    '    Pop $R0',
    '    Pop $R1',
    '    Pop $R2',
    '    ${If} $R1 != -12',
    '        Return',
    '    ${EndIf}',
    '    System::Call \'*$R2(p, p, i, i .R3, p .R4, i .R5, i .R6, i .R7, i .R8, p, i .R9)\'',
    '    ${If} $R3 != 1',
    '        Return',
    '    ${EndIf}',
    '    System::Call \'gdi32::SaveDC(p R4)\'',
    '    System::Alloc 16',
    '    Pop $R2',
    '    System::Call \'user32::GetClientRect(p R0, p R2)\'',
    '    System::Call \'gdi32::CreateSolidBrush(i $InstallerBgColorref) p.R3\'',
    '    System::Call \'user32::FillRect(p R4, p R2, p R3)\'',
    '    System::Call \'gdi32::DeleteObject(p R3)\'',
    '    StrCpy $R3 $InstallerBgArgb',
    '    ${If} $R0 == $InstallerButton',
    '        StrCpy $R3 $InstallerPrimary',
    '        IntOp $R1 $R9 & 64',
    '        ${If} $R1 != 0',
    '            StrCpy $R3 $InstallerPrimaryHover',
    '        ${EndIf}',
    '        IntOp $R1 $R9 & 1',
    '        ${If} $R1 != 0',
    '            StrCpy $R3 $InstallerPrimaryPressed',
    '        ${EndIf}',
    '    ${Else}',
    '        IntOp $R1 $R9 & 65',
    '        ${If} $R1 != 0',
    '            StrCpy $R3 $InstallerControlHover',
    '        ${EndIf}',
    '        ${If} $R0 == $InstallerMinimizeButton',
    '        ${OrIf} $R0 == $InstallerCloseButton',
    '        ${OrIf} $R0 == $InstallerCancelButton',
    '            IntOp $R1 $R9 & 1',
    '            ${If} $R1 != 0',
    '                StrCpy $R3 $InstallerControlPressed',
    '            ${EndIf}',
    '        ${EndIf}',
    '    ${EndIf}',
    '    System::Call \'gdiplus::GdipCreateSolidFill(i R3, *p .R1)\'',
    '    System::Call \'gdiplus::GdipCreateFromHDC(p R4, *p .R5)\'',
    '    System::Call \'gdiplus::GdipSetSmoothingMode(p R5, i 4)\'',
    '    System::Call \'gdiplus::GdipSetPixelOffsetMode(p R5, i 4)\'',
    '    System::Call \'kernel32::MulDiv(i ${INSTALLER_BUTTON_DIAMETER}, i $InstallerDpi, i 96) i.R3\'',
    '    !insertmacro InstallerRoundPath $R6 $R7 $R8 $R3',
    '    System::Call \'gdiplus::GdipFillPath(p R5, p R1, p R6)\'',
    '    ${If} $R0 == $InstallerCancelButton',
    '        System::Call \'gdiplus::GdipCreatePen1(i $InstallerBorder, i 0x40000000, i 2, *p .r2)\'',
    '        System::Call \'gdiplus::GdipDrawPath(p R5, p r2, p R6)\'',
    '        System::Call \'gdiplus::GdipDeletePen(p r2)\'',
    '    ${EndIf}',
    '    System::Call \'gdiplus::GdipDeletePath(p R6)\'',
    '    System::Call \'gdiplus::GdipDeleteGraphics(p R5)\'',
    '    System::Call \'gdiplus::GdipDeleteBrush(p R1)\'',
    '    System::Call \'gdi32::SetBkMode(p R4, i 1)\'',
    '    ${If} $R0 == $InstallerButton',
    '        System::Call \'gdi32::SetTextColor(p R4, i $InstallerButtonText)\'',
    '    ${Else}',
    '        System::Call \'gdi32::SetTextColor(p R4, i $InstallerTextColorref)\'',
    '    ${EndIf}',
    '    System::Call \'gdi32::SelectObject(p R4, p $InstallerFont)\'',
    '    ${NSD_GetText} $R0 $R3',
    '    System::Call \'user32::DrawTextW(p R4, w R3, i -1, p R2, i 0x25)\'',
    '    IntOp $R9 $R9 & 16',
    '    ${If} $R9 != 0',
    '        System::Call \'user32::InflateRect(p R2, i -4, i -4)\'',
    '        System::Call \'user32::DrawFocusRect(p R4, p R2)\'',
    '    ${EndIf}',
    '    System::Call \'gdi32::RestoreDC(p R4, i -1)\'',
    '    System::Free $R2',
    '    ${NSD_Return} 4',
    'FunctionEnd',
    '',
    'Function InstallerMinimize',
    '    Pop $0',
    '    ShowWindow $HWNDPARENT 6',
    'FunctionEnd',
    '',
    'Function InstallerClose',
    '    Pop $0',
    '    System::Call \'user32::PostMessageW(p $HWNDPARENT, i ${WM_CLOSE}, p 0, p 0)\'',
    'FunctionEnd',
    '!endif',
    '',
  ].join('\n')
}

export function adaptPathNsh(source) {
  const normalized = source.replaceAll('\r\n', '\n')
  return replaceOnce(
    normalized,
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
}

export function adaptLifecycleNsh(source) {
  const normalized = source.replaceAll('\r\n', '\n')
  let result = replaceOnce(
    normalized,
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
      '    StrCpy $InstallerPath $INSTDIR',
      '    Call InstallerPreflight',
      '    ${If} $InstallerError != ""',
      '        MessageBox MB_OK|MB_ICONEXCLAMATION "$InstallerError$\\r$\\n$\\r$\\n$INSTDIR" /SD IDOK',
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

  // Extract locked upstream NSIS files and adapt only the EduWork fixed-path welcome/lifecycle seams.
  for (const name of UPSTREAM_NSIS_FILES) {
    const raw = await readLockedUpstreamFile(upstream, commit, `apps/desktop/installer/${name}`, gitCapture)
    let output = raw
    if (name === 'drawing.nsh') output = adaptDrawingNsh(raw)
    else if (name === 'pages.nsh') output = adaptPagesNsh(raw)
    else if (name === 'path.nsh') output = adaptPathNsh(raw)
    else if (name === 'lifecycle.nsh') output = adaptLifecycleNsh(raw)
    await writeFile(join(uiDir, name), output, 'utf8')
  }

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
