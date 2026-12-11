// Downloads, builds and verifies the locked macOS arm64 native inputs (Node
// runtime, private Python + Office wheels, OpenSSL, whisper.cpp), then installs
// them into the product's native resource directory. Requires a macOS arm64
// runner. The desktop executable is the product's Chromium, so unlike the older
// prepare-macos-release-inputs.ps1 this ships no browser.
//
// The work is split so the expensive half can be cached: `prepare` builds a
// self-contained native input tree whose only input is the native lock, and
// `install` copies that tree into a product. A product change therefore does not
// rebuild OpenSSL or whisper.cpp.
//
// One speech check cannot live in `prepare`: the pinned model comes from the
// product's own transcription catalog, which only exists once a product is
// installed. `install` compares the lock against that catalog instead, keeping
// `prepare` independent of any product.
import { chmod, readdir, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  capture, copyFileTo, copyTree, copyTreePreservingLinks, download, ensureDir, fullPath, isMacOS, isMainModule,
  pathExists, readJSON, run, sha256File, writeJSON, writeText,
} from './lib/build-util.mjs'
import { cachedCompile, compileKey } from './lib/native-compile-cache.mjs'

import { macosArchitecture } from './lib/macos-architecture.mjs'

const scriptRoot = dirname(fileURLToPath(import.meta.url))

// The one multilingual model the speech component ships. Both the URL and the
// hash are pinned: the hash is the integrity check, the url+id are what the
// product catalog is verified against at install time.
const SPEECH_MODEL = {
  id: 'whisper-tiny-q5_1',
  url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-tiny-q5_1.bin',
  sha256: '818710568da3ca15689e31a743197b520007872ff9576237bda97bd1b469c3d7',
}
const speechModelLock = () => ({ ...SPEECH_MODEL })
const WHISPER_MODEL_LICENSE = {
  url: 'https://raw.githubusercontent.com/openai/whisper/v20250625/LICENSE',
  sha256: 'b5d65a59060e68c4ff940e1eddfa6f94b2d68fdf58ed7f4dd57721c997e35e9d',
}

/** Read the pinned transcription catalog out of an installed product tree. */
async function readSpeechCatalog(node, product) {
  const catalogPath = join(product, 'd/node_modules/@eduwork/dsh-artifact-services/lib/transcription-components.js')
  if (!await pathExists(catalogPath)) throw new Error(`Transcription catalog is missing: ${catalogPath}`)
  return JSON.parse(await capture(node, [
    '--input-type=module', '-e',
    'import {pathToFileURL} from "node:url";const m=await import(pathToFileURL(process.argv[1]));console.log(JSON.stringify(m.getTranscriptionComponents()))',
    catalogPath,
  ]))
}

/**
 * Build the native input tree. Reads only `config/macos-native.lock.json` and
 * the pinned runtime manifests, so its result is reusable across products.
 */
