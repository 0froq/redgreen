import { readFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { RedgreenError } from './errors.ts'
import type {
  FailureKind,
  RedgreenConfig,
  ReportFormat,
  TestCaseResult,
  TestReport,
  TestStatus,
} from './types.ts'

export class ReportError extends RedgreenError {
  constructor(message: string) {
    super(message, 1)
    this.name = 'ReportError'
  }
}

export interface ParseOptions {
  format: ReportFormat
  cwd: string
  adapter?: string
}

export function normalizeFile(file: string, cwd: string): string {
  let value = file
  if (value.startsWith('file://')) {
    try {
      value = fileURLToPath(value)
    } catch {
      // Keep the original string when it is not a valid file URL.
    }
  }
  if (isAbsolute(value)) value = relative(cwd, value)
  return value.split(sep).join('/').replace(/^\.\//, '')
}

export function makeTestId(suite: string, name: string): string {
  return `${suite}::${name}`
}

export function classifyFailure(message: string | undefined): FailureKind {
  if (!message) return 'unknown'
  if (/\bAssertionError\b/.test(message)) return 'assertion'
  if (
    /(^|\n)\s*(SyntaxError|ImportError|ModuleNotFoundError|Failed to load|Failed to collect|Cannot find module|Transform failed|Parse error|Unexpected token)/.test(
      message,
    )
  ) {
    return 'error'
  }
  return 'unknown'
}

function statusFromString(status: string | undefined): TestStatus {
  if (!status) return 'other'
  const value = status.toLowerCase()
  if (value === 'passed' || value === 'pass' || value === 'success') return 'passed'
  if (value === 'failed' || value === 'fail' || value === 'failure') return 'failed'
  if (['skipped', 'pending', 'todo', 'disabled'].includes(value)) return 'skipped'
  return 'other'
}

function decodeXml(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, code: string) =>
      String.fromCodePoint(Number.parseInt(code, 16)),
    )
    .replace(/&amp;/g, '&')
}

function parseAttributes(source: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const re = /([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
  let match: RegExpExecArray | null
  while ((match = re.exec(source))) {
    attrs[match[1] as string] = decodeXml(match[2] ?? match[3] ?? '')
  }
  return attrs
}

function innerText(body: string): string {
  const cdata: string[] = []
  let text = body.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, content: string) => {
    cdata.push(content)
    return `REDGREEN_CDATA_${cdata.length - 1}_END`
  })
  text = text.replace(/<[^>]+>/g, '')
  text = decodeXml(text).trim()
  return text.replace(/REDGREEN_CDATA_(\d+)_END/g, (_, index: string) => cdata[Number(index)] ?? '')
}

function failureText(body: string | undefined, tag: 'failure' | 'error'): string | undefined {
  const match = body
    ? new RegExp(`<${tag}\\b([^>]*?)(?:/>|>([\\s\\S]*?)</${tag}>)`).exec(body)
    : null
  if (!match) return undefined
  const tagAttrs = parseAttributes(match[1] ?? '')
  const message = tagAttrs.message?.trim()
  const text = innerText(match[2] ?? '').trim()
  if (message && text) return text.startsWith(message) ? text : `${message}\n${text}`
  return text || message || undefined
}

export function parseJunit(xml: string, cwd: string): TestCaseResult[] {
  if (!/<testsuite\b|<testcase\b/.test(xml)) {
    throw new ReportError('JUnit report has no <testsuite> or <testcase> elements')
  }
  const openSuites = (xml.match(/<testsuite\b/g) ?? []).length
  const closeSuites = (xml.match(/<\/testsuite\s*>/g) ?? []).length
  if (openSuites !== closeSuites) {
    throw new ReportError(
      `JUnit report is malformed or truncated: ${openSuites} <testsuite> open, ${closeSuites} closed`,
    )
  }
  const testcaseOpens = (xml.match(/<testcase\b/g) ?? []).length
  const cases: TestCaseResult[] = []
  let parsedCount = 0
  const testcaseRe = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g
  let match: RegExpExecArray | null
  while ((match = testcaseRe.exec(xml))) {
    parsedCount++
    const attrs = parseAttributes(match[1] ?? '')
    const body = match[2]
    const name = attrs.name?.trim() || '(unnamed)'
    const className = attrs.classname?.trim()
    const file = attrs.file ? normalizeFile(attrs.file, cwd) : undefined
    const suite = className || file || 'junit'
    const failure = failureText(body, 'failure')
    const error = failureText(body, 'error')
    const skipped = body !== undefined && /<skipped\b/.test(body)

    let status: TestStatus = 'passed'
    let failureKind: FailureKind | undefined
    let message: string | undefined
    if (failure !== undefined || (body && /<failure\b/.test(body))) {
      status = 'failed'
      const kind = classifyFailure(failure)
      failureKind = kind === 'assertion' ? 'assertion' : kind === 'error' ? 'error' : 'unknown'
      message = failure
    } else if (error !== undefined || (body && /<error\b/.test(body))) {
      status = 'failed'
      failureKind = 'error'
      message = error
    } else if (skipped) {
      status = 'skipped'
    }

    const result: TestCaseResult = {
      id: makeTestId(suite, name),
      suite,
      name,
      status,
    }
    if (file) result.file = file
    if (failureKind) result.failureKind = failureKind
    if (message) result.failure = message
    cases.push(result)
  }
  if (parsedCount !== testcaseOpens) {
    throw new ReportError(
      `JUnit report is malformed or truncated: parsed ${parsedCount} of ${testcaseOpens} <testcase> elements`,
    )
  }
  return cases
}

