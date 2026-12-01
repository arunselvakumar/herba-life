import "server-only";

import { headers } from "next/headers";
import { unstable_rethrow } from "next/navigation";
import { currentLogContext, withLogContext } from "./context";
import { log, markLogged } from "./logger";

type Kind = "action" | "route" | "cron";

/**
 * - `ok`: it did what was asked.
 * - `redirect`: it finished by redirecting, which is how most form actions succeed.
 * - `rejected`: it answered with a refusal the user sees (invalid input, a 4xx, `ok: false`).
 * - `denied`: the user's role does not allow it.
 * - `error`: it threw something unexpected.
 */
type Outcome = "ok" | "redirect" | "rejected" | "denied" | "error";

/** The ids this app uses: UUIDs for its own rows, and Better Auth's letters-and-digits user ids. */
const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Vercel's id for the request, so a line can be matched to Vercel's own request log. */
export function requestIdOf(requestHeaders: Headers): string {
  return requestHeaders.get("x-vercel-id") ?? crypto.randomUUID();
}

/**
 * Run one unit of work and write a single wide event when it ends: its name,
 * how long it took, how it ended, and whatever it added with `addLogFields`.
 * Every other line written meanwhile carries the same `requestId`.
 */
export function track<T>(event: string, kind: Kind, requestId: string, work: () => Promise<T>): Promise<T> {
  return withLogContext(requestId, async () => {
    const started = performance.now();
    try {
      const result = await work();
      finish(event, kind, started, outcomeOf(result));
      return result;
    } catch (error) {
      finish(event, kind, started, classify(error), error);
      throw error;
    }
  });
}

/**
 * Wrap a Server Action so each call is tracked. `ids` names which arguments
 * are ids worth logging, so `members.deletePackage` shows which member and
 * package it was. Only the arguments it picks are logged, never form contents
 * or anything else, and a value that does not look like an id is logged as
 * "[invalid]". Name a target user `targetUserId`: `userId` is the person acting.
 */
export function loggedAction<Args extends unknown[], Result>(
  event: string,
  action: (...args: Args) => Promise<Result>,
  ids?: (...args: Args) => Record<string, unknown>,
): (...args: Args) => Promise<Result> {
  return async (...args: Args) => {
    const requestId = requestIdOf(await headers());
    return track(event, "action", requestId, () => {
      if (ids) {
        for (const [key, value] of Object.entries(ids(...args))) {
          currentLogContext()!.fields[key] = typeof value === "string" && ID.test(value) ? value : "[invalid]";
        }
      }
      return action(...args);
    });
  };
}

function finish(event: string, kind: Kind, started: number, outcome: Outcome, thrown?: unknown) {
  const context = currentLogContext();
  const line = { kind, outcome, durationMs: Math.round(performance.now() - started), ...context?.fields };
  if (outcome === "error") {
    log.error({ ...line, err: thrown }, event);
  } else if (outcome === "denied") {
    log.warn(line, event);
  } else {
    log.info(line, event);
  }
  // Whatever this event already reported must not be logged again by onRequestError.
  if (thrown !== undefined) markLogged(thrown);
}

/** How a unit that returned normally ended, read from the shapes this app returns. */
function outcomeOf(result: unknown): Outcome {
  const context = currentLogContext();
  if (result instanceof Response) {
    context!.fields.httpStatus = result.status;
    if (result.status >= 500) return "error";
    return result.status >= 400 ? "rejected" : "ok";
  }
  if (typeof result !== "object" || result === null) return "ok";
  const { status, ok } = result as { status?: unknown; ok?: unknown };
  // FormState and the kiosk result both carry a status worth seeing ("already", "no_package").
  if (typeof status === "string") context!.fields.status = status;
  // A form action reports a missing permission as an ordinary error state; the guard notes it.
  if (context?.fields.deniedPermission) return "denied";
  return status === "error" || ok === false ? "rejected" : "ok";
}

function classify(error: unknown): Outcome {
  if (isNextControlFlow(error)) {
    const digest = (error as { digest?: unknown }).digest;
    return typeof digest === "string" && digest.startsWith("NEXT_REDIRECT") ? "redirect" : "ok";
  }
  if (error instanceof Error && error.name === "PermissionDeniedError") {
    const context = currentLogContext();
    const { permission } = error as { permission?: unknown };
    if (context && !context.fields.deniedPermission) context.fields.deniedPermission = permission;
    return "denied";
  }
  return "error";
}

/** `redirect()`, `notFound()` and friends throw on purpose; Next.js handles them. */
function isNextControlFlow(error: unknown): boolean {
  try {
    unstable_rethrow(error);
    return false;
  } catch {
    return true;
  }
}
