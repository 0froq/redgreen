import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  CONFIG_FILE,
  buildConfig,
  detectRunner,
  loadConfig,
  parseConfig,
  resolveReportPath,
  resolveSessionReportPath,
  runInit,
} from './config.ts'
import type { RepoContext } from './git.ts'
import { createRuntime } from './runtime.ts'

const dirs: string[] = []

async function tempDir(prefix = 'redgreen-config-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('detectRunner', () => {
  it('detects vitest and jest from package.json', async () => {
    const vitestRoot = await tempDir()
    await writeFile(
      join(vitestRoot, 'package.json'),
      JSON.stringify({ devDependencies: { vitest: '^5.0.0' } }),
    )
    expect(await detectRunner(vitestRoot)).toBe('vitest')

    const jestRoot = await tempDir()
    await writeFile(join(jestRoot, 'package.json'), JSON.stringify({ scripts: { test: 'jest' } }))
    expect(await detectRunner(jestRoot)).toBe('jest')
  })

  it('detects pytest from pyproject.toml and falls back to generic', async () => {
    const pytestRoot = await tempDir()
    await writeFile(join(pytestRoot, 'pyproject.toml'), '[tool.pytest.ini_options]\n')
    expect(await detectRunner(pytestRoot)).toBe('pytest')

    const plainRoot = await tempDir()
    await writeFile(join(plainRoot, 'README.md'), 'hello')
    expect(await detectRunner(plainRoot)).toBe('generic')
  })
})

describe('buildConfig', () => {
  it('writes the vitest template with pnpm setup and placeholders', async () => {
    const root = await tempDir()
    await writeFile(join(root, 'pnpm-lock.yaml'), '')
    const config = buildConfig(root, 'vitest')
    expect(config.command).toContain('vitest run')
    expect(config.command).toContain('{report}')
    expect(config.command).toContain('{targets}')
    expect(config.command).toContain('--reporter=junit')
    expect(config.report).toEqual({ format: 'junit', path: 'redgreen/report.xml' })
    expect(config.setup).toBe('pnpm install --frozen-lockfile')
  })

  it('uses jest JSON reports and the npm setup command', async () => {
    const root = await tempDir()
    await writeFile(join(root, 'package-lock.json'), '{}')
    const config = buildConfig(root, 'jest')
    expect(config.command).toContain('npx jest')
    expect(config.report).toEqual({ format: 'jest-json', path: 'redgreen/report.json' })
    expect(config.setup).toBe('npm ci')
  })

  it('uses pytest junitxml and leaves setup unset without dependency files', async () => {
    const root = await tempDir()
    const config = buildConfig(root, 'pytest')
    expect(config.command).toBe('pytest --junitxml={report} {targets}')
    expect(config.report.format).toBe('junit')
    expect(config.setup).toBeUndefined()
  })

  it('gives generic runners a failing template that explains what to edit', async () => {
    const root = await tempDir()
    const config = buildConfig(root, 'generic')
    expect(config.command).toContain('Edit redgreen.config.json')
    expect(config.command).toContain('{report}')
  })
})

describe('parseConfig', () => {
  it('accepts a valid config and preserves optional fields', () => {
    const config = parseConfig({
      runner: 'vitest',
      command: 'test {report}',
      report: { format: 'junit', path: 'report.xml' },
      setup: 'install',
    })
    expect(config).toEqual({
      runner: 'vitest',
      command: 'test {report}',
      report: { format: 'junit', path: 'report.xml' },
      setup: 'install',
    })
  })

  it('rejects malformed configs', () => {
    expect(() => parseConfig(null)).toThrow(/JSON object/)
    expect(() => parseConfig({ command: '', report: { format: 'junit', path: 'x' } })).toThrow(
      /command/,
    )
    expect(() => parseConfig({ command: 'x', report: { format: 'nope', path: 'x' } })).toThrow(
      /report.format/,
    )
    expect(() => parseConfig({ command: 'x', report: { format: 'custom', path: 'x' } })).toThrow(
      /adapter/,
    )
  })
})

describe('loadConfig and report path', () => {
  it('loads from the main root and resolves relative report paths against the git common dir', async () => {
    const root = await tempDir()
    const commonDir = join(root, '.git')
    await mkdir(commonDir, { recursive: true })
    const ctx: RepoContext = {
      root,
      gitDir: join(commonDir, 'worktrees', 'x'),
      commonDir,
      mainRoot: root,
    }
    await writeFile(
      join(root, CONFIG_FILE),
      JSON.stringify({
        command: 'test {report}',
        report: { format: 'junit', path: 'redgreen/report.xml' },
      }),
    )
    const config = await loadConfig(ctx)
    expect(resolveReportPath(ctx, config)).toBe(join(commonDir, 'redgreen/report.xml'))
  })

  it('derives a distinct report path per session and phase', () => {
    const ctx: RepoContext = {
      root: '/tmp/root',
      gitDir: '/tmp/root/.git',
      commonDir: '/tmp/root/.git',
      mainRoot: '/tmp/root',
    }
    const config = {
      command: 'x',
      report: { format: 'junit' as const, path: 'redgreen/report.xml' },
    }
    const red7 = resolveSessionReportPath(
      ctx,
      config,
      { owner: 'up', repo: 'redgreen', number: 7 },
      'red',
    )
    const green7 = resolveSessionReportPath(
      ctx,
      config,
      { owner: 'up', repo: 'redgreen', number: 7 },
      'green',
    )
    const red8 = resolveSessionReportPath(
      ctx,
      config,
      { owner: 'up', repo: 'redgreen', number: 8 },
      'red',
    )
    expect(red7).toBe('/tmp/root/.git/redgreen/report-up-redgreen-7-red.xml')
    expect(new Set([red7, green7, red8]).size).toBe(3)
  })

  it('keeps absolute report paths as-is', () => {
    const ctx: RepoContext = {
      root: '/tmp/root',
      gitDir: '/tmp/root/.git',
      commonDir: '/tmp/root/.git',
      mainRoot: '/tmp/root',
    }
    const config = { command: 'x', report: { format: 'junit' as const, path: '/tmp/out.xml' } }
    expect(resolveReportPath(ctx, config)).toBe('/tmp/out.xml')
  })

  it('reports a missing config clearly', async () => {
    const root = await tempDir()
    const ctx: RepoContext = {
      root,
      gitDir: join(root, '.git'),
      commonDir: join(root, '.git'),
      mainRoot: root,
    }
    await expect(loadConfig(ctx)).rejects.toThrow(new RegExp(CONFIG_FILE))
  })
})

describe('runInit', () => {
  it('writes config once and refuses to overwrite without force', async () => {
    const root = await tempDir()
    execFileSync('git', ['init', '-q'], { cwd: root })
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ devDependencies: { vitest: '^5.0.0' } }),
    )
    await writeFile(join(root, 'pnpm-lock.yaml'), '')
    const out: string[] = []
    const err: string[] = []
    const runtime = createRuntime({
      cwd: root,
      out: line => out.push(line),
      err: line => err.push(line),
    })

    expect(await runInit(runtime)).toBe(0)
    const written = JSON.parse(await readFile(join(root, CONFIG_FILE), 'utf8')) as {
      runner: string
      command: string
    }
    expect(written.runner).toBe('vitest')
    expect(written.command).toContain('{report}')

    expect(await runInit(runtime)).toBe(2)
    expect(err.join('\n')).toContain('already exists')

    expect(await runInit(runtime, { force: true })).toBe(0)
    expect(out.length).toBe(2)
  })
})
