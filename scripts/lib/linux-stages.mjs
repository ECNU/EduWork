// Linux x64 AppImage stages for isolated builds and optional public releases.
import { join } from 'node:path'
import { ensureDir, readJSON, sha256File, writeJSON } from './build-util.mjs'
import { stage } from './stage-runner.mjs'
import { assembleLinux } from '../../dsh-electron/scripts/assemble-linux.mjs'
import { packageLinuxAppImage } from '../package-linux-appimage.mjs'
import { prepareLinuxReleaseInputs } from '../prepare-linux-release-inputs.mjs'
import { acceptLinuxAppImage, assertLinuxAcceptance } from '../accept-linux-appimage.mjs'

export function linuxStages({ coreRoot, receiptBase }) {
  return [
    stage({
      name: 'native-inputs', description: 'Linux x64 Node runtime', outputs: ['inputs'],
      inputs: async () => ({ node: await sha256File(join(coreRoot, 'dsh-desktop/internal/productruntime/builtin/node-runtime-manifest.json')) }),
      run: async workspace => { await prepareLinuxReleaseInputs({ output: workspace.resolvePath('inputs') }) },
    }),
    stage({
      name: 'desktop', description: 'Linux Electron candidate and AppImage',
      requires: ['shell', 'electron', 'product', 'native-inputs'], outputs: ['desktop'],
      run: async workspace => {
        const inputs = await readJSON(workspace.resolvePath('inputs/inputs.json'))
        const candidate = workspace.resolvePath('desktop/candidate')
        await assembleLinux({ releaseChecks: Boolean(receiptBase.releaseNotes || workspace.parameters.linuxUpdateCandidate), product: workspace.resolvePath('product'), shellBuild: workspace.resolvePath('shell'), electronRuntime: workspace.resolvePath('electron/runtime'), output: candidate, version: workspace.parameters.version, node: inputs.node })
        const packaged = await packageLinuxAppImage({ candidate, output: workspace.resolvePath(`desktop/${workspace.parameters.edition}-${workspace.parameters.version}-linux-x86_64.AppImage`), cacheRoot: workspace.parameters.cacheRoot, stagingRoot: workspace.resolvePath('appimage-staging') })
        await writeJSON(workspace.resolvePath('desktop/package.json'), packaged)
      },
    }),
    stage({
      name: 'accept', description: 'Final AppImage sandbox, Host and first-run acceptance',
      // Profiles can contain Unix sockets; only reports are checkpoint artifacts.
      requires: ['desktop'], outputs: ['acceptance/result.json', 'evidence-public/linux-appimage-acceptance.json'],
      clean: ['acceptance'],
      run: async workspace => {
        const packaged = await readJSON(workspace.resolvePath('desktop/package.json'))
        const output = workspace.resolvePath('acceptance')
        try {
          await acceptLinuxAppImage({ releaseChecks: Boolean(receiptBase.releaseNotes || workspace.parameters.linuxUpdateCandidate), appimage: packaged.output, product: workspace.resolvePath('desktop/candidate/resources/product'),
            output, coreRoot, sourceIdentity: receiptBase.sourceIdentity,
            upgradeHash: workspace.parameters.linuxUpdateCandidate ? process.env.EDUWORK_LINUX_UPGRADE_SHA256 : undefined })
        } finally {
          const result = await readJSON(join(output, 'result.json')).catch(() => ({ passed: false, error: 'Acceptance environment failed before producing a report.' }))
          await ensureDir(workspace.resolvePath('evidence-public'))
          await writeJSON(workspace.resolvePath('evidence-public/linux-appimage-acceptance.json'), result)
        }
      },
    }),
    stage({
      name: 'publish', description: 'Linux AppImage receipt', requires: ['desktop', 'accept'], outputs: ['publish'],
      run: async workspace => {
        const packaged = await readJSON(workspace.resolvePath('desktop/package.json'))
        const acceptance = await readJSON(workspace.resolvePath('acceptance/result.json'))
        assertLinuxAcceptance(acceptance, packaged, receiptBase.sourceIdentity)
        if (await sha256File(packaged.output) !== packaged.sha256) throw new Error('AppImage changed after acceptance')
        const release = await readJSON(workspace.resolvePath('desktop/candidate/release.json'))
        const publish = workspace.resolvePath('publish')
        const { copyFile } = await import('node:fs/promises')
        await import('./build-util.mjs').then(({ ensureDir }) => ensureDir(publish))
        await copyFile(packaged.output, join(publish, packaged.output.split(/[\\/]/).at(-1)))
        await copyFile(`${packaged.output}.sha256`, join(publish, packaged.output.split(/[\\/]/).at(-1) + '.sha256'))
        if (receiptBase.releaseNotes) {
          const config = await readJSON(workspace.resolvePath('desktop/candidate/resources/app/eduwork.desktop.json'))
          if (!config.linuxReleaseChecks || !config.linuxAppImageUpdates || config.sourceAlpha ||
            release.automaticUpdates !== true || release.appImageProvider !== 'github' ||
            release.dshVersion !== receiptBase.dshVersion || release.dshCommit !== receiptBase.dshCommit)
            throw Error('Linux candidate has unexpected update or DSH identity')
          await copyFile(join(coreRoot, receiptBase.releaseNotes.file), join(publish, 'RELEASE-NOTES.md'))
        }
        await writeJSON(join(publish, 'release-receipt.json'), { ...receiptBase, passed: true, checks: { appimage: 'passed', linuxStartup: 'passed' }, acceptance, asset: { name: packaged.output.split(/[\\/]/).at(-1), bytes: packaged.bytes, sha256: packaged.sha256 },
          automaticUpdates: release.automaticUpdates, softwareAutoUpdate: release.automaticUpdates, appImageProvider: release.appImageProvider,
          platform: 'linux-x86_64', productName: release.productName })
      },
    }),
  ]
}
