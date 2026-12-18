import { spawn } from 'node:child_process'

export interface RunResult {
  code: number
  stdout: string
  stderr: string
}

export interface RunOptions {
  cwd?: string
  env?: Record<string, string | undefined>
  input?: string
}

export interface Runtime {
  cwd: string
  env: Record<string, string | undefined>
  out: (line: string) => void
  err: (line: string) => void
  run: (command: string, args: string[], options?: RunOptions) => Promise<RunResult>
}

export interface RuntimeOptions {
  cwd?: string
  env?: Record<string, string | undefined>
  out?: (line: string) => void
  err?: (line: string) => void
}

export function createRuntime(options: RuntimeOptions = {}): Runtime {
  const env = options.env ?? process.env
  return {
    cwd: options.cwd ?? process.cwd(),
    env,
    out: options.out ?? ((line: string) => process.stdout.write(`${line}\n`)),
    err: options.err ?? ((line: string) => process.stderr.write(`${line}\n`)),
    run: (command, args, runOptions = {}) =>
      runProcess(command, args, { ...runOptions, env: { ...env, ...runOptions.env } }),
  }
}

export function runProcess(
  command: string,
  args: string[],
  options: RunOptions = {},
): Promise<RunResult> {
  return new Promise(resolve => {
    let child
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: { ...process.env, ...options.env },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolve({
        code: 127,
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
      })
      return
    }

    let stdout = ''
    let stderr = ''
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.on('error', error => {
      resolve({ code: 127, stdout, stderr: `${stderr}${error.message}` })
    })
    child.on('close', code => {
      resolve({ code: code ?? 1, stdout, stderr })
    })
    if (options.input !== undefined) {
      child.stdin?.end(options.input)
    } else {
      child.stdin?.end()
    }
  })
}

export function describeCommand(command: string, args: string[]): string {
  return [command, ...args]
    .map(arg => (/[\s"'&|;]/.test(arg) ? JSON.stringify(arg) : arg))
    .join(' ')
}
