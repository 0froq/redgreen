import { loadConfig, resolveSessionReportPath } from '../config.ts'
import { EXIT_GATE, EXIT_MANUAL, EXIT_OK, RedgreenError } from '../errors.ts'
import { evaluateGreen } from '../gates.ts'
import { commitAll, currentHead, repoContext, worktreeChanges } from '../git.ts'
import { loadTestReport, ReportError } from '../report.ts'
import { formatGateDiagnostics, runTests } from '../runner.ts'
import type { Runtime } from '../runtime.ts'
import { resolveSession } from '../session.ts'
import { assertStatus, logPath, transition, writeRecord } from '../state.ts'

export interface FixOptions {
  message?: string
  pr?: string
}

export async function runFix(runtime: Runtime, options: FixOptions = {}): Promise<number> {
  const ctx = await repoContext(runtime)
  const record = await resolveSession(runtime, ctx, options.pr)
  assertStatus(record, 'red', 'fix')
  const red = record.test.red
  if (!red) throw new RedgreenError('session is marked red but has no red record')
  const config = await loadConfig(ctx)

  const head = await currentHead(runtime, record.worktree)
  if (head !== red.sha) {
    runtime.err(`worktree HEAD ${head} no longer matches test commit ${red.sha}`)
    return EXIT_MANUAL
  }

  const reportPath = resolveSessionReportPath(ctx, config, record.pr, 'green')
  const logFile = logPath(ctx.commonDir, record.pr, 'green.log')
  const run = await runTests({
    runtime,
    cwd: record.worktree,
    config,
    reportPath,
    logFile,
    targetSpec: record.test.targetSpec,
  })

  let report
  try {
    report = await loadTestReport({
      reportPath,
      config,
      cwd: record.worktree,
      adapterBaseDir: ctx.mainRoot,
    })
  } catch (error) {
    if (error instanceof ReportError) {
      for (const line of formatGateDiagnostics({ logFile, result: run.result })) runtime.err(line)
      runtime.err(`gate: ${error.message}`)
      return EXIT_GATE
    }
    throw error
  }

  const outcome = evaluateGreen(report.cases, { targetIds: red.targetIds, failing: red.failing })
  for (const warning of outcome.warnings) runtime.err(`warning: ${warning}`)
  if (!outcome.ok) {
    for (const reason of outcome.reasons) runtime.err(`gate: ${reason}`)
    for (const line of formatGateDiagnostics({
      logFile,
      result: run.result,
      targets: outcome.targets,
    })) {
      runtime.err(line)
    }
    runtime.err(`tests command exited ${run.result.code}; working tree left uncommitted`)
    return EXIT_GATE
  }

  if ((await worktreeChanges(runtime, record.worktree)) === '') {
    runtime.err('no working tree changes to commit as the fix commit')
    return EXIT_MANUAL
  }

  const message =
    options.message ?? `fix: resolve regression covered by test commit ${red.sha.slice(0, 7)}`
  const sha = await commitAll(runtime, record.worktree, message)

  record.test.command = run.displayCommand
  record.test.green = {
    sha,
    targetIds: red.targetIds,
    failing: outcome.failing,
    targets: outcome.targets,
    resolved: outcome.resolved,
    newFailures: outcome.newFailures,
    stillFailing: outcome.stillFailing,
    log: logFile,
    report: reportPath,
    message,
  }
  transition(record, 'green')
  await writeRecord(ctx.commonDir, record)

  runtime.out(`green: fix commit ${sha}`)
  runtime.out(`resolved: ${outcome.resolved.join(', ') || 'none'}`)
  runtime.out(`still failing (pre-existing): ${outcome.stillFailing.join(', ') || 'none'}`)
  return EXIT_OK
}
