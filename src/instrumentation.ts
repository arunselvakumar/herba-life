import type { Instrumentation } from "next";

/**
 * The one place unhandled server errors are logged: page renders, route
 * handlers, Server Actions and the proxy. An error a tracked action already
 * logged in its wide event is skipped here.
 */
export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { log, wasLogged } = await import("./lib/log/logger");
  if (wasLogged(error)) return;
  log.error(
    {
      err: error,
      method: request.method,
      // The query string can hold what someone typed into a search box, so it is left out.
      path: request.path.split("?")[0],
      routePath: context.routePath,
      routeType: context.routeType,
      renderSource: context.renderSource,
    },
    "request.unhandled_error",
  );
};
