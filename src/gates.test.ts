import { describe, expect, it } from 'vitest'

import {
  evaluateGreen,
  evaluateRed,
  failureSet,
  matchesFile,
  selectTargets,
  setDifference,
} from './gates.ts'
import type { TestCaseResult } from './types.ts'

function testCase(
  id: string,
  status: TestCaseResult['status'],
  failureKind?: TestCaseResult['failureKind'],
): TestCaseResult {
  const [suite, ...rest] = id.split('::')
  return {
    id,
    suite: suite ?? '',
    file: suite,
    name: rest.join('::'),
    status,
    ...(failureKind ? { failureKind } : {}),
  }
}

describe('matchesFile', () => {
  it('matches JSON suites, dot-form JUnit classnames, and pytest modules', () => {
    const vitest = testCase('src/foo.test.ts::adds', 'failed', 'assertion')
    expect(matchesFile(vitest, 'src/foo.test.ts')).toBe(true)
    expect(matchesFile(vitest, './src/foo.test.ts')).toBe(true)
    expect(matchesFile(vitest, 'src/bar.test.ts')).toBe(false)

    const pytest = testCase('tests.test_mod.TestThing::test_x', 'failed', 'assertion')
    expect(matchesFile(pytest, 'tests/test_mod.py')).toBe(true)
    expect(matchesFile(pytest, 'tests/other.py')).toBe(false)
  })
})

describe('selectTargets', () => {
  it('selects by id and file without duplicates and reports missing targets', () => {
    const a = testCase('src/a.test.ts::one', 'failed', 'assertion')
    const b = testCase('src/a.test.ts::two', 'passed')
    const result = selectTargets([a, b], {
      ids: ['src/a.test.ts::one', 'nope'],
      files: ['src/a.test.ts', 'src/b.test.ts'],
    })
    expect(result.targets.map(t => t.id)).toEqual(['src/a.test.ts::one', 'src/a.test.ts::two'])
    expect(result.missingIds).toEqual(['nope'])
    expect(result.missingFiles).toEqual(['src/b.test.ts'])
  })
})

describe('evaluateRed', () => {
  it('passes when every target fails with an assertion', () => {
    const cases = [
      testCase('src/a.test.ts::new', 'failed', 'assertion'),
      testCase('src/other.test.ts::old', 'failed', 'assertion'),
      testCase('src/a.test.ts::existing', 'passed'),
    ]
    const outcome = evaluateRed(cases, { ids: ['src/a.test.ts::new'] })
    expect(outcome.ok).toBe(true)
    expect(outcome.reasons).toEqual([])
    expect(outcome.failing).toEqual(['src/a.test.ts::new', 'src/other.test.ts::old'])
    expect(outcome.targetIds).toEqual(['src/a.test.ts::new'])
  })

  it('rejects missing, passing, skipped, and error-kind targets', () => {
    const cases = [
      testCase('src/a.test.ts::pass', 'passed'),
      testCase('src/a.test.ts::skip', 'skipped'),
      testCase('src/a.test.ts::err', 'failed', 'error'),
    ]
    const outcome = evaluateRed(cases, {
      ids: [
        'src/a.test.ts::pass',
        'src/a.test.ts::skip',
        'src/a.test.ts::err',
        'src/a.test.ts::missing',
      ],
    })
    expect(outcome.ok).toBe(false)
    expect(outcome.reasons.join('\n')).toContain(
      'target test not found in report: src/a.test.ts::missing',
    )
    expect(outcome.reasons.join('\n')).toContain(
      'did not fail: src/a.test.ts::pass (status: passed)',
    )
    expect(outcome.reasons.join('\n')).toContain(
      'did not fail: src/a.test.ts::skip (status: skipped)',
    )
    expect(outcome.reasons.join('\n')).toContain('runtime or collection error')
  })

  it('warns on unknown failure kind but still passes', () => {
    const outcome = evaluateRed([testCase('src/a.test.ts::x', 'failed', 'unknown')], {
      files: ['src/a.test.ts'],
    })
    expect(outcome.ok).toBe(true)
    expect(outcome.warnings).toHaveLength(1)
    expect(outcome.warnings[0]).toContain('failure kind is unknown')
  })

  it('rejects file targets with no reported cases and empty target specs', () => {
    expect(evaluateRed([], { files: ['src/a.test.ts'] }).reasons.join('\n')).toContain(
      'no reported test cases matched target file',
    )
    expect(evaluateRed([], {}).reasons.join('\n')).toContain('no target tests selected')
  })

  it('requires every case in a file target to fail', () => {
    const cases = [
      testCase('src/a.test.ts::new', 'failed', 'assertion'),
      testCase('src/a.test.ts::existing', 'passed'),
    ]
    const outcome = evaluateRed(cases, { files: ['src/a.test.ts'] })
    expect(outcome.ok).toBe(false)
    expect(outcome.reasons.join('\n')).toContain('did not fail: src/a.test.ts::existing')
  })
})

