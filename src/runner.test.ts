import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  displayCommandFor,
  formatGateDiagnostics,
  resolveCommandTemplate,
  runTests,
  shellQuote,
  targetFilesFromSpec,
} from './runner.ts'
import { createRuntime } from './runtime.ts'
import type { RedgreenConfig } from './types.ts'

const dirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'redgreen-runner-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('command templates', () => {
  it('derives target files from --files and path-shaped IDs, deduping', () => {
    expect(
      targetFilesFromSpec({
        files: ['src/a.test.ts'],
        ids: ['src/a.test.ts::x', 'src/b.test.ts::y', 'tests.test_mod::z'],
      }),
    ).toEqual(['src/a.test.ts', 'src/b.test.ts'])
  })

  it('substitutes report and targets placeholders and quotes paths with spaces', () => {
    expect(shellQuote('a b')).toBe("'a b'")
    expect(shellQuote('plain/path-1_x')).toBe('plain/path-1_x')
    expect(
      resolveCommandTemplate('runner --out={report} {targets}', {
        report: '/tmp/my report.xml',
        targets: ['src/a b.test.ts', 'src/c.test.ts'],
      }),
    ).toBe("runner --out='/tmp/my report.xml' 'src/a b.test.ts' src/c.test.ts")
  })

  it('does not append targets when the template has no {targets} placeholder', () => {
    expect(
      resolveCommandTemplate('runner --out {report}', {
        report: 'r.xml',
        targets: ['src/a.test.ts'],
      }),
    ).toBe('runner --out r.xml')
    expect(
      resolveCommandTemplate('runner {targets} {report}', { report: 'r.xml', targets: [] }),
    ).toBe('runner r.xml')
  })

  it('renders a readable display command with quoted paths', () => {
    expect(
      displayCommandFor('runner --out={report} {targets}', {
        reportLabel: 'redgreen/report.xml',
        targets: ['src/a.test.ts'],
      }),
    ).toBe('runner --out=redgreen/report.xml src/a.test.ts')
    expect(
      displayCommandFor('runner --out={report} {targets}', {
        reportLabel: 'redgreen/report.xml',
        targets: ['src/a b.test.ts'],
      }),
    ).toBe("runner --out=redgreen/report.xml 'src/a b.test.ts'")
  })

  it('preserves spaces inside quoted paths', () => {
    expect(
      resolveCommandTemplate('runner {targets} {report}', {
        report: '/tmp/my report.xml',
        targets: ['src/a  b.test.ts'],
      }),
    ).toBe("runner 'src/a  b.test.ts' '/tmp/my report.xml'")
  })

  it('formats gate diagnostics with the log path, output tail, and unknown excerpts', () => {
    const lines = formatGateDiagnostics({
      logFile: '/logs/red.log',
      result: { code: 1, stdout: 'line1\nline2\nline3', stderr: '' },
      targets: [
        {
          id: 'src/a.test.ts::broken',
          suite: 'src/a.test.ts',
          name: 'broken',
          status: 'failed',
          failureKind: 'unknown',
          failure: 'Error: boom',
        },
      ],
    })
    const text = lines.join('\n')
    expect(text).toContain('log: /logs/red.log')
    expect(text).toContain('output (tail):')
    expect(text).toContain('line3')
    expect(text).toContain('failure excerpt (src/a.test.ts::broken): Error: boom')
  })
})

describe('runTests', () => {
  const config: RedgreenConfig = {
    command: `printf '%s' {targets} > {report}`,
    report: { format: 'junit', path: 'redgreen/report.xml' },
  }

  it('runs the command, substitutes targets, writes the log, and copies the report', async () => {
    const dir = await tempDir()
    const reportPath = join(dir, 'gitdir', 'report.xml')
    const logFile = join(dir, 'logs', 'red.log')
    const runtime = createRuntime({ cwd: dir })
    const run = await runTests({
      runtime,
      cwd: dir,
      config,
      reportPath,
      logFile,
      targetSpec: { ids: [], files: ['src/a.test.ts'] },
    })
    expect(run.result.code).toBe(0)
    expect(await readFile(reportPath, 'utf8')).toBe('src/a.test.ts')
    expect(await readFile(join(dir, 'logs', 'red-report.xml'), 'utf8')).toBe('src/a.test.ts')
    const log = await readFile(logFile, 'utf8')
    expect(log).toContain('$ printf')
    expect(log).toContain(`# cwd: ${dir}`)
    expect(log).toContain('# exit: 0')
  })

  it('removes a stale report before running and tolerates missing reports', async () => {
    const dir = await tempDir()
    const reportPath = join(dir, 'report.xml')
    await writeFile(reportPath, 'stale')
    const runtime = createRuntime({ cwd: dir })
    await runTests({
      runtime,
      cwd: dir,
      config: { ...config, command: 'false' },
      reportPath,
      logFile: join(dir, 'red.log'),
      targetSpec: { ids: [], files: [] },
    })
    await expect(readFile(reportPath, 'utf8')).rejects.toThrow()
  })
})
