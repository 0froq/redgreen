import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { ReportError, classifyFailure, normalizeFile, parseReport } from './report.ts'

const dirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'redgreen-report-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('normalizeFile', () => {
  it('normalizes absolute paths and file URLs to repo-relative posix paths', () => {
    expect(normalizeFile('/repo/src/foo.test.ts', '/repo')).toBe('src/foo.test.ts')
    expect(normalizeFile('./src/bar.test.ts', '/repo')).toBe('src/bar.test.ts')
    expect(normalizeFile('file:///repo/src/baz.test.ts', '/repo')).toBe('src/baz.test.ts')
  })
})

describe('parseJunit', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites>
  <testsuite name="suite" tests="5">
    <testcase classname="tests.test_mod.TestThing" name="test_ok" time="0.1"/>
    <testcase classname="tests.test_mod.TestThing" name="test_bad" file="tests/test_mod.py">
      <failure message="expected 1 &amp; 2">AssertionError: expected 1 to equal 2 &lt;-- boom</failure>
    </testcase>
    <testcase classname="tests.test_mod" name="test_boom">
      <error message="ImportError">ImportError: cannot import name 'x'</error>
    </testcase>
    <testcase classname="src/foo.test.ts" name="skipped one"><skipped/></testcase>
    <testcase classname="src/foo.test.ts" name="cdata one">
      <failure><![CDATA[AssertionError: nope <xml> & stuff]]></failure>
    </testcase>
    <testcase classname="src/foo.test.ts" name="syntax fail">
      <failure message="SyntaxError">SyntaxError: Unexpected token</failure>
    </testcase>
    <testcase classname="src/foo.test.ts" name="self closing" />
  </testsuite>
</testsuites>`

  it('extracts ids, statuses, failure kinds, and decoded messages', async () => {
    const report = await parseReport(xml, { format: 'junit', cwd: '/repo' })
    expect(report.format).toBe('junit')
    const byName = Object.fromEntries(report.cases.map(c => [c.name, c]))

    expect(byName.test_ok).toMatchObject({
      id: 'tests.test_mod.TestThing::test_ok',
      suite: 'tests.test_mod.TestThing',
      status: 'passed',
    })
    expect(byName.test_bad).toMatchObject({
      status: 'failed',
      failureKind: 'assertion',
      file: 'tests/test_mod.py',
    })
    expect(byName.test_bad?.failure).toContain('expected 1 & 2')
    expect(byName.test_bad?.failure).toContain('AssertionError: expected 1 to equal 2 <-- boom')

    expect(byName.test_boom).toMatchObject({ status: 'failed', failureKind: 'error' })
    expect(byName.test_boom?.failure).toContain("ImportError: cannot import name 'x'")

    expect(byName['skipped one']).toMatchObject({ status: 'skipped' })
    expect(byName['cdata one']).toMatchObject({ status: 'failed', failureKind: 'assertion' })
    expect(byName['cdata one']?.failure).toBe('AssertionError: nope <xml> & stuff')
    expect(byName['syntax fail']).toMatchObject({ status: 'failed', failureKind: 'error' })
    expect(byName['self closing']).toMatchObject({ status: 'passed' })
  })

  it('throws ReportError for non-JUnit text', async () => {
    await expect(parseReport('not xml', { format: 'junit', cwd: '/repo' })).rejects.toBeInstanceOf(
      ReportError,
    )
  })

  it('rejects truncated or unclosed JUnit reports instead of dropping cases', async () => {
    const truncated =
      '<testsuite><testcase classname="a" name="ok"/><testcase classname="a" name="broken"><failure message="x">AssertionError: x</failure>'
    await expect(parseReport(truncated, { format: 'junit', cwd: '/repo' })).rejects.toThrow(
      /malformed|truncated|incomplete/,
    )
    const unclosedSuite =
      '<testsuite><testcase classname="a" name="ok"/><testcase classname="a" name="ok2"/>'
    await expect(parseReport(unclosedSuite, { format: 'junit', cwd: '/repo' })).rejects.toThrow(
      /malformed|truncated|incomplete/,
    )
  })
})

describe('JSON reports', () => {
  it('parses vitest JSON and classifies failure messages', async () => {
    const json = JSON.stringify({
      testResults: [
        {
          name: '/repo/src/foo.test.ts',
          assertionResults: [
            {
              ancestorTitles: ['math'],
              title: 'adds',
              fullName: 'math > adds',
              status: 'failed',
              failureMessages: ['AssertionError: expected 2 to be 3\n    at src/foo.test.ts:3:5'],
            },
            {
              ancestorTitles: ['math'],
              title: 'loads',
              fullName: 'math > loads',
              status: 'failed',
              failureMessages: ['SyntaxError: Unexpected token'],
            },
            {
              ancestorTitles: [],
              title: 'throws',
              fullName: 'throws',
              status: 'failed',
              failureMessages: ['Error: boom'],
            },
            { ancestorTitles: [], title: 'works', fullName: 'works', status: 'passed' },
            { ancestorTitles: [], title: 'skipped', fullName: 'skipped', status: 'skipped' },
          ],
        },
      ],
    })
    const report = await parseReport(json, { format: 'vitest-json', cwd: '/repo' })
    expect(report.format).toBe('vitest-json')
    expect(report.cases.map(c => [c.id, c.status, c.failureKind])).toEqual([
      ['src/foo.test.ts::math > adds', 'failed', 'assertion'],
      ['src/foo.test.ts::math > loads', 'failed', 'error'],
      ['src/foo.test.ts::throws', 'failed', 'unknown'],
      ['src/foo.test.ts::works', 'passed', undefined],
      ['src/foo.test.ts::skipped', 'skipped', undefined],
    ])
    expect(report.cases[0]?.file).toBe('src/foo.test.ts')
  })

  it('parses jest JSON with ancestor title fallback', async () => {
    const json = JSON.stringify({
      testResults: [
        {
          name: 'src/a.test.ts',
          assertionResults: [
            {
              ancestorTitles: ['suite'],
              title: 'fails',
              status: 'failed',
              failureMessages: ['Error: expected(true).toBe(false)'],
            },
          ],
        },
      ],
    })
    const report = await parseReport(json, { format: 'jest-json', cwd: '/repo' })
    expect(report.cases).toEqual([
      {
        id: 'src/a.test.ts::suite > fails',
        suite: 'src/a.test.ts',
        file: 'src/a.test.ts',
        name: 'suite > fails',
        status: 'failed',
        failureKind: 'unknown',
        failure: 'Error: expected(true).toBe(false)',
      },
    ])
  })

  it('records a suite-level failure when a file fails to collect', async () => {
    const json = JSON.stringify({
      testResults: [
        {
          name: '/repo/src/broken.test.ts',
          status: 'failed',
          message: 'SyntaxError: Unexpected token',
          assertionResults: [],
        },
      ],
    })
    const report = await parseReport(json, { format: 'vitest-json', cwd: '/repo' })
    expect(report.cases).toEqual([
      {
        id: 'src/broken.test.ts::(suite error)',
        suite: 'src/broken.test.ts',
        file: 'src/broken.test.ts',
        name: '(suite error)',
        status: 'failed',
        failureKind: 'error',
        failure: 'SyntaxError: Unexpected token',
      },
    ])
  })

  it('throws ReportError on invalid or malformed JSON reports', async () => {
    await expect(parseReport('{', { format: 'vitest-json', cwd: '/repo' })).rejects.toThrow(
      /not valid JSON/,
    )
    await expect(parseReport('{}', { format: 'jest-json', cwd: '/repo' })).rejects.toThrow(
      /testResults/,
    )
  })
})

describe('custom adapter', () => {
  it('loads a parseReport adapter module and validates its return value', async () => {
    const dir = await tempDir()
    const adapter = join(dir, 'adapter.mjs')
    await writeFile(
      adapter,
      `export function parseReport(text, context) {
        return [{ id: 'custom::' + text.trim(), suite: 'custom', file: 'x.txt', name: text.trim(), status: 'failed', failureKind: 'assertion', failure: context.cwd }]
      }`,
    )
    const report = await parseReport('hello', { format: 'custom', cwd: dir, adapter })
    expect(report.format).toBe('custom')
    expect(report.cases[0]).toMatchObject({ id: 'custom::hello', failure: dir })
  })

  it('rejects adapters without a parseReport function', async () => {
    const dir = await tempDir()
    const adapter = join(dir, 'bad.mjs')
    await writeFile(adapter, 'export const nope = 1')
    await expect(parseReport('x', { format: 'custom', cwd: dir, adapter })).rejects.toThrow(
      /must export/,
    )
  })
})

describe('classifyFailure', () => {
  it('distinguishes assertions, module/load errors, and unknowns', () => {
    expect(classifyFailure('AssertionError: x')).toBe('assertion')
    expect(classifyFailure('Cannot find module "./x"')).toBe('error')
    expect(classifyFailure('Failed to load url /src/foo')).toBe('error')
    expect(classifyFailure('TypeError: x is not a function')).toBe('unknown')
    expect(classifyFailure(undefined)).toBe('unknown')
  })
})
