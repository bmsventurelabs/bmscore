/**
 * Structured JSON logging.
 *
 * plan.md §49 requires request_id / organisation_id / tenant_id on log lines. The
 * shape is established here in Phase 1 even though dashboards and alarms are Phase 6,
 * so later phases only add fields rather than reworking every call site.
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface LogContext {
  request_id?: string;
  user_id?: string;
  organisation_id?: string;
  tenant_id?: string;
  [key: string]: unknown;
}

export interface Logger {
  debug(message: string, context?: LogContext): void;
  info(message: string, context?: LogContext): void;
  warn(message: string, context?: LogContext): void;
  error(message: string, context?: LogContext): void;
  /** Returns a logger that merges `context` into every subsequent line. */
  child(context: LogContext): Logger;
}

function serialiseError(value: unknown): unknown {
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack };
  }
  return value;
}

export function createLogger(
  bindings: LogContext = {},
  minLevel: LogLevel = (process.env.LOG_LEVEL as LogLevel | undefined) ?? 'info',
  sink: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
): Logger {
  const emit = (level: LogLevel, message: string, context?: LogContext) => {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[minLevel]) return;
    const merged = { ...bindings, ...context };
    const payload: Record<string, unknown> = {
      level,
      time: new Date().toISOString(),
      message,
    };
    for (const [key, value] of Object.entries(merged)) {
      payload[key] = key === 'error' ? serialiseError(value) : value;
    }
    sink(JSON.stringify(payload));
  };

  return {
    debug: (message, context) => emit('debug', message, context),
    info: (message, context) => emit('info', message, context),
    warn: (message, context) => emit('warn', message, context),
    error: (message, context) => emit('error', message, context),
    child: (context) => createLogger({ ...bindings, ...context }, minLevel, sink),
  };
}

export const logger: Logger = createLogger();
