import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const DEFAULT_BUNDLED_RANK = 600
const PROVIDER_NAME = 'eduwork-calendar-subscriptions-bundled'
const SKILL_FILE = fileURLToPath(new URL('../skills/calendar-subscriptions/SKILL.md', import.meta.url))
const activeProviders = new WeakMap()

let cachedRank
async function bundledSkillRank() {
  if (cachedRank !== undefined) return cachedRank
  try {
    const mod = await import('@deepseek-ai/dsh-skill')
    cachedRank = typeof mod.BUNDLED_SKILL_RANK === 'number' ? mod.BUNDLED_SKILL_RANK : DEFAULT_BUNDLED_RANK
  } catch {
    cachedRank = DEFAULT_BUNDLED_RANK
  }
  return cachedRank
}

function unquote(value) {
  const trimmed = value.trim()
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

export function parseSkillFrontmatter(raw) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw)
  if (!match) throw new Error('Bundled SKILL.md is missing YAML frontmatter')
  const data = {}
  for (const line of match[1].split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const sep = trimmed.indexOf(':')
    if (sep <= 0) continue
    const key = trimmed.slice(0, sep).trim()
    const rawValue = unquote(trimmed.slice(sep + 1))
    data[key] = rawValue === 'true' ? true : rawValue === 'false' ? false : rawValue
  }
  if (typeof data.name !== 'string' || !SKILL_NAME.test(data.name)) throw new Error(`Invalid bundled skill name: ${data.name}`)
  if (typeof data.description !== 'string' || !data.description.trim()) throw new Error(`Bundled skill ${data.name} requires a description`)
  return { data, body: match[2].trim() }
}

export function isHostManagedSkill(skillName) {
  const dir = process.env.DSH_BUNDLED_SKILL_DIR
  if (typeof dir !== 'string' || !dir.trim()) return false
  return existsSync(join(dir, skillName, 'SKILL.md'))
}

async function readBundledSkill(signal) {
  signal?.throwIfAborted()
  const raw = await readFile(SKILL_FILE, { encoding: 'utf8', ...(signal ? { signal } : {}) })
  const { data, body } = parseSkillFrontmatter(raw)
  const directory = dirname(SKILL_FILE)
  const whenToUse = typeof data.whenToUse === 'string' ? data.whenToUse : typeof data['when-to-use'] === 'string' ? data['when-to-use'] : undefined
  return {
    name: data.name,
    description: data.description.trim(),
    ...(whenToUse ? { whenToUse } : {}),
    invocation: {
      modelInvocable: data['disable-model-invocation'] !== true,
      userInvocable: data['user-invocable'] !== false,
    },
    source: 'bundled',
    path: SKILL_FILE,
    resourceBase: { kind: 'directory', path: directory },
    content: body,
  }
}

export function createBundledSkillProvider() {
  return {
    name: PROVIDER_NAME,
    async list(options = {}) {
      options.signal?.throwIfAborted()
      const skill = await readBundledSkill(options.signal)
      if (isHostManagedSkill(skill.name)) return []
      const rank = await bundledSkillRank()
      const { content: _content, ...summary } = skill
      return [{ ...summary, provider: PROVIDER_NAME, rank, locator: { path: SKILL_FILE } }]
    },
    async get(candidate, options = {}) {
      options.signal?.throwIfAborted()
      const skill = await readBundledSkill(options.signal)
      if (isHostManagedSkill(skill.name) || candidate?.name !== skill.name) return undefined
      return { ...skill, provider: PROVIDER_NAME }
    },
  }
}

export function registerBundledSkill(skills, config = {}) {
  if (!skills || config?.skills === false) return () => {}
  let registered = activeProviders.get(skills)
  if (!registered) {
    registered = new Set()
    activeProviders.set(skills, registered)
  }
  if (registered.has(PROVIDER_NAME)) return () => {}
  if (typeof skills.registerProvider === 'function') {
    let dispose
    try {
      dispose = skills.registerProvider(() => createBundledSkillProvider())
    } catch (error) {
      if (/already registered/i.test(String(error?.message ?? error))) return () => {}
      throw error
    }
    registered.add(PROVIDER_NAME)
    let released = false
    return () => {
      if (released) return
      released = true
      registered.delete(PROVIDER_NAME)
      dispose?.()
    }
  }
  if (typeof skills.register === 'function') {
    let released = false
    let dispose
    registered.add(PROVIDER_NAME)
    void readBundledSkill().then(skill => {
      if (released || isHostManagedSkill(skill.name)) return
      dispose = skills.register(skill)
    }).catch(() => {})
    return () => {
      if (released) return
      released = true
      registered.delete(PROVIDER_NAME)
      dispose?.()
    }
  }
  return () => {}
}

export function bindBundledSkill(ctx, config = {}) {
  if (!ctx || config?.skills === false) return
  if (typeof ctx.inject === 'function') {
    ctx.inject(['skills'], inner => {
      const dispose = registerBundledSkill(inner.skills, config)
      inner.effect(() => dispose, `${PROVIDER_NAME}: bundled skill`)
    })
    return
  }
  if (ctx.skills) {
    const dispose = registerBundledSkill(ctx.skills, config)
    if (typeof ctx.effect === 'function') ctx.effect(() => dispose, `${PROVIDER_NAME}: bundled skill`)
  }
}
