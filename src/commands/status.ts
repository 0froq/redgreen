import { refreshCiAndComment } from '../comment-sync.ts'
import { EXIT_OK } from '../errors.ts'
import { repoContext } from '../git.ts'
import { viewPr } from '../github.ts'
import type { Runtime } from '../runtime.ts'
import { resolveSession } from '../session.ts'
import { writeRecord, type SessionRecord } from '../state.ts'

export interface StatusOptions {
  pr?: string
}

export function headRelation(record: SessionRecord, headSha: string): string {
  if (headSha === record.pr.startSha) return 'matches start head'
  if (record.test.green && headSha === record.test.green.sha) return 'matches fix commit'
  return 'moved'
}

export function formatCi(status: string, url?: string): string {
  if (status === 'none') return 'none'
  return url ? `${status} ${url}` : status
}

export async function runStatus(runtime: Runtime, options: StatusOptions = {}): Promise<number> {
  const ctx = await repoContext(runtime)
  const record = await resolveSession(runtime, ctx, options.pr)
  const view = await viewPr(runtime, record.pr.url, ctx.mainRoot)

  const trackCi = record.status === 'published' || record.publish !== undefined
  let commentUpdated = false
  let ciLine = 'not checked'
  if (trackCi) {
    const result = await refreshCiAndComment(runtime, record)
    ciLine = formatCi(result.status, result.url)
    commentUpdated = result.commentUpdated
    await writeRecord(ctx.commonDir, record)
  }

  runtime.out(`pr: ${record.pr.url}`)
  runtime.out(`status: ${record.status}`)
  runtime.out(`start head: ${record.pr.startSha}`)
  runtime.out(`test commit: ${record.test.red?.sha ?? 'none'}`)
  runtime.out(`fix commit: ${record.test.green?.sha ?? 'none'}`)
  runtime.out(`worktree: ${record.worktree}`)
  runtime.out(`PR head: ${view.headRefOid} (${headRelation(record, view.headRefOid)})`)
  runtime.out(`CI: ${ciLine}`)
  runtime.out(`comment: ${record.comment?.url ?? record.comment?.id ?? 'none'}`)
  if (record.publish?.forkPr) runtime.out(`fork PR: ${record.publish.forkPr.url}`)
  if (commentUpdated)
    runtime.out(`comment updated: ${record.comment?.url ?? record.comment?.id ?? ''}`)
  return EXIT_OK
}
