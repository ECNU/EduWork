import { describe, expect, it } from 'vitest'
import { asarUnpackedPath, officialResource, unpackedOfficialResource } from '../src/core/paths.ts'

describe('VeryMath ASAR path helpers', () => {
  it('maps only the innermost archive root and stays idempotent', () => {
    const inside = 'D:\\Apps\\app.asar\\EduWork\\resources\\product\\app.asar\\dsh\\node_modules\\@eduwork\\dsh-verymath\\skills\\AI4Math-Optimization\\skills\\osqp-solver\\scripts\\solve_qp.py'
    const mapped = asarUnpackedPath(inside)
    expect(mapped).toBe(
      'D:\\Apps\\app.asar\\EduWork\\resources\\product\\app.asar.unpacked\\dsh\\node_modules\\@eduwork\\dsh-verymath\\skills\\AI4Math-Optimization\\skills\\osqp-solver\\scripts\\solve_qp.py',
    )
    expect(asarUnpackedPath(mapped)).toBe(mapped)
  })

  it('leaves loose installs untouched even beneath a parent folder named app.asar or app.asar/dsh', () => {
    const loose = 'D:\\app.asar\\EduWork\\resources\\product\\d\\node_modules\\@eduwork\\dsh-verymath\\skills\\SKILL.md'
    expect(asarUnpackedPath(loose)).toBe(loose)
    const looseWithDsh = 'D:\\app.asar\\dsh\\EduWork\\resources\\product\\d\\node_modules\\@eduwork\\dsh-verymath\\skills\\SKILL.md'
    expect(asarUnpackedPath(looseWithDsh)).toBe(looseWithDsh)
  })

  it('resolves unpackedOfficialResource identically to officialResource in loose source trees', () => {
    expect(unpackedOfficialResource('AI4Math-Optimization', 'skills/osqp-solver/scripts/solve_qp.py')).toBe(
      officialResource('AI4Math-Optimization', 'skills/osqp-solver/scripts/solve_qp.py'),
    )
  })
})
