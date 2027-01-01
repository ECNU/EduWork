import { session } from 'electron'
import { DesktopHostProcess } from './eduwork-native-host-process.mjs'
import { removeLegacyHostCookies } from './web-document.mjs'
export { createDesktopSharedTextures } from './shared-texture/main.ts'

export function createHost(node, runtime, project, options, product) {
  return new DesktopHostProcess(node, runtime, project, options, product)
}

export async function authenticate(ready) {
  const { authenticationCookie, injections, url } = ready
  if (typeof authenticationCookie !== 'string' || !/^dsh-desktop-session=[A-Za-z0-9_-]{43}$/u.test(authenticationCookie)
    || !Array.isArray(injections) || url !== new URL(url).origin + '/') {
    throw new Error('Invalid Desktop Host authentication response')
  }
  await removeLegacyHostCookies(session.defaultSession.cookies, url)
  return authenticationCookie
}
