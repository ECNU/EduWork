import { webSmoke } from '../lib/dsh-web-smoke.mjs'
import { checkPlugin, verifyRuntime } from './check.mjs'

await webSmoke({ checkPlugin, verifyRuntime })
