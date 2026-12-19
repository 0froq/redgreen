import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'

import { loadConfig } from '../config.ts'
import { EXIT_OK, RedgreenError } from '../errors.ts'
import { clean, git, gitAuthed, gitOk, repoContext } from '../git.ts'
import { fetchBranchHead, headRepoFullName, parseTargetUrl, viewPr } from '../github.ts'
import type { Runtime } from '../runtime.ts'
import { branchSlug, readRecord, worktreePath, writeRecord, type SessionRecord } from '../state.ts'

export async function runStart(runtime: Runtime, prUrl: string): Promise<number> {
  const parsed = parseTargetUrl(prUrl)
  const ctx = await repoContext(runtime)
  const config = await loadConfig(ctx)

  let startSha: string
  let headRepo: string
  let headBranch: string
  let baseRefName: string
  let baseSha: string
  let title: string | undefined
  let isCrossRepository = false
  let maintainerCanModify = false

  if (parsed.branch) {
    headRepo = `${parsed.owner}/${parsed.repo}`
    headBranch = parsed.branch
    startSha = await fetchBranchHead(runtime, headRepo, headBranch)
    baseRefName = headBranch
    baseSha = startSha
  } else {
    const view = await viewPr(runtime, parsed.url, ctx.mainRoot)
    if (view.state !== 'OPEN') {
      throw new RedgreenError(`PR ${parsed.url} is ${view.state}; only open PRs can be started`)
    }
    startSha = view.headRefOid
    headRepo = headRepoFullName(view)
    headBranch = view.headRefName
    baseRefName = view.baseRefName
    baseSha = view.baseRefOid
    title = view.title
    isCrossRepository = view.isCrossRepository
    maintainerCanModify = view.maintainerCanModify
  }

  const existingRecord = await readRecord(ctx.commonDir, parsed)
  if (existingRecord && existingRecord.status !== 'reverted') {
    throw new RedgreenError(
      `session already exists for ${parsed.url} (status: ${existingRecord.status}); finish or revert it first`,
    )
  }

  const worktree = worktreePath(ctx.commonDir, parsed)
  if (existingRecord?.status === 'reverted' && existsSync(worktree)) {
    await git(runtime, ['worktree', 'remove', '--force', worktree], ctx.mainRoot)
    await git(runtime, ['branch', '-D', existingRecord.branch], ctx.mainRoot)
  }
  if (existsSync(worktree)) {
    throw new RedgreenError(`worktree already exists: ${worktree}`)
  }

  const remoteUrl = `https://github.com/${headRepo}.git`
  const fetched = await gitAuthed(runtime, ['fetch', remoteUrl, headBranch], ctx.mainRoot)
  let fetchedSha =
    fetched.code === 0 ? await gitOk(runtime, ['rev-parse', 'FETCH_HEAD'], ctx.mainRoot) : ''
  if (fetchedSha !== startSha) {
    const bySha = await gitAuthed(runtime, ['fetch', remoteUrl, startSha], ctx.mainRoot)
    if (bySha.code === 0) {
      fetchedSha = await gitOk(runtime, ['rev-parse', 'FETCH_HEAD'], ctx.mainRoot)
    }
  }
  if (fetchedSha !== startSha) {
    throw new RedgreenError(
      `could not fetch target head ${startSha} from ${remoteUrl} ${headBranch}${fetched.code !== 0 ? `: ${clean(fetched.stderr)}` : ''}`,
    )
  }

  const baseBranchName =
    parsed.number > 0
      ? `redgreen/pr-${parsed.number}`
      : `redgreen/pr-${branchSlug(parsed.branch ?? 'target')}-${startSha.slice(0, 7)}`
  const branch = await pickBranchName(runtime, ctx.mainRoot, baseBranchName, startSha)
  await mkdir(dirname(worktree), { recursive: true })
  const added = await git(
    runtime,
    ['worktree', 'add', '-b', branch, worktree, startSha],
    ctx.mainRoot,
  )
  if (added.code !== 0) {
    throw new RedgreenError(`git worktree add failed: ${clean(added.stderr || added.stdout)}`)
  }

  if (config.setup) {
    const setup = await runtime.run('sh', ['-c', config.setup], { cwd: worktree })
    if (setup.code !== 0) {
      await git(runtime, ['worktree', 'remove', '--force', worktree], ctx.mainRoot)
      await git(runtime, ['branch', '-D', branch], ctx.mainRoot)
      throw new RedgreenError(
        `setup command failed (exit ${setup.code}): ${clean(setup.stderr || setup.stdout)}`,
      )
    }
  }

  const now = new Date().toISOString()
  const record: SessionRecord = {
    version: 1,
    pr: {
      owner: parsed.owner,
      repo: parsed.repo,
      number: parsed.number,
      url: parsed.url,
      ...(parsed.branch ? { branch: parsed.branch } : {}),
      ...(title ? { title } : {}),
      baseRefName,
      baseSha,
      headRepo,
      headOwner: headRepo.split('/')[0] as string,
      headRepoName: headRepo.split('/')[1] as string,
      headBranch,
      startSha,
      isCrossRepository,
      maintainerCanModify,
    },
    branch,
    worktree,
    status: 'started',
    test: { targetSpec: { ids: [], files: [] } },
    createdAt: now,
    updatedAt: now,
  }
  await writeRecord(ctx.commonDir, record)

  runtime.out(`worktree: ${worktree}`)
  runtime.out(`branch: ${branch}`)
  runtime.out(`start head: ${startSha}`)
  runtime.out('status: started')
  return EXIT_OK
}

async function pickBranchName(
  runtime: Runtime,
  cwd: string,
  base: string,
  sha: string,
): Promise<string> {
  const candidates = [base, `${base}-${sha.slice(0, 7)}`]
  for (const candidate of candidates) {
    if (!(await branchExists(runtime, cwd, candidate))) return candidate
  }
  let counter = 2
  while (await branchExists(runtime, cwd, `${base}-${sha.slice(0, 7)}-${counter}`)) counter++
  return `${base}-${sha.slice(0, 7)}-${counter}`
}

async function branchExists(runtime: Runtime, cwd: string, branch: string): Promise<boolean> {
  const result = await git(
    runtime,
    ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`],
    cwd,
  )
  return result.code === 0
}
