import type { SessionRecord } from './state.ts'
import type { TestCaseResult } from './types.ts'

export const EXCERPT_LIMIT = 1500
export const DIFF_LIMIT = 4000
export const BODY_LIMIT = 60_000
const LIST_LIMIT = 30
const LOCAL_RESULTS_NOTE =
  '> These results were run locally. Behavior may differ from GitHub runners.'

export interface CommentUrls {
  testCommitUrl: string
  fixCommitUrl: string
  forkPrUrl?: string
}

export interface CommentInput {
  record: SessionRecord
  urls: CommentUrls
  testDiff: string
}

export function truncate(text: string, limit: number): string {
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}\n... (truncated)`
}

export function fenceFor(content: string): string {
  const runs = content.match(/`+/g) ?? []
  const longest = runs.reduce((max, run) => Math.max(max, run.length), 0)
  return '`'.repeat(Math.max(3, longest + 1))
}

export function fenced(content: string, language = ''): string {
  const fence = fenceFor(content)
  return `${fence}${language}\n${content}\n${fence}`
}

function targetCaseExcerpts(cases: TestCaseResult[]): string {
  const parts = cases.map(c => {
    const body = (c.failure ?? c.message ?? c.status).trim()
    return body ? `${c.id}\n${body}` : `${c.id}\n(${c.status})`
  })
  return parts.length > 0 ? parts.join('\n\n') : '(no failing target excerpt in report)'
}

function formatInlineIds(ids: string[]): string {
  const shown = ids.slice(0, LIST_LIMIT)
  const rest = ids.length - shown.length
  const text = shown.map(id => `\`${id}\``).join(', ')
  return rest > 0 ? `${text} ... and ${rest} more` : text
}

function formatStillFailing(ids: string[]): string {
  if (ids.length === 0) return 'none'
  const shown = ids.slice(0, LIST_LIMIT)
  const rest = ids.length - shown.length
  const lines = shown.map(id => `- \`${id}\``)
  if (rest > 0) lines.push(`- ... and ${rest} more`)
  return lines.join('\n')
}

function capBody(body: string): string {
  if (body.length <= BODY_LIMIT) return body
  const marker = '\n\n... (comment truncated; see the local record and commit logs)'
  const room = BODY_LIMIT - marker.length
  const cut = body.lastIndexOf('\n', room)
  return `${body.slice(0, cut > 0 ? cut : room)}${marker}`
}

function passingCaseExcerpts(cases: TestCaseResult[]): string {
  if (cases.length === 0) return '(no passing target output in report)'
  return cases.map(c => `PASS ${c.id}`).join('\n')
}

function ciLine(record: SessionRecord): string {
  const ci = record.ci
  if (!ci) return 'CI: pending'
  if (ci.status === 'success') return ci.url ? `CI: [green](${ci.url})` : 'CI: green'
  if (ci.status === 'failure') return ci.url ? `CI: [failed](${ci.url})` : 'CI: failed'
  if (ci.status === 'pending') return 'CI: pending'
  return 'CI: not run'
}

function evidenceBlock(input: CommentInput, options: { includeCi: boolean }): string {
  const { record, urls, testDiff } = input
  const red = record.test.red
  const green = record.test.green
  if (!red || !green) {
    throw new Error('cannot render evidence without both red and green records')
  }
  const targetIds = red.targetIds.length > 0 ? red.targetIds : green.targetIds
  const targetList = formatInlineIds(targetIds)
  const shortTest = red.sha.slice(0, 7)
  const shortFix = green.sha.slice(0, 7)
  const command = record.test.command ?? '(test command)'
  const stillFailing = formatStillFailing(green.stillFailing)

  const lines: string[] = [
    LOCAL_RESULTS_NOTE,
    '',
    `Evidence: ${targetList} fails on [${shortTest}](${urls.testCommitUrl}) and passes on [${shortFix}](${urls.fixCommitUrl}).`,
  ]
  if (urls.forkPrUrl) {
    lines.push('', `Fork PR with the same commits: ${urls.forkPrUrl}`)
  }
  lines.push(
    '',
    '<details><summary>Regression test</summary>',
    '',
    fenced(truncate(testDiff.trimEnd(), DIFF_LIMIT), 'diff'),
    '',
    '</details>',
    '',
    `Failing before (\`${shortTest}\`):`,
    fenced(truncate(targetCaseExcerpts(red.targets), EXCERPT_LIMIT)),
    '',
    `Passing after (\`${shortFix}\`):`,
    fenced(truncate(passingCaseExcerpts(green.targets), EXCERPT_LIMIT)),
    '',
    `Still failing (unchanged, pre-existing): ${stillFailing}`,
    '',
    'Reproduce:',
    fenced(
      `git checkout ${red.sha} && ${command}   # fails\ngit checkout ${green.sha} && ${command}    # passes`,
      'sh',
    ),
  )
  if (options.includeCi) {
    lines.push('', ciLine(record))
  }
  return lines.join('\n')
}

export function renderComment(input: CommentInput): string {
  return capBody(`${evidenceBlock(input, { includeCi: true })}\n`)
}

export function renderForkPrTitle(record: SessionRecord): string {
  const target = record.test.red?.targetIds[0] ?? 'regression test'
  const label =
    record.pr.number > 0
      ? `${record.pr.owner}/${record.pr.repo}#${record.pr.number}`
      : `${record.pr.owner}/${record.pr.repo}@${record.pr.headBranch}`
  return `test: add failing regression test for ${label} (${target})`
}

export type ForkPrBodyInput = Omit<CommentInput, 'urls'> & {
  prUrl: string
  commitRepo: string
}

export function renderForkPrBody(input: ForkPrBodyInput): string {
  const record = input.record
  const red = record.test.red
  const green = record.test.green
  if (!red || !green) {
    throw new Error('cannot render fork PR body without both red and green records')
  }
  const fullInput: CommentInput = {
    record,
    testDiff: input.testDiff,
    urls: {
      testCommitUrl: `https://github.com/${input.commitRepo}/commit/${red.sha}`,
      fixCommitUrl: `https://github.com/${input.commitRepo}/commit/${green.sha}`,
    },
  }
  const block = evidenceBlock(fullInput, { includeCi: false })
  return capBody(
    [
      `Evidence for ${input.prUrl}.`,
      '',
      'These commits live on a fork branch. No CI run is attached to them.',
      '',
      block,
      '',
    ].join('\n'),
  )
}
