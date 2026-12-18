import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, extname } from 'node:path'

import type { Runtime, RunResult } from './runtime.ts'
import type { RedgreenConfig, TestCaseResult } from './types.ts'

export interface TargetSpecInput {
  ids: string[]
  files: string[]
}

export function shellQuote(value: string): string {
  if (/^[\w@%+=:,./-]+$/.test(value)) return value
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export function targetFilesFromSpec(spec: TargetSpecInput): string[] {
  const files = [...spec.files]
  for (const id of spec.ids) {
    const suite = id.split('::')[0] ?? ''
    if (isPathShaped(suite) && !files.includes(suite)) files.push(suite)
  }
  return files
}

function isPathShaped(suite: string): boolean {
  return suite.includes('/') || /\.(?:[cm]?[jt]sx?|py|rb|go|rs)$/i.test(suite)
}

function normalizeCommandWhitespace(text: string): string {
  let result = ''
  let quote: "'" | '"' | null = null
  for (const char of text) {
    if (quote) {
      result += char
      if (char === quote) quote = null
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      result += char
      continue
    }
    if (char === ' ' || char === '\t') {
      if (result === '' || result.endsWith(' ') || result.endsWith('\t') || result.endsWith('\n')) {
        continue
      }
      result += char
      continue
    }
    result += char
  }
  return result.trim()
}

export function resolveCommandTemplate(
  template: string,
  options: { report: string; targets: string[] },
): string {
  const quotedTargets = options.targets.map(shellQuote).join(' ')
  let command = template.replaceAll('{report}', shellQuote(options.report))
  command = command.replaceAll('{targets}', quotedTargets)
  return normalizeCommandWhitespace(command)
}

export function displayCommandFor(
  template: string,
  options: { reportLabel: string; targets: string[] },
): string {
  const targets = options.targets.map(shellQuote).join(' ')
  let command = template.replaceAll('{report}', shellQuote(options.reportLabel))
  command = command.replaceAll('{targets}', targets)
  return normalizeCommandWhitespace(command)
}

export interface GateDiagnosticsInput {
  logFile: string
  result: RunResult
  targets?: TestCaseResult[]
}

export function formatGateDiagnostics(options: GateDiagnosticsInput): string[] {
  const lines = [`log: ${options.logFile}`]
  const combined = [options.result.stdout, options.result.stderr]
    .filter(part => part.trim() !== '')
    .join('\n')
    .trim()
  if (combined) {
    const tail = combined
      .split('\n')
      .slice(-10)
      .map(line => (line.length > 300 ? `${line.slice(0, 300)}...` : line))
    lines.push('output (tail):', ...tail.map(line => `  ${line}`))
  }
  for (const target of options.targets ?? []) {
    if (target.failure && target.failureKind !== 'assertion') {
      const excerpt =
        target.failure.length > 500 ? `${target.failure.slice(0, 500)}...` : target.failure
      lines.push(`failure excerpt (${target.id}): ${excerpt}`)
    }
  }
  return lines
}

export interface RunTestsOptions {
  runtime: Runtime
  cwd: string
  config: RedgreenConfig
  reportPath: string
  logFile: string
  targetSpec: TargetSpecInput
}

export interface RunTestsOutcome {
  displayCommand: string
  command: string
  result: RunResult
  logFile: string
}

export async function runTests(options: RunTestsOptions): Promise<RunTestsOutcome> {
  const { runtime, cwd, config, reportPath, logFile, targetSpec } = options
  const targets = targetFilesFromSpec(targetSpec)
  const command = resolveCommandTemplate(config.command, { report: reportPath, targets })
  const displayCommand = displayCommandFor(config.command, {
    reportLabel: config.report.path,
    targets,
  })

  await mkdir(dirname(reportPath), { recursive: true })
  await rm(reportPath, { force: true })
  await mkdir(dirname(logFile), { recursive: true })

  const result = await runtime.run('sh', ['-c', command], { cwd })
  const logText = [
    `$ ${displayCommand}`,
    `# cwd: ${cwd}`,
    `# exit: ${result.code}`,
    '',
    result.stdout,
    result.stderr,
  ].join('\n')
  await writeFile(logFile, logText)

  const ext = extname(reportPath)
  const reportCopy = `${logFile.replace(/\.[^.]+$/, '')}-report${ext}`
  try {
    const { copyFile } = await import('node:fs/promises')
    await copyFile(reportPath, reportCopy)
  } catch {
    // No report produced; the caller reports the missing report as a gate failure.
  }

  return { displayCommand, command, result, logFile }
}
