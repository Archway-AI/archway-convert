import type { ConvertOAuthHandler } from "@archwayai/convert-host";
import { Hono } from "hono";
import { flushLifecycleCaches } from "./webhooks.ts";

export type HostOAuthHandler = ConvertOAuthHandler;

export interface HostLifecycleDeps {
  /** Unset means OAuth is not configured for this deployment: the routes fail closed with 404. */
  readonly oauthHandler?: HostOAuthHandler | undefined;
}

const NO_STORE = "private, no-store";

// Rebuilt so a handler's immutable redirect headers can still take `cache-control`. Set-Cookie lines survive.
const noStore = (res: Response): Response => {
  const headers = new Headers(res.headers);
  headers.set("cache-control", NO_STORE);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
};

/**
 * `activeTenants` and the snapshot cache are cleared only after OAuth completes successfully, so a re-installed or
 * re-bound tenant is re-read at once.
 */
export function hostLifecycleRoutes(
  deps: HostLifecycleDeps,
  activeTenants?: { clear(): void } | undefined,
  snapshotCache?: { clear(): void } | false | undefined,
): Hono {
  const app = new Hono();
  const handler = deps.oauthHandler;

  // Hono serves HEAD from GET routes; a HEAD must never consume one-time OAuth state or flush caches.
  const delegate = (name: keyof HostOAuthHandler) => async (c: { req: { raw: Request } }) =>
    noStore(
      c.req.raw.method !== "GET"
        ? Response.json({ error: "method_not_allowed" }, { status: 405, headers: { allow: "GET" } })
        : handler === undefined
          ? Response.json({ error: "not_found" }, { status: 404 })
          : await handler[name](c.req.raw),
    );

  app.get("/oauth/start", delegate("start"));
  const callback = delegate("callback");
  app.get("/oauth/callback", async (c) => {
    const res = await callback(c);
    // Only a completed OAuth flow can change tenant status; 4xx/404 probes must not flush the cache.
    if (handler !== undefined && res.status >= 200 && res.status < 400)
      flushLifecycleCaches({ activeTenants, snapshotCache });
    return res;
  });
  return app;
}
