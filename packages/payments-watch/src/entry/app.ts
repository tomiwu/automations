import { kodyAppBasePath, kodyHost } from "@automations/shared/kody";
import { handleDashboard } from "../dashboard.ts";
import { dashboardDeps } from "./common.ts";

type Stage = "deps" | "handler";

const ERROR_NAME_MAX = 40;
const KNOWN_ROUTES: readonly string[] = ["/", "/login", "/logout"];
const PAYMENT_ROUTE = /^\/payments\/[^/]+\/[^/]+$/;

/** The error name for a log line, with the HTTP status when the error has one. It holds no message, URL or value. */
function errorClassOf(error: unknown): string {
  if (!(error instanceof Error)) return "UnknownError";
  const name = error.name.replace(/[^A-Za-z0-9_]/g, "").slice(0, ERROR_NAME_MAX);
  const status = (error as { status?: unknown }).status;
  const base = name === "" || name === "Error" ? "UnknownError" : name;
  return typeof status === "number" && Number.isInteger(status) ? `${base} status=${status}` : base;
}

/** The route of a request for a log line: a known route, a payments pattern, or `other`. The query string never shows. */
function routeOf(request: Request, base: string): string {
  const path = new URL(request.url).pathname.replace(/\/+$/, "");
  const local = base && path.startsWith(base) ? path.slice(base.length) : path;
  const route = local === "" ? "/" : local;
  if (KNOWN_ROUTES.includes(route)) return route;
  return PAYMENT_ROUTE.test(route) ? "/payments/:id/:action" : "other";
}

function logFailure(request: Request, base: string, stage: Stage, error: unknown): void {
  const line = `dashboard failed: stage=${stage} error=${errorClassOf(error)} method=${request.method} route=${routeOf(request, base)}`;
  kodyHost.log("error", line);
}

/**
 * Serves the Dashboard (read view). Open it in a browser after `./configure`. Sign in with a user from the allowlist.
 *
 * Input: Request. It is one HTTP request for the hosted app, not a key object.
 *
 * @param request - The HTTP request for the hosted app. The mount prefix is already removed.
 * @returns An HTML page, a redirect, or a plain-text error. A failure also writes one `error` log line (stage, error class, method, route). It never holds the error message.
 *
 * @example
 * import app from "kody:@tomiwu/payments-watch/app";
 * const page = await app(new Request("https://example.test/login"));
 */
export default async function app(request: Request): Promise<Response> {
  let stage: Stage = "deps";
  try {
    const deps = await dashboardDeps();
    stage = "handler";
    return await handleDashboard(request, deps, kodyAppBasePath());
  } catch (error) {
    logFailure(request, kodyAppBasePath(), stage, error);
    return new Response("The app failed. Error code: app_failed.", { status: 503, headers: { "content-type": "text/plain; charset=utf-8" } });
  }
}
