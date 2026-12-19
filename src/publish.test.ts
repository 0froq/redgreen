import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { runPublish } from './commands/publish.ts'
import { runRevert } from './commands/revert.ts'
import { runStart } from './commands/start.ts'
import { runStatus } from './commands/status.ts'
import { runVerify } from './commands/verify.ts'
import { runWatch } from './commands/watch.ts'
import { fetchCi } from './github.ts'
import { createRuntime } from './runtime.ts'
import { readRecord, type SessionRecord } from './state.ts'
import {
  createFixture,
  fixtureGhLog,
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
  await Promise.all(
    fixtures
      .splice(0)
      .map(item =>
        import('node:fs/promises').then(fs => fs.rm(item.root, { recursive: true, force: true })),
      ),
  )
})

const pr = {
  owner: 'up',
  repo: 'redgreen',
  number: 7,
  url: 'https://github.com/up/redgreen/pull/7',
}

async function driveToGreen(item: Fixture) {
  const out: string[] = []
  const err: string[] = []
  const runtime = createRuntime({
    cwd: item.repo,
    env: item.env,
    out: line => out.push(line),
    err: line => err.push(line),
  })
  expect(await runStart(runtime, item.prUrl)).toBe(0)
  const common = join(item.repo, '.git')
  const record = (await readRecord(common, pr))!
  await writeFile(join(record.worktree, 'src/regression.test.ts'), '// regression test\n')
  gitSync(record.worktree, ['add', '-A'])
  gitSync(record.worktree, ['commit', '-qm', 'test: add regression test'])
  await writeFile(join(record.worktree, 'src/app.txt'), 'fixed\n')
  gitSync(record.worktree, ['add', '-A'])
  gitSync(record.worktree, ['commit', '-qm', 'fix: resolve regression'])
  expect(await runVerify(runtime, { preview: false })).toBe(0)
  const green = (await readRecord(common, pr))!
  expect(green.status).toBe('verified')
  return { runtime, out, err, common, green, worktree: green.worktree }
}

describe('publish preconditions', () => {
  it('rejects a dirty worktree and a moved PR head', async () => {
    const item = await fixture()
    const { runtime, common, worktree } = await driveToGreen(item)

    await writeFile(join(worktree, 'dirty.txt'), 'x')
    await expect(runPublish(runtime)).rejects.toThrow(/worktree is not clean/)
    await import('node:fs/promises').then(fs => fs.rm(join(worktree, 'dirty.txt')))

    await updateFixtureState(item, { prHeadOverride: 'e'.repeat(40) })
    await expect(runPublish(runtime)).rejects.toThrow(/PR head moved from/)
    const record = (await readRecord(common, pr))!
    expect(record.status).toBe('verified')
  })
})

describe('publish always uses fork PR flow', () => {
  it('opens a fork PR instead of pushing to the contributor branch when the maintainer has write permission', async () => {
    const item = await fixture()
    await updateFixtureState(item, { pushPermission: true })
    const { runtime, out, common, green } = await driveToGreen(item)
    const fixSha = green.test.green!.sha
    const testSha = green.test.red!.sha

    expect(await runPublish(runtime)).toBe(0)
    const record = (await readRecord(common, pr))!
    expect(record.status).toBe('published')
    expect(record.publish).toMatchObject({
      mode: 'fork',
      remote: 'maint/redgreen',
      branch: 'pr-7',
      testSha,
      fixSha,
      forkPr: {
        owner: 'contrib',
        repo: 'redgreen',
        number: 12,
        url: 'https://github.com/contrib/redgreen/pull/12',
      },
    })
    expect(record.ci?.status).toBe('none')
    expect(record.comment?.id).toBe('1001')
    expect(out.join('\n')).toContain('published: fork path maint/redgreen:pr-7')

    expect(gitSync(item.contribBare, ['rev-parse', 'refs/heads/feature'])).toBe(item.startSha)
    expect(gitSync(item.forkBare, ['rev-parse', 'refs/heads/pr-7'])).toBe(fixSha)
    expect(gitSync(item.forkBare, ['rev-parse', `${fixSha}^`])).toBe(testSha)
    expect(gitSync(item.forkBare, ['rev-parse', `${testSha}^`])).toBe(item.startSha)

    const state = await readFixtureState(item)
    const comments = state.comments as Array<{ id: number; body: string }>
    expect(comments).toHaveLength(1)
    const body = comments[0]!.body
    expect(body).toContain(
      '> These results were run locally. Behavior may differ from GitHub runners.',
    )
    expect(body).toContain(
      'Fork PR with the same commits: https://github.com/contrib/redgreen/pull/12',
    )
    expect(body).toContain('diff --git a/src/regression.test.ts')
    expect(body).toContain('AssertionError')
    expect(body).toContain('CI: not run')
    expect(body).toContain(
      'Still failing (unchanged, pre-existing): - `src/legacy.test.ts::known pre-existing failure`',
    )
  })
})

