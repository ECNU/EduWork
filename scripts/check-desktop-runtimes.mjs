import { assertPinnedNodeVersion, assertWindowsRuntimeLayout } from './lib/node-runtime-contract.mjs'
import { detectMacosAppHardenedRuntime, verifyMacosDesktopRuntimeEntitlements } from './lib/macos-runtime-entitlements.mjs'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { prepareNativeResources } from '../dsh-host/native-resources.mjs'
import { productRuntimeRelativePath } from '../dsh-host/runtime-layout.mjs'

// Run against an extracted release, without downloads, model calls or user data.
const positional = []
let cliRequireHardenedRuntime = false
let cliArch
let cliNodeRuntime
for (let index = 2; index < process.argv.length; index += 1) {
  const arg = process.argv[index]
  if (arg === '--require-hardened-runtime') {
    cliRequireHardenedRuntime = true
  } else if (arg === '--arch') {
    cliArch = process.argv[++index]
    assert.ok(cliArch, '--arch requires a value (arm64 or x64)')
  } else if (arg.startsWith('--arch=')) {
    cliArch = arg.slice('--arch='.length)
  } else if (arg === '--node-runtime') {
    cliNodeRuntime = process.argv[++index]
    assert.ok(cliNodeRuntime, '--node-runtime requires a value (electron or standalone)')
  } else if (arg.startsWith('--node-runtime=')) {
    cliNodeRuntime = arg.slice('--node-runtime='.length)
  } else {
    positional.push(arg)
  }
}
assert.ok(positional[0], 'Usage: node scripts/check-desktop-runtimes.mjs <desktop-path> [output-json] [--require-hardened-runtime] [--arch arm64|x64] [--node-runtime electron|standalone]')
const desktop = resolve(positional[0])
const outputPath = positional[1]
const mac = process.platform === 'darwin'
const resources = join(desktop, mac ? 'Contents/Resources' : 'resources')
const appRoot = join(resources, 'app')
const desktopConfig = JSON.parse(await readFile(join(appRoot, 'eduwork.desktop.json'), 'utf8'))
const product = join(resources, 'product')
const productIdentity = JSON.parse(await readFile(join(product, 'assembly.json'), 'utf8'))
const runtimeRel = productRuntimeRelativePath(productIdentity)
const native = await prepareNativeResources({ product })
const { pluginConfig } = native
assert.ok(native.environment.DSH_OFFICE_PYTHON, 'Offline native resources are required')
const electronExecutable = join(desktop, mac ? 'Contents/MacOS/Electron' : 'EduWork-Electron.exe')
let node = resolve(appRoot, desktopConfig.node ?? (mac ? '../runtime/node' : '../runtime/node.exe'))
let nodeBin = desktopConfig.nodeBin ? resolve(appRoot, desktopConfig.nodeBin) : dirname(node)
let electronNode = false
// The desktop executable itself serves as Chromium (automation-browser.mjs).
// When Windows runs the Host in Electron's built-in Node mode, EduWork-Browser.exe
// strips ELECTRON_RUN_AS_NODE before forwarding to EduWork-Electron.exe.
let browserPath = desktopConfig.browser ? resolve(appRoot, desktopConfig.browser) : electronExecutable
if (!mac) {
  const layout = await assertWindowsRuntimeLayout({
    desktop,
    resources,
    appRoot,
    desktopConfig,
    mode: cliNodeRuntime ?? 'electron',
  })
  electronNode = layout.electronNode
  node = layout.node
  nodeBin = layout.nodeBin
  browserPath = layout.browserPath
}
const environment = {
  ...native.environment,
  DSH_MEDIA_BROWSER: browserPath,
  ...(electronNode ? { DSH_OFFICE_NODE: join(nodeBin, 'node.cmd') } : {}),
}
const run = async (executable, args, extraEnv) => promisify(execFile)(executable, args, {
  windowsHide: true,
  timeout: 30_000,
  encoding: 'utf8',
  ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
})
const nodeEnv = electronNode ? { ELECTRON_RUN_AS_NODE: '1' } : undefined
const nodeVersion = (await run(node, ['--version'], nodeEnv)).stdout.trim()
assertPinnedNodeVersion(nodeVersion, 'Extracted desktop Node.js')
const nodeArch = (await run(node, ['-p', 'process.arch'], nodeEnv)).stdout.trim()
const targetArch = cliArch ?? nodeArch
assert.equal(nodeArch, cliArch ?? process.arch, 'Bundled Node architecture')
// Load native modules through the packaged Node even for cross-architecture checks.
let frameNatives
if (productIdentity.dshVersion?.startsWith('0.3.') && (mac || process.platform === 'win32')) {
  const physicalRuntime = join(product, runtimeRel === 'app.asar/dsh' ? 'app.asar.unpacked/dsh' : runtimeRel)
  const probe = join(import.meta.dirname, '../dsh-electron/scripts/frame-natives.mjs')
  frameNatives = JSON.parse((await run(node, [probe, 'check', appRoot, physicalRuntime], nodeEnv)).stdout)
  assert.equal(frameNatives.platform, process.platform + '-' + targetArch)
}
if (electronNode) {
  const shim = join(nodeBin, 'node.cmd')
  const shimVersion = (await run(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'call', shim, '--version'], {
    DSH_DESKTOP_NODE_EXECUTABLE: node,
  })).stdout.trim()
  assert.equal(shimVersion, nodeVersion, 'Bundled node.cmd wrapper must forward to Electron Node mode')
}

