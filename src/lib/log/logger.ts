import pino from "pino";
import { currentLogContext } from "./context";

const isProduction = process.env.NODE_ENV === "production";

/**
 * Keys whose values never reach the logs, at the top level or one object
 * deep. Log ids, not personal details: these are a safety net, not a licence.
 */
const REDACTED_KEYS = ["mobile", "phone", "email", "firstName", "lastName", "password", "authkey", "authorization", "cookie", "token", "secret"];

/**
 * In production every line is one JSON object, written synchronously so
 * nothing is lost when Vercel freezes the function. `error` and `fatal` go to
 * stderr, everything else to stdout, so Vercel's own log view flags errors.
 * Locally the same lines are pretty-printed.
 */
function destination() {
  if (!isProduction) return pino.transport({ target: "pino-pretty", options: { colorize: true, translateTime: "SYS:HH:MM:ss.l" } });
  return pino.multistream(
    [
      { level: "trace", stream: pino.destination({ fd: 1, sync: true }) },
      { level: "error", stream: pino.destination({ fd: 2, sync: true }) },
    ],
    { dedupe: true },
  );
}

/** What a database error may say about itself: codes and names, never values. */
const DATABASE_ERROR_FIELDS = ["code", "severity", "constraint", "table", "column", "routine"] as const;

/**
 * Database errors carry the values that were being written: Drizzle puts the
 * bound parameters in its message and a `params` field, Postgres puts them in
 * `detail` ("Key (mobile)=(...) already exists"). Pino's own serializer copies
 * those, and the messages of any errors the error wraps. So an error
 * with a database error anywhere in its cause chain is reduced to
 * its type, the Postgres codes and its stack frames.
 */
function serializeError(value: unknown) {
  const database = databaseErrorIn(value);
  if (!database) return pino.stdSerializers.err(value as Error);
  const error = value as Error;
  const safe: Record<string, unknown> = { type: error.constructor?.name ?? error.name, message: "Database query failed" };
  for (const key of DATABASE_ERROR_FIELDS) {
    if (typeof database[key] === "string") safe[key] = database[key];
  }
  safe.stack = error.stack?.split("\n").filter((line) => line.trimStart().startsWith("at ")).join("\n");
  return safe;
}

/** The Postgres error behind `value` (or `{}` for a Drizzle error without one), or null when there is none. */
function databaseErrorIn(value: unknown): Record<string, unknown> | null {
  let found: Record<string, unknown> | null = null;
  let current: unknown = value;
  for (let depth = 0; depth < 10 && typeof current === "object" && current !== null; depth++) {
    const candidate = current as Record<string, unknown>;
    if ("severity" in candidate && typeof candidate.code === "string") return candidate;
    if ("query" in candidate && "params" in candidate) found ??= {};
    current = candidate.cause;
  }
  return found;
}

/**
 * The server logger. Messages are stable event names (`whatsapp.send_failed`),
 * and the details go in fields, so a log search can find and count them.
 * Lines written inside a tracked unit of work carry its `requestId` and `userId`.
 */
export const log = pino(
  {
    level: process.env.LOG_LEVEL ?? (isProduction ? "info" : "debug"),
    base: { env: process.env.VERCEL_ENV ?? "local", commit: process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label }) },
    serializers: { err: serializeError },
    redact: { paths: REDACTED_KEYS.flatMap((key) => [key, `*.${key}`]), censor: "[redacted]" },
    mixin() {
      const context = currentLogContext();
      return context ? { requestId: context.requestId, userId: context.userId } : {};
    },
  },
  destination(),
);

const LOGGED = Symbol.for("herba-life.logged");

/** Mark an error as already logged, so `onRequestError` does not log it a second time. */
export function markLogged(error: unknown): void {
  if (typeof error === "object" && error !== null && Object.isExtensible(error)) {
    Object.defineProperty(error, LOGGED, { value: true, enumerable: false });
  }
}

export function wasLogged(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as Record<symbol, unknown>)[LOGGED] === true;
}
