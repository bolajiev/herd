export type LogFields = Record<string, unknown>;

export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
}

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 } as const;
export type LogLevel = keyof typeof LEVELS;

function formatValue(value: unknown): string {
  if (typeof value === "string") return /\s/.test(value) ? JSON.stringify(value) : value;
  if (typeof value === "number" || typeof value === "boolean" || value === null) return String(value);
  if (value instanceof Error) return JSON.stringify(value.message);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Human-readable logs on a terminal, or one JSON object per line when HERD_LOG_FORMAT=json. Keeping the logger tiny
 * avoids a dependency for something a dozen call sites need.
 */
export function createLogger(options: { level?: LogLevel; format?: "text" | "json"; write?: (line: string) => void } = {}): Logger {
  const level = options.level ?? "info";
  const format = options.format ?? "text";
  const write = options.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const threshold = LEVELS[level];

  const emit = (severity: Exclude<LogLevel, "silent">, message: string, fields?: LogFields) => {
    if (LEVELS[severity] < threshold) return;
    const at = new Date().toISOString();
    if (format === "json") {
      write(JSON.stringify({ at, level: severity, message, ...fields }));
      return;
    }
    const suffix = fields && Object.keys(fields).length > 0
      ? ` ${Object.entries(fields).map(([key, value]) => `${key}=${formatValue(value)}`).join(" ")}`
      : "";
    const label = severity.toUpperCase().padEnd(5);
    write(`${at.slice(11, 19)} ${label} ${message}${suffix}`);
  };

  return {
    debug: (message, fields) => emit("debug", message, fields),
    info: (message, fields) => emit("info", message, fields),
    warn: (message, fields) => emit("warn", message, fields),
    error: (message, fields) => emit("error", message, fields),
  };
}

export const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};
