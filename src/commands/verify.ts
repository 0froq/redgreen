import { loadConfig, resolveSessionReportPath } from '../config.ts'
import { EXIT_GATE, EXIT_OK, RedgreenError } from '../errors.ts'
import { evaluateVerification, failureSet } from '../gates.ts'
import { commitDiff, currentHead, git, gitOk, repoContext, worktreeChanges } from '../git.ts'
import { currentUser } from '../github.ts'
import { loadTestReport, ReportError } from '../report.ts'
import { formatGateDiagnostics, runTests } from '../runner.ts'
import type { Runtime, RunResult } from '../runtime.ts'
import type { TestReport } from '../types.ts'
import { resolveSession } from '../session.ts'
import { assertStatus, logPath, transition, writeRecord } from '../state.ts'
import { renderPreviewHtml, startPreviewServer } from '../preview.ts'

type PhaseName = 'base' | 'test' | 'fix'

interface PhaseResult {
  name: PhaseName
  report: TestReport
  logFile: string
  reportPath: string
  result: RunResult
  displayCommand: string
}

export interface VerifyOptions {
  pr?: string
  baseline?: boolean
  preview?: boolean
}

export async function runVerify(runtime: Runtime, options: VerifyOptions = {}): Promise<number> {
  const ctx = await repoContext(runtime)
  const record = await resolveSession(runtime, ctx, options.pr)
  assertStatus(record, ['started', 'verified'], 'verify')
  const config = await loadConfig(ctx)

  const dirty = await worktreeChanges(runtime, record.worktree)
  if (dirty !== '') {
    throw new RedgreenError(
      `worktree is not clean; commit or discard changes before verify:\n${dirty}`,
    )
  }

  const currentBranch = await gitOk(runtime, ['branch', '--show-current'], record.worktree)
  if (currentBranch !== record.branch) {
    throw new RedgreenError(
      `worktree is on branch ${currentBranch || '(detached)'} instead of session branch ${record.branch}`,
    )
  }

  const fixSha = await currentHead(runtime, record.worktree)
  const startSha = record.pr.startSha
  const commitCount = await gitOk(
    runtime,
    ['rev-list', '--count', `${startSha}..${fixSha}`],
    record.worktree,
  )
  if (commitCount !== '2') {
    throw new RedgreenError(
      `verify expects exactly two commits after start head ${startSha}, found ${commitCount}`,
    )
  }
  const testSha = await gitOk(runtime, ['rev-parse', `${fixSha}^`], record.worktree)
  const testParent = await gitOk(runtime, ['rev-parse', `${testSha}^`], record.worktree)
  if (testParent !== startSha) {
    throw new RedgreenError(
      `test commit parent ${testParent} is not the start head ${startSha}; verify expects a linear two-commit branch`,
    )
  }
  const changedFiles = (
    await gitOk(runtime, ['diff', '--name-only', startSha, testSha], record.worktree)
  )
    .split('\n')
    .filter(Boolean)

  const phases: Array<{ name: PhaseName; sha: string }> = []
  if (options.baseline !== false) phases.push({ name: 'base', sha: startSha })
  phases.push({ name: 'test', sha: testSha })
  phases.push({ name: 'fix', sha: fixSha })

  const results: Partial<Record<PhaseName, PhaseResult>> = {}
  let reportError: { error: ReportError; logFile: string; result: RunResult } | undefined
  let restoreError: RedgreenError | undefined
  try {
    for (const phase of phases) {
      const checkout = await git(runtime, ['checkout', '--detach', phase.sha], record.worktree)
      if (checkout.code !== 0) {
        throw new RedgreenError(
          `git checkout ${phase.sha} failed: ${checkout.stderr || checkout.stdout}`,
        )
      }
      const reportPath = resolveSessionReportPath(ctx, config, record.pr, phase.name)
      const logFile = logPath(ctx.commonDir, record.pr, `${phase.name}.log`)
      const run = await runTests({
        runtime,
        cwd: record.worktree,
        config,
        reportPath,
        logFile,
        targetSpec: { ids: [], files: [] },
      })
      let report: TestReport
      try {
        report = await loadTestReport({
          reportPath,
          config,
          cwd: record.worktree,
          adapterBaseDir: ctx.mainRoot,
        })
      } catch (error) {
        if (error instanceof ReportError) {
          reportError = { error, logFile, result: run.result }
          break
        }
        throw error
      }
      results[phase.name] = {
        name: phase.name,
        report,
        logFile,
        reportPath,
        result: run.result,
        displayCommand: run.displayCommand,
      }
    }
  } finally {
    const restore = await git(runtime, ['checkout', record.branch], record.worktree)
    if (restore.code !== 0) {
      restoreError = new RedgreenError(
        `could not restore session branch ${record.branch}: ${restore.stderr || restore.stdout}`,
      )
    }
  }
  if (restoreError) throw restoreError

  if (reportError) {
    for (const line of formatGateDiagnostics({
      logFile: reportError.logFile,
      result: reportError.result,
    })) {
      runtime.err(line)
    }
    runtime.err(`gate: ${reportError.error.message}`)
    return EXIT_GATE
  }

  const baseResult = results.base
  const testResult = results.test as PhaseResult
  const fixResult = results.fix as PhaseResult
  const outcome = evaluateVerification({
    testCases: testResult.report.cases,
    fixCases: fixResult.report.cases,
    ...(baseResult ? { baselineCases: baseResult.report.cases } : {}),
    changedFiles,
  })

  for (const warning of outcome.warnings) runtime.err(`warning: ${warning}`)
  if (!outcome.ok) {
    for (const reason of outcome.reasons) runtime.err(`gate: ${reason}`)
    for (const phase of Object.values(results) as PhaseResult[]) {
      for (const line of formatGateDiagnostics({
        logFile: phase.logFile,
        result: phase.result,
        targets: phase.name === 'test' ? outcome.targets : undefined,
      })) {
        runtime.err(line)
      }
    }
    return EXIT_GATE
  }

  record.test.command = fixResult.displayCommand
  record.test.targetSpec = { ids: outcome.targetIds, files: changedFiles }
  if (baseResult) {
    record.test.baseline = {
      failing: outcome.baselineFailing,
      report: baseResult.reportPath,
      log: baseResult.logFile,
    }
  } else {
    delete record.test.baseline
  }
  record.test.red = {
    sha: testSha,
    targetIds: outcome.targetIds,
    failing: failureSet(testResult.report.cases),
    targets: outcome.targets,
    log: testResult.logFile,
    report: testResult.reportPath,
  }
  record.test.green = {
    sha: fixSha,
    targetIds: outcome.targetIds,
    failing: outcome.stillFailing,
    targets: outcome.targetFixCases,
    resolved: outcome.resolved,
    newFailures: outcome.newFailures,
    stillFailing: outcome.stillFailing,
    log: fixResult.logFile,
    report: fixResult.reportPath,
  }
  record.test.verifiedAt = new Date().toISOString()
  if (record.status === 'started') transition(record, 'verified')
  await writeRecord(ctx.commonDir, record)

  runtime.out(`verified: test commit ${testSha}, fix commit ${fixSha}`)
  runtime.out(`target tests: ${outcome.targetIds.join(', ')}`)
  runtime.out(`baseline failures: ${outcome.baselineFailing.length}`)
  runtime.out(`still failing (pre-existing): ${outcome.stillFailing.join(', ') || 'none'}`)

  if (options.preview !== false) {
    const testDiff = await commitDiff(runtime, record.worktree, testSha)
    let commitRepo = record.pr.headRepo
    try {
      const login = await currentUser(runtime)
      commitRepo = `${login}/${record.pr.repo}`
    } catch {
      // Preview falls back to the target repo when gh user lookup is unavailable.
    }
    const html = renderPreviewHtml({ record, testDiff, commitRepo })
    const server = await startPreviewServer(html)
    runtime.out(`preview: ${server.url}`)
    runtime.out('preview is read-only; press Ctrl+C to stop it')
    if (process.platform === 'darwin') await runtime.run('open', [server.url])
  }

  return EXIT_OK
}
