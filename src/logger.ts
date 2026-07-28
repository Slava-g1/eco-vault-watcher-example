/**
 * Minimal structured logger.
 *
 * Everything is emitted as single-line JSON so it drops straight into a log
 * pipeline. Only explicitly passed fields are logged — never whole config or
 * environment objects, which would leak the signing key.
 */

type LogLevel = 'debug' | 'info' | 'warn' | 'error'

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }

const minLevel: LogLevel = (() => {
  const configured = process.env.LOG_LEVEL?.toLowerCase()
  return configured === 'debug' || configured === 'info' || configured === 'warn' || configured === 'error'
    ? configured
    : 'info'
})()

function emit(level: LogLevel, message: string, fields: Record<string, unknown> = {}): void {
  if (LEVEL_ORDER[level] < LEVEL_ORDER[minLevel]) {
    return
  }

  const line = JSON.stringify(
    { level, message, ...fields },
    // BigInt is not JSON-serializable; render it as a decimal string.
    (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value),
  )

  if (level === 'error' || level === 'warn') {
    process.stderr.write(`${line}\n`)
  } else {
    process.stdout.write(`${line}\n`)
  }
}

export const logger = {
  debug: (message: string, fields?: Record<string, unknown>) => emit('debug', message, fields),
  info: (message: string, fields?: Record<string, unknown>) => emit('info', message, fields),
  warn: (message: string, fields?: Record<string, unknown>) => emit('warn', message, fields),
  error: (message: string, fields?: Record<string, unknown>) => emit('error', message, fields),
}

/** Extracts a loggable message from an unknown throw value without dumping stacks of secrets. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message
  }
  return typeof error === 'string' ? error : 'unknown error'
}
