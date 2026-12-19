import { RedgreenError } from './errors.ts'
import { parseTargetUrl } from './github.ts'
import type { RepoContext } from './git.ts'
import type { Runtime } from './runtime.ts'
import { findRecordByWorktree, listRecords, readRecord, type SessionRecord } from './state.ts'

export async function resolveSession(
  runtime: Runtime,
  ctx: RepoContext,
  prArgument?: string,
): Promise<SessionRecord> {
  if (prArgument) {
    const pr = parseTargetUrl(prArgument)
    const record = await readRecord(ctx.commonDir, pr)
    if (!record) throw new RedgreenError(`no redgreen session for ${pr.url}`)
    if (record.worktree !== ctx.root && record.worktree !== ctx.mainRoot) {
      // The caller may be in another checkout; the record still identifies the session explicitly.
    }
    return record
  }

  const inWorktree = await findRecordByWorktree(ctx.commonDir, ctx.root)
  if (inWorktree) return inWorktree

  const records = await listRecords(ctx.commonDir)
  if (records.length === 1) return records[0] as SessionRecord
  if (records.length === 0) {
    throw new RedgreenError(
      'no redgreen session in this repository; run `redgreen start <pr-url>` first',
    )
  }
  const list = records.map(r => `${r.pr.url} (${r.status}, worktree: ${r.worktree})`).join('\n  ')
  throw new RedgreenError(
    `multiple redgreen sessions exist; run inside a session worktree or pass --pr <url>:\n  ${list}`,
  )
}