interface JsonAssertion {
  ancestorTitles?: string[]
  title?: string
  fullName?: string
  status?: string
  failureMessages?: string[]
}

interface JsonResultFile {
  name?: string
  status?: string
  assertionResults?: JsonAssertion[]
  message?: string
}

interface JsonReport {
  testResults?: JsonResultFile[]
}

function parseJsonReport(raw: string, cwd: string, label: string): TestCaseResult[] {
  let parsed: JsonReport
  try {
    parsed = JSON.parse(raw) as JsonReport
  } catch (error) {
    throw new ReportError(
      `${label} report is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.testResults)) {
    throw new ReportError(`${label} report has no testResults array`)
  }
  const cases: TestCaseResult[] = []
  for (const resultFile of parsed.testResults) {
    const file = resultFile.name ? normalizeFile(resultFile.name, cwd) : 'unknown'
    const assertions = Array.isArray(resultFile.assertionResults) ? resultFile.assertionResults : []
    let anyAssertionFailed = false
    for (const assertion of assertions) {
      const name =
        assertion.fullName?.trim() ||
        [...(assertion.ancestorTitles ?? []), assertion.title ?? ''].filter(Boolean).join(' > ') ||
        '(unnamed)'
      const status = statusFromString(assertion.status)
      const message = (assertion.failureMessages ?? []).join('\n').trim() || undefined
      const entry: TestCaseResult = {
        id: makeTestId(file, name),
        suite: file,
        file,
        name,
        status,
      }
      if (status === 'failed') {
        anyAssertionFailed = true
        entry.failureKind = classifyFailure(message)
        if (message) entry.failure = message
      }
      cases.push(entry)
    }
    const fileMessage = typeof resultFile.message === 'string' ? resultFile.message.trim() : ''
    const fileFailed = statusFromString(resultFile.status) === 'failed'
    if (!anyAssertionFailed && (fileFailed || (assertions.length === 0 && fileMessage !== ''))) {
      const suiteCase: TestCaseResult = {
        id: makeTestId(file, '(suite error)'),
        suite: file,
        file,
        name: '(suite error)',
        status: 'failed',
        failureKind: classifyFailure(fileMessage) === 'assertion' ? 'assertion' : 'error',
      }
      if (fileMessage) suiteCase.failure = fileMessage
      cases.push(suiteCase)
    }
  }
  return cases
}

export async function parseReport(text: string, options: ParseOptions): Promise<TestReport> {
  if (options.adapter) {
    const adapterPath = isAbsolute(options.adapter)
      ? options.adapter
      : resolve(options.cwd, options.adapter)
    let mod: { parseReport?: unknown; default?: unknown }
    try {
      mod = (await import(pathToFileURL(adapterPath).href)) as {
        parseReport?: unknown
        default?: unknown
      }
    } catch (error) {
      throw new ReportError(
        `cannot load report adapter ${adapterPath}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    const fn = typeof mod.parseReport === 'function' ? mod.parseReport : mod.default
    if (typeof fn !== 'function') {
      throw new ReportError(`report adapter ${adapterPath} must export a parseReport function`)
    }
    const cases = (await (
      fn as (text: string, context: { cwd: string; format: ReportFormat }) => unknown
    )(text, {
      cwd: options.cwd,
      format: options.format,
    })) as TestCaseResult[]
    if (!Array.isArray(cases)) {
      throw new ReportError(`report adapter ${adapterPath} did not return an array of test cases`)
    }
    return { cases, format: 'custom' }
  }

  if (options.format === 'junit') {
    return { cases: parseJunit(text, options.cwd), format: 'junit' }
  }
  if (options.format === 'vitest-json') {
    return { cases: parseJsonReport(text, options.cwd, 'vitest'), format: 'vitest-json' }
  }
  if (options.format === 'jest-json') {
    return { cases: parseJsonReport(text, options.cwd, 'jest'), format: 'jest-json' }
  }
  throw new ReportError(`report.format custom requires report.adapter in redgreen.config.json`)
}

export interface LoadReportOptions {
  reportPath: string
  config: RedgreenConfig
  cwd: string
  adapterBaseDir?: string
}

export async function loadTestReport(options: LoadReportOptions): Promise<TestReport> {
  let text: string
  try {
    text = await readFile(options.reportPath, 'utf8')
  } catch {
    throw new ReportError(`test report not found: ${options.reportPath}`)
  }
  if (text.trim() === '') {
    throw new ReportError(`test report is empty: ${options.reportPath}`)
  }
  const adapter = options.config.report.adapter
    ? resolve(options.adapterBaseDir ?? options.cwd, options.config.report.adapter)
    : undefined
  return parseReport(text, { format: options.config.report.format, cwd: options.cwd, adapter })
}
