import { existsSync } from 'node:fs'
import { readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { runStart } from './commands/start.ts'
import { runVerify } from './commands/verify.ts'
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

async function commitChange(
  worktree: string,
  path: string,
  content: string,
  message: string,
): Promise<string> {
  await writeFile(join(worktree, path), content)
  gitSync(worktree, ['add', '-A'])
  gitSync(worktree, ['commit', '-qm', message])
  return gitSync(worktree, ['rev-parse', 'HEAD'])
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

  it('creates a dedicated worktree under .redgreen at the PR head and runs setup', async () => {
    const item = await fixture()
    const { runtime, out } = runtimeFor(item)
    expect(await runStart(runtime, item.prUrl)).toBe(0)

    const record = await readRecord(join(item.repo, '.git'), pr)
    expect(record?.status).toBe('started')
    expect(record?.pr.startSha).toBe(item.startSha)
    expect(record?.pr.baseSha).toBe(item.baseSha)
    expect(record?.pr.headRepo).toBe('contrib/redgreen')
    expect(record?.worktree).toBe(
      await realpath(join(item.repo, '.git', '.redgreen', 'worktrees', 'up-redgreen-7')),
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
    expect(existsSync(join(item.repo, '.git', '.redgreen', 'worktrees', 'up-redgreen-7'))).toBe(
      false,
    )
  })
})

describe('verify', () => {
  it('verifies two manual commits against baseline and test/fix reports', async () => {
    const item = await fixture()
    const { runtime, out, err } = runtimeFor(item)
    expect(await runStart(runtime, item.prUrl)).toBe(0)
    const common = join(item.repo, '.git')
    const record = (await readRecord(common, pr))!
    const worktree = record.worktree

    await expect(runVerify(runtime, { preview: false })).rejects.toThrow(
      /expects exactly two commits/,
    )

    await commitChange(
      worktree,
      'src/regression.test.ts',
      '// regression test\n',
      'test: add regression test',
    )
    await expect(runVerify(runtime, { preview: false })).rejects.toThrow(
      /expects exactly two commits/,
    )

    const fixSha = await commitChange(worktree, 'src/app.txt', 'fixed\n', 'fix: resolve regression')
    const testSha = gitSync(worktree, ['rev-parse', 'HEAD~1'])

    expect(await runVerify(runtime, { preview: false })).toBe(0)
    const verified = (await readRecord(common, pr))!
    expect(verified.status).toBe('verified')
    expect(verified.test.red?.sha).toBe(testSha)
    expect(verified.test.green?.sha).toBe(fixSha)
    expect(verified.test.red?.targetIds).toEqual(['src/regression.test.ts::rejects negative input'])
    expect(verified.test.red?.failing).toEqual([
      'src/legacy.test.ts::known pre-existing failure',
      'src/regression.test.ts::rejects negative input',
    ])
    expect(verified.test.red?.targets[0]?.failure).toContain('AssertionError')
    expect(verified.test.green?.targets[0]?.status).toBe('passed')
    expect(verified.test.green?.newFailures).toEqual([])
    expect(verified.test.green?.stillFailing).toEqual([
      'src/legacy.test.ts::known pre-existing failure',
    ])
    expect(verified.test.baseline?.failing).toEqual([
      'src/legacy.test.ts::known pre-existing failure',
    ])
    expect(verified.test.command).toContain('node run-tests.mjs')
    expect(verified.test.verifiedAt).toBeTruthy()
    expect(gitSync(worktree, ['branch', '--show-current'])).toBe(verified.branch)
    expect(gitSync(worktree, ['rev-parse', 'HEAD'])).toBe(fixSha)
    expect(gitSync(worktree, ['status', '--porcelain'])).toBe('')
    expect(out.join('\n')).toContain(`verified: test commit ${testSha}, fix commit ${fixSha}`)
    expect(err).toEqual([])
    expect(
      existsSync(join(common, '.redgreen', 'sessions', 'up', 'redgreen', '7', 'logs', 'base.log')),
    ).toBe(true)
    expect(
      existsSync(join(common, '.redgreen', 'sessions', 'up', 'redgreen', '7', 'logs', 'test.log')),
    ).toBe(true)
    expect(
      existsSync(join(common, '.redgreen', 'sessions', 'up', 'redgreen', '7', 'logs', 'fix.log')),
    ).toBe(true)
  })

  it('rejects a fix commit that introduces a new failure', async () => {
    const item = await fixture()
    const { runtime, err } = runtimeFor(item)
    expect(await runStart(runtime, item.prUrl)).toBe(0)
    const common = join(item.repo, '.git')
    const record = (await readRecord(common, pr))!
    const worktree = record.worktree

    await commitChange(worktree, 'src/regression.test.ts', '// regression test\n', 'test: add test')
    await commitChange(worktree, 'src/app.txt', 'breaks-other\n', 'fix: bad fix')

    expect(await runVerify(runtime, { preview: false })).toBe(1)
    expect(err.join('\n')).toContain('gate: new failures appeared on the fix commit')
    expect(err.join('\n')).toContain('log:')
    expect((await readRecord(common, pr))?.status).toBe('started')
    expect(gitSync(worktree, ['branch', '--show-current'])).toBe(record.branch)
    expect(gitSync(worktree, ['status', '--porcelain'])).toBe('')
  })

  it('supports skipping the baseline run', async () => {
    const item = await fixture()
    const { runtime, out } = runtimeFor(item)
    expect(await runStart(runtime, item.prUrl)).toBe(0)
    const common = join(item.repo, '.git')
    const record = (await readRecord(common, pr))!
    await commitChange(
      record.worktree,
      'src/regression.test.ts',
      '// regression test\n',
      'test: add',
    )
    await commitChange(record.worktree, 'src/app.txt', 'fixed\n', 'fix: fixed')

    expect(await runVerify(runtime, { preview: false, baseline: false })).toBe(0)
    const verified = (await readRecord(common, pr))!
    expect(verified.status).toBe('verified')
    expect(verified.test.baseline).toBeUndefined()
    expect(verified.test.red?.targetIds).toEqual(['src/regression.test.ts::rejects negative input'])
    expect(out.join('\n')).toContain('baseline failures: 0')
  })
})
