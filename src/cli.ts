import { runPublish } from './commands/publish.ts'
import { runRevert } from './commands/revert.ts'
import { runStart } from './commands/start.ts'
import { runStatus } from './commands/status.ts'
import { runVerify } from './commands/verify.ts'
import { runWatch } from './commands/watch.ts'
import { runInit } from './config.ts'
import { EXIT_MANUAL, EXIT_OK, RedgreenError } from './errors.ts'
import { createRuntime, type Runtime } from './runtime.ts'

export const VERSION = '0.1.0'

export const HELP_TEXT = `redgreen — test-first regression proof for pull requests and branches

Usage: redgreen <command> [options]

Commands:
  init [--force]                    Detect the test runner and write redgreen.config.json
  start <target>                    Create a .redgreen worktree and branch at a PR or branch head
  verify                            Verify the two manual commits and open a dry-run preview
  publish                           Push the two commits to your fork and open a redgreen PR
  status                            Show SHAs, target head, CI status, and comment
  watch [--interval 10s] [--timeout 30m]
                                   Wait for CI on the fix commit and update the comment
                                   Durations accept ms, s, or m suffixes (default ms)
  revert                            Close the redgreen PR and clean up the worktree

Options:
  --no-baseline                    Skip the baseline test run in verify
  --no-preview                     Do not start the local read-only preview server
  --pr <url>                       Select a session explicitly
  -h, --help                       Show this help
  -V, --version                    Show the version

Exit codes:
  0  success
  1  verification gate not passed
  2  refused, manual action needed, or command error
`

export interface ParsedArgs {
  command: string
  positionals: string[]
  force: boolean
  help: boolean
  baseline: boolean
  preview: boolean
  pr?: string
  intervalMs?: number
  timeoutMs?: number
}

export function parseCliArgs(argv: string[]): ParsedArgs {
  const parsed: ParsedArgs = {
    command: 'help',
    positionals: [],
    force: false,
    help: false,
    baseline: true,
    preview: true,
  }
  const args = [...argv]
  const first = args.shift()
  if (!first || first === '--help' || first === '-h') return parsed
  if (first === '--version' || first === '-V') return { ...parsed, command: 'version' }
  parsed.command = first

  for (let index = 0; index < args.length; index++) {
    const arg = args[index] as string
    let name = arg
    let inlineValue: string | undefined
    if (arg.startsWith('--') && arg.includes('=')) {
      const eq = arg.indexOf('=')
      name = arg.slice(0, eq)
      inlineValue = arg.slice(eq + 1)
    }
    const value = (): string => {
      if (inlineValue !== undefined) return inlineValue
      const next = args[++index]
      if (next === undefined) throw new RedgreenError(`missing value for ${name}`)
      return next
    }
    if (name === '--help' || name === '-h') parsed.help = true
    else if (name === '--force') parsed.force = true
    else if (name === '--no-baseline') parsed.baseline = false
    else if (name === '--no-preview') parsed.preview = false
    else if (name === '--pr') parsed.pr = value()
    else if (name === '--interval') parsed.intervalMs = parseDuration(value(), name)
    else if (name === '--timeout') parsed.timeoutMs = parseDuration(value(), name)
    else if (name.startsWith('-')) throw new RedgreenError(`unknown option: ${name}`)
    else parsed.positionals.push(arg)
  }
  return parsed
}

function parseDuration(value: string, name: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m)?$/.exec(value.trim())
  const amount = match ? Number(match[1]) : Number.NaN
  if (!match || !Number.isFinite(amount)) {
    throw new RedgreenError(
      `${name} must be a non-negative number of milliseconds (use ms, s, or m suffix)`,
    )
  }
  const unit = match[2] ?? 'ms'
  // const factor = unit === 'ms' ? 1 : 1000
  const factor = unit === 'ms' ? 1 : unit === 's' ? 1000 : 60_000
  return amount * factor
}

export async function runCli(argv: string[], runtime: Runtime = createRuntime()): Promise<number> {
  try {
    const parsed = parseCliArgs(argv)
    if (parsed.help) {
      runtime.out(HELP_TEXT)
      return EXIT_OK
    }
    const prOption = parsed.pr ? { pr: parsed.pr } : {}

    switch (parsed.command) {
      case 'help':
        runtime.out(HELP_TEXT)
        return EXIT_OK
      case 'version':
        runtime.out(VERSION)
        return EXIT_OK
      case 'init':
        return await runInit(runtime, { force: parsed.force })
      case 'start': {
        const url = parsed.positionals[0]
        if (!url) throw new RedgreenError('usage: redgreen start <target>')
        return await runStart(runtime, url)
      }
      case 'verify':
        if (parsed.positionals.length > 0) {
          throw new RedgreenError(`unexpected argument for verify: ${parsed.positionals[0]}`)
        }
        return await runVerify(runtime, {
          baseline: parsed.baseline,
          preview: parsed.preview,
          ...prOption,
        })
      case 'publish':
        return await runPublish(runtime, prOption)
      case 'status':
        return await runStatus(runtime, prOption)
      case 'watch':
        return await runWatch(runtime, {
          ...(parsed.intervalMs !== undefined ? { intervalMs: parsed.intervalMs } : {}),
          ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
          ...prOption,
        })
      case 'revert':
        return await runRevert(runtime, prOption)
      default:
        throw new RedgreenError(`unknown command: ${parsed.command}\nRun redgreen --help for usage`)
    }
  } catch (error) {
    if (error instanceof RedgreenError) {
      runtime.err(`error: ${error.message}`)
      return error.exitCode
    }
    runtime.err(`error: ${error instanceof Error ? error.message : String(error)}`)
    return EXIT_MANUAL
  }
}
