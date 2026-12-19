import { describe, expect, it } from 'vitest'

import {
  BODY_LIMIT,
  DIFF_LIMIT,
  EXCERPT_LIMIT,
  fenceFor,
  renderComment,
  renderForkPrBody,
  renderForkPrTitle,
  truncate,
} from './comment.ts'
import type { SessionRecord } from './state.ts'

function makeRecord(): SessionRecord {
  return {
    version: 1,
    pr: {
      owner: 'up',
      repo: 'redgreen',
      number: 7,
      url: 'https://github.com/up/redgreen/pull/7',
      baseRefName: 'main',
      baseSha: 'a'.repeat(40),
      headRepo: 'contrib/redgreen',
      headOwner: 'contrib',
      headRepoName: 'redgreen',
      headBranch: 'feature',
      startSha: 'b'.repeat(40),
      isCrossRepository: true,
      maintainerCanModify: false,
    },
    branch: 'redgreen/pr-7',
    worktree: '/common/redgreen/worktrees/up-redgreen-7',
    status: 'published',
    test: {
      command: 'pnpm exec vitest run --reporter=junit --outputFile={report} src/a.test.ts',
      targetSpec: { ids: [], files: ['src/a.test.ts'] },
      red: {
        sha: '1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        targetIds: ['src/a.test.ts::rejects bad input'],
        failing: ['src/a.test.ts::rejects bad input', 'src/old.test.ts::existing'],
        targets: [
          {
            id: 'src/a.test.ts::rejects bad input',
            suite: 'src/a.test.ts',
            file: 'src/a.test.ts',
            name: 'rejects bad input',
            status: 'failed',
            failureKind: 'assertion',
            failure: 'AssertionError: expected true to be false',
          },
        ],
        log: '/logs/red.log',
      },
      green: {
        sha: '2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        targetIds: ['src/a.test.ts::rejects bad input'],
        failing: ['src/old.test.ts::existing'],
        targets: [
          {
            id: 'src/a.test.ts::rejects bad input',
            suite: 'src/a.test.ts',
            file: 'src/a.test.ts',
            name: 'rejects bad input',
            status: 'passed',
          },
        ],
        resolved: ['src/a.test.ts::rejects bad input'],
        newFailures: [],
        stillFailing: ['src/old.test.ts::existing'],
        log: '/logs/green.log',
      },
    },
    comment: { id: '99', url: 'https://github.com/up/redgreen/pull/7#issuecomment-99' },
    ci: { status: 'pending' },
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  }
}

const urls = {
  testCommitUrl: 'https://github.com/contrib/redgreen/commit/1111111',
  fixCommitUrl: 'https://github.com/contrib/redgreen/commit/2222222',
}

