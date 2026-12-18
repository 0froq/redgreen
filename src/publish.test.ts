import { chmodSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { runFix } from './commands/fix.ts'
import { runProve } from './commands/prove.ts'
import { runPublish } from './commands/publish.ts'
import { runRevert } from './commands/revert.ts'
import { runStart } from './commands/start.ts'
import { runStatus } from './commands/status.ts'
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
  expect(await runProve(runtime, { files: ['src/regression.test.ts'] })).toBe(0)
  await writeFile(join(record.worktree, 'src/app.txt'), 'fixed\n')
  expect(await runFix(runtime)).toBe(0)
  const green = (await readRecord(common, pr))!
  expect(green.status).toBe('green')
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
    expect(record.status).toBe('green')
  })
})

describe('publish write-permission path', () => {
  it('pushes both commits to the contributor branch and posts the generated comment', async () => {
    const item = await fixture()
    await updateFixtureState(item, { pushPermission: true })
    const { runtime, out, common, green } = await driveToGreen(item)
    const fixSha = green.test.green!.sha
    const testSha = green.test.red!.sha

    expect(await runPublish(runtime)).toBe(0)
    const record = (await readRecord(common, pr))!
    expect(record.status).toBe('published')
    expect(record.publish).toMatchObject({
      mode: 'branch',
      remote: 'contrib/redgreen',
      branch: 'feature',
      testSha,
      fixSha,
    })
    expect(record.ci?.status).toBe('pending')
    expect(record.comment?.id).toBe('1001')
    expect(out.join('\n')).toContain('published: branch path contrib/redgreen:feature')

    expect(gitSync(item.contribBare, ['rev-parse', 'refs/heads/feature'])).toBe(fixSha)
    expect(gitSync(item.contribBare, ['rev-parse', `${fixSha}^`])).toBe(testSha)
    expect(gitSync(item.contribBare, ['rev-parse', `${testSha}^`])).toBe(item.startSha)

    const state = await readFixtureState(item)
    const comments = state.comments as Array<{ id: number; body: string }>
    expect(comments).toHaveLength(1)
    const body = comments[0]!.body
    expect(body).toContain(
      '> These results were run locally. Behavior may differ from GitHub runners.',
    )
    expect(body).toContain('diff --git a/src/regression.test.ts')
    expect(body).toContain('AssertionError')
    expect(body).toContain('CI: pending')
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
  it('reports head match, pending CI, and syncs the comment once CI completes', async () => {
    const item = await fixture()
    await updateFixtureState(item, { pushPermission: true })
    const { runtime, common, green, out } = await driveToGreen(item)
    expect(await runPublish(runtime)).toBe(0)
    const fixSha = green.test.green!.sha

    await updateFixtureState(item, {
      prHeadOverride: fixSha,
      checkRuns: {
        total_count: 1,
        check_runs: [{ status: 'in_progress', conclusion: null, html_url: 'https://checks/run/1' }],
      },
    })
    out.length = 0
    expect(await runStatus(runtime)).toBe(0)
    const pendingOut = out.join('\n')
    expect(pendingOut).toContain(`PR head: ${fixSha} (matches fix commit)`)
    expect(pendingOut).toContain('CI: pending')
    expect(pendingOut).not.toContain('comment updated:')

    await updateFixtureState(item, {
      checkRuns: {
        total_count: 1,
        check_runs: [
          { status: 'completed', conclusion: 'success', html_url: 'https://checks/green' },
        ],
      },
    })
    out.length = 0
    expect(await runStatus(runtime)).toBe(0)
    expect(out.join('\n')).toContain('CI: success https://checks/green')
    expect(out.join('\n')).toContain('comment updated:')

    let record = (await readRecord(common, pr)) as SessionRecord
    expect(record.ci?.status).toBe('success')
    expect(record.comment?.ciKey).toContain('success')
    let state = await readFixtureState(item)
    let edits = state.commentEdits as Array<{ id: number; body: string }>
    expect(edits.at(-1)?.body).toContain('CI: [green](https://checks/green)')

    const editCount = edits.length
    out.length = 0
    expect(await runStatus(runtime)).toBe(0)
    expect(out.join('\n')).not.toContain('comment updated:')
    state = await readFixtureState(item)
    expect((state.commentEdits as unknown[]).length).toBe(editCount)
    record = (await readRecord(common, pr)) as SessionRecord
    expect(record.ci?.status).toBe('success')
  })
})

describe('CI edge cases', () => {
  it('treats no CI as terminal on the branch path for status and watch', async () => {
    const item = await fixture()
    await updateFixtureState(item, { pushPermission: true })
    const { runtime, out } = await driveToGreen(item)
    expect(await runPublish(runtime)).toBe(0)

    out.length = 0
    expect(await runStatus(runtime)).toBe(0)
    expect(out.join('\n')).toContain('CI: none')
    expect(out.join('\n')).toContain('comment updated:')
    let state = await readFixtureState(item)
    let edits = state.commentEdits as Array<{ body: string }>
    expect(edits.at(-1)?.body).toContain('CI: not run')

    out.length = 0
    expect(await runWatch(runtime, { intervalMs: 5, timeoutMs: 200 })).toBe(0)
    expect(out.join('\n')).toContain('CI: none')
    state = await readFixtureState(item)
    edits = state.commentEdits as Array<{ body: string }>
    expect(edits.at(-1)?.body).toContain('CI: not run')
  })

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
  it('times out while CI is pending and leaves saved records intact', async () => {
    const item = await fixture()
    await updateFixtureState(item, { pushPermission: true })
    const { runtime, err } = await driveToGreen(item)
    expect(await runPublish(runtime)).toBe(0)
    await updateFixtureState(item, {
      checkRuns: { total_count: 1, check_runs: [{ status: 'queued', conclusion: null }] },
    })
    expect(await runWatch(runtime, { intervalMs: 5, timeoutMs: 25 })).toBe(2)
    expect(err.join('\n')).toContain('timed out after 25ms')
  })

  it('updates the comment with a green CI link', async () => {
    const item = await fixture()
    await updateFixtureState(item, { pushPermission: true })
    const { runtime, out, common } = await driveToGreen(item)
    expect(await runPublish(runtime)).toBe(0)
    await updateFixtureState(item, {
      checkRuns: {
        total_count: 1,
        check_runs: [
          { status: 'completed', conclusion: 'success', html_url: 'https://checks/green' },
        ],
      },
    })
    out.length = 0
    expect(await runWatch(runtime, { intervalMs: 5, timeoutMs: 1000 })).toBe(0)
    expect(out.join('\n')).toContain('CI: success https://checks/green')
    expect(out.join('\n')).toContain('comment updated:')
    const record = (await readRecord(common, pr))!
    expect(record.ci?.status).toBe('success')
    const state = await readFixtureState(item)
    const edits = state.commentEdits as Array<{ body: string }>
    expect(edits.at(-1)?.body).toContain('CI: [green](https://checks/green)')
  })

  it('updates the comment with a failed CI link and explains the failure', async () => {
    const item = await fixture()
    await updateFixtureState(item, { pushPermission: true })
    const { runtime, out, err } = await driveToGreen(item)
    expect(await runPublish(runtime)).toBe(0)
    await updateFixtureState(item, {
      checkRuns: {
        total_count: 1,
        check_runs: [
          { status: 'completed', conclusion: 'failure', html_url: 'https://checks/failed' },
        ],
      },
    })
    expect(await runWatch(runtime, { intervalMs: 5, timeoutMs: 1000 })).toBe(0)
    expect(out.join('\n')).toContain('CI: failure https://checks/failed')
    expect(err.join('\n')).toContain('CI failed for fix commit')
    const state = await readFixtureState(item)
    const edits = state.commentEdits as Array<{ body: string }>
    expect(edits.at(-1)?.body).toContain('CI: [failed](https://checks/failed)')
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

describe('revert', () => {
  it('reverts both commits as one commit and pushes to the contributor branch', async () => {
    const item = await fixture()
    await updateFixtureState(item, { pushPermission: true })
    const { runtime, common, out } = await driveToGreen(item)
    expect(await runPublish(runtime)).toBe(0)
    const published = (await readRecord(common, pr))!
    const fixSha = published.test.green!.sha
    out.length = 0

    expect(await runRevert(runtime)).toBe(0)
    const record = (await readRecord(common, pr))!
    expect(record.status).toBe('reverted')
    const revertSha = record.publish?.revert?.sha
    expect(revertSha).toBeTruthy()
    expect(gitSync(item.contribBare, ['rev-parse', 'refs/heads/feature'])).toBe(revertSha)
    expect(gitSync(item.contribBare, ['rev-parse', `${revertSha}^`])).toBe(fixSha)
    expect(gitSync(item.contribBare, ['rev-parse', `${revertSha}^{tree}`])).toBe(
      gitSync(item.repo, ['rev-parse', `${item.startSha}^{tree}`]),
    )
    expect(gitSync(item.contribBare, ['log', '-1', '--format=%s', revertSha!])).toContain('revert:')
    expect(out.join('\n')).toContain(`reverted: contrib/redgreen:feature at ${revertSha}`)

    await expect(runRevert(runtime)).rejects.toThrow(
      /requires session status published, current status is reverted/,
    )

    // The cleaned-up worktree allows starting the same PR again.
    expect(await runStart(runtime, item.prUrl)).toBe(0)
    const restarted = (await readRecord(common, pr))!
    expect(restarted.status).toBe('started')
    expect(gitSync(restarted.worktree, ['rev-parse', 'HEAD'])).toBe(item.startSha)
  })

  it('resets the worktree when the revert push fails and can retry', async () => {
    const item = await fixture()
    await updateFixtureState(item, { pushPermission: true })
    const { runtime, common, green } = await driveToGreen(item)
    expect(await runPublish(runtime)).toBe(0)
    const fixSha = green.test.green!.sha
    const hook = join(item.contribBare, 'hooks', 'pre-receive')
    await writeFile(hook, '#!/bin/sh\necho denied >&2\nexit 1\n')
    chmodSync(hook, 0o755)

    await expect(runRevert(runtime)).rejects.toThrow(/git push failed/)
    const record = (await readRecord(common, pr))!
    expect(record.status).toBe('published')
    expect(gitSync(record.worktree, ['rev-parse', 'HEAD'])).toBe(fixSha)
    expect(gitSync(record.worktree, ['status', '--porcelain'])).toBe('')

    await rm(hook, { force: true })
    expect(await runRevert(runtime)).toBe(0)
    expect((await readRecord(common, pr))?.status).toBe('reverted')
  })

  it('refuses to revert when the contributor branch moved', async () => {
    const item = await fixture()
    await updateFixtureState(item, { pushPermission: true })
    const { runtime } = await driveToGreen(item)
    expect(await runPublish(runtime)).toBe(0)

    const clone = join(item.root, 'clone')
    gitSync(item.root, ['clone', '-q', '-b', 'feature', item.contribBare, clone])
    gitSync(clone, ['config', 'user.email', 'x@example.com'])
    gitSync(clone, ['config', 'user.name', 'X'])
    await writeFile(join(clone, 'extra.txt'), 'extra\n')
    gitSync(clone, ['add', '-A'])
    gitSync(clone, ['commit', '-qm', 'extra'])
    gitSync(clone, ['push', '-q', 'origin', 'HEAD:refs/heads/feature'])

    await expect(runRevert(runtime)).rejects.toThrow(/not the recorded fix commit/)
  })

  it('closes the fork PR on the fork path', async () => {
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
  })
})