// Do not let the CI machine's installed browser or a maintainer override mask
// a missing connection between the product resource manifest and its tools.
for (const key of Object.keys(process.env)) {
  if (/^(EDUWORK_BROWSER_EXECUTABLE|CHATECNU_WORK_BROWSER_EXECUTABLE|ECNU_AGENT_REMOTION_BROWSER|DSH_MEDIA_BROWSER|ProgramFiles|ProgramFiles\(x86\)|LOCALAPPDATA)$/i.test(key)) delete process.env[key]
}
Object.assign(process.env, environment)
const modules = join(product, runtimeRel, 'node_modules')
const load = path => import(pathToFileURL(join(modules, path)))
// Verify Studio source locations from the extracted package, without a user workspace.
const { parseDocument } = await load('@eduwork/dsh-knowledge-studio/lib/parser.js')
const studio = parseDocument({ path: '课程/笔记.md', text: '# 研究\n学习资料' })
const source = studio.sections[0].chunks[0]
assert.deepEqual([studio.path, source.lineStart, source.content], ['课程/笔记.md', 2, '学习资料'])
const { browserExecutable } = await load('@chatecnu-work/dsh-tool-browser/lib/core.js')
assert.equal(await realpath(browserExecutable()), await realpath(environment.DSH_MEDIA_BROWSER), 'Search must select the desktop executable without system browsers')
const { chromium } = await load('playwright-core/index.mjs')
const browser = await chromium.launch({ executablePath: browserExecutable(), headless: true })
let browserVersion
try {
  browserVersion = browser.version()
  const page = await browser.newPage()
  await page.setContent('<title>EduWork runtime</title><main>Bundled Chromium ready</main>')
  assert.equal(await page.title(), 'EduWork runtime')
  assert.equal(await page.locator('main').innerText(), 'Bundled Chromium ready')
  assert.equal((await page.pdf()).subarray(0, 5).toString(), '%PDF-')
} finally { await browser.close() }

const python = JSON.parse((await run(environment.DSH_OFFICE_PYTHON, ['-I', '-X', 'utf8', '-c', 'import json,sys,docx,pptx,openpyxl,xlsxwriter,pypdf,reportlab,PIL,lxml.etree; print(json.dumps({"version":sys.version.split()[0],"imports":["docx","pptx","openpyxl","xlsxwriter","pypdf","reportlab","PIL","lxml.etree"]}))'])).stdout)
const outerHardenedRuntime = mac
  ? await detectMacosAppHardenedRuntime({ app: desktop })
  : undefined
const requireHardenedRuntime = mac
  ? Boolean(cliRequireHardenedRuntime || process.env.EDUWORK_REQUIRE_HARDENED_RUNTIME === '1' || outerHardenedRuntime)
  : undefined
