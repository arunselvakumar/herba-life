import pino from "pino";
import { currentLogContext } from "./context";
import { serializeError } from "./serialize-error";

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