describe('renderComment', () => {
  it('renders the evidence template from the record only', () => {
    const body = renderComment({
      record: makeRecord(),
      urls,
      testDiff: 'diff --git a/src/a.test.ts b/src/a.test.ts\n+  expect(parse("x")).toBe(false)',
    })
    expect(body).toContain(
      '> These results were run locally. Behavior may differ from GitHub runners.',
    )
    expect(body).toContain(
      'Evidence: `src/a.test.ts::rejects bad input` fails on [1111111](https://github.com/contrib/redgreen/commit/1111111) and passes on [2222222](https://github.com/contrib/redgreen/commit/2222222).',
    )
    expect(body).toContain('<details><summary>Regression test</summary>')
    expect(body).toContain('+  expect(parse("x")).toBe(false)')
    expect(body).toContain('AssertionError: expected true to be false')
    expect(body).toContain('PASS src/a.test.ts::rejects bad input')
    expect(body).toContain('Still failing (unchanged, pre-existing): - `src/old.test.ts::existing`')
    expect(body).toContain(
      'git checkout 1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa && pnpm exec vitest run',
    )
    expect(body).toContain('CI: pending')
  })

  it('renders none for still-failing and the CI states with links', () => {
    const record = makeRecord()
    record.test.green!.stillFailing = []
    record.ci = { status: 'success', url: 'https://github.com/up/redgreen/commit/2222222/checks' }
    const ok = renderComment({ record, urls, testDiff: 'diff' })
    expect(ok).toContain('Still failing (unchanged, pre-existing): none')
    expect(ok).toContain('CI: [green](https://github.com/up/redgreen/commit/2222222/checks)')

    record.ci = { status: 'failure', url: 'https://checks/failed' }
    expect(renderComment({ record, urls, testDiff: 'diff' })).toContain(
      'CI: [failed](https://checks/failed)',
    )

    record.ci = { status: 'none' }
    expect(renderComment({ record, urls, testDiff: 'diff' })).toContain('CI: not run')
  })

  it('includes the fork PR link when given', () => {
    const body = renderComment({
      record: makeRecord(),
      urls: { ...urls, forkPrUrl: 'https://github.com/contrib/redgreen/pull/12' },
      testDiff: 'diff',
    })
    expect(body).toContain(
      'Fork PR with the same commits: https://github.com/contrib/redgreen/pull/12',
    )
  })

  it('truncates long excerpts and diffs and escapes backtick fences', () => {
    const record = makeRecord()
    record.test.red!.targets[0]!.failure = 'x'.repeat(EXCERPT_LIMIT + 50)
    const body = renderComment({
      record,
      urls,
      testDiff: '`'.repeat(5) + 'y'.repeat(DIFF_LIMIT + 10),
    })
    expect(body).toContain('... (truncated)')
    expect(body).toContain('``````diff')
    expect(body.match(/\.\.\. \(truncated\)/g)?.length).toBe(2)
  })

  it('caps huge id lists under the GitHub comment limit', () => {
    const record = makeRecord()
    record.test.green!.stillFailing = Array.from(
      { length: 400 },
      (_, i) => `src/file-${i}.test.ts::a very long test name ${i}`,
    )
    record.test.red!.targetIds = Array.from(
      { length: 120 },
      (_, i) => `src/file-${i}.test.ts::target ${i}`,
    )
    const body = renderComment({ record, urls, testDiff: 'diff' })
    expect(body.length).toBeLessThanOrEqual(BODY_LIMIT)
    expect(body).toContain('... and 90 more')
    expect(body).toContain('- ... and 370 more')
  })

  it('caps total body length', () => {
    const record = makeRecord()
    record.test.red!.targetIds = Array.from(
      { length: 30 },
      (_, i) => `src/huge.test.ts::${'x'.repeat(2500)}-${i}`,
    )
    const body = renderComment({ record, urls, testDiff: 'diff' })
    expect(body.length).toBeLessThanOrEqual(BODY_LIMIT)
    expect(body).toContain('comment truncated')
  })

  it('throws without complete red/green evidence', () => {
    const record = makeRecord()
    delete record.test.green
    expect(() => renderComment({ record, urls, testDiff: '' })).toThrow(
      /without both red and green/,
    )
  })
})

describe('renderForkPrBody', () => {
  it('states the source PR and that no CI run is attached', () => {
    const record = makeRecord()
    record.ci = undefined
    const body = renderForkPrBody({
      record,
      prUrl: record.pr.url,
      commitRepo: 'maint/redgreen',
      testDiff: 'diff --git a/x b/x',
    })
    expect(body).toContain('Evidence for https://github.com/up/redgreen/pull/7.')
    expect(body).toContain('No CI run is attached to them.')
    expect(body).toContain('Evidence: `src/a.test.ts::rejects bad input` fails on')
    expect(body).toContain('https://github.com/maint/redgreen/commit/')
    expect(body).not.toContain('https://github.com/contrib/redgreen/commit/')
    expect(body).not.toContain('CI: ')
    expect(renderForkPrTitle(record)).toContain('up/redgreen#7')
  })

  it('titles branch-target PRs by branch', () => {
    const record = makeRecord()
    record.pr = {
      ...record.pr,
      owner: 'contrib',
      repo: 'redgreen',
      number: 0,
      url: 'https://github.com/contrib/redgreen/tree/target-branch',
      headBranch: 'target-branch',
    }
    expect(renderForkPrTitle(record)).toContain('contrib/redgreen@target-branch')
  })
})

describe('helpers', () => {
  it('truncates and picks a safe fence', () => {
    expect(truncate('hello', 10)).toBe('hello')
    expect(truncate('hello world', 5)).toBe('hello\n... (truncated)')
    expect(fenceFor('plain')).toBe('```')
    expect(fenceFor('a ```` b')).toBe('`````')
  })
})