export async function prepareMacosReleaseInputs({ output } = {}) {
  if (!isMacOS) throw new Error('macOS inputs require a native macOS runner')
  const target = macosArchitecture()
  const core = fullPath(join(scriptRoot, '..'))
  output = fullPath(output)
  if (await pathExists(output)) throw new Error('Use a new native input directory')
  await ensureDir(output)
  const lock = await readJSON(join(core, 'config/macos-native.lock.json'))
  const python = await readJSON(join(core, 'dsh-desktop/internal/productruntime/builtin/python-runtime-manifest.json'))
  const nodeLock = await readJSON(join(core, 'dsh-desktop/internal/productruntime/builtin/node-runtime-manifest.json'))
  if (!(lock.platforms ?? [lock.platform]).includes(target.platform)) throw new Error('macOS native lock targets another platform')
  const downloadAsset = async (asset, name, directory = output) => {
    if (!/^https:\/\//.test(asset.url ?? '') || !/^[a-f0-9]{64}$/.test(asset.sha256 ?? '')) {
      throw new Error('Downloads require HTTPS and a pinned SHA-256')
    }
    const file = join(directory, name)
    await ensureDir(directory)
    await download(asset.url, file, { sha256: asset.sha256 })
    return file
  }
  const extract = async (archive, directory) => {
    await ensureDir(directory)
    await run('tar', ['-xf', archive, '-C', directory, '--strip-components', '1'])
  }

  await extract(await downloadAsset(nodeLock.assets[target.runtimeKey], 'node.tar.gz'), join(output, 'node'))
  const node = join(output, 'node/bin/node')

  const pythonRoot = join(output, 'python')
  await extract(await downloadAsset(python.assets[target.runtimeKey], 'python.tar.gz'), pythonRoot)
  const pythonExe = join(pythonRoot, 'bin/python3')
  const wheels = []
  for (const packageEntry of python.environment.packages) {
    const asset = packageEntry.assets[target.runtimeKey] ?? packageEntry.assets.any
    const name = decodeURIComponent(new URL(asset.url).pathname.split('/').at(-1))
    wheels.push(await downloadAsset(asset, name, join(output, 'wheels')))
  }
  await run(pythonExe, ['-I', '-B', '-m', 'ensurepip', '--upgrade'])
  await run(pythonExe, ['-I', '-B', '-m', 'pip', 'install', '--no-index', '--no-deps', '--no-compile', '--no-cache-dir', '--disable-pip-version-check', ...wheels])
  // Prevent library imports from creating __pycache__ in the signed application.
  await writeText(join(output, 'office-python'), '#!/bin/sh\nexec "$(dirname "$0")/p/bin/python3" -B "$@"')
  await chmod(join(output, 'office-python'), 0o755)

  // Every download happens before the first compile. The model used to be
  // fetched last, so a network failure discarded several minutes of OpenSSL and
  // whisper.cpp builds that could not be reused.
  await extract(await downloadAsset(lock.openssl, 'openssl.tar.gz'), join(output, 'openssl-source'))
  await extract(await downloadAsset(lock.whisper, 'whisper.tar.gz'), join(output, 'whisper-source'))
  // The model is pinned here rather than read from a product, so this tree stays
  // reusable; `install` checks the same id against the product's catalog.
  const model = speechModelLock()
  await download(model.url, join(output, 'speech/model.bin'), { sha256: model.sha256 })
  await download(WHISPER_MODEL_LICENSE.url, join(output, 'licenses/LICENSE-whisper-model'), { sha256: WHISPER_MODEL_LICENSE.sha256 })

  const openssl = join(output, 'openssl')
  const buildEnv = { MACOSX_DEPLOYMENT_TARGET: '15.0' }
  const opensslSource = join(output, 'openssl-source')
  // The compile layers are cached by source + patch + target + tool versions, so
  // an unchanged OpenSSL or whisper.cpp is not rebuilt. Each entry is re-hashed
  // against its manifest on restore.
  await cachedCompile({
    key: await compileKey({
      name: `openssl-${target.platform}`,
      parts: { source: lock.openssl.sha256, target: target.opensslTarget, deploymentTarget: '15.0', prefix: 'no-tests' },
      tools: { perl: ['-v'], make: ['--version'], cc: ['--version'] },
    }),
    outputs: { openssl },
    label: `openssl ${lock.openssl.version}`,
    build: async (name, destination) => {
      await run('perl', ['./Configure', target.opensslTarget, `--prefix=${destination}`, '--libdir=lib', 'no-tests'], { cwd: opensslSource, env: buildEnv })
      await run('make', ['-j3'], { cwd: opensslSource, env: buildEnv })
      await run('make', ['install_sw'], { cwd: opensslSource, env: buildEnv })
    },
  })

  await cachedCompile({
    key: await compileKey({
      name: `whisper-cli-${target.platform}`,
      parts: { source: lock.whisper.sha256, arch: target.machoArch, deploymentTarget: '15.0', shared: 'OFF', metal: 'OFF', blas: 'OFF', native: 'OFF' },
      tools: { cmake: ['--version'], cc: ['--version'] },
    }),
    outputs: { 'whisper-cli': join(output, 'speech/whisper-cli') },
    label: `whisper.cpp ${lock.whisper.version}`,
    build: async (name, destination) => {
      await run('cmake', [
        '-S', join(output, 'whisper-source'), '-B', join(output, 'whisper-build'),
        '-DCMAKE_BUILD_TYPE=Release', `-DCMAKE_OSX_ARCHITECTURES=${target.machoArch}`, '-DCMAKE_OSX_DEPLOYMENT_TARGET=15.0', '-DBUILD_SHARED_LIBS=OFF',
        '-DGGML_METAL=OFF', '-DGGML_BLAS=OFF', '-DGGML_NATIVE=OFF', '-DWHISPER_BUILD_TESTS=OFF', '-DWHISPER_CURL=OFF',
      ], { env: buildEnv })
      await run('cmake', ['--build', join(output, 'whisper-build'), '--config', 'Release', '--target', 'whisper-cli', '--parallel', '3'], { env: buildEnv })
      await ensureDir(dirname(destination))
      await copyFileTo(join(output, 'whisper-build/bin/whisper-cli'), destination)
    },
  })
  await ensureDir(join(output, 'licenses'))
  await copyFileTo(join(output, 'whisper-source/LICENSE'), join(output, 'licenses/LICENSE-whisper.cpp'))
  await copyFileTo(join(opensslSource, 'LICENSE.txt'), join(output, 'licenses/LICENSE-OpenSSL'))

  const inputs = {
    schemaVersion: 1,
    node,
    openssl,
    platform: target.platform,
    whisperVersion: lock.whisper.version,
    speechModel: model,
    nativeLockSHA256: await sha256File(join(core, 'config/macos-native.lock.json')),
  }
  await writeJSON(join(output, 'inputs.json'), inputs)
  return inputs
}

