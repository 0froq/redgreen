import { RedgreenError } from './errors.ts'
import type { Runtime, RunResult } from './runtime.ts'

export interface PrView {
  number: number
  url: string
  state: string
  title?: string
  baseRefName: string
  baseRefOid: string
  headRefName: string
  headRefOid: string
  headRepository?: { name?: string; nameWithOwner?: string }
  headRepositoryOwner?: { login?: string }
  isCrossRepository: boolean
  maintainerCanModify: boolean
}

export interface ParsedPrUrl {
  owner: string
  repo: string
  number: number
  url: string
  branch?: string
}

export function parseTargetUrl(input: string): ParsedPrUrl {
  const url = input.trim()
  const pr = /^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:\/.*)?$/.exec(url)
  if (pr) {
    const owner = pr[1] as string
    const repo = pr[2] as string
    const number = Number(pr[3])
    return { owner, repo, number, url: `https://github.com/${owner}/${repo}/pull/${number}` }
  }
  const tree = /^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/tree\/(.+?)\/?$/.exec(url)
  if (tree) {
    const owner = tree[1] as string
    const repo = tree[2] as string
    const branch = decodeBranch(tree[3] as string)
    return {
      owner,
      repo,
      number: 0,
      url: `https://github.com/${owner}/${repo}/tree/${branch}`,
      branch,
    }
  }
  const shorthand = /^([^/\s#]+)\/([^/\s#]+)#(.+)$/.exec(url)
  if (shorthand) {
    const owner = shorthand[1] as string
    const repo = shorthand[2] as string
    const branch = shorthand[3] as string
    return {
      owner,
      repo,
      number: 0,
      url: `https://github.com/${owner}/${repo}/tree/${branch}`,
      branch,
    }
  }
  throw new RedgreenError(`not a GitHub pull request URL or branch target: ${input}`)
}

function decodeBranch(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

export async function fetchBranchHead(
  runtime: Runtime,
  repoFullName: string,
  branch: string,
): Promise<string> {
  const response = (await ghApi(
    runtime,
    `repos/${repoFullName}/branches/${encodeURIComponent(branch)}`,
  )) as { commit?: { sha?: string } }
  const sha = response?.commit?.sha
  if (!sha) throw new RedgreenError(`branch ${branch} in ${repoFullName} has no head commit`)
  return sha
}

export async function targetHead(
  runtime: Runtime,
  target: { owner: string; repo: string; number: number; url: string; headBranch: string },
  cwd?: string,
): Promise<{ headSha: string; state: string }> {
  if (target.number > 0) {
    const view = await viewPr(runtime, target.url, cwd)
    return { headSha: view.headRefOid, state: view.state }
  }
  const headSha = await fetchBranchHead(
    runtime,
    `${target.owner}/${target.repo}`,
    target.headBranch,
  )
  return { headSha, state: 'OPEN' }
}

export function headRepoFullName(view: PrView): string {
  if (view.headRepository?.nameWithOwner) return view.headRepository.nameWithOwner
  const owner = view.headRepositoryOwner?.login
  const name = view.headRepository?.name
  if (owner && name) return `${owner}/${name}`
  throw new RedgreenError('could not determine the PR head repository from gh pr view')
}

export async function gh(runtime: Runtime, args: string[], cwd?: string): Promise<RunResult> {
  return runtime.run('gh', args, { cwd: cwd ?? runtime.cwd })
}

export async function ghJson(runtime: Runtime, args: string[], cwd?: string): Promise<unknown> {
  const result = await gh(runtime, args, cwd)
  if (result.code !== 0) {
    throw new RedgreenError(
      `gh ${args.slice(0, 3).join(' ')} failed: ${(result.stderr || result.stdout).trim()}`,
    )
  }
  try {
    return JSON.parse(result.stdout) as unknown
  } catch {
    throw new RedgreenError(`gh ${args.slice(0, 3).join(' ')} returned invalid JSON`)
  }
}

const PR_FIELDS = [
  'number',
  'url',
  'state',
  'title',
  'baseRefName',
  'baseRefOid',
  'headRefName',
  'headRefOid',
  'headRepository',
  'headRepositoryOwner',
  'isCrossRepository',
  'maintainerCanModify',
].join(',')

export async function viewPr(runtime: Runtime, url: string, cwd?: string): Promise<PrView> {
  const view = (await ghJson(runtime, ['pr', 'view', url, '--json', PR_FIELDS], cwd)) as PrView
  if (!view || typeof view !== 'object' || typeof view.headRefOid !== 'string') {
    throw new RedgreenError('gh pr view returned an unexpected payload')
  }
  return view
}

export async function ghApi(
  runtime: Runtime,
  endpoint: string,
  options: { method?: string; fields?: Array<[string, string]>; cwd?: string } = {},
): Promise<unknown> {
  const args = ['api', endpoint]
  if (options.method) args.push('-X', options.method)
  for (const [key, value] of options.fields ?? []) args.push('-f', `${key}=${value}`)
  const result = await gh(runtime, args, options.cwd)
  if (result.code !== 0) {
    throw new RedgreenError(`gh api ${endpoint} failed: ${(result.stderr || result.stdout).trim()}`)
  }
  const text = result.stdout.trim()
  if (!text) return undefined
  try {
    return JSON.parse(text) as unknown
  } catch {
    return text
  }
}

export async function currentUser(runtime: Runtime): Promise<string> {
  const user = (await ghApi(runtime, 'user')) as { login?: string }
  if (!user?.login) throw new RedgreenError('gh api user did not return a login')
  return user.login
}

export async function repoExists(runtime: Runtime, repoFullName: string): Promise<boolean> {
  const result = await gh(runtime, ['api', `repos/${repoFullName}`])
  return result.code === 0
}

export async function ensureFork(
  runtime: Runtime,
  upstreamRepo: string,
  pollMs = 1000,
): Promise<string> {
  const user = await currentUser(runtime)
  const repoName = upstreamRepo.split('/')[1] as string
  const forkFullName = `${user}/${repoName}`
  if (await repoExists(runtime, forkFullName)) return forkFullName
  const result = await gh(runtime, [
    'repo',
    'fork',
    upstreamRepo,
    '--clone=false',
    '--remote=false',
  ])
  if (result.code !== 0) {
    throw new RedgreenError(
      `gh repo fork ${upstreamRepo} failed: ${(result.stderr || result.stdout).trim()}`,
    )
  }
  for (let attempt = 0; attempt < 15; attempt++) {
    if (await repoExists(runtime, forkFullName)) return forkFullName
    await new Promise(resolve => setTimeout(resolve, pollMs))
  }
  throw new RedgreenError(
    `fork ${forkFullName} was created but is not available yet; retry publish in a moment`,
  )
}

export async function createForkPr(
  runtime: Runtime,
  options: { repo: string; base: string; head: string; title: string; body: string; cwd?: string },
): Promise<{ number: number; url: string }> {
  const result = await gh(
    runtime,
    [
      'pr',
      'create',
      '--repo',
      options.repo,
      '--base',
      options.base,
      '--head',
      options.head,
      '--title',
      options.title,
      '--body',
      options.body,
    ],
    options.cwd,
  )
  if (result.code !== 0) {
    throw new RedgreenError(
      `gh pr create failed for ${options.repo} (${options.base} <- ${options.head}): ${(result.stderr || result.stdout).trim()}`,
    )
  }
  const match = /https:\/\/github\.com\/[^\s]+\/pull\/(\d+)/.exec(
    `${result.stdout}\n${result.stderr}`,
  )
  if (!match) {
    throw new RedgreenError(
      `gh pr create did not print a pull request URL: ${result.stdout.trim()}`,
    )
  }
  return { number: Number(match[1]), url: match[0] }
}

export interface CommentResult {
  id: string
  url?: string
}

export async function createComment(
  runtime: Runtime,
  baseRepo: { owner: string; repo: string; number: number },
  body: string,
): Promise<CommentResult> {
  const result = (await ghApi(
    runtime,
    `repos/${baseRepo.owner}/${baseRepo.repo}/issues/${baseRepo.number}/comments`,
    {
      method: 'POST',
      fields: [['body', body]],
    },
  )) as { id?: number | string; html_url?: string }
  if (result?.id === undefined)
    throw new RedgreenError('GitHub comment creation did not return an id')
  return { id: String(result.id), ...(result.html_url ? { url: result.html_url } : {}) }
}

export async function updateComment(
  runtime: Runtime,
  baseRepo: { owner: string; repo: string },
  id: string,
  body: string,
): Promise<CommentResult> {
  const result = (await ghApi(
    runtime,
    `repos/${baseRepo.owner}/${baseRepo.repo}/issues/comments/${id}`,
    {
      method: 'PATCH',
      fields: [['body', body]],
    },
  )) as { id?: number | string; html_url?: string }
  return { id: String(result?.id ?? id), ...(result?.html_url ? { url: result.html_url } : {}) }
}

export async function closePull(
  runtime: Runtime,
  pr: { owner: string; repo: string; number: number },
): Promise<void> {
  await ghApi(runtime, `repos/${pr.owner}/${pr.repo}/pulls/${pr.number}`, {
    method: 'PATCH',
    fields: [['state', 'closed']],
  })
}

export interface CiInfo {
  status: 'pending' | 'success' | 'failure' | 'none'
  url?: string
}

const FAILED_CONCLUSIONS = new Set([
  'failure',
  'timed_out',
  'cancelled',
  'action_required',
  'startup_failure',
  'stale',
])

interface CheckRun {
  status?: string
  conclusion?: string | null
  html_url?: string
  details_url?: string
}

interface CheckRunsResponse {
  total_count?: number
  check_runs?: CheckRun[]
}

interface CommitStatus {
  state?: string
  target_url?: string
}

async function fetchAllCheckRuns(
  runtime: Runtime,
  repoFullName: string,
  sha: string,
): Promise<CheckRun[]> {
  const all: CheckRun[] = []
  for (let page = 1; page <= 20; page++) {
    const response = (await ghApi(
      runtime,
      `repos/${repoFullName}/commits/${sha}/check-runs?per_page=100&page=${page}`,
    )) as CheckRunsResponse | undefined
    const runs = Array.isArray(response?.check_runs) ? response.check_runs : []
    all.push(...runs)
    const total = typeof response?.total_count === 'number' ? response.total_count : runs.length
    if (runs.length === 0 || all.length >= total) break
  }
  return all
}

async function fetchAllStatuses(
  runtime: Runtime,
  repoFullName: string,
  sha: string,
): Promise<CommitStatus[]> {
  const all: CommitStatus[] = []
  for (let page = 1; page <= 20; page++) {
    const response = await ghApi(
      runtime,
      `repos/${repoFullName}/commits/${sha}/statuses?per_page=100&page=${page}`,
    )
    const statuses = Array.isArray(response) ? (response as CommitStatus[]) : []
    all.push(...statuses)
    if (statuses.length < 100) break
  }
  return all
}

export async function fetchCi(
  runtime: Runtime,
  repoFullName: string,
  sha: string,
): Promise<CiInfo> {
  const checksUrl = `https://github.com/${repoFullName}/commit/${sha}/checks`
  const runs = await fetchAllCheckRuns(runtime, repoFullName, sha)
  const statuses = await fetchAllStatuses(runtime, repoFullName, sha)

  let failedUrl: string | undefined
  let successUrl: string | undefined
  let pending = false

  for (const run of runs) {
    const url = run.html_url || run.details_url
    if (run.status !== 'completed') {
      pending = true
      if (!successUrl && url) successUrl = url
      continue
    }
    if (run.conclusion && FAILED_CONCLUSIONS.has(run.conclusion)) {
      if (!failedUrl) failedUrl = url
    } else if (run.conclusion === 'success' && !successUrl && url) {
      successUrl = url
    }
  }
  for (const entry of statuses) {
    if (entry.state === 'failure' || entry.state === 'error') {
      if (!failedUrl) failedUrl = entry.target_url
    } else if (entry.state === 'pending') {
      pending = true
    } else if (entry.state === 'success' && !successUrl) {
      successUrl = entry.target_url
    }
  }

  if (failedUrl) return { status: 'failure', url: failedUrl }
  if (pending) return { status: 'pending', url: checksUrl }
  if (successUrl || runs.length > 0 || statuses.length > 0) {
    return { status: 'success', url: successUrl ?? checksUrl }
  }
  return { status: 'none' }
}
