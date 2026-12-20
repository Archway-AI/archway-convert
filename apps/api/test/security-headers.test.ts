import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createActiveTenantCache, createTenantSnapshotCache } from "../src/cache.ts";
import { hostLifecycleRoutes, type HostOAuthHandler } from "../src/routes/host-lifecycle.ts";
import { createHarness, type Harness } from "./support/harness.ts";

const TENANT_A = "0195f6a8-3c1e-7d2a-9b4f-00000000000a";
const TENANT_B = "0195f6a8-3c1e-7d2a-9b4f-00000000000b";

/** A handler whose successful callback reports `installed` as the tenant it installed. */
function handlerFor(installed: string | undefined, status = 302): HostOAuthHandler {
  const responses = new WeakSet<Response>();
  return {
    start: async () => Response.redirect("https://shop.example/admin/oauth", 302),
    callback: async () => {
      const res = new Response(null, { status, headers: { location: "https://admin.example/" } });
      responses.add(res);
      return res;
    },
    ...(installed === undefined
      ? {}
      : { installedTenantId: (res: Response) => (responses.has(res) ? installed : undefined) }),
  };
}

function expectOAuthHeaders(res: Response) {
  expect(res.headers.get("cache-control")).toBe("private, no-store");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
}

describe("OAuth and host-lifecycle security headers (L-2)", () => {
  it.each(["", "/v1/host"])(
    "secures %s/oauth/* answers, including 404s and 405s",
    async (prefix) => {
      const app = new Hono().route(
        prefix || "/",
        hostLifecycleRoutes({ oauthHandler: handlerFor(TENANT_A) }),
      );
      const unconfigured = new Hono().route(prefix || "/", hostLifecycleRoutes({}));
      for (const res of [
        await app.request(`http://convert.test${prefix}/oauth/start?shop=a.myshopify.com`),
        await app.request(`http://convert.test${prefix}/oauth/callback?code=1`),
        await app.request(`http://convert.test${prefix}/oauth/start`, { method: "HEAD" }),
        await unconfigured.request(`http://convert.test${prefix}/oauth/callback`),
      ]) {
        expectOAuthHeaders(res);
        expect(res.headers.get("strict-transport-security")).toBeNull();
      }
    },
  );

  it("adds HSTS over HTTPS and always in production", async () => {
    const app = new Hono().route("/", hostLifecycleRoutes({ oauthHandler: handlerFor(TENANT_A) }));
    const https = await app.request("https://convert.test/oauth/start?shop=a.myshopify.com");
    expect(https.headers.get("strict-transport-security")).toBe(
      "max-age=31536000; includeSubDomains",
    );
    vi.stubEnv("NODE_ENV", "production");
    try {
      const prod = await app.request("http://convert.test/oauth/callback?code=1");
      expectOAuthHeaders(prod);
      expect(prod.headers.get("strict-transport-security")).toBe(
        "max-age=31536000; includeSubDomains",
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("invalidates only the installed tenant after a successful callback", async () => {
    const snapshotCache = createTenantSnapshotCache<unknown>();
    const activeTenants = createActiveTenantCache({ snapshotCache });
    const clear = vi.spyOn(snapshotCache, "clear");
    const invalidate = vi.spyOn(snapshotCache, "invalidateTenant");
    activeTenants.markActive(TENANT_A);
    activeTenants.markActive(TENANT_B);
    const app = new Hono().route(
      "/",
      hostLifecycleRoutes({ oauthHandler: handlerFor(TENANT_A) }, activeTenants, snapshotCache),
    );
    expect((await app.request("/oauth/callback?code=1")).status).toBe(302);
    expect(invalidate).toHaveBeenCalledWith(TENANT_A);
    expect(clear).not.toHaveBeenCalled();
    expect(activeTenants.isKnownActive(TENANT_A)).toBe(false);
    expect(activeTenants.isKnownActive(TENANT_B)).toBe(true);
  });

  it("flushes everything when the callback cannot name its tenant", async () => {
    const snapshotCache = createTenantSnapshotCache<unknown>();
    const activeTenants = createActiveTenantCache({ snapshotCache });
    const clear = vi.spyOn(snapshotCache, "clear");
    activeTenants.markActive(TENANT_B);
    const app = new Hono().route(
      "/",
      hostLifecycleRoutes({ oauthHandler: handlerFor(undefined) }, activeTenants, snapshotCache),
    );
    await app.request("/oauth/callback?code=1");
    expect(clear).toHaveBeenCalled();
    expect(activeTenants.isKnownActive(TENANT_B)).toBe(false);
  });

  it("never invalidates on a failed callback", async () => {
    const snapshotCache = createTenantSnapshotCache<unknown>();
    const invalidate = vi.spyOn(snapshotCache, "invalidateTenant");
    const clear = vi.spyOn(snapshotCache, "clear");
    const app = new Hono().route(
      "/",
      hostLifecycleRoutes({ oauthHandler: handlerFor(TENANT_A, 400) }, undefined, snapshotCache),
    );
    expect((await app.request("/oauth/callback?code=1")).status).toBe(400);
    expect(invalidate).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
  });
});

describe("API-wide security headers (L-2)", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness({ oauthHandler: handlerFor(TENANT_A) });
  });
  afterAll(async () => h.db.drop());

  it("sends nosniff and no-referrer on every response, errors included", async () => {
    h.app.get("/explode", () => {
      throw new Error("boom");
    });
    const requests: readonly (readonly [string, RequestInit])[] = [
      ["/health", {}],
      ["/ready", {}],
      ["/nope", {}],
      ["/explode", {}],
      ["/v1/metrics", {}],
      ["/v1/checkout-blocks/render", { method: "POST", body: "{}" }],
      ["/v1/offers", { method: "POST", body: "{}" }],
      ["/v1/host/oauth/start", {}],
    ];
    for (const [path, init] of requests) {
      const res = await h.app.request(path, init);
      expect(res.headers.get("x-content-type-options"), path).toBe("nosniff");
      expect(res.headers.get("referrer-policy"), path).toBe("no-referrer");
    }
  });

  it("marks /v1/offers and /v1/promos private on early refusals", async () => {
    for (const path of ["/v1/offers", "/v1/promos"]) {
      const res = await h.app.request(path, { method: "POST", body: "{}" });
      expect(res.headers.get("cache-control"), path).toBe("private, no-store");
    }
  });
});
