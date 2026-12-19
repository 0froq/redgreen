import { execFileSync } from 'node:child_process'
import { chmodSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export interface Fixture {
  root: string
  repo: string
  bin: string
  stateFile: string
  logFile: string
  contribBare: string
  upstreamBare: string
  forkBare: string
  prUrl: string
  startSha: string
  baseSha: string
  env: Record<string, string | undefined>
}

export function gitSync(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

const RUN_TESTS = `import { existsSync, readFileSync, writeFileSync } from 'node:fs'

const report = process.argv[2]
const app = readFileSync('src/app.txt', 'utf8')
const regressionFailed = app.includes('buggy')
const otherFailed = app.includes('breaks-other')
const regressionFile = existsSync('src/regression.test.ts')

function testcase(className, name, failed, message) {
  return failed
    ? \`<testcase classname="\${className}" name="\${name}"><failure message="\${message}">AssertionError: \${message}</failure></testcase>\`
    : \`<testcase classname="\${className}" name="\${name}"/>\`
}

const cases = [
  testcase('src/other.test.ts', 'keeps other behavior', otherFailed, 'expected other behavior to keep working'),
  testcase('src/legacy.test.ts', 'known pre-existing failure', true, 'legacy assertion still fails'),
]
if (regressionFile) {
  cases.unshift(
    testcase(
      'src/regression.test.ts',
      'rejects negative input',
      regressionFailed,
      'expected regression behavior to reject negative input',
    ),
  )
}
writeFileSync(
  report,
  \`<?xml version="1.0"?>\\n<testsuite name="fixture">\\n\${cases.join('\\n')}\\n</testsuite>\\n\`,
)
process.exitCode = 1
`

const FAKE_GH = `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'

const args = process.argv.slice(2)
const statePath = process.env.FAKE_GH_STATE
const logPath = process.env.FAKE_GH_LOG
const state = JSON.parse(readFileSync(statePath, 'utf8'))
if (logPath) appendFileSync(logPath, JSON.stringify({ args }) + '\\n')

function save() {
  writeFileSync(statePath, JSON.stringify(state, null, 2))
}
function out(value) {
  process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value))
  process.exit(0)
}
function fail(message) {
  process.stderr.write(message + '\\n')
  process.exit(1)
}
function flag(name) {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}
function fields() {
  const result = {}
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-f' && args[i + 1]?.includes('=')) {
      const raw = args[i + 1]
      const idx = raw.indexOf('=')
      result[raw.slice(0, idx)] = raw.slice(idx + 1)
      i++
    }
  }
  return result
}

function main() {
if (args[0] === 'pr' && args[1] === 'view') {
  const pr = structuredClone(state.pr)
  if (state.prHeadOverride) pr.headRefOid = state.prHeadOverride
  return out(pr)
}
if (args[0] === 'pr' && args[1] === 'create') {
  const repo = flag('--repo')
  const number = state.nextPrNumber ?? 12
  state.nextPrNumber = number + 1
  const url = 'https://github.com/' + repo + '/pull/' + number
  state.forkPrCreated = {
    repo,
    base: flag('--base'),
    head: flag('--head'),
    title: flag('--title'),
    body: flag('--body'),
    number,
    url,
  }
  save()
  return out(url)
}
if (args[0] === 'repo' && args[1] === 'fork') {
  state.forkExists = true
  save()
  return out('forked ' + args[2])
}
if (args[0] !== 'api') fail('fake gh: unhandled ' + args.join(' '))

const endpoint = args[1]
const method = flag('-X') ?? (args.includes('POST') ? 'POST' : 'GET')
const f = fields()

if (endpoint === 'user') return out({ login: state.user })
if (/^repos\\/[^/]+\\/[^/]+$/.test(endpoint)) {
  const repo = endpoint.slice('repos/'.length)
  if (repo === state.user + '/redgreen') {
    if (!state.forkExists) fail('Not Found')
    return out({ full_name: repo, permissions: { push: true } })
  }
  if (repo === 'contrib/redgreen') {
    return out({ full_name: repo, permissions: { push: state.pushPermission === true } })
  }
  if (repo === 'up/redgreen') {
    return out({ full_name: repo, permissions: { push: state.pushPermission === true } })
  }
  fail('Not Found')
}
const branch = /^repos\\/([^/]+)\\/([^/]+)\\/branches\\/(.+)$/.exec(endpoint)
if (branch) {
  const name = decodeURIComponent(branch[3])
  const key = branch[1] + '/' + branch[2] + '#' + name
  const sha = state.branches?.[key]
  if (!sha) fail('Branch not found')
  return out({ name, commit: { sha } })
}
const comments = /^repos\\/([^/]+)\\/([^/]+)\\/issues\\/(\\d+)\\/comments$/.exec(endpoint)
if (comments && method === 'POST') {
  const id = state.nextCommentId ?? 1001
  state.nextCommentId = id + 1
  const url = 'https://github.com/' + comments[1] + '/' + comments[2] + '/pull/' + comments[3] + '#issuecomment-' + id
  state.comments = state.comments ?? []
  state.comments.push({ id, body: f.body })
  save()
  return out({ id, html_url: url })
}
const commentPatch = /^repos\\/([^/]+)\\/([^/]+)\\/issues\\/comments\\/(\\d+)$/.exec(endpoint)
if (commentPatch && method === 'PATCH') {
  const id = Number(commentPatch[3])
  const url = 'https://github.com/' + commentPatch[1] + '/' + commentPatch[2] + '/pull/7#issuecomment-' + id
  state.commentEdits = state.commentEdits ?? []
  state.commentEdits.push({ id, body: f.body })
  save()
  return out({ id, html_url: url })
}
const closePr = /^repos\\/([^/]+)\\/([^/]+)\\/pulls\\/(\\d+)$/.exec(endpoint)
if (closePr && method === 'PATCH') {
  state.closedPrs = state.closedPrs ?? []
  state.closedPrs.push(closePr[1] + '/' + closePr[2] + '#' + closePr[3])
  save()
  return out({ number: Number(closePr[3]), state: 'closed' })
}
const checks = /^repos\\/([^/]+)\\/([^/]+)\\/commits\\/([^/]+)\\/check-runs(?:\\?(.*))?$/.exec(endpoint)
if (checks) {
  if (state.checkRunPages) {
    const page = Number(new URLSearchParams(checks[4] ?? '').get('page') ?? '1')
    return out(
      state.checkRunPages[page - 1] ?? {
        total_count: state.checkRunPages[0].total_count,
        check_runs: [],
      },
    )
  }
  return out(state.checkRuns ?? { total_count: 0, check_runs: [] })
}
const statuses = /^repos\\/([^/]+)\\/([^/]+)\\/commits\\/([^/]+)\\/statuses(?:\\?(.*))?$/.exec(
  endpoint,
)
if (statuses) {
  if (state.statusPages) {
    const page = Number(new URLSearchParams(statuses[4] ?? '').get('page') ?? '1')
    return out(state.statusPages[page - 1] ?? [])
  }
  return out(state.statuses ?? state.combinedStatus?.statuses ?? [])
}
const status = /^repos\\/([^/]+)\\/([^/]+)\\/commits\\/([^/]+)\\/status$/.exec(endpoint)
if (status) return out(state.combinedStatus ?? { state: 'pending', statuses: [] })
fail('fake gh: unhandled api ' + args.join(' '))
}
main()
`

export async function createFixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'redgreen-flow-'))
  const repo = join(root, 'repo')
  const bin = join(root, 'bin')
  const stateFile = join(root, 'gh-state.json')
  const logFile = join(root, 'gh-log.jsonl')
  const contribBare = join(root, 'contrib.git')
  const upstreamBare = join(root, 'upstream.git')
  const forkBare = join(root, 'fork.git')
  await mkdir(repo, { recursive: true })
  await mkdir(bin, { recursive: true })
  for (const bare of [contribBare, upstreamBare, forkBare]) {
    execFileSync('git', ['init', '--bare', '-q', bare])
  }

  gitSync(repo, ['init', '-q', '-b', 'main'])
  gitSync(repo, ['config', 'user.email', 'test@example.com'])
  gitSync(repo, ['config', 'user.name', 'Test'])
  await writeFile(join(repo, '.gitignore'), 'node_modules\n')
  await writeFile(join(repo, 'run-tests.mjs'), RUN_TESTS)
  await writeFile(
    join(repo, 'redgreen.config.json'),
    `${JSON.stringify(
      {
        runner: 'node-fixture',
        command: 'node run-tests.mjs {report}',
        report: { format: 'junit', path: 'redgreen/report.xml' },
        setup: 'mkdir -p node_modules && echo ok > node_modules/setup-marker',
      },
      null,
      2,
    )}\n`,
  )
  await mkdir(join(repo, 'src'), { recursive: true })
  await writeFile(join(repo, 'src/other.test.ts'), '// existing test\n')
  await writeFile(join(repo, 'src/legacy.test.ts'), '// legacy test\n')
  gitSync(repo, ['add', '-A'])
  gitSync(repo, ['commit', '-qm', 'base: fixture'])
  const baseSha = gitSync(repo, ['rev-parse', 'HEAD'])
  await writeFile(join(repo, 'src/app.txt'), 'buggy\n')
  gitSync(repo, ['add', '-A'])
  gitSync(repo, ['commit', '-qm', 'feat: buggy PR head'])
  const startSha = gitSync(repo, ['rev-parse', 'HEAD'])

  gitSync(repo, ['push', '-q', upstreamBare, 'HEAD:refs/heads/main'])
  gitSync(repo, ['push', '-q', contribBare, 'HEAD:refs/heads/feature'])
  gitSync(repo, ['push', '-q', contribBare, 'HEAD:refs/heads/target-branch'])
  gitSync(repo, [
    'config',
    `url.${contribBare}.insteadOf`,
    'https://github.com/contrib/redgreen.git',
  ])
  gitSync(repo, ['config', `url.${upstreamBare}.insteadOf`, 'https://github.com/up/redgreen.git'])
  gitSync(repo, ['config', `url.${forkBare}.insteadOf`, 'https://github.com/maint/redgreen.git'])

  const ghPath = join(bin, 'gh')
  await writeFile(ghPath, FAKE_GH)
  chmodSync(ghPath, 0o755)

  const prUrl = 'https://github.com/up/redgreen/pull/7'
  await writeFile(
    stateFile,
    JSON.stringify(
      {
        user: 'maint',
        pr: {
          number: 7,
          url: prUrl,
          state: 'OPEN',
          title: 'Feature',
          baseRefName: 'main',
          baseRefOid: baseSha,
          headRefName: 'feature',
          headRefOid: startSha,
          headRepository: { name: 'redgreen', nameWithOwner: 'contrib/redgreen' },
          headRepositoryOwner: { login: 'contrib' },
          isCrossRepository: true,
          maintainerCanModify: false,
        },
        pushPermission: false,
        forkExists: true,
        nextCommentId: 1001,
        nextPrNumber: 12,
        checkRuns: { total_count: 0, check_runs: [] },
        combinedStatus: { state: 'pending', statuses: [] },
        branches: {
          'contrib/redgreen#feature': startSha,
          'contrib/redgreen#target-branch': startSha,
        },
      },
      null,
      2,
    ),
  )

  const env: Record<string, string | undefined> = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    FAKE_GH_STATE: stateFile,
    FAKE_GH_LOG: logFile,
  }
  return {
    root,
    repo,
    bin,
    stateFile,
    logFile,
    contribBare,
    upstreamBare,
    forkBare,
    prUrl,
    startSha,
    baseSha,
    env,
  }
}

export async function readFixtureState(fixture: Fixture): Promise<Record<string, unknown>> {
  try {
    return JSON.parse(await readFile(fixture.stateFile, 'utf8')) as Record<string, unknown>
  } catch (error) {
    throw new Error(
      `cannot parse fake gh state: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

export async function updateFixtureState(
  fixture: Fixture,
  patch: Record<string, unknown>,
): Promise<void> {
  const state = await readFixtureState(fixture)
  await writeFile(fixture.stateFile, JSON.stringify({ ...state, ...patch }, null, 2))
}

export async function fixtureGhLog(fixture: Fixture): Promise<Array<{ args: string[] }>> {
  const text = await readFile(fixture.logFile, 'utf8').catch(() => '')
  return text
    .split('\n')
    .filter(Boolean)
    .flatMap(line => {
      try {
        return [JSON.parse(line) as { args: string[] }]
      } catch {
        return []
      }
    })
}
