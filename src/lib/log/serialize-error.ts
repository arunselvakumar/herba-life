import { stdSerializers } from "pino";

/** What a database error may say about itself: codes and names, never values. */
const DATABASE_ERROR_FIELDS = ["code", "severity", "constraint", "table", "column", "routine"] as const;

/**
 * How many linked errors (causes, and the errors an AggregateError holds) are
 * checked. Past this the error is treated as unsafe, so a database error
 * buried deeper still never reaches the logs.
 */
const MAX_LINKED_ERRORS = 32;

type Withheld = { message: string; fields: Record<string, unknown> };

/**
 * Pino's `err` serializer, made safe for database errors. Those carry the
 * values that were being written: Drizzle puts the bound parameters in its
 * message and a `params` field, Postgres puts them in `detail` ("Key
 * (mobile)=(...) already exists"), and pino's own serializer copies those,
 * plus the messages of the errors an error wraps. So an error with a database
 * error anywhere among its linked errors keeps only its type, the Postgres
 * codes and its stack frames, and no message text.
 */
export function serializeError(value: unknown): unknown {
  const withheld = withheldReason(value);
  if (!withheld) return stdSerializers.err(value as Error);
  const error = value as Error;
  const safe: Record<string, unknown> = { type: error.constructor?.name ?? error.name, message: withheld.message, ...withheld.fields };
  const frames = stackFrames(error);
  if (frames) safe.stack = frames;
  return safe;
}

function withheldReason(value: unknown): Withheld | null {
  let found: Withheld | null = null;
  const seen = new Set<object>();
  const queue: unknown[] = [value];
  while (queue.length > 0) {
    const current = queue.shift();
    if (typeof current !== "object" || current === null || seen.has(current)) continue;
    if (seen.size >= MAX_LINKED_ERRORS) return found ?? { message: "Error details withheld: too many linked errors to check", fields: {} };
    seen.add(current);
    const candidate = current as Record<string, unknown>;
    if ("severity" in candidate && typeof candidate.code === "string") {
      return { message: "Database query failed", fields: databaseFields(candidate) };
    }
    if ("query" in candidate && "params" in candidate) found ??= { message: "Database query failed", fields: {} };
    queue.push(candidate.cause);
    if (Array.isArray(candidate.errors)) queue.push(...candidate.errors);
  }
  return found;
}

function databaseFields(error: Record<string, unknown>): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const key of DATABASE_ERROR_FIELDS) {
    if (typeof error[key] === "string") fields[key] = error[key];
  }
  return fields;
}

/**
 * The error's own stack frames, without the "Name: message" header V8 puts
 * first. The message can span lines, so the header is cut off by its exact
 * text rather than by looking for lines that start with "at". When the header
 * cannot be matched exactly, no stack is returned at all.
 */
function stackFrames(error: Error): string | undefined {
  const { stack } = error;
  if (typeof stack !== "string") return undefined;
  const header = `${String(error)}\n`;
  return stack.startsWith(header) ? stack.slice(header.length) : undefined;
}