/**
 * Install a prepared native input tree into a product and verify the pinned
 * speech component against it. The caller owns the destination paths, so a
 * re-entry replaces them instead of refusing to run.
 */
export async function installMacosReleaseInputs({ inputs, product } = {}) {
  product = fullPath(product)
  inputs = fullPath(inputs)
  const manifest = await readJSON(join(inputs, 'inputs.json'))
  if (!/^darwin-(arm64|x64)$/.test(manifest.platform ?? '')) throw new Error('Native inputs must declare their macOS architecture')
  const target = macosArchitecture(manifest.platform?.replace(/^darwin-/, ''))
  if (isMacOS && target.arch !== process.arch) throw new Error('Native inputs differ from the assembly architecture')
  // `node` is recorded as an absolute path inside the prepared tree.
  const node = manifest.node
  if (!node) throw new Error(`Native inputs record no node runtime: ${inputs}`)
  const catalog = await readSpeechCatalog(node, product)
  if (catalog.engine.version !== manifest.whisperVersion) {
    throw new Error('Whisper source differs from the shared speech protocol version')
  }
  const models = catalog.models.filter(model => model.id === manifest.speechModel.id)
  if (models.length !== 1) throw new Error('Expected one pinned multilingual transcription model')
  const model = models[0]
  if (model.url !== manifest.speechModel.url || model.sha256 !== manifest.speechModel.sha256) {
    throw new Error('The product transcription model differs from the pinned native input')
  }

  const resources = join(product, 'r')
  // The product tree is only ever appended to by one stage at a time, so
  // replacing the resource directories is a re-entry, not a conflict.
  await rm(resources, { recursive: true, force: true })
  await rm(join(product, 'desktop-resources.json'), { force: true })
  await ensureDir(resources)
  // The Python runtime ships versioned symlinks (python3 -> python3.12), so the
  // link-preserving copy is required; the link-rejecting one is for payloads
  // that must not depend on anything outside themselves.
  await copyTreePreservingLinks(join(inputs, 'python'), join(resources, 'p'))
  // The standalone interpreter links CPython statically and its extension
  // modules resolve symbols from it; the shared library only serves embedding.
  const embedding = (await readdir(join(resources, 'p/lib'))).filter(name => /^libpython\d+\.\d+\.dylib$/.test(name))
  if (embedding.length !== 1) throw new Error('Expected one CPython embedding library in the macOS Python runtime')
  await rm(join(resources, 'p/lib', embedding[0]))
  await copyFileTo(join(inputs, 'office-python'), join(resources, 'office-python'))
  await chmod(join(resources, 'office-python'), 0o755)
  await copyFileTo(join(inputs, 'speech/whisper-cli'), join(resources, 'a/whisper-cli'))
  await copyFileTo(join(inputs, 'speech/model.bin'), join(resources, 'a/model.bin'))
  await copyTree(join(inputs, 'licenses'), join(resources, 'licenses'))
  await writeJSON(join(product, 'desktop-resources.json'), {
    schemaVersion: 1,
    platform: target.platform,
    environment: {
      DSH_OFFICE_PYTHON: 'r/office-python',
      DSH_MEDIA_NODE_ENV: 'd',
    },
    pluginConfig: {
      'eduwork-artifact-services': {
        transcription: { local: { executablePath: 'r/a/whisper-cli', modelPath: 'r/a/model.bin' } },
      },
    },
  })
  return manifest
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
    await prepareMacosReleaseInputs({ output: values.output })
  } else if (values.product && values.input) {
    if (!await pathExists(join(fullPath(values.product), 'assembly.json'))) throw new Error('Product tree is not prepared')
    await installMacosReleaseInputs({ inputs: values.input, product: values.product })
  } else {
    throw new Error('Use --output <new native input dir>, or --product <dir> --input <native input dir>')
  }
}