describe('publish fork path', () => {
  it('pushes to fork branch pr-<n>, opens a fork PR to the contributor branch, and links it in the comment', async () => {
    const item = await fixture()
    const { runtime, common, green, out } = await driveToGreen(item)
    const fixSha = green.test.green!.sha

    expect(await runPublish(runtime)).toBe(0)
    const record = (await readRecord(common, pr))!
    expect(record.status).toBe('published')
    expect(record.publish).toMatchObject({
      mode: 'fork',
      remote: 'maint/redgreen',
      branch: 'pr-7',
      forkPr: {
        owner: 'contrib',
        repo: 'redgreen',
        number: 12,
        url: 'https://github.com/contrib/redgreen/pull/12',
      },
    })
    expect(record.ci?.status).toBe('none')
    expect(out.join('\n')).toContain('fork PR: https://github.com/contrib/redgreen/pull/12')

    expect(gitSync(item.forkBare, ['rev-parse', 'refs/heads/pr-7'])).toBe(fixSha)
    expect(gitSync(item.contribBare, ['rev-parse', 'refs/heads/feature'])).toBe(item.startSha)

    const state = await readFixtureState(item)
    expect(state.forkPrCreated).toMatchObject({
      repo: 'contrib/redgreen',
      base: 'feature',
      head: 'maint:pr-7',
    })
    const forkPr = state.forkPrCreated as { body: string; title: string }
    expect(forkPr.body).toContain('Evidence for https://github.com/up/redgreen/pull/7.')
    expect(forkPr.body).toContain('No CI run is attached to them.')
    expect(forkPr.body).toContain(`https://github.com/maint/redgreen/commit/${fixSha}`)
    expect(forkPr.body).not.toContain('https://github.com/contrib/redgreen/commit/')
    expect(forkPr.title).toContain('up/redgreen#7')

    const comments = state.comments as Array<{ body: string }>
    expect(comments[0]!.body).toContain(
      'Fork PR with the same commits: https://github.com/contrib/redgreen/pull/12',
    )
    expect(comments[0]!.body).toContain('CI: not run')
  })
})

describe('status and CI comment sync', () => {
  it('reports the original PR head and no CI for fork publications', async () => {
    const item = await fixture()
    const { runtime, common, out } = await driveToGreen(item)
    expect(await runPublish(runtime)).toBe(0)

    out.length = 0
    expect(await runStatus(runtime)).toBe(0)
    const statusOut = out.join('\n')
    expect(statusOut).toContain(`PR head: ${item.startSha} (matches start head)`)
    expect(statusOut).toContain('CI: none')
    expect(statusOut).toContain('fork PR: https://github.com/contrib/redgreen/pull/12')
    expect(statusOut).not.toContain('comment updated:')
    const record = (await readRecord(common, pr)) as SessionRecord
    expect(record.ci?.status).toBe('none')
  })
})

describe('CI edge cases', () => {
  it('skips CI queries for fork sessions', async () => {
    const item = await fixture()
    const { runtime, out } = await driveToGreen(item)
    expect(await runPublish(runtime)).toBe(0)
    await rm(item.logFile, { force: true })

    out.length = 0
    expect(await runStatus(runtime)).toBe(0)
    expect(out.join('\n')).toContain('CI: none')
    expect(await runWatch(runtime, { intervalMs: 5, timeoutMs: 200 })).toBe(0)
    expect(out.join('\n')).toContain('CI: none')

    const calls = await fixtureGhLog(item)
    const ciCalls = calls.filter(call => call.args.some(arg => /check-runs|\/status/.test(arg)))
    expect(ciCalls).toEqual([])
  })

  it('paginates check runs beyond the first page', async () => {
    const item = await fixture()
    await updateFixtureState(item, { pushPermission: true })
    const { runtime, green } = await driveToGreen(item)
    await updateFixtureState(item, {
      checkRunPages: [
        {
          total_count: 2,
          check_runs: [
            { status: 'completed', conclusion: 'success', html_url: 'https://checks/page1-green' },
          ],
        },
        {
          total_count: 2,
          check_runs: [
            { status: 'completed', conclusion: 'failure', html_url: 'https://checks/page2-failed' },
          ],
        },
      ],
    })
    const ci = await fetchCi(runtime, 'up/redgreen', green.test.green!.sha)
    expect(ci).toEqual({ status: 'failure', url: 'https://checks/page2-failed' })
  })
})

