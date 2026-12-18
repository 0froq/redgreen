import { resolve } from 'node:path'

import { RedgreenError } from './errors.ts'
import type { Runtime } from './runtime.ts'

export interface RepoContext {
  root: string
  gitDir: string
  commonDir: string
  mainRoot: string
}

export async function repoContext(runtime: Runtime, cwd = runtime.cwd): Promise<RepoContext> {
  const result = await runtime.run(
    'git',
    ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--show-toplevel'],
    { cwd },
  )
  if (result.code !== 0) {
    throw new RedgreenError(`not inside a git repository: ${clean(result.stderr)}`)
  }
  const lines = result.stdout.trim().split('\n').filter(Boolean)
  if (lines.length < 3) {
    throw new RedgreenError(`unexpected git rev-parse output: ${result.stdout}`)
  }
  const [gitDir, commonDir, root] = lines as [string, string, string]
  const list = await runtime.run('git', ['worktree', 'list', '--porcelain'], { cwd })
  const firstWorktree = list.stdout
    .split('\n')
    .find(line => line.startsWith('worktree '))
    ?.slice('worktree '.length)
  return {
    root: resolve(root),
    gitDir: resolve(gitDir),
    commonDir: resolve(commonDir),
    mainRoot: resolve(firstWorktree ?? root),
  }
}

export async function git(runtime: Runtime, args: string[], cwd = runtime.cwd) {
  return runtime.run('git', args, { cwd })
}

export async function gitOk(runtime: Runtime, args: string[], cwd = runtime.cwd): Promise<string> {
  const result = await git(runtime, args, cwd)
  if (result.code !== 0) {
    throw new RedgreenError(
      `git ${args.join(' ')} failed: ${clean(result.stderr || result.stdout)}`,
    )
  }
  return result.stdout.trim()
}

export function clean(text: string): string {
  return text.trim().split('\n').slice(-3).join(' | ')
}

export const GH_CREDENTIAL_CONFIG = 'credential.https://github.com.helper=!gh auth git-credential'

export async function gitAuthed(runtime: Runtime, args: string[], cwd = runtime.cwd) {
  return runtime.run('git', ['-c', GH_CREDENTIAL_CONFIG, ...args], { cwd })
}

export async function worktreeChanges(runtime: Runtime, cwd: string): Promise<string> {
  const result = await git(runtime, ['status', '--porcelain'], cwd)
  if (result.code !== 0) {
    throw new RedgreenError(`git status failed: ${clean(result.stderr || result.stdout)}`)
  }
  return result.stdout.trim()
}

export async function commitAll(runtime: Runtime, cwd: string, message: string): Promise<string> {
  const add = await git(runtime, ['add', '-A'], cwd)
  if (add.code !== 0) {
    throw new RedgreenError(`git add failed: ${clean(add.stderr || add.stdout)}`)
  }
  const commit = await git(runtime, ['commit', '-m', message], cwd)
  if (commit.code !== 0) {
    throw new RedgreenError(`git commit failed: ${clean(commit.stderr || commit.stdout)}`)
  }
  return gitOk(runtime, ['rev-parse', 'HEAD'], cwd)
}

export async function currentHead(runtime: Runtime, cwd: string): Promise<string> {
  return gitOk(runtime, ['rev-parse', 'HEAD'], cwd)
}

export async function lsRemoteHead(
  runtime: Runtime,
  url: string,
  branch: string,
  cwd: string,
): Promise<string | undefined> {
  const result = await gitAuthed(runtime, ['ls-remote', url, `refs/heads/${branch}`], cwd)
  if (result.code !== 0) {
    throw new RedgreenError(
      `git ls-remote failed for ${url}: ${clean(result.stderr || result.stdout)}`,
    )
  }
  const first = result.stdout.trim().split('\n')[0]
  if (!first) return undefined
  return first.split('\t')[0]
}

export async function pushToRemote(
  runtime: Runtime,
  url: string,
  refspec: string,
  cwd: string,
): Promise<void> {
  const result = await gitAuthed(runtime, ['push', url, refspec], cwd)
  if (result.code !== 0) {
    throw new RedgreenError(`git push failed: ${clean(result.stderr || result.stdout)}`)
  }
}

export async function commitDiff(runtime: Runtime, cwd: string, sha: string): Promise<string> {
  const result = await gitOk(runtime, ['show', '--format=', '--patch', sha], cwd)
  return result
}
