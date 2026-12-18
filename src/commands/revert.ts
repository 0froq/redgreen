import { EXIT_OK, RedgreenError } from '../errors.ts'
import {
  clean,
  currentHead,
  git,
  lsRemoteHead,
  pushToRemote,
  repoContext,
  worktreeChanges,
  type RepoContext,
} from '../git.ts'
import { closePull } from '../github.ts'
import type { Runtime } from '../runtime.ts'
import { resolveSession } from '../session.ts'
import { assertStatus, transition, writeRecord } from '../state.ts'

export interface RevertOptions {
  pr?: string
}

export async function runRevert(runtime: Runtime, options: RevertOptions = {}): Promise<number> {
  const ctx = await repoContext(runtime)
  const record = await resolveSession(runtime, ctx, options.pr)
  assertStatus(record, 'published', 'revert')
  const publish = record.publish
  const red = record.test.red
  const green = record.test.green
  if (!publish || !red || !green) {
    throw new RedgreenError('no published session to revert')
  }

  if (publish.mode === 'fork') {
    if (!publish.forkPr) throw new RedgreenError('published fork session has no fork PR to close')
    await closePull(runtime, publish.forkPr)
    await cleanupWorktree(runtime, ctx, record)
    publish.revert = { at: new Date().toISOString() }
    transition(record, 'reverted')
    await writeRecord(ctx.commonDir, record)
    runtime.out(`closed fork PR: ${publish.forkPr.url}`)
    runtime.out('status: reverted')
    return EXIT_OK
  }

  const dirty = await worktreeChanges(runtime, record.worktree)
  if (dirty !== '') {
    throw new RedgreenError(`worktree is not clean; refuse to revert:\n${dirty}`)
  }
  const head = await currentHead(runtime, record.worktree)
  if (head !== green.sha) {
    throw new RedgreenError(
      `worktree HEAD ${head} is not the recorded fix commit ${green.sha}; refusing to revert`,
    )
  }
  const remoteUrl = `https://github.com/${publish.remote}.git`
  const remoteSha = await lsRemoteHead(runtime, remoteUrl, publish.branch, ctx.mainRoot)
  if (remoteSha !== green.sha) {
    throw new RedgreenError(
      `branch ${publish.branch} on ${publish.remote} is at ${remoteSha ?? 'nothing'}, not the recorded fix commit ${green.sha}; refusing to revert`,
    )
  }

  const revert = await git(runtime, ['revert', '--no-commit', green.sha, red.sha], record.worktree)
  if (revert.code !== 0) {
    await git(runtime, ['reset', '--hard', green.sha], record.worktree).catch(() => undefined)
    throw new RedgreenError(`git revert failed: ${clean(revert.stderr || revert.stdout)}`)
  }
  const commit = await git(
    runtime,
    ['commit', '-m', `revert: withdraw regression test and fix for PR #${record.pr.number}`],
    record.worktree,
  )
  if (commit.code !== 0) {
    await git(runtime, ['reset', '--hard', green.sha], record.worktree).catch(() => undefined)
    throw new RedgreenError(`git revert commit failed: ${clean(commit.stderr || commit.stdout)}`)
  }
  const revertSha = await currentHead(runtime, record.worktree)
  try {
    await pushToRemote(runtime, remoteUrl, `HEAD:refs/heads/${publish.branch}`, record.worktree)
  } catch (error) {
    await git(runtime, ['reset', '--hard', green.sha], record.worktree).catch(() => undefined)
    throw error
  }
  await cleanupWorktree(runtime, ctx, record)

  publish.revert = { sha: revertSha, at: new Date().toISOString() }
  transition(record, 'reverted')
  await writeRecord(ctx.commonDir, record)
  runtime.out(`reverted: ${publish.remote}:${publish.branch} at ${revertSha}`)
  runtime.out('status: reverted')
  return EXIT_OK
}

async function cleanupWorktree(
  runtime: Runtime,
  ctx: RepoContext,
  record: { worktree: string; branch: string },
): Promise<void> {
  const remove = await git(
    runtime,
    ['worktree', 'remove', '--force', record.worktree],
    ctx.mainRoot,
  )
  if (remove.code !== 0) {
    runtime.err(
      `warning: could not remove worktree ${record.worktree}: ${clean(remove.stderr || remove.stdout)}`,
    )
    return
  }
  await git(runtime, ['branch', '-D', record.branch], ctx.mainRoot)
}
