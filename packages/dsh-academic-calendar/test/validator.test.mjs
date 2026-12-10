import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { annotationsForDataset, describeDate, inspectDataset, phaseRange, validateDataset } from '../lib/model.js'

const pkgRoot = fileURLToPath(new URL('../', import.meta.url))
const cliPath = join(pkgRoot, 'bin/validate-calendar.mjs')
const universityPath = join(pkgRoot, 'examples/university-three-term.json')
const collegePath = join(pkgRoot, 'examples/college-two-semester.json')
const subscriptionsPath = join(pkgRoot, 'examples/subscriptions.json')

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}

test('bundled multi-school templates pass strict validation with zero warnings', async () => {
  const university = await readJson(universityPath)
  const college = await readJson(collegePath)
  const subscriptions = await readJson(subscriptionsPath)

  const uniReport = inspectDataset(university)
  assert.equal(uniReport.ok, true)
  assert.deepEqual(uniReport.errors, [])
  assert.deepEqual(uniReport.warnings, [])
  assert.equal(uniReport.summary.terms.length, 3)
  assert.equal(uniReport.summary.breaks, 2)
  assert.doesNotThrow(() => validateDataset(university))

  const colReport = inspectDataset(college)
  assert.equal(colReport.ok, true)
  assert.deepEqual(colReport.errors, [])
  assert.deepEqual(colReport.warnings, [])
  assert.equal(colReport.summary.terms.length, 2)
  assert.doesNotThrow(() => validateDataset(college))

  // Two templates represent distinct real-world calendars on the same date.
  const uniJuly = describeDate(university, '2027-07-05')
  const colJuly = describeDate(college, '2027-07-05')
  assert.equal(uniJuly.status, 'term')
  assert.equal(uniJuly.term.id, 'summer')
  assert.equal(uniJuly.week, 2)
  assert.equal(colJuly.status, 'break')
  assert.equal(colJuly.break.id, 'summer')

  // Mid-week opening date is preserved in phaseRange, describeDate, and UI spans.
  const colRegDay = describeDate(college, '2026-08-31')
  assert.equal(colRegDay.status, 'term')
  assert.equal(colRegDay.week, 1)
  assert.equal(colRegDay.phase, undefined)
  const colOpen = describeDate(college, '2026-09-02')
  assert.equal(colOpen.status, 'term')
  assert.equal(colOpen.week, 1)
  assert.equal(colOpen.phase.kind, 'teaching')
  assert.equal(colOpen.term.actualFirstDay, '2026-09-02')
  assert.equal(phaseRange(college.terms[0], college.terms[0].phases[0]).firstDay, '2026-09-02')
  const originalSpans = annotationsForDataset(college, { from: '2026-08-31', to: '2026-09-06', includeOriginalSpan: true }).spans
  assert.equal(originalSpans[0].firstDay, '2026-09-02')

  // Subscription examples stay public-safe and point to existing template files.
  assert.equal(subscriptions.publicFeeds.length, 3)
  for (const feed of subscriptions.publicFeeds) {
    assert.match(feed.url, /^https:\/\/calendar\.example\.edu\//)
    if (feed.samplePayload) {
      await readJson(join(pkgRoot, 'examples', feed.samplePayload))
    }
  }
  assert.equal(subscriptions.authorizedPersonalFeedExample.subscribeInput.format, 'academic-timetable')
})

test('date rules explain Monday firstDay anchor, allow mid-week phase starts, and catch bad ranges', async () => {
  const base = await readJson(collegePath)

  // Non-Monday term.firstDay returns actionable hint rather than forcing date falsification.
  const badTermMonday = structuredClone(base)
  badTermMonday.terms[0].firstDay = '2026-09-02'
  const mondayReport = inspectDataset(badTermMonday)
  assert.equal(mondayReport.ok, false)
  const mondayErr = mondayReport.errors.find(item => item.code === 'first_day_not_monday')
  assert.ok(mondayErr)
  assert.match(mondayErr.message, /firstDay 必须是周一/)
  assert.match(mondayErr.hint, /2026-08-31/)
  assert.match(mondayErr.hint, /actualFirstDay/)

  // Mid-week phase.firstDay outside week 1 is rejected with week-range hint.
  const badPhaseStart = structuredClone(base)
  badPhaseStart.terms[0].phases[0].firstDay = '2026-09-07'
  const phaseStartReport = inspectDataset(badPhaseStart)
  assert.equal(phaseStartReport.ok, false)
  assert.ok(phaseStartReport.errors.some(item => item.code === 'phase_start_week_mismatch'))

  // Sibling phases claiming overlapping week numbers are rejected cleanly.
  const overlapWeeks = structuredClone(base)
  overlapWeeks.terms[0].phases[0].lastDay = '2026-12-29'
  overlapWeeks.terms[0].phases[0].weeks = [1, 18]
  overlapWeeks.terms[0].phases[1].firstDay = '2026-12-30'
  overlapWeeks.terms[0].phases[1].weeks = [18, 19]
  const overlapReport = inspectDataset(overlapWeeks)
  assert.equal(overlapReport.ok, false)
  assert.ok(overlapReport.errors.some(item => item.code === 'overlapping_phase_weeks'))

  // Missing phase name, duplicate break id, and invalid actualFirstDay are all collected in one pass.
  const multiErrors = structuredClone(base)
  delete multiErrors.revision
  multiErrors.terms[0].actualFirstDay = '2027-02-01'
  multiErrors.terms[0].phases[0].name = ''
  multiErrors.breaks.push({ id: 'winter', name: '重复寒假', firstDay: '2027-09-01', lastDay: '2027-09-05' })
  const multiReport = inspectDataset(multiErrors)
  assert.equal(multiReport.ok, false)
  assert.ok(multiReport.errors.some(item => item.code === 'actual_start_after_term_end'))
  assert.ok(multiReport.errors.some(item => item.code === 'missing_phase_name'))
  assert.ok(multiReport.errors.some(item => item.code === 'duplicate_break_id'))
  assert.ok(multiReport.warnings.some(item => item.code === 'missing_revision'))
})

test('standalone validator CLI validates multiple files and reports structured errors', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'academic-validator-cli-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const okJson = JSON.parse(execFileSync(process.execPath, [cliPath, '--json', '--strict', universityPath, collegePath], { encoding: 'utf8' }))
  assert.equal(okJson.ok, true)
  assert.equal(okJson.results.length, 2)

  // Valid calendar without revision passes normal mode but fails --strict.
  const noRevision = await readJson(universityPath)
  delete noRevision.revision
  const noRevPath = join(dir, 'no-revision.json')
  await writeFile(noRevPath, JSON.stringify(noRevision))
  const normal = JSON.parse(execFileSync(process.execPath, [cliPath, '--json', noRevPath], { encoding: 'utf8' }))
  assert.equal(normal.ok, true)
  assert.equal(normal.results[0].warnings.length, 1)

  let strictFailed = false
  try {
    execFileSync(process.execPath, [cliPath, '--strict', noRevPath], { encoding: 'utf8' })
  } catch (error) {
    strictFailed = true
    assert.equal(error.status, 1)
  }
  assert.equal(strictFailed, true)

  // Broken calendar exits 1 with actionable hint.
  const broken = await readJson(collegePath)
  broken.terms[0].firstDay = '2026-09-01'
  const brokenPath = join(dir, 'broken.json')
  await writeFile(brokenPath, JSON.stringify(broken))
  let brokenOutput = ''
  try {
    execFileSync(process.execPath, [cliPath, '--json', brokenPath], { encoding: 'utf8' })
  } catch (error) {
    assert.equal(error.status, 1)
    brokenOutput = error.stdout
  }
  const parsedBroken = JSON.parse(brokenOutput)
  assert.equal(parsedBroken.ok, false)
  assert.equal(parsedBroken.results[0].errors[0].code, 'first_day_not_monday')
})

