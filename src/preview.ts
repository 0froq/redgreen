import { createServer, type Server } from 'node:http'

import { renderComment, renderForkPrBody, renderForkPrTitle } from './comment.ts'
import type { SessionRecord } from './state.ts'

export interface PreviewRenderInput {
  record: SessionRecord
  testDiff: string
  commitRepo: string
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function shortSha(sha: string): string {
  return sha.slice(0, 7)
}

function codeBlock(text: string): string {
  return `<pre class="code"><code>${escapeHtml(text)}</code></pre>`
}

export function renderPreviewHtml(input: PreviewRenderInput): string {
  const { record, testDiff, commitRepo } = input
  const red = record.test.red
  const green = record.test.green
  if (!red || !green) {
    throw new Error('preview requires verified red and green evidence')
  }
  const targetLabel =
    record.pr.number > 0
      ? `${record.pr.owner}/${record.pr.repo}#${record.pr.number}`
      : `${record.pr.owner}/${record.pr.repo}@${record.pr.headBranch}`
  const targetUrl = record.pr.url
  const baselineFailing = record.test.baseline?.failing ?? []
  const baselineNote = record.test.baseline ? '' : '（基线预跑已跳过）'
  const prTitle = renderForkPrTitle(record)
  const prBody = renderForkPrBody({
    record,
    prUrl: record.pr.url,
    testDiff,
    commitRepo,
  })
  const previewRecord: SessionRecord = {
    ...record,
    ci: { status: 'none' },
  }
  const commentPreview =
    record.pr.number > 0
      ? renderComment({
          record: previewRecord,
          urls: {
            testCommitUrl: `https://github.com/${commitRepo}/commit/${red.sha}`,
            fixCommitUrl: `https://github.com/${commitRepo}/commit/${green.sha}`,
            forkPrUrl: `https://github.com/${record.pr.headOwner}/${record.pr.headRepoName}/pull/<new-pr>`,
          },
          testDiff,
        })
      : undefined

  const targetRows = red.targets
    .map(target => {
      const fixCase = green.targets.find(candidate => candidate.id === target.id)
      const excerpt = target.failure ? target.failure.slice(0, 400) : ''
      return `<tr>
        <td><code>${escapeHtml(target.id)}</code>${excerpt ? `<div class="excerpt">${escapeHtml(excerpt)}</div>` : ''}</td>
        <td><span class="badge fail">${escapeHtml(target.status)}</span></td>
        <td><span class="badge pass">${escapeHtml(fixCase?.status ?? 'missing')}</span></td>
      </tr>`
    })
    .join('\n')

  const baselineList =
    baselineFailing.length > 0
      ? `<ul>${baselineFailing.map(id => `<li><code>${escapeHtml(id)}</code></li>`).join('')}</ul>`
      : '<p class="muted">none</p>'

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>redgreen dry-run preview · ${escapeHtml(record.pr.owner)}/${escapeHtml(record.pr.repo)}</title>
  <style>
    :root { color-scheme: light; --bg: #f6f7f9; --card: #ffffff; --ink: #18212f; --muted: #5d6b7f; --line: #dfe5ee; --red: #b42318; --redbg: #feebe9; --green: #067647; --greenbg: #e7f6ec; --blue: #175cd3; }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--bg); color: var(--ink); font: 15px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", sans-serif; }
    main { max-width: 980px; margin: 0 auto; padding: 32px 24px 64px; }
    header { display: flex; align-items: baseline; justify-content: space-between; gap: 16px; margin-bottom: 24px; }
    h1 { font-size: 22px; margin: 0; letter-spacing: -0.01em; }
    h2 { font-size: 16px; margin: 0 0 12px; }
    .pill { display: inline-block; padding: 3px 9px; border-radius: 999px; background: #eef2f8; color: var(--muted); font-size: 12px; font-weight: 600; }
    .card { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 20px; margin-bottom: 16px; box-shadow: 0 1px 2px rgba(16,24,40,0.03); }
    .muted { color: var(--muted); }
    a { color: var(--blue); text-decoration: none; }
    a:hover { text-decoration: underline; }
    .kv { display: grid; grid-template-columns: 130px 1fr; gap: 8px 16px; }
    .kv dt { color: var(--muted); }
    .kv dd { margin: 0; }
    code, .code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 13px; }
    .code { background: #f8fafc; border: 1px solid var(--line); border-radius: 8px; padding: 14px; overflow: auto; margin: 0; white-space: pre-wrap; word-break: break-word; }
    table { width: 100%; border-collapse: collapse; }
    th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
    th { color: var(--muted); font-size: 12px; font-weight: 600; }
    tr:last-child td { border-bottom: 0; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; }
    .badge.fail { background: var(--redbg); color: var(--red); }
    .badge.pass { background: var(--greenbg); color: var(--green); }
    .excerpt { margin-top: 6px; color: var(--muted); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; white-space: pre-wrap; }
    .preview-text { white-space: pre-wrap; word-break: break-word; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 13px; background: #f8fafc; border: 1px solid var(--line); border-radius: 8px; padding: 14px; margin: 0; }
    h3 { font-size: 13px; color: var(--muted); margin: 16px 0 8px; font-weight: 600; }
  </style>
</head>
<body>
  <main>
    <header>
      <h1>redgreen dry-run preview</h1>
      <span class="pill">只读预览</span>
    </header>

    <section class="card">
      <h2>目标</h2>
      <dl class="kv">
        <dt>目标</dt>
        <dd><a href="${escapeHtml(targetUrl)}">${escapeHtml(targetLabel)}</a></dd>
        <dt>目标分支</dt>
        <dd><code>${escapeHtml(record.pr.headBranch)}</code></dd>
        <dt>工作分支</dt>
        <dd><code>${escapeHtml(record.branch)}</code></dd>
      </dl>
    </section>

    <section class="card">
      <h2>提交</h2>
      <table>
        <tr><th>阶段</th><th>Commit</th><th>说明</th></tr>
        <tr><td>基线</td><td><code>${escapeHtml(shortSha(record.pr.startSha))}</code> <span class="muted">${escapeHtml(record.pr.startSha)}</span></td><td>目标分支起点</td></tr>
        <tr><td>红</td><td><code>${escapeHtml(shortSha(red.sha))}</code> <span class="muted">${escapeHtml(red.sha)}</span></td><td>test commit</td></tr>
        <tr><td>绿</td><td><code>${escapeHtml(shortSha(green.sha))}</code> <span class="muted">${escapeHtml(green.sha)}</span></td><td>fix commit</td></tr>
      </table>
    </section>

    <section class="card">
      <h2>目标测试</h2>
      <table>
        <tr><th>测试</th><th>红 commit</th><th>绿 commit</th></tr>
        ${targetRows}
      </table>
    </section>

    <section class="card">
      <h2>基线已有失败</h2>
      ${baselineList}
      <p class="muted">${escapeHtml(baselineNote)}</p>
    </section>

    <section class="card">
      <h2>将创建的 redgreen PR</h2>
      <h3>标题</h3>
      <p>${escapeHtml(prTitle)}</p>
      <h3>描述预览</h3>
      <pre class="preview-text">${escapeHtml(prBody)}</pre>
      <h3>Test commit diff</h3>
      ${codeBlock(testDiff.trimEnd() || '(empty diff)')}
    </section>

    ${
      commentPreview
        ? `<section class="card">
      <h2>原 PR 评论预览</h2>
      <pre class="preview-text">${escapeHtml(commentPreview)}</pre>
    </section>`
        : ''
    }
  </main>
</body>
</html>
`
}

export interface PreviewServer {
  url: string
  close: () => Promise<void>
}

export function startPreviewServer(html: string): Promise<PreviewServer> {
  return new Promise((resolve, reject) => {
    let server: Server
    try {
      server = createServer((request, response) => {
        if (request.url === '/health') {
          response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
          response.end('ok')
          return
        }
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        response.end(html)
      })
    } catch (error) {
      reject(error)
      return
    }
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close()
        reject(new Error('could not determine preview server address'))
        return
      }
      resolve({
        url: `http://127.0.0.1:${address.port}/`,
        close: () => new Promise<void>(done => server.close(() => done())),
      })
    })
  })
}
