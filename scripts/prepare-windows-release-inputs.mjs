// Downloads and verifies the locked Windows x64 native inputs (private Python,
// Office wheels, Node runtime, CPU ASR engine, VS redistributables), then
// installs them into a product's native resource directory. Requires a Windows
// runner. Unlike the older prepare-windows-release-inputs.ps1 it ships no
// browser: the desktop executable is the product's Chromium.
//
// The work is split so the expensive half can be cached: `prepare` downloads,
// extracts and verifies everything into a self-contained input tree whose only
// inputs are the pinned runtime manifests and the reviewed source package, and
// `install` copies that tree into a product and checks it against the catalog
// the product actually ships.
import { readFileSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { mediaEnvironmentRelativePath } from '../dsh-host/dsh-compatibility.mjs'
import {
  capture, copyFileTo, download, ensureDir, fullPath, isFile, isMainModule, isWindows,
  pathExists, readJSON, run, sha256File, writeJSON, writeText,
} from './lib/build-util.mjs'
import { prepareDesktopResources } from './prepare-desktop-resources.mjs'
import { readPEResources } from './lib/windows-pe.mjs'

const scriptRoot = dirname(fileURLToPath(import.meta.url))
const WINDOWS_LICENSES_LOCK_PATH = join(scriptRoot, '..', 'config', 'windows-native-licenses.lock.json')

function validateLicenseEntry(entry, label) {
  if (!entry || typeof entry.url !== 'string' || !/^https:\/\//.test(entry.url)
    || typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
    throw new Error(`Invalid Windows native license entry (${label}): requires HTTPS URL and 64-hex SHA-256`)
  }
}

function loadWindowsLicensesLock(lockPath = WINDOWS_LICENSES_LOCK_PATH) {
  const lock = JSON.parse(readFileSync(lockPath, 'utf8').replace(/^\uFEFF/, ''))
  if (lock?.schemaVersion !== 1 || !lock.whisper || typeof lock.whisper !== 'object' || Array.isArray(lock.whisper) || !lock.model) {
    throw new Error(`Invalid Windows native licenses lock: ${lockPath}`)
  }
  validateLicenseEntry(lock.model, 'model')
  const versions = Object.entries(lock.whisper)
  if (!versions.length) throw new Error(`Invalid Windows native licenses lock: ${lockPath}`)
  for (const [version, entry] of versions) validateLicenseEntry(entry, `whisper.${version}`)
  return lock
}

export function pinnedWindowsLicenses(asrEngineVersion, lockPath = WINDOWS_LICENSES_LOCK_PATH) {
  const licenses = loadWindowsLicensesLock(lockPath)
  const whisper = licenses.whisper[asrEngineVersion]
  if (!whisper) throw new Error(`Add a pinned whisper.cpp license hash for ${asrEngineVersion}`)
  return { whisper, model: licenses.model }
}

export async function installVerifiedWindowsLicenses({ preparedDirectory, noticesDirectory, asrEngineVersion }) {
  const pinned = pinnedWindowsLicenses(asrEngineVersion)
  await ensureDir(noticesDirectory)
  const pairs = [
    ['LICENSE-whisper.cpp', pinned.whisper],
    ['LICENSE-whisper-model', pinned.model],
  ]
  const preparedExists = await Promise.all(pairs.map(([name]) => isFile(join(preparedDirectory, name))))
  if (preparedExists.every(Boolean)) {
    for (const [name, contract] of pairs) {
      const source = join(preparedDirectory, name)
      const actual = await sha256File(source)
      if (actual !== contract.sha256) throw new Error(`Prepared license hash mismatch: ${name} (${actual})`)
      await copyFileTo(source, join(noticesDirectory, name))
    }
    return
  }
  for (const [name, contract] of pairs) {
    await download(contract.url, join(noticesDirectory, name), { sha256: contract.sha256 })
  }
}

async function findFiles(root, name) {
  const wanted = name.toLowerCase()
  const found = []
  const walk = async directory => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) await walk(path)
      else if (entry.isFile() && entry.name.toLowerCase() === wanted) found.push(path)
    }
  }
  await walk(root)
  return found
}