const macosRuntimeEntitlements = mac
  ? await verifyMacosDesktopRuntimeEntitlements({ app: desktop, arch: targetArch, requireHardenedRuntime })
  : undefined
const { convertOfficeFile, officialOfficeProvider } = await load('@eduwork/dsh-artifact-services/lib/official-office.js')
assert.ok(officialOfficeProvider(environment), 'Official Office skill provider must register under the packaged Node runtime')
const officeWork = await realpath(await mkdtemp(join(tmpdir(), 'eduwork-office-runtime-')))
let office
try {
  const officeSamples = [
    {
      format: 'docx',
      script: 'import docx, sys; doc = docx.Document(); doc.add_paragraph("EduWork Office runtime check"); doc.save(sys.argv[1])',
    },
    {
      format: 'xlsx',
      script: 'import openpyxl, sys; wb = openpyxl.Workbook(); ws = wb.active; ws["A1"] = "EduWork Office runtime check"; wb.save(sys.argv[1])',
    },
    {
      format: 'pptx',
      script: 'import pptx, sys; prs = pptx.Presentation(); slide = prs.slides.add_slide(prs.slide_layouts[5]); slide.shapes.add_textbox(pptx.util.Inches(1), pptx.util.Inches(1), pptx.util.Inches(6), pptx.util.Inches(1)).text = "EduWork Office runtime check"; prs.save(sys.argv[1])',
    },
  ]
  const formats = {}
  for (const sample of officeSamples) {
    const officeInput = join(officeWork, `runtime-smoke.${sample.format}`)
    const officeOutput = join(officeWork, `runtime-smoke-${sample.format}.pdf`)
    await run(environment.DSH_OFFICE_PYTHON, ['-B', '-I', '-X', 'utf8', '-c', sample.script, officeInput])
    const conversion = await convertOfficeFile({ inputPath: officeInput, outputPath: officeOutput, environment })
    assert.equal(conversion.provider, 'dsh-libreoffice-kit', `${sample.format} must convert via dsh-libreoffice-kit`)
    assert.equal(conversion.backend, 'native', `Bundled Office converter must use the native LibreOffice backend for ${sample.format}`)
    const pdfBytes = await readFile(officeOutput)
    assert.ok(pdfBytes.length > 0, `Office ${sample.format} conversion produced an empty PDF`)
    assert.equal(pdfBytes.subarray(0, 5).toString('latin1'), '%PDF-', `Office ${sample.format} conversion did not produce a valid PDF header`)
    formats[sample.format] = { pdfBytes: pdfBytes.length }
  }
  office = {
    provider: 'dsh-libreoffice-kit',
    backend: 'native',
    pdfBytes: formats.docx.pdfBytes,
    formats,
    ...(macosRuntimeEntitlements ? { outerHardenedRuntime, requireHardenedRuntime, macosRuntimeEntitlements } : {}),
  }
} finally {
  await rm(officeWork, { recursive: true, force: true })
}
const { createMediaRuntime, getMediaFFmpegPath } = await load('@eduwork/dsh-artifact-services/lib/runtime.js')
const runtime = await createMediaRuntime({ environment })
assert.equal(await realpath(runtime.browserExecutable), await realpath(browserExecutable()))
const ffmpeg = await getMediaFFmpegPath({ runtime })
const ffmpegVersion = (await run(ffmpeg, ['-version'])).stdout.split(/\r?\n/)[0]
assert.match(ffmpegVersion, /^ffmpeg version /)
const asr = pluginConfig['eduwork-artifact-services']?.transcription?.local
assert.ok(asr, 'Offline transcription configuration is required')
assert.ok((await stat(asr.modelPath)).size > 1_000_000, 'Offline transcription model is missing or truncated')
const help = await run(asr.executablePath, ['--help'])
assert.match(help.stdout + help.stderr, /usage:/i)
const result = { passed: true, node: nodeVersion, browser: browserVersion, browserWithoutSystemInstallation: true, python, office, frameNatives, ffmpeg: ffmpegVersion, transcription: 'engine starts; bundled model present' }
if (outputPath) await writeFile(resolve(outputPath), JSON.stringify(result, null, 2) + '\n')
console.log(JSON.stringify(result, null, 2))
