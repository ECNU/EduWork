import { installWindowsDirectoryInstaller } from './windows-directory-installer.mjs'

const builderCli = process.env.EDUWORK_ELECTRON_BUILDER_CLI
const staging = process.env.EDUWORK_INSTALLER_STAGING
const uiDir = process.env.EDUWORK_INSTALLER_UI_DIR || ''
if (!builderCli || !staging) throw new Error('Directory installer requires the builder CLI and installer staging paths')
installWindowsDirectoryInstaller({ builderCli, staging, uiDir })