test('phaseRange supports clean intra-week splits and inspectDataset catches effective range overlaps', async () => {
  const base = await readJson(collegePath)

  // Clean intra-week split: unnumbered orientation Mon-Tue + numbered teaching Wed..week 16.
  const cleanSplit = structuredClone(base)
  cleanSplit.terms[0].phases.unshift({
    kind: 'teaching',
    name: '入学教育',
    firstDay: '2026-08-31',
    lastDay: '2026-09-01',
  })
  const cleanReport = inspectDataset(cleanSplit)
  assert.equal(cleanReport.ok, true)
  assert.equal(describeDate(cleanSplit, '2026-08-31').phase.name, '入学教育')
  assert.equal(describeDate(cleanSplit, '2026-09-02').phase.name, '教学')

  // Effective overlap: numbered teaching ends Fri 2026-12-25 (effective week 17 covers Sat-Sun 2026-12-26..27),
  // followed by an unnumbered phase claiming 2026-12-26..2026-12-27.
  const effectiveOverlap = structuredClone(base)
  effectiveOverlap.terms[0].phases.splice(1, 0, {
    kind: 'teaching',
    name: '周末实训',
    firstDay: '2026-12-26',
    lastDay: '2026-12-27',
  })
  const overlapReport = inspectDataset(effectiveOverlap)
  assert.equal(overlapReport.ok, false)
  assert.ok(overlapReport.errors.some(item => item.code === 'overlapping_phase_effective_range'))
})
