import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { parseCliArgs, runCli } from './cli.ts'
import { createRuntime } from './runtime.ts'
import { readRecord } from './state.ts'
import { createFixture, gitSync, updateFixtureState, type Fixture } from './test-helpers.ts'

const dirs: string[] = []
const fixtures: Fixture[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'redgreen-cli-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
  await Promise.all(fixtures.splice(0).map(item => rm(item.root, { recursive: true, force: true })))
})

function capture(item?: Fixture, cwd?: string) {
  const out: string[] = []
  const err: string[] = []
  const runtime = createRuntime({
    cwd: cwd ?? item?.repo ?? process.cwd(),
    ...(item ? { env: item.env } : {}),
    out: line => out.push(line),
    err: line => err.push(line),
  })
  return { runtime, out, err }
}

describe('parseCliArgs', () => {
  it('parses help, version, and command options', () => {
    expect(parseCliArgs([])).toMatchObject({ command: 'help' })
    expect(parseCliArgs(['--help'])).toMatchObject({ command: 'help' })
    expect(parseCliArgs(['--version'])).toMatchObject({ command: 'version' })

    const parsed = parseCliArgs([
      'verify',
      '--no-baseline',
      '--no-preview',
      '--pr',
      'https://github.com/up/redgreen/pull/7',
    ])
    expect(parsed).toMatchObject({
      command: 'verify',
      baseline: false,
      preview: false,
      pr: 'https://github.com/up/redgreen/pull/7',
    })

    expect(parseCliArgs(['watch', '--interval', '5', '--timeout=20'])).toMatchObject({
      command: 'watch',
      intervalMs: 5,
      timeoutMs: 20,
    })
    expect(parseCliArgs(['watch', '--interval', '500ms', '--timeout=2s'])).toMatchObject({
      intervalMs: 500,
      timeoutMs: 2000,
    })
    expect(parseCliArgs(['init', '--force'])).toMatchObject({ force: true })
  })

  it('rejects missing values, bad durations, and unknown options', () => {
    expect(() => parseCliArgs(['verify', '--pr'])).toThrow(/missing value for --pr/)
    expect(() => parseCliArgs(['watch', '--timeout', 'soon'])).toThrow(/non-negative number/)
    expect(() => parseCliArgs(['status', '--nope'])).toThrow(/unknown option: --nope/)
  })
})

describe('runCli', () => {
  it('prints help and version', async () => {
    const { runtime, out } = capture()
    expect(await runCli(['--help'], runtime)).toBe(0)
    expect(out.join('\n')).toContain('Usage: redgreen <command> [options]')
    out.length = 0
    expect(await runCli(['--version'], runtime)).toBe(0)
    expect(out).toEqual(['0.1.0'])
  })

  it('returns exit code 2 for usage errors and non-repository commands', async () => {
    const { runtime, err } = capture()
    expect(await runCli(['nope'], runtime)).toBe(2)
    expect(err.join('\n')).toContain('unknown command: nope')
    err.length = 0

    expect(await runCli(['start'], runtime)).toBe(2)
    expect(err.join('\n')).toContain('usage: redgreen start <target>')

    const dir = await tempDir()
    const local = capture(undefined, dir)
    expect(await runCli(['status'], local.runtime)).toBe(2)
    expect(local.err.join('\n')).toContain('not inside a git repository')
  })

  it('runs init and respects --force', async () => {
    const dir = await tempDir()
    execFileSync('git', ['init', '-q'], { cwd: dir })
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ devDependencies: { vitest: '^5.1.2' } }),
    )
    const { runtime, out, err } = capture(undefined, dir)
    expect(await runCli(['init'], runtime)).toBe(0)
    expect(out.join('\n')).toContain('runner: vitest')
    const config = JSON.parse(await readFile(join(dir, 'redgreen.config.json'), 'utf8')) as {
      runner: string
    }
    expect(config.runner).toBe('vitest')
    expect(await runCli(['init'], runtime)).toBe(2)
    expect(err.join('\n')).toContain('already exists')
    expect(await runCli(['init', '--force'], runtime)).toBe(0)
  })
})

describe('CLI lifecycle', () => {
  it('drives start, manual commits, verify, publish, status, and revert through CLI dispatch', async () => {
    const item = await createFixture()
    fixtures.push(item)
    await updateFixtureState(item, { pushPermission: true })
    const { runtime, out, err } = capture(item)

    expect(await runCli(['start', item.prUrl], runtime)).toBe(0)
    const common = join(item.repo, '.git')
    const pr = { owner: 'up', repo: 'redgreen', number: 7, url: item.prUrl }
    const record = (await readRecord(common, pr))!
    const worktree = record.worktree
    expect(out.join('\n')).toContain(`worktree: ${worktree}`)

    await writeFile(join(worktree, 'src/regression.test.ts'), '// regression test\n')
    gitSync(worktree, ['add', '-A'])
    gitSync(worktree, ['commit', '-qm', 'test: add regression test'])
    await writeFile(join(worktree, 'src/app.txt'), 'breaks-other\n')
    gitSync(worktree, ['add', '-A'])
    gitSync(worktree, ['commit', '-qm', 'fix: lifecycle fix'])

    err.length = 0
    expect(await runCli(['verify', '--no-preview'], runtime)).toBe(1)
    expect(err.join('\n')).toContain('gate: new failures appeared on the fix commit')

    await writeFile(join(worktree, 'src/app.txt'), 'fixed\n')
    gitSync(worktree, ['add', '-A'])
    gitSync(worktree, ['commit', '--amend', '--no-edit', '-q'])
    expect(await runCli(['verify', '--no-preview'], runtime)).toBe(0)
    expect(gitSync(worktree, ['log', '-1', '--format=%s'])).toBe('fix: lifecycle fix')

    out.length = 0
    expect(await runCli(['publish'], runtime)).toBe(0)
    expect(out.join('\n')).toContain('published: fork path maint/redgreen:pr-7')
    expect(out.join('\n')).toContain('fork PR: https://github.com/contrib/redgreen/pull/12')
    expect((await readRecord(common, pr))?.status).toBe('published')

    out.length = 0
    expect(await runCli(['status'], runtime)).toBe(0)
    const statusOut = out.join('\n')
    expect(statusOut).toContain('status: published')
    expect(statusOut).toContain('start head:')
    expect(statusOut).toContain('PR head:')

    out.length = 0
    expect(await runCli(['revert'], runtime)).toBe(0)
    expect(out.join('\n')).toContain('closed fork PR: https://github.com/contrib/redgreen/pull/12')
    expect((await readRecord(common, pr))?.status).toBe('reverted')
  })
})

it('parses minute duration suffixes', () => {
  expect(parseCliArgs(['watch', '--timeout', '2m']).timeoutMs).toBe(120_000)
})
