import { refreshCiAndComment } from '../comment-sync.ts'
import { EXIT_MANUAL, EXIT_OK } from '../errors.ts'
import { repoContext } from '../git.ts'
import { targetHead } from '../github.ts'
import type { Runtime } from '../runtime.ts'
import { resolveSession } from '../session.ts'
import { assertStatus, writeRecord } from '../state.ts'

export interface WatchOptions {
  intervalMs?: number
  timeoutMs?: number
  pr?: string
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export async function runWatch(runtime: Runtime, options: WatchOptions = {}): Promise<number> {
  const ctx = await repoContext(runtime)
  const record = await resolveSession(runtime, ctx, options.pr)
  assertStatus(record, 'published', 'watch')

  const interval = Math.max(1, options.intervalMs ?? 10_000)
  const timeout = options.timeoutMs ?? 30 * 60 * 1000
  const deadline = Date.now() + timeout

  for (;;) {
    const target = await targetHead(runtime, record.pr, ctx.mainRoot)
    if (target.state !== 'OPEN') {
      runtime.err(`watch stopped: PR is ${target.state}`)
      return EXIT_MANUAL
    }
    const result = await refreshCiAndComment(runtime, record)
    await writeRecord(ctx.commonDir, record)

    if (result.status === 'success' || result.status === 'failure' || result.status === 'none') {
      runtime.out(
        result.status === 'none'
          ? 'CI: none'
          : `CI: ${result.status}${result.url ? ` ${result.url}` : ''}`,
      )
      if (result.status === 'failure') {
        runtime.err(`CI failed for fix commit ${record.test.green?.sha}`)
      }
      if (result.commentUpdated) {
        runtime.out(
          `comment updated: ${result.commentUrl ?? record.comment?.url ?? record.comment?.id ?? ''}`,
        )
      } else {
        runtime.out(`comment already updated: ${record.comment?.url ?? record.comment?.id ?? ''}`)
      }
      return EXIT_OK
    }

    const now = Date.now()
    if (now >= deadline) {
      runtime.err(`timed out after ${timeout}ms waiting for CI on ${record.test.green?.sha}`)
      return EXIT_MANUAL
    }
    await sleep(Math.min(interval, deadline - now))
  }
}
