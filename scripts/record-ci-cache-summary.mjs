import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

export function buildCiCacheSummary(env = process.env) {
  const fallbackOutcome = env.CACHE_SAVE_STEP_OUTCOME || 'skipped'
  const outcome = value => value || fallbackOutcome
  return {
    downloads: {
      key: env.DOWNLOADS_KEY ?? '',
      cacheHit: env.DOWNLOADS_HIT === 'true',
      saveOutcome: outcome(env.DOWNLOADS_SAVE_OUTCOME),
    },
    native: {
      key: env.NATIVE_KEY ?? '',
      cacheHit: env.NATIVE_HIT === 'true',
      saveOutcome: outcome(env.NATIVE_SAVE_OUTCOME),
    },
    npmRuntime: {
      key: env.NPM_RUNTIME_KEY ?? '',
      cacheHit: env.NPM_RUNTIME_HIT === 'true',
      saveOutcome: outcome(env.NPM_RUNTIME_SAVE_OUTCOME),
    },
    dshSourceNpm: {
      key: env.DSH_SOURCE_NPM_KEY ?? '',
      cacheHit: env.DSH_SOURCE_NPM_HIT === 'true',
      saveOutcome: outcome(env.DSH_SOURCE_NPM_SAVE_OUTCOME),
    },
  }
}

export function writeCiCacheSummary({ output, stepSummaryPath = process.env.GITHUB_STEP_SUMMARY, env = process.env }) {
  const summary = buildCiCacheSummary(env)
  const file = resolve(output)
  mkdirSync(dirname(file), { recursive: true })
  const json = JSON.stringify(summary, null, 2)
  writeFileSync(file, `${json}\n`)
  if (stepSummaryPath) {
    appendFileSync(stepSummaryPath, `\n### Cache summary\n\n\`\`\`json\n${json}\n\`\`\`\n`)
  }
  return summary
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({ options: { output: { type: 'string' } } })
  if (!values.output) throw new Error('Use --output <path>')
  writeCiCacheSummary({ output: values.output })
}