describe('evaluateGreen', () => {
  const red = {
    targetIds: ['src/a.test.ts::new'],
    failing: ['src/a.test.ts::new', 'src/old.test.ts::pre'],
  }

  it('passes when the target passes and no new failures appear, keeping pre-existing failures', () => {
    const cases = [
      testCase('src/a.test.ts::new', 'passed'),
      testCase('src/old.test.ts::pre', 'failed', 'assertion'),
    ]
    const outcome = evaluateGreen(cases, red)
    expect(outcome.ok).toBe(true)
    expect(outcome.targets.map(t => t.id)).toEqual(['src/a.test.ts::new'])
    expect(outcome.resolved).toEqual(['src/a.test.ts::new'])
    expect(outcome.newFailures).toEqual([])
    expect(outcome.stillFailing).toEqual(['src/old.test.ts::pre'])
  })

  it('rejects a still-failing target, a new failure, and a missing target', () => {
    const still = evaluateGreen(
      [
        testCase('src/a.test.ts::new', 'failed', 'assertion'),
        testCase('src/old.test.ts::pre', 'failed', 'assertion'),
      ],
      red,
    )
    expect(still.ok).toBe(false)
    expect(still.reasons.join('\n')).toContain('target test did not pass: src/a.test.ts::new')

    const added = evaluateGreen(
      [
        testCase('src/a.test.ts::new', 'passed'),
        testCase('src/old.test.ts::pre', 'failed', 'assertion'),
        testCase('src/b.test.ts::fresh', 'failed', 'assertion'),
      ],
      red,
    )
    expect(added.ok).toBe(false)
    expect(added.newFailures).toEqual(['src/b.test.ts::fresh'])
    expect(added.reasons.join('\n')).toContain('new failures appeared')

    const missing = evaluateGreen([testCase('src/old.test.ts::pre', 'failed', 'assertion')], red)
    expect(missing.ok).toBe(false)
    expect(missing.reasons.join('\n')).toContain('missing from green report')
  })

  it('rejects a skipped target and empty red targets', () => {
    expect(
      evaluateGreen([testCase('src/a.test.ts::new', 'skipped')], { ...red }).reasons.join('\n'),
    ).toContain('status: skipped')
    expect(evaluateGreen([], { targetIds: [], failing: [] }).reasons.join('\n')).toContain(
      'no target test IDs',
    )
  })
})

describe('failure sets', () => {
  it('dedupes, sorts, and computes differences', () => {
    const cases = [
      testCase('b::x', 'failed', 'assertion'),
      testCase('a::x', 'failed', 'assertion'),
      testCase('b::x', 'failed', 'assertion'),
      testCase('c::x', 'passed'),
    ]
    expect(failureSet(cases)).toEqual(['a::x', 'b::x'])
    expect(setDifference(['b', 'a', 'c', 'a'], ['c'])).toEqual(['a', 'b'])
  })
})
