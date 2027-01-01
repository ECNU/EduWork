import { DesktopHostProcess } from './eduwork-native-host-process.mjs'
import { authenticateWebHost } from './web-document.mjs'
export const createDesktopSharedTextures = undefined

export function createHost(node, runtime, project, options, product) {
  return new DesktopHostProcess(node, runtime, project, options.inspectPort, options.environment,
    options.onFailure, undefined, options.packageManager, undefined, product)
}

export function authenticate(ready) {
  return authenticateWebHost(ready.url)
}
