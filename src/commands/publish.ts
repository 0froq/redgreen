import { syncComment } from '../comment-sync.ts'
import { renderForkPrBody, renderForkPrTitle } from '../comment.ts'
import { EXIT_OK, RedgreenError } from '../errors.ts'
import {
  commitDiff,
  currentHead,
  lsRemoteHead,
  pushToRemote,
  repoContext,
  worktreeChanges,
} from '../git.ts'
import { createForkPr, ensureFork, repoPushPermission, viewPr } from '../github.ts'
import type { Runtime } from '../runtime.ts'
import { resolveSession } from '../session.ts'
import { assertStatus, transition, writeRecord, type PublishMode } from '../state.ts'

export interface PublishOptions {
  pr?: string
}

export async function runPublish(runtime: Runtime, options: PublishOptions = {}): Promise<number> {
  const ctx = await repoContext(runtime)
  const record = await resolveSession(runtime, ctx, options.pr)
  assertStatus(record, 'green', 'publish')
  const red = record.test.red
  const green = record.test.green
  if (!red || !green) throw new RedgreenError('publish requires both red and green records')

  const dirty = await worktreeChanges(runtime, record.worktree)
  if (dirty !== '') {
    throw new RedgreenError(
      `worktree is not clean; commit or discard changes before publish:\n${dirty}`,
    )
  }
  const head = await currentHead(runtime, record.worktree)
  if (head !== green.sha) {
    throw new RedgreenError(`worktree HEAD ${head} is not the recorded fix commit ${green.sha}`)
  }

  const view = await viewPr(runtime, record.pr.url, ctx.mainRoot)
  if (view.state !== 'OPEN') {
    throw new RedgreenError(`PR ${record.pr.url} is ${view.state}; refusing to publish`)
  }
  const startHeadMatches = view.headRefOid === record.pr.startSha
  const resumeAfterPush = record.publish !== undefined && view.headRefOid === green.sha
  if (!startHeadMatches && !resumeAfterPush) {
    throw new RedgreenError(
      `PR head moved from ${record.pr.startSha} to ${view.headRefOid}; refusing to publish`,
    )
  }

  let mode: PublishMode
  if (record.publish) {
    mode = record.publish.mode
  } else {
    const canWrite =
      view.maintainerCanModify ||
      record.pr.maintainerCanModify ||
      (await repoPushPermission(runtime, record.pr.headRepo))
    mode = canWrite ? 'branch' : 'fork'
  }

  let remote: string
  let branch: string
  let forkOwner: string | undefined
  if (mode === 'branch') {
    remote = record.publish?.remote ?? record.pr.headRepo
    branch = record.publish?.branch ?? record.pr.headBranch
  } else {
    remote =
      record.publish?.remote ?? (await ensureFork(runtime, `${record.pr.owner}/${record.pr.repo}`))
    branch = record.publish?.branch ?? `pr-${record.pr.number}`
    forkOwner = remote.split('/')[0]
  }

  const remoteUrl = `https://github.com/${remote}.git`
  const remoteSha = await lsRemoteHead(runtime, remoteUrl, branch, ctx.mainRoot)
  if (remoteSha !== green.sha) {
    if (mode === 'branch' && remoteSha !== record.pr.startSha) {
      throw new RedgreenError(
        `branch ${branch} on ${remote} is at ${remoteSha ?? 'nothing'}, expected start commit ${record.pr.startSha}; refusing to push`,
      )
    }
    if (mode === 'fork' && remoteSha !== undefined) {
      throw new RedgreenError(
        `fork branch ${branch} on ${remote} already exists at ${remoteSha}; refusing to push`,
      )
    }
    await pushToRemote(runtime, remoteUrl, `HEAD:refs/heads/${branch}`, record.worktree)
  } else if (mode === 'branch' && !record.publish) {
    // Another actor reached the fix commit before us; treat as published state.
  }

  let forkPr = record.publish?.forkPr
  if (mode === 'fork' && !forkPr) {
    const testDiff = await commitDiff(runtime, record.worktree, red.sha)
    const targetRepo = `${record.pr.headOwner}/${record.pr.headRepoName}`
    const created = await createForkPr(runtime, {
      repo: targetRepo,
      base: record.pr.headBranch,
      head: `${forkOwner}:${branch}`,
      title: renderForkPrTitle(record),
      body: renderForkPrBody({ record, prUrl: record.pr.url, testDiff, commitRepo: remote }),
      cwd: record.worktree,
    })
    forkPr = {
      owner: record.pr.headOwner,
      repo: record.pr.headRepoName,
      number: created.number,
      url: created.url,
    }
  }

  if (!record.ci) record.ci = { status: mode === 'branch' ? 'pending' : 'none' }
  record.publish = {
    mode,
    remote,
    branch,
    testSha: red.sha,
    fixSha: green.sha,
    ...(forkPr ? { forkPr } : {}),
  }
  // Persist the push result before posting the comment so a failed comment call can be resumed.
  await writeRecord(ctx.commonDir, record)

  const sync = await syncComment(runtime, record)
  transition(record, 'published')
  await writeRecord(ctx.commonDir, record)

  runtime.out(`published: ${mode} path ${remote}:${branch}`)
  runtime.out(`test commit: ${red.sha}`)
  runtime.out(`fix commit: ${green.sha}`)
  if (forkPr) runtime.out(`fork PR: ${forkPr.url}`)
  runtime.out(`comment: ${sync.url ?? record.comment?.id ?? 'unknown'}`)
  runtime.out(mode === 'branch' ? 'CI: pending' : 'CI: not run')
  return EXIT_OK
}
