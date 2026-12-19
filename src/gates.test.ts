import { describe, expect, it } from 'vitest'

import { evaluateVerification, failureSet, matchesFile, setDifference } from './gates.ts'
import type { TestCaseResult } from './types.ts'

function testCase(
  id: string,
  status: TestCaseResult['status'],
  failureKind?: TestCaseResult['failureKind'],
  failure?: string,
): TestCaseResult {
  const [suite, ...rest] = id.split('::')
  return {
    id,
    suite: suite ?? '',
    file: suite,
    name: rest.join('::'),
    status,
    ...(failureKind ? { failureKind } : {}),
    ...(failure ? { failure } : {}),
  }
}

describe('matchesFile', () => {
  it('matches JSON suites and dot-form JUnit classnames', () => {
    const vitest = testCase('src/foo.test.ts::adds', 'failed', 'assertion')
    expect(matchesFile(vitest, 'src/foo.test.ts')).toBe(true)
    expect(matchesFile(vitest, './src/foo.test.ts')).toBe(true)
    expect(matchesFile(vitest, 'src/bar.test.ts')).toBe(false)

    const pytest = testCase('tests.test_mod.TestThing::test_x', 'failed', 'assertion')
    expect(matchesFile(pytest, 'tests/test_mod.py')).toBe(true)
    expect(matchesFile(pytest, 'tests/other.py')).toBe(false)
  })
})

