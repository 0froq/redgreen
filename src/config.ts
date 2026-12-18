import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path'

import { RedgreenError } from './errors.ts'
import { repoContext, type RepoContext } from './git.ts'
import type { Runtime } from './runtime.ts'
import type { RedgreenConfig, ReportFormat } from './types.ts'

export const CONFIG_FILE = 'redgreen.config.json'

export type RunnerPreset = 'vitest' | 'jest' | 'pytest' | 'generic'

const FORMATS: ReportFormat[] = ['junit', 'vitest-json', 'jest-json', 'custom']

export async function detectRunner(root: string): Promise<RunnerPreset> {
  const packagePath = join(root, 'package.json')
  if (existsSync(packagePath)) {
    try {
      const pkg = JSON.parse(await readFile(packagePath, 'utf8')) as Record<string, unknown>
      const haystack = JSON.stringify(pkg)
      if (/\bvitest\b/.test(haystack)) return 'vitest'
      if (/\bjest\b/.test(haystack)) return 'jest'
    } catch {
      // A malformed package.json should not stop detection from checking other runners.
    }
  }
  if (await hasPytestConfig(root)) return 'pytest'
  return 'generic'
}

async function hasPytestConfig(root: string): Promise<boolean> {
  for (const file of ['pytest.ini', 'conftest.py']) {
    if (existsSync(join(root, file))) return true
  }
  for (const file of ['pyproject.toml', 'tox.ini', 'setup.cfg']) {
    const path = join(root, file)
    if (!existsSync(path)) continue
    const text = await readFile(path, 'utf8').catch(() => '')
    if (text.includes('pytest')) return true
  }
  const requirements = join(root, 'requirements.txt')
  if (existsSync(requirements)) {
    const text = await readFile(requirements, 'utf8').catch(() => '')
    if (/\bpytest\b/.test(text)) return true
  }
  return false
}

export function detectExecPrefix(root: string): string {
  if (existsSync(join(root, 'pnpm-lock.yaml'))) return 'pnpm exec'
  if (existsSync(join(root, 'yarn.lock'))) return 'yarn'
  if (existsSync(join(root, 'package-lock.json'))) return 'npx'
  return 'pnpm exec'
}

export function detectSetupCommand(root: string): string | undefined {
  if (existsSync(join(root, 'pnpm-lock.yaml'))) return 'pnpm install --frozen-lockfile'
  if (existsSync(join(root, 'yarn.lock'))) return 'yarn install --frozen-lockfile'
  if (existsSync(join(root, 'package-lock.json'))) return 'npm ci'
  if (existsSync(join(root, 'uv.lock'))) return 'uv sync'
  if (existsSync(join(root, 'requirements.txt'))) return 'pip install -r requirements.txt'
  return undefined
}

export function buildConfig(root: string, runner: RunnerPreset): RedgreenConfig {
  const exec = detectExecPrefix(root)
  const setup = detectSetupCommand(root)
  const config: RedgreenConfig = {
    runner,
    command: '',
    report: { format: 'junit', path: 'redgreen/report.xml' },
  }

  if (runner === 'vitest') {
    config.command = `${exec} vitest run --reporter=junit --outputFile={report} {targets}`
  } else if (runner === 'jest') {
    config.command = `${exec} jest --json --outputFile={report} {targets}`
    config.report = { format: 'jest-json', path: 'redgreen/report.json' }
  } else if (runner === 'pytest') {
    config.command = `pytest --junitxml={report} {targets}`
  } else {
    config.command =
      'echo "Edit redgreen.config.json: run tests and write a JUnit XML report to {report}" >&2; exit 1'
  }

  if (setup) config.setup = setup
  return config
}

export function parseConfig(raw: unknown): RedgreenConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new RedgreenError('redgreen.config.json must be a JSON object')
  }
  const record = raw as Record<string, unknown>
  if (typeof record.command !== 'string' || record.command.trim() === '') {
    throw new RedgreenError('redgreen.config.json: command must be a non-empty string')
  }
  const reportRaw = record.report
  if (!reportRaw || typeof reportRaw !== 'object' || Array.isArray(reportRaw)) {
    throw new RedgreenError('redgreen.config.json: report must be an object')
  }
  const reportObj = reportRaw as Record<string, unknown>
  const format = reportObj.format
  if (typeof format !== 'string' || !FORMATS.includes(format as ReportFormat)) {
    throw new RedgreenError(
      `redgreen.config.json: report.format must be one of ${FORMATS.join(', ')}`,
    )
  }
  if (typeof reportObj.path !== 'string' || reportObj.path.trim() === '') {
    throw new RedgreenError('redgreen.config.json: report.path must be a non-empty string')
  }
  const config: RedgreenConfig = {
    command: record.command,
    report: { format: format as ReportFormat, path: reportObj.path },
  }
  if (record.runner !== undefined) {
    if (typeof record.runner !== 'string') {
      throw new RedgreenError('redgreen.config.json: runner must be a string')
    }
    config.runner = record.runner
  }
  if (reportObj.adapter !== undefined) {
    if (typeof reportObj.adapter !== 'string' || reportObj.adapter.trim() === '') {
      throw new RedgreenError('redgreen.config.json: report.adapter must be a non-empty string')
    }
    config.report.adapter = reportObj.adapter
  }
  if (config.report.format === 'custom' && !config.report.adapter) {
    throw new RedgreenError(
      'redgreen.config.json: report.adapter is required when report.format is custom',
    )
  }
  if (record.setup !== undefined) {
    if (typeof record.setup !== 'string') {
      throw new RedgreenError('redgreen.config.json: setup must be a string')
    }
    config.setup = record.setup
  }
  return config
}

export function configPath(ctx: RepoContext): string {
  return join(ctx.mainRoot, CONFIG_FILE)
}

export async function loadConfig(ctx: RepoContext): Promise<RedgreenConfig> {
  const path = configPath(ctx)
  if (!existsSync(path)) {
    throw new RedgreenError(`no ${CONFIG_FILE} in ${ctx.mainRoot}; run \`redgreen init\` first`)
  }
  let raw: unknown
  try {
    raw = JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    throw new RedgreenError(
      `cannot parse ${path}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return parseConfig(raw)
}

export function resolveReportPath(ctx: RepoContext, config: RedgreenConfig): string {
  const path = config.report.path
  return isAbsolute(path) ? resolve(path) : resolve(ctx.commonDir, path)
}

export function resolveSessionReportPath(
  ctx: RepoContext,
  config: RedgreenConfig,
  pr: { owner: string; repo: string; number: number },
  phase: string,
): string {
  const base = resolveReportPath(ctx, config)
  const ext = extname(base)
  const stem = basename(base, ext)
  return join(dirname(base), `${stem}-${pr.owner}-${pr.repo}-${pr.number}-${phase}${ext}`)
}

export async function writeConfig(root: string, config: RedgreenConfig): Promise<string> {
  const path = join(root, CONFIG_FILE)
  await writeFile(path, `${JSON.stringify(config, null, 2)}\n`)
  return path
}

export async function runInit(
  runtime: Runtime,
  options: { force?: boolean } = {},
): Promise<number> {
  const ctx = await repoContext(runtime)
  const path = configPath(ctx)
  if (existsSync(path) && !options.force) {
    runtime.err(`config already exists: ${path} (use --force to overwrite)`)
    return 2
  }
  const runner = await detectRunner(ctx.mainRoot)
  const config = buildConfig(ctx.mainRoot, runner)
  await writeConfig(ctx.mainRoot, config)
  runtime.out(`wrote ${path} (runner: ${runner})`)
  return 0
}
