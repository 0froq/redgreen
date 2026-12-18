import type { GateResult, TargetSpec, TestCaseResult } from './types.ts'

export interface RedGateOutcome extends GateResult {
  targets: TestCaseResult[]
  targetIds: string[]
}

export interface GreenGateOutcome extends GateResult {
  targets: TestCaseResult[]
  resolved: string[]
  newFailures: string[]
  stillFailing: string[]
}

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

function dedupeById(cases: TestCaseResult[]): TestCaseResult[] {
  const seen = new Set<string>()
  const result: TestCaseResult[] = []
  for (const testCase of cases) {
    if (seen.has(testCase.id)) continue
    seen.add(testCase.id)
    result.push(testCase)
  }
  return result
}

export function selectTargets(
  cases: TestCaseResult[],
  spec: TargetSpec,
): {
  targets: TestCaseResult[]
  missingIds: string[]
  missingFiles: string[]
} {
  const selected: TestCaseResult[] = []
  const missingIds: string[] = []
  const missingFiles: string[] = []

  for (const id of spec.ids ?? []) {
    const found = cases.find(c => c.id === id)
    if (found) selected.push(found)
    else missingIds.push(id)
  }
  for (const file of spec.files ?? []) {
    const matched = cases.filter(c => matchesFile(c, file))
    if (matched.length === 0) missingFiles.push(file)
    selected.push(...matched)
  }
  return { targets: dedupeById(selected), missingIds, missingFiles }
}

export function evaluateRed(cases: TestCaseResult[], spec: TargetSpec): RedGateOutcome {
  const reasons: string[] = []
  const warnings: string[] = []
  const ids = spec.ids ?? []
  const files = spec.files ?? []
  if (ids.length === 0 && files.length === 0) {
    reasons.push('no target tests selected: pass --file <path> and/or --id <test-id>')
  }

  const { targets, missingIds, missingFiles } = selectTargets(cases, spec)
  for (const id of missingIds) reasons.push(`target test not found in report: ${id}`)
  for (const file of missingFiles) {
    reasons.push(
      `no reported test cases matched target file: ${file} (not collected or wrong path?)`,
    )
  }

  for (const target of targets) {
    if (target.status !== 'failed') {
      reasons.push(`target test did not fail: ${target.id} (status: ${target.status})`)
      continue
    }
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

  const failing = failureSet(cases)
  return {
    ok: reasons.length === 0,
    reasons,
    warnings,
    failing,
    targets,
    targetIds: targets.map(t => t.id),
  }
}

export interface RedEvidence {
  targetIds: string[]
  failing: string[]
}

export function evaluateGreen(cases: TestCaseResult[], red: RedEvidence): GreenGateOutcome {
  const reasons: string[] = []
  const warnings: string[] = []
  const failingNow = failureSet(cases)
  const resolved = setDifference(red.failing, failingNow)
  const newFailures = setDifference(failingNow, red.failing)

  if (red.targetIds.length === 0) {
    reasons.push('red evidence has no target test IDs')
  }

  const targets: TestCaseResult[] = []
  for (const id of red.targetIds) {
    const found = cases.find(c => c.id === id)
    if (!found) {
      reasons.push(`target test missing from green report: ${id} (collection error?)`)
      continue
    }
    targets.push(found)
    if (found.status !== 'passed') {
      reasons.push(`target test did not pass: ${id} (status: ${found.status})`)
    }
  }
  if (newFailures.length > 0) {
    reasons.push(`new failures appeared after the fix: ${newFailures.join(', ')}`)
  }

  return {
    ok: reasons.length === 0,
    reasons,
    warnings,
    failing: failingNow,
    targets,
    resolved,
    newFailures,
    stillFailing: failingNow,
  }
}
