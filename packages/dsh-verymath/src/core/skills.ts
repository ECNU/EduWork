/** Official skill resources remain unchanged; DSH metadata is an adapter concern. */
import { readFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { load, JSON_SCHEMA } from 'js-yaml'
import { BUNDLED_SKILL_RANK, isSkillName, type SkillProvider, type SkillCandidate, type SkillDefinition, type SkillLookupOptions } from '@deepseek-ai/dsh-skill'
import { bundledSkillsDir } from './paths.ts'

export function parseFrontmatter(raw: string): { data: Record<string, unknown>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw)
  if (!match) throw new Error('Official SKILL.md has no YAML frontmatter')
  const data = load(match[1]!, { schema: JSON_SCHEMA })
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid skill frontmatter')
  return { data: data as Record<string, unknown>, body: match[2]! }
}
interface Entry { path: string; repository: string; commit: string }
export interface BundledSkill extends SkillCandidate { repository: string; commit: string }
let catalog: Promise<readonly BundledSkill[]> | undefined
export function listBundledSkills(): Promise<readonly BundledSkill[]> {
  catalog ??= (async () => {
    const root = bundledSkillsDir()
    const entries: Entry[] = JSON.parse(await readFile(join(root, '..', 'SKILLS.json'), 'utf8'))
    const names = new Set<string>()
    return await Promise.all(entries.map(async entry => {
      if (entry.path.split(/[\\/]/).includes('..')) throw new Error('Invalid bundled skill path')
      const path = join(root, entry.path)
      const parsed = parseFrontmatter(await readFile(path, 'utf8'))
      const { name, description } = parsed.data
      if (typeof name !== 'string' || !isSkillName(name) || typeof description !== 'string' || !description.trim()) throw new Error(`Invalid official skill metadata: ${entry.path}`)
      if (names.has(name)) throw new Error(`Duplicate official skill name: ${name}`)
      names.add(name)
      const directory = dirname(path)
      return {
        name, description, repository: entry.repository, commit: entry.commit,
        invocation: { modelInvocable: parsed.data['disable-model-invocation'] !== true, userInvocable: parsed.data['user-invocable'] !== false },
        provider: 'verymath-bundled', source: 'bundled', rank: BUNDLED_SKILL_RANK,
        locator: { path, directory }, resourceBase: { kind: 'directory', path: directory }, path,
      } satisfies BundledSkill
    }))
  })().catch(error => {
    catalog = undefined
    throw error
  })
  return catalog
}
export class VeryMathSkillProvider implements SkillProvider {
  readonly name = 'verymath-bundled'
  private readonly disabled: () => readonly string[]
  constructor(disabled: () => readonly string[] = () => []) { this.disabled = disabled }
  async list(options: SkillLookupOptions): Promise<readonly SkillCandidate[]> {
    options.signal?.throwIfAborted()
    return (await listBundledSkills()).filter(skill => !this.disabled().includes(skill.name))
  }
  async get(candidate: SkillCandidate, options: SkillLookupOptions): Promise<SkillDefinition | undefined> {
    if (this.disabled().includes(candidate.name)) return undefined
    const skill = (await listBundledSkills()).find(item => item.name === candidate.name)
    if (!skill?.path) return undefined
    const parsed = parseFrontmatter(await readFile(skill.path, { encoding: 'utf8', signal: options.signal }))
    return { ...skill, content: parsed.body.trim() }
  }
}
