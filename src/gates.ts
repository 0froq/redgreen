import type { GateResult, TestCaseResult } from './types.ts'

function normalizeTargetFile(file: string): string {
  return file.replace(/\\/g, '/').replace(/^\.\//, '')
}

function pathToModuleDot(file: string): string {
  const lastDot = file.lastIndexOf('.')
  const withoutExt = lastDot > file.lastIndexOf('/') ? file.slice(0, lastDot) : file
  return withoutExt.replace(/\//g, '.')
}

export function matchesFile(testCase: TestCaseResult, target: string): boolean {
  const file = normalizeTargetFile(target)
  if (testCase.file === file || testCase.suite === file) return true
  if (testCase.id.startsWith(`${file}::`)) return true
  const dot = pathToModuleDot(file)
  return testCase.suite === dot || testCase.suite.startsWith(`${dot}.`)
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

export function failureSet(cases: TestCaseResult[]): string[] {
  return [...new Set(cases.filter(c => c.status === 'failed').map(c => c.id))].sort(compareStrings)
}

export function setDifference(left: string[], right: string[]): string[] {
  const rightSet = new Set(right)
  return [...new Set(left)].filter(item => !rightSet.has(item)).sort(compareStrings)
}

export interface VerificationInput {
  testCases: TestCaseResult[]
  fixCases: TestCaseResult[]
  baselineCases?: TestCaseResult[]
  changedFiles: string[]
}

export interface VerificationOutcome extends GateResult {
  targetIds: string[]
  targets: TestCaseResult[]
  targetFixCases: TestCaseResult[]
  baselineFailing: string[]
  resolved: string[]
  newFailures: string[]
  stillFailing: string[]
}

export function evaluateVerification(input: VerificationInput): VerificationOutcome {
  const reasons: string[] = []
  const warnings: string[] = []
  const baselineFailing = input.baselineCases ? failureSet(input.baselineCases) : []
  const testFailing = failureSet(input.testCases)
  const fixFailing = failureSet(input.fixCases)
  const comparisonSet = input.baselineCases ? baselineFailing : testFailing

  if (input.changedFiles.length === 0) {
    reasons.push('test commit changed no files')
  }
  if (input.changedFiles.length > 0 && input.testCases.length === 0) {
    reasons.push('test commit report has no test cases (collection error?)')
  }

  const changedTestCases = input.testCases.filter(c =>
    input.changedFiles.some(file => matchesFile(c, file)),
  )
  const targets = changedTestCases.filter(
    c => c.status === 'failed' && !baselineFailing.includes(c.id),
  )
  if (targets.length === 0 && input.changedFiles.length > 0) {
    reasons.push(
      'no failing target test found in files changed by the test commit' +
        (input.baselineCases ? ' (baseline failures are excluded)' : ''),
    )
  }

  for (const target of targets) {
    if (target.failureKind === 'error') {
      reasons.push(
        `target test failed with a runtime or collection error, not an assertion: ${target.id}`,
      )
    } else if (target.failureKind !== 'assertion') {
      warnings.push(
        `target test failure kind is unknown; confirm the excerpt is an assertion failure, not a compile or dependency error: ${target.id}`,
      )
    }
  }

  const targetIds = targets.map(t => t.id)
  const targetFixCases: TestCaseResult[] = []
  for (const id of targetIds) {
    const found = input.fixCases.find(c => c.id === id)
    if (!found) {
      reasons.push(`target test missing from fix report: ${id} (collection error?)`)
      continue
    }
    targetFixCases.push(found)
    if (found.status !== 'passed') {
      reasons.push(`target test did not pass on the fix commit: ${id} (status: ${found.status})`)
    }
  }

  const newFailures = setDifference(fixFailing, comparisonSet)
  if (newFailures.length > 0) {
    reasons.push(`new failures appeared on the fix commit: ${newFailures.join(', ')}`)
  }

  return {
    ok: reasons.length === 0,
    reasons,
    warnings,
    failing: fixFailing,
    targetIds,
    targets,
    targetFixCases,
    baselineFailing,
    resolved: targetIds,
    newFailures,
    stillFailing: fixFailing,
  }
}
