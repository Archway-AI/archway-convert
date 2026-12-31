import { installRecovery } from "./install-recovery.ts";
import type { ConvertOAuthHandler } from "@archwayai/convert-host";
import { Hono } from "hono";
import { flushLifecycleCaches } from "./webhooks.ts";

export type HostOAuthHandler = ConvertOAuthHandler;

export interface HostLifecycleDeps {
  /** Unset means OAuth is not configured for this deployment: the routes fail closed with 404. */
  readonly oauthHandler?: HostOAuthHandler | undefined;
}

const SECURITY_HEADERS = {
  "cache-control": "private, no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
} as const;
const HSTS = "max-age=31536000; includeSubDomains";

/**
 * Rebuilt so a handler's immutable redirect headers can still take the security headers. Set-Cookie lines survive.
 * HSTS is sent over HTTPS and always in production, where TLS ends at a proxy in front of the app.
 */
function secured(res: Response, request: Request): Response {
  const headers = new Headers(res.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
  if (new URL(request.url).protocol === "https:" || process.env["NODE_ENV"] === "production") {
    headers.set("strict-transport-security", HSTS);
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

interface LifecycleTenantCache {
  clear(): void;
  invalidate?(tenantId: string): void;
}

interface LifecycleSnapshotCache {
  clear(): void;
  invalidateTenant?(tenantId: string): unknown;
}

/**
 * `activeTenants` and the snapshot cache are invalidated only after OAuth completes successfully, so a re-installed
 * or re-bound tenant is re-read at once. A callback that names its tenant invalidates only that tenant; one that does
 * not flushes everything.
 */
export function hostLifecycleRoutes(
  deps: HostLifecycleDeps,
  activeTenants?: LifecycleTenantCache | undefined,
  snapshotCache?: LifecycleSnapshotCache | false | undefined,
): Hono {
  const app = new Hono();
  const handler = deps.oauthHandler;

  // Hono serves HEAD from GET routes; a HEAD must never consume one-time OAuth state or flush caches.
  const answer = async (name: "start" | "callback", request: Request): Promise<Response> =>
    request.method !== "GET"
      ? Response.json({ error: "method_not_allowed" }, { status: 405, headers: { allow: "GET" } })
      : handler === undefined
        ? Response.json({ error: "not_found" }, { status: 404 })
        : await handler[name](request);

  app.use("/oauth/*", async (c, next) => {
    await next();
    c.res = secured(c.res, c.req.raw);
  });
  app.get("/oauth/start", (c) => answer("start", c.req.raw));
  app.get("/oauth/callback", async (c) => {
    const res = await answer("callback", c.req.raw);
    // Only a completed OAuth flow can change tenant status; 4xx/404 probes must not flush the cache.
    if (handler !== undefined && res.status >= 200 && res.status < 400) {
      const tenantId = handler.installedTenantId?.(res);
      if (
        tenantId !== undefined &&
        activeTenants?.invalidate !== undefined &&
        (snapshotCache === undefined ||
          snapshotCache === false ||
          snapshotCache.invalidateTenant !== undefined)
      ) {
        activeTenants.invalidate(tenantId);
        if (snapshotCache) snapshotCache.invalidateTenant!(tenantId);
      } else {
        flushLifecycleCaches({ activeTenants, snapshotCache });
      }
    }
    return handler ? installRecovery(c.req.raw, res) : res;
  });
  return app;
}
