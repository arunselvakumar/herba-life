import { AsyncLocalStorage } from "node:async_hooks";

/**
 * What every log line written during one unit of work (a Server Action, a
 * route handler, a cron run) carries: who and which request. `fields` is the
 * extra detail that unit adds for its single wide event.
 */
export type LogContext = {
  requestId: string;
  userId?: string;
  fields: Record<string, unknown>;
};

// Kept on globalThis so a module bundled twice (once per server layer) still
// shares one store, and a context set in one copy is seen by the other.
const KEY = Symbol.for("herba-life.log-context");
const store: AsyncLocalStorage<LogContext> = ((globalThis as Record<symbol, unknown>)[KEY] ??=
  new AsyncLocalStorage<LogContext>()) as AsyncLocalStorage<LogContext>;

/** Run `work` with a fresh context. Work scheduled with `after()` inside it keeps the context. */
export function withLogContext<T>(requestId: string, work: () => T): T {
  return store.run({ requestId, fields: {} }, work);
}

export function currentLogContext(): LogContext | undefined {
  return store.getStore();
}

/** Add detail to the current unit's wide event. Does nothing outside one. */
export function addLogFields(fields: Record<string, unknown>): void {
  const context = store.getStore();
  if (context) Object.assign(context.fields, fields);
}

/** Record who is acting, once the session has been resolved. */
export function setLogUser(userId: string): void {
  const context = store.getStore();
  if (context) context.userId = userId;
}
