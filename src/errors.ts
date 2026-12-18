export class RedgreenError extends Error {
  readonly exitCode: number

  constructor(message: string, exitCode = 2) {
    super(message)
    this.name = 'RedgreenError'
    this.exitCode = exitCode
  }
}

export const EXIT_OK = 0
export const EXIT_GATE = 1
export const EXIT_MANUAL = 2
