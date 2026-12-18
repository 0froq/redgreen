import { describe, expect, it } from 'vitest'

import { ensureFork } from './github.ts'
import type { Runtime, RunResult } from './runtime.ts'

function ok(stdout: unknown): RunResult {
  return { code: 0, stdout: JSON.stringify(stdout), stderr: '' }
}

describe('ensureFork', () => {
  it('waits until a newly created fork becomes accessible', async () => {
    const calls: string[] = []
    let repoChecks = 0
    const runtime: Runtime = {
      cwd: '/tmp',
      env: {},
      out: () => undefined,
      err: () => undefined,
      run: async (command, args) => {
        calls.push(`${command} ${args.join(' ')}`)
        if (command !== 'gh') throw new Error(`unexpected command: ${command}`)
        if (args[0] === 'api' && args[1] === 'user') return ok({ login: 'maint' })
        if (args[0] === 'api' && args[1] === 'repos/maint/redgreen') {
          repoChecks++
          if (repoChecks >= 3) return ok({ full_name: 'maint/redgreen' })
          return { code: 1, stdout: '', stderr: 'Not Found' }
        }
        if (args[0] === 'repo' && args[1] === 'fork') return { code: 0, stdout: '', stderr: '' }
        throw new Error(`unexpected gh call: ${args.join(' ')}`)
      },
    }

    const fork = await ensureFork(runtime, 'up/redgreen', 1)
    expect(fork).toBe('maint/redgreen')
    expect(repoChecks).toBe(3)
    expect(calls.some(call => call.includes('repo fork up/redgreen'))).toBe(true)
  })
})
