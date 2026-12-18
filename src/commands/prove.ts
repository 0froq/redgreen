import { loadConfig, resolveSessionReportPath } from '../config.ts'
import { EXIT_GATE, EXIT_MANUAL, EXIT_OK } from '../errors.ts'
import { evaluateRed } from '../gates.ts'
import { commitAll, currentHead, repoContext, worktreeChanges } from '../git.ts'
import { loadTestReport, ReportError } from '../report.ts'
import { formatGateDiagnostics, runTests } from '../runner.ts'
import type { Runtime } from '../runtime.ts'
import { resolveSession } from '../session.ts'
import { assertStatus, logPath, transition, writeRecord } from '../state.ts'

export interface ProveOptions {
  ids?: string[]
  files?: string[]
  message?: string
  pr?: string
}

export async function runProve(runtime: Runtime, options: ProveOptions): Promise<number> {
  const ctx = await repoContext(runtime)
  const record = await resolveSession(runtime, ctx, options.pr)
  assertStatus(record, 'started', 'prove')
  const config = await loadConfig(ctx)

  const targetSpec = { ids: options.ids ?? [], files: options.files ?? [] }
  if (targetSpec.ids.length === 0 && targetSpec.files.length === 0) {
    runtime.err('prove requires at least one --file <path> or --id <test-id>')
    return EXIT_MANUAL
  }

  const head = await currentHead(runtime, record.worktree)
  if (head !== record.pr.startSha) {
    runtime.err(`worktree HEAD ${head} no longer matches start head ${record.pr.startSha}`)
    return EXIT_MANUAL
  }

  const reportPath = resolveSessionReportPath(ctx, config, record.pr, 'red')
  const logFile = logPath(ctx.commonDir, record.pr, 'red.log')
  const run = await runTests({
    runtime,
    cwd: record.worktree,
    config,
    reportPath,
    logFile,
    targetSpec,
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

  const outcome = evaluateRed(report.cases, targetSpec)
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
    runtime.err('no working tree changes to commit as the test commit')
    return EXIT_MANUAL
  }

  const message = options.message ?? `test: add failing regression test for PR #${record.pr.number}`
  const sha = await commitAll(runtime, record.worktree, message)

  record.test.command = run.displayCommand
  record.test.targetSpec = targetSpec
  record.test.red = {
    sha,
    targetIds: outcome.targetIds,
    failing: outcome.failing,
    targets: outcome.targets,
    log: logFile,
    report: reportPath,
    message,
  }
  transition(record, 'red')
  await writeRecord(ctx.commonDir, record)

  runtime.out(`red: test commit ${sha}`)
  runtime.out(`target tests: ${outcome.targetIds.join(', ')}`)
  runtime.out(`failing: ${outcome.failing.length}`)
  return EXIT_OK
}
