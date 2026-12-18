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
