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
import { createForkPr, ensureFork, fetchBranchHead, viewPr } from '../github.ts'
import type { Runtime } from '../runtime.ts'
import { resolveSession } from '../session.ts'
import { assertStatus, branchSlug, transition, writeRecord } from '../state.ts'

export interface PublishOptions {
  pr?: string
}

export async function runPublish(runtime: Runtime, options: PublishOptions = {}): Promise<number> {
  const ctx = await repoContext(runtime)
  const record = await resolveSession(runtime, ctx, options.pr)
  assertStatus(record, 'verified', 'publish')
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

  if (record.pr.number > 0) {
    const view = await viewPr(runtime, record.pr.url, ctx.mainRoot)
    if (view.state !== 'OPEN') {
      throw new RedgreenError(`PR ${record.pr.url} is ${view.state}; refusing to publish`)
    }
    if (view.headRefOid !== record.pr.startSha) {
      throw new RedgreenError(
        `PR head moved from ${record.pr.startSha} to ${view.headRefOid}; refusing to publish`,
      )
    }
  } else {
    const branchHead = await fetchBranchHead(
      runtime,
      `${record.pr.owner}/${record.pr.repo}`,
      record.pr.headBranch,
    )
    if (branchHead !== record.pr.startSha) {
      throw new RedgreenError(
        `target branch ${record.pr.headBranch} moved from ${record.pr.startSha} to ${branchHead}; refusing to publish`,
      )
    }
  }

  const baseRepo =
    record.pr.number > 0
      ? `${record.pr.headOwner}/${record.pr.headRepoName}`
      : `${record.pr.owner}/${record.pr.repo}`
  const forkFull =
    record.publish?.remote ?? (await ensureFork(runtime, `${record.pr.owner}/${record.pr.repo}`))
  const forkOwner = forkFull.split('/')[0] as string
  const branch =
    record.publish?.branch ??
    (record.pr.number > 0
      ? `pr-${record.pr.number}`
      : `pr-${branchSlug(record.pr.headBranch)}-${record.pr.startSha.slice(0, 7)}`)
  const remoteUrl = `https://github.com/${forkFull}.git`
  const remoteSha = await lsRemoteHead(runtime, remoteUrl, branch, ctx.mainRoot)
  if (remoteSha !== green.sha) {
    if (remoteSha !== undefined) {
      throw new RedgreenError(
        `fork branch ${branch} on ${forkFull} already exists at ${remoteSha}; refusing to push`,
      )
    }
    await pushToRemote(runtime, remoteUrl, `HEAD:refs/heads/${branch}`, record.worktree)
  }

  let forkPr = record.publish?.forkPr
  if (!forkPr) {
    const testDiff = await commitDiff(runtime, record.worktree, red.sha)
    const created = await createForkPr(runtime, {
      repo: baseRepo,
      base: record.pr.headBranch,
      head: `${forkOwner}:${branch}`,
      title: renderForkPrTitle(record),
      body: renderForkPrBody({ record, prUrl: record.pr.url, testDiff, commitRepo: forkFull }),
      cwd: record.worktree,
    })
    const [baseOwner, baseRepoName] = baseRepo.split('/') as [string, string]
    forkPr = {
      owner: baseOwner,
      repo: baseRepoName,
      number: created.number,
      url: created.url,
    }
  }

  if (!record.ci) record.ci = { status: 'none' }
  record.publish = {
    mode: 'fork',
    remote: forkFull,
    branch,
    testSha: red.sha,
    fixSha: green.sha,
    ...(forkPr ? { forkPr } : {}),
  }
  // Persist the push result before posting the comment so a failed comment call can be resumed.
  await writeRecord(ctx.commonDir, record)

  let commentUrl: string | undefined
  if (record.pr.number > 0) {
    const sync = await syncComment(runtime, record)
    commentUrl = sync.url ?? record.comment?.url
  }
  transition(record, 'published')
  await writeRecord(ctx.commonDir, record)

  runtime.out(`published: fork path ${forkFull}:${branch}`)
  runtime.out(`test commit: ${red.sha}`)
  runtime.out(`fix commit: ${green.sha}`)
  if (forkPr) runtime.out(`fork PR: ${forkPr.url}`)
  runtime.out(`comment: ${commentUrl ?? record.comment?.id ?? 'none'}`)
  runtime.out('CI: not run')
  return EXIT_OK
}
