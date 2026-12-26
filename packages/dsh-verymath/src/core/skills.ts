/** Official skill resources remain unchanged; DSH metadata is an adapter concern. */
import { rmSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { load, JSON_SCHEMA } from 'js-yaml'
import { BUNDLED_SKILL_RANK, isSkillName, type SkillProvider, type SkillCandidate, type SkillDefinition, type SkillLookupOptions } from '@deepseek-ai/dsh-skill'
import { asarUnpackedPath, bundledSkillsDir } from './paths.ts'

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

const materializedDirs = new Map<string, Promise<string>>()
const materializedRoots = new Set<string>()
let cleanupRegistered = false

function registerCleanup(): void {
  if (cleanupRegistered) return
  cleanupRegistered = true
  process.once('exit', () => {
    for (const root of materializedRoots) {
      try { rmSync(root, { recursive: true, force: true }) } catch { /* Best-effort process-exit cleanup. */ }
    }
  })
}

async function copyTreeFromFs(source: string, destination: string): Promise<void> {
  await mkdir(destination, { recursive: true })
  const entries = await readdir(source, { withFileTypes: true })
  for (const entry of entries) {
    const src = join(source, entry.name)
    const dst = join(destination, entry.name)
    if (entry.isDirectory()) await copyTreeFromFs(src, dst)
    else if (entry.isFile()) await writeFile(dst, await readFile(src))
  }
}

async function hasUnpackedSkill(unpackedDir: string): Promise<boolean> {
  return stat(join(unpackedDir, 'SKILL.md')).then(info => info.isFile(), () => false)
}

async function resolveSkillDirectory(sourceDir: string): Promise<string> {
  const unpacked = asarUnpackedPath(sourceDir)
  if (unpacked === sourceDir) return sourceDir
  // Direct-tool skills are already unpacked beside app.asar; reuse them in place.
  if (await hasUnpackedSkill(unpacked)) return unpacked
  // Archived-only skills (e.g. sagemath-skill) are materialized on demand into a
  // process-owned temp directory so external Python/shell tools can read sibling references.
  let pending = materializedDirs.get(sourceDir)
  if (!pending) {
    registerCleanup()
    pending = (async () => {
      const tempRoot = await mkdtemp(join(tmpdir(), 'eduwork-verymath-skill-'))
      materializedRoots.add(tempRoot)
      try {
        await copyTreeFromFs(sourceDir, tempRoot)
        return tempRoot
      } catch (error) {
        const cleaned = await rm(tempRoot, { recursive: true, force: true }).then(() => true, () => false)
        if (cleaned) materializedRoots.delete(tempRoot)
        throw error
      }
    })().catch(error => {
      materializedDirs.delete(sourceDir)
      throw error
    })
    materializedDirs.set(sourceDir, pending)
  }
  return pending
}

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
      const sourceDir = dirname(path)
      const unpacked = asarUnpackedPath(sourceDir)
      const useUnpacked = unpacked !== sourceDir && await hasUnpackedSkill(unpacked)
      const directory = useUnpacked ? unpacked : sourceDir
      const skillPath = useUnpacked ? join(unpacked, 'SKILL.md') : path
      return {
        name, description, repository: entry.repository, commit: entry.commit,
        invocation: { modelInvocable: parsed.data['disable-model-invocation'] !== true, userInvocable: parsed.data['user-invocable'] !== false },
        provider: 'verymath-bundled', source: 'bundled', rank: BUNDLED_SKILL_RANK,
        locator: { path: skillPath, directory }, resourceBase: { kind: 'directory', path: directory }, path: skillPath,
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
    const directory = await resolveSkillDirectory(dirname(skill.path))
    const skillPath = directory === dirname(skill.path) ? skill.path : join(directory, 'SKILL.md')
    const resolved: BundledSkill = {
      ...skill,
      path: skillPath,
      locator: { path: skillPath, directory },
      resourceBase: { kind: 'directory', path: directory },
    }
    return { ...resolved, content: parsed.body.trim() }
  }
}
