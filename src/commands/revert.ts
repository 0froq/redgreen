import { EXIT_OK, RedgreenError } from '../errors.ts'
import { clean, git, repoContext, type RepoContext } from '../git.ts'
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
  if (!publish?.forkPr) {
    throw new RedgreenError('no published fork PR to close')
  }

  await closePull(runtime, publish.forkPr)
  await cleanupWorktree(runtime, ctx, record)
  publish.revert = { at: new Date().toISOString() }
  transition(record, 'reverted')
  await writeRecord(ctx.commonDir, record)
  runtime.out(`closed fork PR: ${publish.forkPr.url}`)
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
