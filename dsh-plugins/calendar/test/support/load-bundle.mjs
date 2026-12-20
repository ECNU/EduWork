// The test bundle and its renderer share the plugin's locked React.
// DSH services and zod must come from the selected Host, even if installed locally.
import { createRequire, registerHooks } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const runtime = process.env.EDUWORK_TEST_RUNTIME
if (runtime) {
  const parentURL = pathToFileURL(join(runtime, 'package.json')).href
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'zod' || specifier.startsWith('@deepseek-ai/')) {
        return next(specifier, { ...context, parentURL })
      }
      return next(specifier, context)
    },
  })
}

export const require = createRequire(import.meta.url)
export const load = name => import(name)
export const loadBundle = () => require('../.render/calendar-panel.cjs')
