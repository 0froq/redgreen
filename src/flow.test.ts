import { existsSync } from 'node:fs'
import { readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { runFix } from './commands/fix.ts'
import { runProve } from './commands/prove.ts'
import { runStart } from './commands/start.ts'
import { createRuntime } from './runtime.ts'
import { readRecord } from './state.ts'
import {
  createFixture,
  gitSync,
  readFixtureState,
  updateFixtureState,
  type Fixture,
} from './test-helpers.ts'

const fixtures: Fixture[] = []

async function fixture(): Promise<Fixture> {
  const created = await createFixture()
  fixtures.push(created)
  return created
}

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(item => rm(item.root, { recursive: true, force: true })))
})

function runtimeFor(item: Fixture, cwd = item.repo) {
  const out: string[] = []
  const err: string[] = []
  const runtime = createRuntime({
    cwd,
    env: item.env,
    out: line => out.push(line),
    err: line => err.push(line),
  })
  return { runtime, out, err }
}

const pr = {
  owner: 'up',
  repo: 'redgreen',
  number: 7,
  url: 'https://github.com/up/redgreen/pull/7',
}

describe('start', () => {
  it('refuses a closed PR', async () => {
    const item = await fixture()
    const state = await readFixtureState(item)
    await updateFixtureState(item, { pr: { ...(state.pr as object), state: 'CLOSED' } })
    const { runtime } = runtimeFor(item)
    await expect(runStart(runtime, item.prUrl)).rejects.toThrow(/only open PRs/)
    expect(await readRecord(join(item.repo, '.git'), pr)).toBeUndefined()
  })

  it('creates a dedicated worktree at the PR head and runs setup', async () => {
    const item = await fixture()
    const { runtime, out } = runtimeFor(item)
    expect(await runStart(runtime, item.prUrl)).toBe(0)

    const record = await readRecord(join(item.repo, '.git'), pr)
    expect(record?.status).toBe('started')
    expect(record?.pr.startSha).toBe(item.startSha)
    expect(record?.pr.baseSha).toBe(item.baseSha)
    expect(record?.pr.headRepo).toBe('contrib/redgreen')
    expect(record?.worktree).toBe(
      await realpath(join(item.repo, '.git', 'redgreen', 'worktrees', 'up-redgreen-7')),
    )
    expect(gitSync(record!.worktree, ['rev-parse', 'HEAD'])).toBe(item.startSha)
    expect(gitSync(record!.worktree, ['branch', '--show-current'])).toBe(record!.branch)
    expect(existsSync(join(record!.worktree, 'node_modules', 'setup-marker'))).toBe(true)
    expect(gitSync(record!.worktree, ['status', '--porcelain'])).toBe('')
    expect(out.join('\n')).toContain(`worktree: ${record!.worktree}`)

    await expect(runStart(runtime, item.prUrl)).rejects.toThrow(/session already exists/)
  })

  it('cleans up the worktree when setup fails', async () => {
    const item = await fixture()
    const configPath = join(item.repo, 'redgreen.config.json')
    const config = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>
    await writeFile(configPath, JSON.stringify({ ...config, setup: 'echo boom >&2; exit 9' }))
    const { runtime } = runtimeFor(item)
    await expect(runStart(runtime, item.prUrl)).rejects.toThrow(/setup command failed \(exit 9\)/)
    expect(await readRecord(join(item.repo, '.git'), pr)).toBeUndefined()
    expect(existsSync(join(item.repo, '.git', 'redgreen', 'worktrees', 'up-redgreen-7'))).toBe(
      false,
    )
  })
})

