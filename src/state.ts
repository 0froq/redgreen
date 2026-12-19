import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { RedgreenError } from './errors.ts'
import type { TestCaseResult } from './types.ts'

export type SessionStatus = 'started' | 'verified' | 'published' | 'reverted'
export type PublishMode = 'branch' | 'fork'
export type CiStatus = 'pending' | 'success' | 'failure' | 'none'

export interface PrIdentity {
  owner: string
  repo: string
  number: number
  url: string
  branch?: string
}

export interface SessionPr extends PrIdentity {
  branch?: string
  title?: string
  baseRefName: string
  baseSha: string
  headRepo: string
  headOwner: string
  headRepoName: string
  headBranch: string
  startSha: string
  isCrossRepository: boolean
  maintainerCanModify: boolean
}

export interface TargetSpecRecord {
  ids: string[]
  files: string[]
}

export interface RedRecord {
  sha: string
  targetIds: string[]
  failing: string[]
  targets: TestCaseResult[]
  log: string
  report?: string
  message?: string
}

export interface GreenRecord {
  sha: string
  targetIds: string[]
  failing: string[]
  targets: TestCaseResult[]
  resolved: string[]
  newFailures: string[]
  stillFailing: string[]
  log: string
  report?: string
  message?: string
}

export interface ForkPrRecord {
  owner: string
  repo: string
  number: number
  url: string
}

export interface PublishRecord {
  mode: PublishMode
  remote: string
  branch: string
  testSha: string
  fixSha: string
  forkPr?: ForkPrRecord
  revert?: { sha?: string; at: string }
}

export interface CommentRecord {
  id: string
  url?: string
  ciKey?: string
  updatedAt?: string
}

export interface CiRecord {
  status: CiStatus
  url?: string
  checkedAt?: string
}

export interface SessionRecord {
  version: 1
  pr: SessionPr
  branch: string
  worktree: string
  status: SessionStatus
  test: {
    command?: string
    targetSpec: TargetSpecRecord
    baseline?: { failing: string[]; report?: string; log?: string }
    red?: RedRecord
    green?: GreenRecord
    verifiedAt?: string
  }
  publish?: PublishRecord
  comment?: CommentRecord
  ci?: CiRecord
  createdAt: string
  updatedAt: string
}

const TRANSITIONS: Record<SessionStatus, SessionStatus[]> = {
  started: ['verified'],
  verified: ['published'],
  published: ['reverted'],
  reverted: [],
}

export function storeDir(commonDir: string): string {
  return join(commonDir, '.redgreen')
}

export function branchSlug(branch: string): string {
  return branch.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'target'
}

export function targetKey(pr: PrIdentity): string {
  if (pr.number > 0) return String(pr.number)
  return `branch-${branchSlug(pr.branch ?? 'target')}`
}

export function sessionDir(commonDir: string, pr: PrIdentity): string {
  return join(storeDir(commonDir), 'sessions', pr.owner, pr.repo, targetKey(pr))
}

export function recordPath(commonDir: string, pr: PrIdentity): string {
  return join(sessionDir(commonDir, pr), 'record.json')
}

export function logsDir(commonDir: string, pr: PrIdentity): string {
  return join(sessionDir(commonDir, pr), 'logs')
}

export function logPath(commonDir: string, pr: PrIdentity, name: string): string {
  return join(logsDir(commonDir, pr), name)
}

export function worktreePath(commonDir: string, pr: PrIdentity): string {
  return join(storeDir(commonDir), 'worktrees', `${pr.owner}-${pr.repo}-${targetKey(pr)}`)
}

export async function readRecord(
  commonDir: string,
  pr: PrIdentity,
): Promise<SessionRecord | undefined> {
  const path = recordPath(commonDir, pr)
  if (!existsSync(path)) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    throw new RedgreenError(
      `cannot parse session record ${path}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!parsed || typeof parsed !== 'object' || (parsed as { version?: unknown }).version !== 1) {
    throw new RedgreenError(`unsupported session record ${path}`)
  }
  return parsed as SessionRecord
}

export async function recordExists(commonDir: string, pr: PrIdentity): Promise<boolean> {
  return existsSync(recordPath(commonDir, pr))
}

export async function writeRecord(commonDir: string, record: SessionRecord): Promise<void> {
  const dir = sessionDir(commonDir, record.pr)
  await mkdir(dir, { recursive: true })
  record.updatedAt = new Date().toISOString()
  const path = recordPath(commonDir, record.pr)
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`)
  await rename(tmp, path)
}

export async function listRecords(commonDir: string): Promise<SessionRecord[]> {
  const root = join(storeDir(commonDir), 'sessions')
  if (!existsSync(root)) return []
  const records: SessionRecord[] = []
  const owners = await readdir(root, { withFileTypes: true })
  for (const owner of owners) {
    if (!owner.isDirectory()) continue
    const repos = await readdir(join(root, owner.name), { withFileTypes: true }).catch(() => [])
    for (const repo of repos) {
      if (!repo.isDirectory()) continue
      const numbers = await readdir(join(root, owner.name, repo.name), {
        withFileTypes: true,
      }).catch(() => [])
      for (const number of numbers) {
        if (!number.isDirectory()) continue
        const record = await readFile(
          join(root, owner.name, repo.name, number.name, 'record.json'),
          'utf8',
        ).catch(() => undefined)
        if (!record) continue
        try {
          const parsed = JSON.parse(record) as SessionRecord
          if (parsed.version === 1) records.push(parsed)
        } catch {
          // Ignore unparseable leftovers; the active record path reports errors when read directly.
        }
      }
    }
  }
  return records
}

export async function findRecordByWorktree(
  commonDir: string,
  cwd: string,
): Promise<SessionRecord | undefined> {
  const target = resolve(cwd)
  const records = await listRecords(commonDir)
  return records.find(record => resolve(record.worktree) === target)
}

export function assertStatus(
  record: SessionRecord,
  expected: SessionStatus | SessionStatus[],
  action: string,
): void {
  const allowed = Array.isArray(expected) ? expected : [expected]
  if (!allowed.includes(record.status)) {
    throw new RedgreenError(
      `${action} requires session status ${allowed.join(' or ')}, current status is ${record.status}`,
    )
  }
}

export function transition(record: SessionRecord, next: SessionStatus): void {
  if (!TRANSITIONS[record.status].includes(next)) {
    throw new RedgreenError(`invalid session state transition: ${record.status} -> ${next}`)
  }
  record.status = next
}

export function nextStatusAfter(status: SessionStatus): SessionStatus[] {
  return TRANSITIONS[status] ?? []
}
