export type ReportFormat = 'junit' | 'vitest-json' | 'jest-json' | 'custom'

export interface ReportConfig {
  format: ReportFormat
  path: string
  adapter?: string
}

export interface RedgreenConfig {
  runner?: string
  command: string
  report: ReportConfig
  setup?: string
}

export type FailureKind = 'assertion' | 'error' | 'unknown'

export type TestStatus = 'passed' | 'failed' | 'skipped' | 'other'

export interface TestCaseResult {
  id: string
  suite: string
  file?: string
  name: string
  status: TestStatus
  failureKind?: FailureKind
  failure?: string
  message?: string
}

export interface TestReport {
  cases: TestCaseResult[]
  format: ReportFormat | 'custom'
}

export interface TargetSpec {
  ids?: string[]
  files?: string[]
}

export interface GateResult {
  ok: boolean
  reasons: string[]
  warnings: string[]
  failing: string[]
}
