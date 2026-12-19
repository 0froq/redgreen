import { get } from 'node:http'

import { afterEach, describe, expect, it } from 'vitest'

import { renderPreviewHtml, startPreviewServer } from './preview.ts'
import type { SessionRecord } from './state.ts'

const servers: Array<{ close: () => Promise<void> }> = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.close()))
})

function makeRecord(): SessionRecord {
  return {
    version: 1,
    pr: {
      owner: 'up',
      repo: 'redgreen',
      number: 7,
      url: 'https://github.com/up/redgreen/pull/7',
      title: 'Feature',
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
    worktree: '/common/.redgreen/worktrees/up-redgreen-7',
    status: 'verified',
    test: {
      command: 'pnpm exec vitest run --reporter=junit --outputFile={report}',
      targetSpec: { ids: ['src/a.test.ts::regression'], files: ['src/a.test.ts'] },
      baseline: { failing: ['src/legacy.test.ts::old failure'] },
      red: {
        sha: '1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        targetIds: ['src/a.test.ts::regression'],
        failing: ['src/a.test.ts::regression', 'src/legacy.test.ts::old failure'],
        targets: [
          {
            id: 'src/a.test.ts::regression',
            suite: 'src/a.test.ts',
            file: 'src/a.test.ts',
            name: 'regression',
            status: 'failed',
            failureKind: 'assertion',
            failure: 'AssertionError: expected true to be false <script>',
          },
        ],
        log: '/logs/test.log',
      },
      green: {
        sha: '2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        targetIds: ['src/a.test.ts::regression'],
        failing: ['src/legacy.test.ts::old failure'],
        targets: [
          {
            id: 'src/a.test.ts::regression',
            suite: 'src/a.test.ts',
            file: 'src/a.test.ts',
            name: 'regression',
            status: 'passed',
          },
        ],
        resolved: ['src/a.test.ts::regression'],
        newFailures: [],
        stillFailing: ['src/legacy.test.ts::old failure'],
        log: '/logs/fix.log',
      },
      verifiedAt: '2026-12-19T00:00:00.000Z',
    },
    createdAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
  }
}

describe('renderPreviewHtml', () => {
  it('renders a read-only dry-run preview with target, tests, and generated texts', () => {
    const html = renderPreviewHtml({
      record: makeRecord(),
      testDiff: 'diff --git a/src/a.test.ts b/src/a.test.ts\n+expect(true).toBe(false)',
      commitRepo: 'maint/redgreen',
    })
    expect(html).toContain('redgreen dry-run preview')
    expect(html).toContain('只读预览')
    expect(html).toContain('up/redgreen#7')
    expect(html).toContain('feature')
    expect(html).toContain('1111111')
    expect(html).toContain('2222222')
    expect(html).toContain('src/a.test.ts::regression')
    expect(html).toContain('src/legacy.test.ts::old failure')
    expect(html).toContain('test: add failing regression test for up/redgreen#7')
    expect(html).toContain('原 PR 评论预览')
    expect(html).toContain('&lt;script&gt;')
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('<button')
    expect(html).not.toContain('publish()')
  })

  it('omits the original PR comment preview for a branch target', () => {
    const record = makeRecord()
    record.pr = {
      ...record.pr,
      owner: 'contrib',
      repo: 'redgreen',
      number: 0,
      url: 'https://github.com/contrib/redgreen/tree/target-branch',
      branch: 'target-branch',
      headBranch: 'target-branch',
    }
    const html = renderPreviewHtml({
      record,
      testDiff: 'diff',
      commitRepo: 'maint/redgreen',
    })
    expect(html).toContain('contrib/redgreen@target-branch')
    expect(html).not.toContain('原 PR 评论预览')
  })
})

function getLocal(url: string): Promise<{ status: number; body: string }> {
  const parsed = new URL(url)
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1') {
    return Promise.reject(new Error(`refusing non-local preview URL: ${url}`))
  }
  return new Promise((resolve, reject) => {
    const request = get(
      {
        hostname: '127.0.0.1',
        port: Number(parsed.port),
        path: parsed.pathname,
        timeout: 5000,
      },
      response => {
        let body = ''
        response.setEncoding('utf8')
        response.on('data', chunk => {
          body += chunk
        })
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body }))
      },
    )
    request.on('timeout', () => request.destroy(new Error('preview request timed out')))
    request.on('error', reject)
  })
}

describe('startPreviewServer', () => {
  it('serves the preview HTML on localhost and closes cleanly', async () => {
    const server = await startPreviewServer('<h1>preview</h1>')
    servers.push(server)
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/)
    const page = await getLocal(server.url)
    expect(page.status).toBe(200)
    expect(page.body).toBe('<h1>preview</h1>')
    const health = await getLocal(`${server.url}health`)
    expect(health.body).toBe('ok')
    await server.close()
    servers.pop()
  })
})