describe('watch', () => {
  it('finishes immediately with CI none for fork publications', async () => {
    const item = await fixture()
    const { runtime, out } = await driveToGreen(item)
    expect(await runPublish(runtime)).toBe(0)
    out.length = 0
    expect(await runWatch(runtime, { intervalMs: 5, timeoutMs: 1000 })).toBe(0)
    expect(out.join('\n')).toContain('CI: none')
    expect(out.join('\n')).toContain('comment already updated:')
  })

  it('stops when the PR is closed', async () => {
    const item = await fixture()
    await updateFixtureState(item, { pushPermission: true })
    const { runtime, err } = await driveToGreen(item)
    expect(await runPublish(runtime)).toBe(0)
    const state = await readFixtureState(item)
    await updateFixtureState(item, { pr: { ...(state.pr as object), state: 'CLOSED' } })
    expect(await runWatch(runtime, { intervalMs: 5, timeoutMs: 1000 })).toBe(2)
    expect(err.join('\n')).toContain('watch stopped: PR is CLOSED')
  })
})

describe('branch target flow', () => {
  it('starts from a branch target and opens the redgreen PR against that branch', async () => {
    const item = await fixture()
    const out: string[] = []
    const err: string[] = []
    const runtime = createRuntime({
      cwd: item.repo,
      env: item.env,
      out: line => out.push(line),
      err: line => err.push(line),
    })
    const targetUrl = 'https://github.com/contrib/redgreen/tree/target-branch'
    expect(await runStart(runtime, targetUrl)).toBe(0)
    const identity = {
      owner: 'contrib',
      repo: 'redgreen',
      number: 0,
      url: targetUrl,
      branch: 'target-branch',
    }
    const common = join(item.repo, '.git')
    const started = (await readRecord(common, identity))!
    expect(started.pr.number).toBe(0)
    expect(started.pr.headBranch).toBe('target-branch')
    expect(gitSync(started.worktree, ['rev-parse', 'HEAD'])).toBe(item.startSha)

    await writeFile(join(started.worktree, 'src/regression.test.ts'), '// regression test\n')
    gitSync(started.worktree, ['add', '-A'])
    gitSync(started.worktree, ['commit', '-qm', 'test: add regression test'])
    await writeFile(join(started.worktree, 'src/app.txt'), 'fixed\n')
    gitSync(started.worktree, ['add', '-A'])
    gitSync(started.worktree, ['commit', '-qm', 'fix: resolve regression'])
    expect(await runVerify(runtime, { preview: false })).toBe(0)

    out.length = 0
    expect(await runPublish(runtime)).toBe(0)
    const record = (await readRecord(common, identity))!
    expect(record.status).toBe('published')
    const forkBranch = `pr-target-branch-${item.startSha.slice(0, 7)}`
    expect(record.publish).toMatchObject({
      mode: 'fork',
      remote: 'maint/redgreen',
      branch: forkBranch,
      forkPr: {
        owner: 'contrib',
        repo: 'redgreen',
        number: 12,
        url: 'https://github.com/contrib/redgreen/pull/12',
      },
    })
    expect(record.comment).toBeUndefined()
    expect(gitSync(item.forkBare, ['rev-parse', `refs/heads/${forkBranch}`])).toBe(
      record.test.green!.sha,
    )
    const state = await readFixtureState(item)
    expect(state.forkPrCreated).toMatchObject({
      repo: 'contrib/redgreen',
      base: 'target-branch',
      head: `maint:${forkBranch}`,
    })
    expect((state.comments as unknown[] | undefined) ?? []).toHaveLength(0)
    expect(out.join('\n')).toContain(`published: fork path maint/redgreen:${forkBranch}`)

    out.length = 0
    expect(await runStatus(runtime)).toBe(0)
    expect(out.join('\n')).toContain('CI: none')
    expect(out.join('\n')).toContain('comment: none')
    expect(err.join('\n')).toBe('')
  })
})

describe('revert', () => {
  it('closes the fork PR, cleans up the worktree, and allows restarting the same PR', async () => {
    const item = await fixture()
    const { runtime, common, out } = await driveToGreen(item)
    expect(await runPublish(runtime)).toBe(0)
    out.length = 0

    expect(await runRevert(runtime)).toBe(0)
    const record = (await readRecord(common, pr))!
    expect(record.status).toBe('reverted')
    expect(record.publish?.revert?.sha).toBeUndefined()
    expect(out.join('\n')).toContain('closed fork PR: https://github.com/contrib/redgreen/pull/12')
    const state = await readFixtureState(item)
    expect(state.closedPrs).toContain('contrib/redgreen#12')

    await expect(runRevert(runtime)).rejects.toThrow(/requires session status published/)

    expect(await runStart(runtime, item.prUrl)).toBe(0)
    const restarted = (await readRecord(common, pr))!
    expect(restarted.status).toBe('started')
    expect(gitSync(restarted.worktree, ['rev-parse', 'HEAD'])).toBe(item.startSha)
  })
})