describe('evaluateVerification', () => {
  const baseline = [
    testCase('src/legacy.test.ts::known broken', 'failed', 'assertion'),
    testCase('src/old.test.ts::passes', 'passed'),
  ]

  it('passes when changed test files fail at the test commit without new failures on fix', () => {
    const testCases = [
      testCase('src/legacy.test.ts::known broken', 'failed', 'assertion'),
      testCase('src/a.test.ts::regression', 'failed', 'assertion', 'AssertionError: x'),
      testCase('src/a.test.ts::existing', 'passed'),
    ]
    const fixCases = [
      testCase('src/legacy.test.ts::known broken', 'failed', 'assertion'),
      testCase('src/a.test.ts::regression', 'passed'),
      testCase('src/a.test.ts::existing', 'passed'),
    ]
    const outcome = evaluateVerification({
      testCases,
      fixCases,
      baselineCases: baseline,
      changedFiles: ['src/a.test.ts'],
    })
    expect(outcome.ok).toBe(true)
    expect(outcome.targetIds).toEqual(['src/a.test.ts::regression'])
    expect(outcome.baselineFailing).toEqual(['src/legacy.test.ts::known broken'])
    expect(outcome.targetFixCases.map(c => c.status)).toEqual(['passed'])
    expect(outcome.newFailures).toEqual([])
    expect(outcome.stillFailing).toEqual(['src/legacy.test.ts::known broken'])
    expect(outcome.resolved).toEqual(['src/a.test.ts::regression'])
  })

  it('only picks failing tests in files changed by the test commit', () => {
    const testCases = [
      testCase('src/unrelated.test.ts::already broken', 'failed', 'assertion'),
      testCase('src/a.test.ts::regression', 'failed', 'assertion'),
    ]
    const fixCases = [
      testCase('src/unrelated.test.ts::already broken', 'failed', 'assertion'),
      testCase('src/a.test.ts::regression', 'passed'),
    ]
    const outcome = evaluateVerification({
      testCases,
      fixCases,
      baselineCases: baseline,
      changedFiles: ['src/a.test.ts'],
    })
    expect(outcome.targetIds).toEqual(['src/a.test.ts::regression'])
  })

  it('excludes baseline failures in changed test files from targets', () => {
    const testCases = [
      testCase('src/a.test.ts::old failure', 'failed', 'assertion'),
      testCase('src/a.test.ts::regression', 'failed', 'assertion'),
    ]
    const fixCases = [
      testCase('src/a.test.ts::old failure', 'failed', 'assertion'),
      testCase('src/a.test.ts::regression', 'passed'),
    ]
    const outcome = evaluateVerification({
      testCases,
      fixCases,
      baselineCases: [testCase('src/a.test.ts::old failure', 'failed', 'assertion')],
      changedFiles: ['src/a.test.ts'],
    })
    expect(outcome.ok).toBe(true)
    expect(outcome.targetIds).toEqual(['src/a.test.ts::regression'])
  })

  it('rejects missing targets, runtime errors, and unknown kinds with warnings', () => {
    expect(
      evaluateVerification({
        testCases: [testCase('src/a.test.ts::regression', 'passed')],
        fixCases: [testCase('src/a.test.ts::regression', 'passed')],
        baselineCases: baseline,
        changedFiles: ['src/a.test.ts'],
      }).reasons.join('\n'),
    ).toContain('no failing target test found')

    expect(
      evaluateVerification({
        testCases: [testCase('src/a.test.ts::regression', 'failed', 'error')],
        fixCases: [testCase('src/a.test.ts::regression', 'passed')],
        changedFiles: ['src/a.test.ts'],
      }).reasons.join('\n'),
    ).toContain('runtime or collection error')

    const unknown = evaluateVerification({
      testCases: [testCase('src/a.test.ts::regression', 'failed', 'unknown')],
      fixCases: [testCase('src/a.test.ts::regression', 'passed')],
      changedFiles: ['src/a.test.ts'],
    })
    expect(unknown.ok).toBe(true)
    expect(unknown.warnings[0]).toContain('failure kind is unknown')
  })

  it('rejects a target still failing, missing, or new failures on the fix commit', () => {
    const base = [testCase('src/legacy.test.ts::known broken', 'failed', 'assertion')]
    const still = evaluateVerification({
      testCases: [testCase('src/a.test.ts::regression', 'failed', 'assertion')],
      fixCases: [testCase('src/a.test.ts::regression', 'failed', 'assertion')],
      baselineCases: base,
      changedFiles: ['src/a.test.ts'],
    })
    expect(still.ok).toBe(false)
    expect(still.reasons.join('\n')).toContain('did not pass on the fix commit')

    const missing = evaluateVerification({
      testCases: [testCase('src/a.test.ts::regression', 'failed', 'assertion')],
      fixCases: [],
      baselineCases: base,
      changedFiles: ['src/a.test.ts'],
    })
    expect(missing.ok).toBe(false)
    expect(missing.reasons.join('\n')).toContain('missing from fix report')

    const added = evaluateVerification({
      testCases: [testCase('src/a.test.ts::regression', 'failed', 'assertion')],
      fixCases: [
        testCase('src/a.test.ts::regression', 'passed'),
        testCase('src/b.test.ts::fresh', 'failed', 'assertion'),
      ],
      baselineCases: base,
      changedFiles: ['src/a.test.ts'],
    })
    expect(added.ok).toBe(false)
    expect(added.newFailures).toEqual(['src/b.test.ts::fresh'])
    expect(added.reasons.join('\n')).toContain('new failures appeared on the fix commit')
  })

  it('compares against test failures when baseline is skipped', () => {
    const outcome = evaluateVerification({
      testCases: [
        testCase('src/a.test.ts::regression', 'failed', 'assertion'),
        testCase('src/old.test.ts::pre', 'failed', 'assertion'),
      ],
      fixCases: [
        testCase('src/a.test.ts::regression', 'passed'),
        testCase('src/old.test.ts::pre', 'failed', 'assertion'),
      ],
      changedFiles: ['src/a.test.ts'],
    })
    expect(outcome.ok).toBe(true)
    expect(outcome.baselineFailing).toEqual([])
    expect(outcome.targetIds).toEqual(['src/a.test.ts::regression'])
    expect(outcome.newFailures).toEqual([])
  })

  it('rejects an empty test commit diff or an empty test report', () => {
    expect(
      evaluateVerification({
        testCases: [],
        fixCases: [],
        changedFiles: [],
      }).reasons.join('\n'),
    ).toContain('changed no files')
    expect(
      evaluateVerification({
        testCases: [],
        fixCases: [],
        changedFiles: ['src/a.test.ts'],
      }).reasons.join('\n'),
    ).toContain('report has no test cases')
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
