import { config } from "@/lib/config/env";
import { serializeBigInt } from "@/lib/format/bigint-json";

type LogLevel = "debug" | "info" | "warn" | "error";

type LogContext = Record<string, unknown>;

const SENSITIVE_KEY_PATTERN = /(?:password|passwd|pwd|secret|token|reveal|authorization|cookie|private.?key|database.?url|dsn|credential|api.?key)/i;
const SECRET_VALUE_PATTERNS = [
  /postgres(?:ql)?:\/\/[^\s]+/gi,
  /mysql:\/\/[^\s]+/gi,
  /mongodb(?:\+srv)?:\/\/[^\s]+/gi,
  /rediss?:\/\/[^\s]+/gi,
  /Bearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /password\s*=\s*[^\s,;]+/gi,
  /token\s*=\s*[^\s,;]+/gi,
  /secret\s*=\s*[^\s,;]+/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gi,
];

const MAX_DEPTH = 6;

function redactSharePath(path: string) {
  return path.replace(/(\/share\/+)[^/?#\s]+/gi, "$1[REDACTED]");
}

export function sanitizedRequestPath(target: string): string {
  try {
    const path = target.startsWith("/") ? target.split(/[?#]/, 1)[0]! : new URL(target, "http://localhost").pathname;
    return redactSharePath(path);
  } catch {
    return "[invalid request target]";
  }
}

function redactString(value: string): string {
  // Errors can echo the raw target inside a longer message.
  const safe = redactSharePath(value).replace(/\?[^\s?#]*=[^\s]*/g, "?[REDACTED]");
  return SECRET_VALUE_PATTERNS.reduce((current, pattern) => current.replace(pattern, "[REDACTED]"), safe);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
}

export function redactSensitiveValue(value: unknown, key = "", depth = 0): unknown {
  if (SENSITIVE_KEY_PATTERN.test(key)) return "[REDACTED]";
  if (value == null) return value;
  if (typeof value === "string") return redactString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return serializeBigInt(value);
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) {
    return {
      name: redactString(value.name),
      message: redactString(value.message),
      stack: config.isProduction ? undefined : redactString(value.stack ?? ""),
    };
  }
  if (depth >= MAX_DEPTH) return "[Truncated]";
  if (Array.isArray(value)) return value.map((item) => redactSensitiveValue(item, key, depth + 1));
  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([entryKey, entryValue]) => [entryKey, redactSensitiveValue(entryValue, entryKey, depth + 1)]),
    );
  }
  return redactString(String(value));
}

function emit(level: LogLevel, scope: string, message: string, errorOrContext?: unknown, context?: LogContext): void {
  if (level === "debug" && config.isProduction) return;

  const payload: Record<string, unknown> = {
    level,
    scope,
    message: redactString(message),
    timestamp: new Date().toISOString(),
  };

  if (errorOrContext instanceof Error) {
    payload.error = redactSensitiveValue(errorOrContext);
    if (context) payload.context = redactSensitiveValue(context);
  } else if (errorOrContext !== undefined) {
    payload.context = redactSensitiveValue(errorOrContext);
  }

  const line = JSON.stringify(payload);
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

export function createLogger(scope: string) {
  return {
    debug: (message: string, context?: LogContext) => emit("debug", scope, message, context),
    info: (message: string, context?: LogContext) => emit("info", scope, message, context),
    warn: (message: string, errorOrContext?: unknown, context?: LogContext) => emit("warn", scope, message, errorOrContext, context),
    error: (message: string, error?: unknown, context?: LogContext) => emit("error", scope, message, error, context),
  };
}

const defaultLogger = createLogger("app");

/** Log a handled, non-fatal error with production-safe redaction. */
export function logError(...args: unknown[]): void {
  const [first, ...rest] = args;
  if (first instanceof Error) defaultLogger.error("handled error", first, { args: rest });
  else if (typeof first === "string" && rest[0] instanceof Error) {
    defaultLogger.error(first, rest[0], { args: rest.slice(1) });
  } else {
    defaultLogger.error(
      typeof first === "string" ? first : "handled error",
      { args: first === undefined ? rest : args },
    );
  }
}
