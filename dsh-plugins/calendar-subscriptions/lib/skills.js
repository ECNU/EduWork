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

function parseBlockScalar(lines, startIndex, keyIndent, header) {
  const blockMatch = /^([|>])(?:([+-])(\d*)|(\d*)([+-]?))(?:\s+#.*)?$/.exec(header)
  if (!blockMatch) return null
  const style = blockMatch[1]
  const chomp = blockMatch[2] || blockMatch[5] || ''
  const indentSpec = Number(blockMatch[3] || blockMatch[4] || 0)
  const collected = []
  let index = startIndex
  while (index < lines.length) {
    const rawLine = lines[index]
    if (!rawLine.trim()) {
      collected.push({ blank: true, raw: rawLine })
      index += 1
      continue
    }
    const lead = rawLine.length - rawLine.trimStart().length
    if (lead <= keyIndent) break
    collected.push({ blank: false, raw: rawLine, lead })
    index += 1
  }
  const firstContent = collected.find(item => !item.blank)
  if (!firstContent) return { value: '', nextIndex: index }
  const blockIndent = indentSpec > 0 ? keyIndent + indentSpec : firstContent.lead
  let lastContentIdx = collected.length - 1
  while (lastContentIdx >= 0 && collected[lastContentIdx].blank) lastContentIdx -= 1
  const bodyLines = collected.slice(0, lastContentIdx + 1).map(item =>
    item.blank ? '' : item.raw.slice(Math.min(item.raw.length, blockIndent)))
  const trailingBlanks = collected.length - 1 - lastContentIdx

  let text
  if (style === '|') {
    text = bodyLines.join('\n')
  } else {
    let out = ''
    for (let i = 0; i < bodyLines.length; i += 1) {
      const line = bodyLines[i]
      if (i === 0) {
        out = line
        continue
      }
      const prev = bodyLines[i - 1]
      const moreIndented = line.startsWith(' ') || line.startsWith('\t')
      const prevMoreIndented = prev.startsWith(' ') || prev.startsWith('\t')
      if (line === '' || prev === '' || moreIndented || prevMoreIndented) {
        out += '\n' + line
      } else {
        out += ' ' + line
      }
    }
    text = out
  }
  if (chomp === '+') text += '\n'.repeat(trailingBlanks + 1)
  else if (chomp !== '-') text += '\n'
  return { value: chomp === '-' ? text.replace(/\n+$/u, '') : text, nextIndex: index }
}

export function parseSkillFrontmatter(raw) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw)
  if (!match) throw new Error('Bundled SKILL.md is missing YAML frontmatter')
  const data = {}
  const lines = match[1].split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const keyIndent = rawLine.length - rawLine.trimStart().length
    const sep = trimmed.indexOf(':')
    if (sep <= 0) continue
    const key = trimmed.slice(0, sep).trim()
    const rest = trimmed.slice(sep + 1).trim()
    const block = parseBlockScalar(lines, i + 1, keyIndent, rest)
    if (block) {
      data[key] = block.value
      i = block.nextIndex - 1
      continue
    }
    const rawValue = unquote(rest)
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

let cachedSkill
let inflightSkill
async function readBundledSkill(signal) {
  signal?.throwIfAborted()
  if (cachedSkill) return cachedSkill
  if (!inflightSkill) {
    inflightSkill = readFile(SKILL_FILE, 'utf8').then(raw => {
      const { data, body } = parseSkillFrontmatter(raw)
      const directory = dirname(SKILL_FILE)
      const rawWhen = typeof data.whenToUse === 'string' ? data.whenToUse : typeof data['when-to-use'] === 'string' ? data['when-to-use'] : undefined
      const whenToUse = rawWhen?.trim() || undefined
      cachedSkill = Object.freeze({
        name: data.name,
        description: data.description.trim(),
        ...(whenToUse ? { whenToUse } : {}),
        invocation: Object.freeze({
          modelInvocable: data['disable-model-invocation'] !== true,
          userInvocable: data['user-invocable'] !== false,
        }),
        source: 'bundled',
        path: SKILL_FILE,
        resourceBase: Object.freeze({ kind: 'directory', path: directory }),
        content: body,
      })
      return cachedSkill
    }).finally(() => { inflightSkill = undefined })
  }
  const skill = await inflightSkill
  signal?.throwIfAborted()
  return skill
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
