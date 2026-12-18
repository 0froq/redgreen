import { renderComment, type CommentUrls } from './comment.ts'
import { RedgreenError } from './errors.ts'
import { commitDiff } from './git.ts'
import { createComment, fetchCi, updateComment } from './github.ts'
import type { Runtime } from './runtime.ts'
import type { CiRecord, SessionRecord } from './state.ts'

export function ciSyncKey(ci?: CiRecord): string {
  return `${ci?.status ?? 'pending'}|${ci?.url ?? ''}`
}

export function commentUrls(record: SessionRecord): CommentUrls {
  const red = record.test.red
  const green = record.test.green
  if (!red || !green)
    throw new RedgreenError('cannot build comment URLs without red and green records')
  const commitRepo = record.publish?.mode === 'fork' ? record.publish.remote : record.pr.headRepo
  return {
    testCommitUrl: `https://github.com/${commitRepo}/commit/${red.sha}`,
    fixCommitUrl: `https://github.com/${commitRepo}/commit/${green.sha}`,
    ...(record.publish?.forkPr?.url ? { forkPrUrl: record.publish.forkPr.url } : {}),
  }
}

export async function renderRecordComment(
  runtime: Runtime,
  record: SessionRecord,
): Promise<string> {
  const red = record.test.red
  const green = record.test.green
  if (!red || !green) throw new RedgreenError('cannot render comment without red and green records')
  const testDiff = await commitDiff(runtime, record.worktree, red.sha)
  return renderComment({ record, urls: commentUrls(record), testDiff })
}

export async function syncComment(
  runtime: Runtime,
  record: SessionRecord,
): Promise<{ updated: boolean; url?: string }> {
  const key = ciSyncKey(record.ci)
  if (record.comment && record.comment.ciKey === key) {
    return { updated: false, ...(record.comment.url ? { url: record.comment.url } : {}) }
  }
  const body = await renderRecordComment(runtime, record)
  const base = { owner: record.pr.owner, repo: record.pr.repo, number: record.pr.number }
  if (record.comment) {
    const result = await updateComment(runtime, base, record.comment.id, body)
    record.comment = {
      ...record.comment,
      id: result.id,
      ...(result.url ? { url: result.url } : {}),
      ciKey: key,
      updatedAt: new Date().toISOString(),
    }
    return { updated: true, ...(record.comment.url ? { url: record.comment.url } : {}) }
  }
  const result = await createComment(runtime, base, body)
  record.comment = {
    id: result.id,
    ...(result.url ? { url: result.url } : {}),
    ciKey: key,
    updatedAt: new Date().toISOString(),
  }
  return { updated: true, ...(result.url ? { url: result.url } : {}) }
}

export interface RefreshCiResult {
  status: CiRecord['status']
  url?: string
  commentUpdated: boolean
  commentUrl?: string
}

async function syncIfChanged(
  runtime: Runtime,
  record: SessionRecord,
): Promise<{ commentUpdated: boolean; commentUrl?: string }> {
  let commentUpdated = false
  let commentUrl = record.comment?.url
  if (record.comment && record.comment.ciKey !== ciSyncKey(record.ci)) {
    const sync = await syncComment(runtime, record)
    commentUpdated = sync.updated
    commentUrl = sync.url ?? commentUrl
  }
  return { commentUpdated, ...(commentUrl ? { commentUrl } : {}) }
}

export async function refreshCiAndComment(
  runtime: Runtime,
  record: SessionRecord,
): Promise<RefreshCiResult> {
  const fixSha = record.test.green?.sha
  if (!fixSha) throw new RedgreenError('cannot check CI without a fix commit')

  if (record.publish?.mode === 'fork') {
    record.ci = { status: 'none', checkedAt: new Date().toISOString() }
    const synced = await syncIfChanged(runtime, record)
    return { status: 'none', ...synced }
  }

  const baseRepo = `${record.pr.owner}/${record.pr.repo}`
  const ci = await fetchCi(runtime, baseRepo, fixSha)
  record.ci = {
    status: ci.status,
    ...(ci.url ? { url: ci.url } : {}),
    checkedAt: new Date().toISOString(),
  }
  const terminal = ci.status === 'success' || ci.status === 'failure' || ci.status === 'none'
  const synced = terminal ? await syncIfChanged(runtime, record) : { commentUpdated: false }
  return {
    status: ci.status,
    ...(ci.url ? { url: ci.url } : {}),
    ...synced,
  }
}
