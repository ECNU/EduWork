import { expect, it } from 'vitest'
import { verifyUpstream } from '../scripts/verify-upstream.mjs'
import { listBundledSkills } from '../src/core/skills.ts'

it('retains every locked official file, allowing only the documented Lean patch', async () => {
  expect(await verifyUpstream()).toEqual({ files: 4085, repositories: 10, patches: 1 })
}, 60_000)

it('offers all nine requested official directions and retains the existing MathTool skills', async () => {
  const skills = await listBundledSkills()
  expect(new Set(skills.map(row => row.repository)).size).toBe(10)
  expect(skills).toHaveLength(30)
  expect(new Set(skills.map(row => row.name)).size).toBe(skills.length)
})
