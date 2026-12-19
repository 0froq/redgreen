import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  assertStatus,
  findRecordByWorktree,
  listRecords,
  logPath,
  nextStatusAfter,
  readRecord,
  recordExists,
  recordPath,
  sessionDir,
  transition,
  worktreePath,
  writeRecord,
} from './state.ts'
import type { PrIdentity, SessionRecord, SessionStatus } from './state.ts'

const dirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'redgreen-state-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

const pr: PrIdentity = {
  owner: 'up',
  repo: 'redgreen',
  number: 7,
  url: 'https://github.com/up/redgreen/pull/7',
}

function makeRecord(status: SessionStatus = 'started', id: PrIdentity = pr): SessionRecord {
  return {
    version: 1,
    pr: {
      ...id,
      baseRefName: 'main',
      baseSha: 'a'.repeat(40),
      headRepo: 'contrib/redgreen',
      headOwner: 'contrib',
      headRepoName: 'redgreen',
      headBranch: 'feature',
      startSha: 'b'.repeat(40),
      isCrossRepository: true,
      maintainerCanModify: true,
    },
    branch: `redgreen/pr-${id.number}`,
    worktree: worktreePath('/common', id),
    status,
    test: { targetSpec: { ids: [], files: [] } },
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  }
}

describe('state paths', () => {
  it('places sessions, logs, and worktrees under the git common dir .redgreen folder', () => {
    expect(sessionDir('/common', pr)).toBe('/common/.redgreen/sessions/up/redgreen/7')
    expect(recordPath('/common', pr)).toBe('/common/.redgreen/sessions/up/redgreen/7/record.json')
    expect(logPath('/common', pr, 'red.log')).toBe(
      '/common/.redgreen/sessions/up/redgreen/7/logs/red.log',
    )
    expect(worktreePath('/common', pr)).toBe('/common/.redgreen/worktrees/up-redgreen-7')
  })

  it('keys branch-target sessions by a branch slug', () => {
    const branchTarget = {
      owner: 'up',
      repo: 'redgreen',
      number: 0,
      url: 'https://github.com/up/redgreen/tree/target/branch',
      branch: 'target/branch',
    }
    expect(sessionDir('/common', branchTarget)).toBe(
      '/common/.redgreen/sessions/up/redgreen/branch-target-branch',
    )
    expect(worktreePath('/common', branchTarget)).toBe(
      '/common/.redgreen/worktrees/up-redgreen-branch-target-branch',
    )
  })
})

describe('records', () => {
  it('writes records atomically, reads them, and lists sessions', async () => {
    const common = await tempDir()
    expect(await recordExists(common, pr)).toBe(false)
    expect(await readRecord(common, pr)).toBeUndefined()
    expect(await listRecords(common)).toEqual([])

    const record = makeRecord()
    await writeRecord(common, record)
    expect(await recordExists(common, pr)).toBe(true)
    expect(record.updatedAt).not.toBe(new Date(0).toISOString())

    const other = { ...pr, number: 8, url: 'https://github.com/up/redgreen/pull/8' }
    await writeRecord(common, makeRecord('verified', other))

    const loaded = await readRecord(common, pr)
    expect(loaded?.pr.number).toBe(7)
    expect(loaded?.status).toBe('started')
    const records = await listRecords(common)
    expect(records.map(r => r.pr.number).sort((a, b) => a - b)).toEqual([7, 8])
  })

  it('finds a record by worktree path', async () => {
    const common = await tempDir()
    const record = makeRecord()
    await writeRecord(common, record)
    expect((await findRecordByWorktree(common, record.worktree))?.pr.number).toBe(7)
    expect(await findRecordByWorktree(common, '/elsewhere')).toBeUndefined()
  })

  it('keeps CI state separate from red/green evidence', async () => {
    const common = await tempDir()
    const record = makeRecord('verified')
    record.test.red = {
      sha: 'c'.repeat(40),
      targetIds: ['src/a.test.ts::new'],
      failing: ['src/a.test.ts::new'],
      targets: [],
      log: '/logs/test.log',
    }
    record.test.green = {
      sha: 'd'.repeat(40),
      targetIds: ['src/a.test.ts::new'],
      failing: [],
      targets: [],
      resolved: ['src/a.test.ts::new'],
      newFailures: [],
      stillFailing: [],
      log: '/logs/fix.log',
    }
    record.ci = { status: 'success', url: 'https://checks', checkedAt: 'now' }
    await writeRecord(common, record)
    const loaded = await readRecord(common, pr)
    expect(loaded?.ci?.status).toBe('success')
    expect(loaded?.test.red?.sha).toBe('c'.repeat(40))
    expect(loaded?.test.green?.sha).toBe('d'.repeat(40))
  })
})

describe('state transitions', () => {
  it('allows only the defined progression', () => {
    const record = makeRecord()
    transition(record, 'verified')
    transition(record, 'published')
    transition(record, 'reverted')
    expect(record.status).toBe('reverted')
    expect(nextStatusAfter('reverted')).toEqual([])
  })

  it('rejects skipped and backward transitions', () => {
    const record = makeRecord()
    expect(() => transition(record, 'published')).toThrow(
      /invalid session state transition: started -> published/,
    )
    expect(() => transition(record, 'reverted')).toThrow(/invalid session state transition/)
    transition(record, 'verified')
    expect(() => transition(record, 'started')).toThrow(/invalid session state transition/)
    expect(() => transition(record, 'verified')).toThrow(/invalid session state transition/)
  })

  it('asserts required status with an actionable message', () => {
    const record = makeRecord('verified')
    expect(() => assertStatus(record, 'started', 'verify')).toThrow(
      /verify requires session status started, current status is verified/,
    )
    expect(() => assertStatus(record, ['started', 'verified'], 'verify')).not.toThrow()
  })
})