describe('prove and fix flow', () => {
  it('drives a failing regression test through test commit and fix commit', async () => {
    const item = await fixture()
    const { runtime, out, err } = runtimeFor(item)
    expect(await runStart(runtime, item.prUrl)).toBe(0)
    const common = join(item.repo, '.git')
    const record = (await readRecord(common, pr))!
    const worktree = record.worktree

    // No test file yet: the target file is not collected, so the gate rejects.
    expect(await runProve(runtime, { files: ['src/regression.test.ts'] })).toBe(1)
    expect(err.join('\n')).toContain('no reported test cases matched target file')
    expect(err.join('\n')).toContain('log:')
    expect((await readRecord(common, pr))?.status).toBe('started')

    await writeFile(join(worktree, 'src/regression.test.ts'), '// regression test\n')
    expect(await runProve(runtime, { files: ['src/missing.test.ts'] })).toBe(1)
    expect((await readRecord(common, pr))?.status).toBe('started')
    expect(gitSync(worktree, ['rev-parse', 'HEAD'])).toBe(item.startSha)

    expect(await runProve(runtime, { files: ['src/regression.test.ts'] })).toBe(0)
    const red = (await readRecord(common, pr))!
    expect(red.status).toBe('red')
    expect(red.test.red?.targetIds).toEqual(['src/regression.test.ts::rejects negative input'])
    expect(red.test.red?.failing).toEqual([
      'src/legacy.test.ts::known pre-existing failure',
      'src/regression.test.ts::rejects negative input',
    ])
    expect(red.test.red?.targets[0]?.failure).toContain('AssertionError')
    expect(red.test.red?.sha).not.toBe(item.startSha)
    expect(gitSync(worktree, ['rev-parse', `${red.test.red?.sha}^`])).toBe(item.startSha)
    expect(gitSync(worktree, ['status', '--porcelain'])).toBe('')
    expect(out.join('\n')).toContain(`red: test commit ${red.test.red?.sha}`)

    // A fix that introduces a new failure is rejected and left uncommitted.
    await writeFile(join(worktree, 'src/app.txt'), 'breaks-other\n')
    expect(await runFix(runtime)).toBe(1)
    expect(err.join('\n')).toContain('log:')
    expect((await readRecord(common, pr))?.status).toBe('red')
    expect((await readRecord(common, pr))?.test.green).toBeUndefined()
    expect(gitSync(worktree, ['rev-parse', 'HEAD'])).toBe(red.test.red?.sha)
    expect(gitSync(worktree, ['status', '--porcelain'])).toContain('src/app.txt')

    await writeFile(join(worktree, 'src/app.txt'), 'fixed\n')
    err.length = 0
    expect(await runFix(runtime)).toBe(0)
    const green = (await readRecord(common, pr))!
    expect(green.status).toBe('green')
    expect(green.test.green?.targetIds).toEqual(['src/regression.test.ts::rejects negative input'])
    expect(green.test.green?.resolved).toEqual(['src/regression.test.ts::rejects negative input'])
    expect(green.test.green?.newFailures).toEqual([])
    expect(green.test.green?.stillFailing).toEqual([
      'src/legacy.test.ts::known pre-existing failure',
    ])
    expect(green.test.green?.sha).not.toBe(red.test.red?.sha)
    expect(gitSync(worktree, ['rev-parse', `${green.test.green?.sha}^`])).toBe(red.test.red?.sha)
    expect(gitSync(worktree, ['status', '--porcelain'])).toBe('')
    expect(green.test.command).toContain('node run-tests.mjs')
    expect(
      existsSync(join(common, 'redgreen', 'sessions', 'up', 'redgreen', '7', 'logs', 'red.log')),
    ).toBe(true)
    expect(
      existsSync(join(common, 'redgreen', 'sessions', 'up', 'redgreen', '7', 'logs', 'green.log')),
    ).toBe(true)
    expect(out.join('\n')).toContain(
      'still failing (pre-existing): src/legacy.test.ts::known pre-existing failure',
    )

    // Running fix again is refused by state.
    await expect(runFix(runtime)).rejects.toThrow(
      /requires session status red, current status is green/,
    )
  })

  it('supports explicit --id targets', async () => {
    const item = await fixture()
    const { runtime, err } = runtimeFor(item)
    expect(await runStart(runtime, item.prUrl)).toBe(0)
    const record = (await readRecord(join(item.repo, '.git'), pr))!
    await writeFile(join(record.worktree, 'src/regression.test.ts'), '// regression test\n')
    const result = await runProve(runtime, {
      ids: ['src/regression.test.ts::rejects negative input'],
    })
    expect(result).toBe(0)
    const updated = (await readRecord(join(item.repo, '.git'), pr))!
    expect(updated.test.red?.targetIds).toEqual(['src/regression.test.ts::rejects negative input'])
    expect(err).toEqual([])
  })
})
