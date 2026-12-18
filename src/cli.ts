import { runFix } from './commands/fix.ts'
import { runPublish } from './commands/publish.ts'
import { runProve } from './commands/prove.ts'
import { runRevert } from './commands/revert.ts'
import { runStart } from './commands/start.ts'
import { runStatus } from './commands/status.ts'
import { runWatch } from './commands/watch.ts'
import { runInit } from './config.ts'
import { EXIT_MANUAL, EXIT_OK, RedgreenError } from './errors.ts'
import { createRuntime, type Runtime } from './runtime.ts'

export const VERSION = '0.1.0'

export const HELP_TEXT = `redgreen — test-first regression proof for pull requests

Usage: redgreen <command> [options]

Commands:
  init [--force]                    Detect the test runner and write redgreen.config.json
  start <pr-url>                    Create a dedicated worktree at the PR head
  prove --file <path>|--id <id>    Run tests, check red evidence, commit the test commit
  fix                              Run tests, check green evidence, commit the fix commit
  publish                          Push both commits and post the generated PR comment
  status                           Show SHAs, PR head match, CI status, and comment
  watch [--interval ms] [--timeout ms]
                                   Wait for CI on the fix commit and update the comment
  revert                           Withdraw the published evidence

Common options:
  --pr <url>                       Select a session explicitly
  -m, --message <text>             Commit message for prove or fix
  -h, --help                       Show this help
  -V, --version                    Show the version

Exit codes:
  0  success
  1  red/green gate not passed (modify the test or fix and rerun)
  2  refused, manual action needed, or command error
`

export interface ParsedArgs {
  command: string
  positionals: string[]
  files: string[]
  ids: string[]
  force: boolean
  help: boolean
  message?: string
  pr?: string
  intervalMs?: number
  timeoutMs?: number
}

export function parseCliArgs(argv: string[]): ParsedArgs {
  const parsed: ParsedArgs = {
    command: 'help',
    positionals: [],
    files: [],
    ids: [],
    force: false,
    help: false,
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
    else if (name === '--file') parsed.files.push(value())
    else if (name === '--id') parsed.ids.push(value())
    else if (name === '--message' || name === '-m') parsed.message = value()
    else if (name === '--pr') parsed.pr = value()
    else if (name === '--interval') parsed.intervalMs = parseDuration(value(), name)
    else if (name === '--timeout') parsed.timeoutMs = parseDuration(value(), name)
    else if (name.startsWith('-')) throw new RedgreenError(`unknown option: ${name}`)
    else parsed.positionals.push(arg)
  }
  return parsed
}

function parseDuration(value: string, name: string): number {
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0) {
    throw new RedgreenError(`${name} must be a non-negative number of milliseconds`)
  }
  return number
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
        if (!url) throw new RedgreenError('usage: redgreen start <pr-url>')
        return await runStart(runtime, url)
      }
      case 'prove':
        if (parsed.positionals.length > 0) {
          throw new RedgreenError(`unexpected argument for prove: ${parsed.positionals[0]}`)
        }
        return await runProve(runtime, {
          ids: parsed.ids,
          files: parsed.files,
          ...(parsed.message ? { message: parsed.message } : {}),
          ...prOption,
        })
      case 'fix':
        return await runFix(runtime, {
          ...(parsed.message ? { message: parsed.message } : {}),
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