export function assetFilePath(asset, directory) {
  return join(directory, decodeURIComponent(new URL(asset.url).pathname.split('/').at(-1)))
}

async function downloadAsset(asset, directory) {
  if (!/^https:\/\//.test(asset.url ?? '') || !/^[a-f0-9]{64}$/.test(asset.sha256 ?? '')) {
    throw new Error('Downloads require HTTPS and a pinned SHA-256')
  }
  const file = assetFilePath(asset, directory)
  console.log(`Downloading ${basename(file)}`)
  await download(asset.url, file, { sha256: asset.sha256 })
  return file
}

async function extract(archive, directory) {
  await ensureDir(directory)
  await run('tar.exe', ['-xf', archive, '-C', directory])
}

// Check the Microsoft signature with the Windows SDK tool and read the file
// version from the PE resource. Neither step requires PowerShell.
async function findSignTool() {
  const bin = join(process.env.WindowsSdkDir ?? join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Windows Kits/10'), 'bin')
  const versions = (await readdir(bin, { withFileTypes: true })).filter(entry => entry.isDirectory())
    .map(entry => entry.name).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
  for (const version of versions) {
    const candidate = join(bin, version, 'x64/signtool.exe')
    if (await isFile(candidate)) return candidate
  }
  throw new Error(`Windows SDK x64 signtool.exe is missing under ${bin}`)
}

export async function verifyMicrosoftSignature(file) {
  const output = await capture(await findSignTool(), ['verify', '/pa', '/v', file])
  const chain = output.match(/Signing Certificate Chain:([\s\S]*?)(?:Timestamp Verified by|Successfully verified|$)/)?.[1] ?? ''
  const signer = [...chain.matchAll(/Issued to:\s*([^\r\n]+)/g)].at(-1)?.[1]?.trim()
  if (!['Microsoft Windows Software Compatibility Publisher', 'Microsoft Corporation'].includes(signer)) {
    throw new Error(`Unverified Microsoft DLL signer: ${basename(file)} (${signer ?? 'missing'})`)
  }
  const { library, resources } = await readPEResources(file, { ignoreCert: true })
  const versions = library.Resource.VersionInfo.fromEntries(resources.entries)
  if (versions.length !== 1) throw new Error(`Missing DLL version resource: ${basename(file)}`)
  const values = versions[0].getAllLanguagesForStringValues().map(lang => versions[0].getStringValues(lang))
  const fileVersion = values.find(value => value.CompanyName === 'Microsoft Corporation')?.FileVersion
  if (!/^\d+(?:\.\d+){3}$/.test(fileVersion ?? '')) throw new Error(`Invalid Microsoft DLL version: ${basename(file)}`)
  return fileVersion
}

/**
 * Read the pinned transcription catalog from the reviewed source package. The
 * installed product ships the same module, so `install` can compare the two;
 * `prepare` must not depend on a product.
 */
async function sourceTranscriptionCatalog(core, node) {
  const catalogPath = join(core, 'packages/dsh-knowledge-studio/packages/artifact-services/lib/transcription-components.js')
  if (!await isFile(catalogPath)) throw new Error(`Transcription catalog is missing: ${catalogPath}`)
  return JSON.parse(await capture(node, [
    '--input-type=module', '-e',
    'import {pathToFileURL} from "node:url"; const m=await import(pathToFileURL(process.argv[1])); console.log(JSON.stringify(m.getTranscriptionComponents()))',
    catalogPath,
  ]))
}

/**
 * Build the native input tree. Reads the pinned runtime manifests and the
 * reviewed source transcription catalog, never a product, so its result is
 * reusable across products and candidates.
 */
export async function prepareWindowsReleaseInputs({ output } = {}) {
  if (!isWindows) throw new Error('Windows x64 inputs require a Windows runner')
  const core = fullPath(join(scriptRoot, '..'))
  output = fullPath(output)
  if (await pathExists(output)) throw new Error('Use a new input directory')
  await ensureDir(output)
  const python = await readJSON(join(core, 'dsh-desktop/internal/productruntime/builtin/python-runtime-manifest.json'))
  const nodeLock = await readJSON(join(core, 'dsh-desktop/internal/productruntime/builtin/node-runtime-manifest.json'))
  const downloads = join(output, 'downloads')
  const pythonArchive = await downloadAsset(python.assets['windows-amd64'], downloads)
  const wheelRoot = join(output, 'wheels')
  for (const packageEntry of python.environment.packages) {
    await downloadAsset(packageEntry.assets['windows-amd64'] ?? packageEntry.assets.any, wheelRoot)
  }
  const nodeAsset = nodeLock.assets['windows-amd64']
  const nodeArchive = await downloadAsset(nodeAsset, downloads)
  await extract(nodeArchive, join(output, 'node'))
  const node = join(output, `node/${nodeAsset.archiveRoot}/node.exe`)

  const catalog = await sourceTranscriptionCatalog(core, node)
  const asrAssets = catalog.engine.binaries.filter(binary => binary.platform === 'win32' && binary.arch === 'x64')
  const models = catalog.models.filter(model => model.id === 'whisper-tiny-q5_1')
  if (asrAssets.length !== 1 || models.length !== 1) throw new Error('Expected one pinned CPU ASR engine and multilingual tiny model')
  const { whisper: whisperLicense, model: modelLicense } = pinnedWindowsLicenses(catalog.engine.version)
  const licenses = join(output, 'licenses')
  await download(whisperLicense.url, join(licenses, 'LICENSE-whisper.cpp'), { sha256: whisperLicense.sha256 })
  await download(modelLicense.url, join(licenses, 'LICENSE-whisper-model'), { sha256: modelLicense.sha256 })
  const asrArchive = await downloadAsset(asrAssets[0], downloads)
  const asrModel = await downloadAsset(models[0], downloads)
  await extract(asrArchive, join(output, 'whisper'))
  const asr = await findFiles(join(output, 'whisper'), 'whisper-cli.exe')
  if (asr.length !== 1) throw new Error('Expected one whisper-cli executable')

  // Read only the Visual Studio Redist directory, never the build machine's
  // System32 DLLs.
  const vswhere = join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft Visual Studio/Installer/vswhere.exe')
  const vs = (await capture(vswhere, ['-latest', '-products', '*', '-property', 'installationPath'])).trim()
  if (!vs) throw new Error('Visual Studio redistributable source is unavailable')
  const redistRoot = join(vs, 'VC/Redist/MSVC')
  const versions = (await readdir(redistRoot, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && /^\d+\.\d+\.\d+$/.test(entry.name))
    .map(entry => entry.name)
    .sort((a, b) => {
      const left = a.split('.').map(Number)
      const right = b.split('.').map(Number)
      return (right[0] - left[0]) || (right[1] - left[1]) || (right[2] - left[2])
    })
  if (!versions.length) throw new Error('No versioned Visual Studio redistributables')
  const vcVersion = versions[0]
  const vcRoot = join(redistRoot, vcVersion, 'x64')
  const vcOutput = join(output, 'vc-redist')
  await ensureDir(vcOutput)
  const vcFiles = {}
  for (const name of ['msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll', 'vcomp140.dll']) {
    const candidates = await findFiles(vcRoot, name)
    if (candidates.length !== 1) throw new Error(`Expected one x64 VS redistributable: ${name}`)
    const fileVersion = await verifyMicrosoftSignature(candidates[0])
    await copyFileTo(candidates[0], join(vcOutput, name))
    vcFiles[name] = { version: fileVersion, sha256: await sha256File(candidates[0]) }
  }

  const inputs = {
    schemaVersion: 1,
    node,
    vcRedist: vcFiles,
    vcVersion,
    asrSHA256: asrAssets[0].sha256,
    modelSHA256: models[0].sha256,
    asrEngineVersion: catalog.engine.version,
  }
  await writeJSON(join(output, 'inputs.json'), inputs)
  return inputs
}

/**
 * Install a prepared native input tree into a product and verify it against the
 * catalog the product ships. The product's resource directory is replaced, so a
 * re-entry is an update rather than a conflict.
 */
export async function installWindowsReleaseInputs({ inputs, product } = {}) {
  if (!isWindows) throw new Error('Windows x64 inputs require a Windows runner')
  inputs = fullPath(inputs)
  product = fullPath(product)
  const manifest = await readJSON(join(inputs, 'inputs.json'))
  const node = manifest.node
  if (!node) throw new Error(`Native inputs record no node runtime: ${inputs}`)
  const pythonManifest = await readJSON(join(scriptRoot, '../dsh-desktop/internal/productruntime/builtin/python-runtime-manifest.json'))
  const pythonAsset = pythonManifest.assets['windows-amd64']
  const pythonArchive = assetFilePath(pythonAsset, join(inputs, 'downloads'))
  let catalog
  try {
    catalog = JSON.parse(await capture(node, [
      '--input-type=module', '-e',
      'import {pathToFileURL} from "node:url"; const m=await import(pathToFileURL(process.argv[1])); console.log(JSON.stringify(m.getTranscriptionComponents()))',
      join(product, 'd/node_modules/@eduwork/dsh-artifact-services/lib/transcription-components.js'),
    ]))
  } catch {
    throw new Error(`Transcription catalog is missing from ${product}`)
  }
  if (catalog.engine.version !== manifest.asrEngineVersion) {
    throw new Error('Whisper source differs from the shared speech protocol version')
  }
  const models = catalog.models.filter(model => model.id === 'whisper-tiny-q5_1')
  if (models.length !== 1 || models[0].sha256 !== manifest.modelSHA256) {
    throw new Error('The product transcription model differs from the pinned native input')
  }
  const identity = await readJSON(join(product, 'assembly.json'))

  const { rm } = await import('node:fs/promises')
  const resourceRoot = join(product, 'r')
  await rm(resourceRoot, { recursive: true, force: true })
  await rm(join(product, 'desktop-resources.json'), { force: true })
  await prepareDesktopResources({
    outputRoot: product,
    mediaEnvironmentRelativePath: mediaEnvironmentRelativePath(identity),
    pythonArchive,
    pythonWheelRoot: join(inputs, 'wheels'),
    asrSource: dirname((await findFiles(join(inputs, 'whisper'), 'whisper-cli.exe'))[0]),
    asrModel: await findOne(join(inputs, 'downloads'), models[0].filename ?? 'ggml-tiny-q5_1.bin'),
    vcRedistSource: join(inputs, 'vc-redist'),
  })
  const notices = join(product, 'r/licenses')
  await installVerifiedWindowsLicenses({
    preparedDirectory: join(inputs, 'licenses'),
    noticesDirectory: notices,
    asrEngineVersion: manifest.asrEngineVersion,
  })
  await writeText(join(notices, 'NATIVE-COMPONENTS.txt'), [
    'Python: python-build-standalone; license files retained inside r/p.',
    'Office wheels: dist-info licenses retained inside r/v/Lib/site-packages.',
    `Whisper.cpp ${manifest.asrEngineVersion} and Whisper tiny q5_1: MIT, licenses in this directory.`,
    `Microsoft Visual C++ redistributable DLLs: Visual Studio ${manifest.vcVersion}, x64 Redist directory, Microsoft Authenticode verified.`,
    'Redistribution list: https://learn.microsoft.com/visualstudio/releases/2022/redistribution',
    'Redistribution terms: https://visualstudio.microsoft.com/license-terms/vs2022-cruntime/',
  ].join('\n'))
  return manifest
}

async function findOne(root, name) {
  const matches = await findFiles(root, name)
  if (matches.length !== 1) throw new Error(`Expected one prepared file: ${name}`)
  return matches[0]
}

if (isMainModule(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      product: { type: 'string' },
      input: { type: 'string' },
      output: { type: 'string' },
    },
  })
  if (values.output) {
    await prepareWindowsReleaseInputs({ output: values.output })
  } else if (values.product && values.input) {
    await installWindowsReleaseInputs({ inputs: values.input, product: values.product })
  } else {
    throw new Error('Use --output <new native input dir>, or --product <dir> --input <native input dir>')
  }
}
