import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import type { ConfigRouteOptions, ReconcileFunctionsInput } from "../src/routes/config.ts";
import { hostLifecycleRoutes, type HostOAuthHandler } from "../src/routes/host-lifecycle.ts";
import {
  ADMIN_TOKEN,
  adminSessions,
  PROVIDER_SECRET,
  SUBJECT_KEY,
  createHarness,
  loadPilotProfile,
  type Harness,
} from "./support/harness.ts";

describe("host lifecycle routes", () => {
  const calls: string[] = [];
  const handler: HostOAuthHandler = {
    start: (request) => {
      calls.push(`start:${new URL(request.url).search}`);
      const headers = new Headers({ location: "https://shop.example/authorize" });
      headers.append("set-cookie", "state=abc; HttpOnly; Secure");
      return Promise.resolve(new Response(null, { status: 302, headers }));
    },
    callback: (request) => {
      calls.push(`callback:${new URL(request.url).search}`);
      return Promise.resolve(Response.json({ status: "installed" }, { status: 200 }));
    },
  };

  it("fails closed with 404 and no-store when OAuth is not configured", async () => {
    const app = new Hono().route("/", hostLifecycleRoutes({}));
    for (const path of ["/oauth/start?shop=a.myshopify.com", "/oauth/callback?code=1"]) {
      const res = await app.request(path);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "not_found" });
      expect(res.headers.get("cache-control")).toBe("private, no-store");
    }
  });

  it("delegates start and callback to the handler with no-store and cookies intact", async () => {
    const app = new Hono().route("/", hostLifecycleRoutes({ oauthHandler: handler }));
    const start = await app.request("/oauth/start?shop=a.myshopify.com");
    expect(start.status).toBe(302);
    expect(start.headers.get("location")).toBe("https://shop.example/authorize");
    expect(start.headers.get("cache-control")).toBe("private, no-store");
    expect(start.headers.getSetCookie()).toEqual(["state=abc; HttpOnly; Secure"]);

    const callback = await app.request("/oauth/callback?code=1&state=2");
    expect(callback.status).toBe(200);
    expect(await callback.json()).toEqual({ status: "installed" });
    expect(callback.headers.get("cache-control")).toBe("private, no-store");
    expect(calls).toEqual(["start:?shop=a.myshopify.com", "callback:?code=1&state=2"]);
  });

  it("serves only GET", async () => {
    const app = new Hono().route("/", hostLifecycleRoutes({ oauthHandler: handler }));
    expect((await app.request("/oauth/start", { method: "POST" })).status).toBe(404);
  });
});

const apply = (app: Hono, body: unknown): Promise<Response> =>
  Promise.resolve(
    app.request("/v1/config/apply", {
      method: "PUT",
      headers: {
        authorization: `Bearer ${ADMIN_TOKEN.reveal()}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    }),
  );

describe("PUT /v1/config/apply function reconciliation hook", () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.db.drop();
  });

  function appWith(options?: ConfigRouteOptions) {
    return createApp({
      pool: h.db.pool,
      hostPort: h.hostPort,
      resolveAdminSession: adminSessions,
      subjectHashKey: SUBJECT_KEY,
      providerSecret: PROVIDER_SECRET,
      ...options,
    });
  }

  it("keeps the response unchanged when no hook is configured", async () => {
    const tenantId = await h.provisionTenant("7001", false);
    const res = await apply(appWith(), {
      tenantId,
      profile: loadPilotProfile(),
      expectedVersion: 0,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ tenantId, applied: true, dryRun: false, noOp: false, version: 1 });
    expect(body).not.toHaveProperty("functionSync");
  });

  it("reconciles with dryRun true on a dry run and false on a live apply", async () => {
    const tenantId = await h.provisionTenant("7002", false);
    const seen: ReconcileFunctionsInput[] = [];
    const app = appWith({
      reconcileFunctions: (input) => {
        seen.push(input);
        return Promise.resolve({ dryRun: input.dryRun, blocks: input.profile.blocks.length });
      },
    });

    const dry = await apply(app, { tenantId, profile: loadPilotProfile(), dryRun: true });
    expect(dry.status).toBe(200);
    const dryBody = (await dry.json()) as {
      dryRun: boolean;
      applied: boolean;
      functionSync: unknown;
    };
    expect(dryBody).toMatchObject({ dryRun: true, applied: false });
    expect(dryBody.functionSync).toMatchObject({ dryRun: true });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ tenantId, dryRun: true, version: 0 });

    const live = await apply(app, { tenantId, profile: loadPilotProfile(), expectedVersion: 0 });
    expect(live.status).toBe(200);
    const liveBody = (await live.json()) as {
      version: number;
      digest: string;
      noOp: boolean;
      functionSync: { dryRun: boolean; blocks: number };
    };
    expect(liveBody).toMatchObject({ noOp: false, version: 1 });
    expect(liveBody.functionSync).toEqual({
      dryRun: false,
      blocks: seen[1]?.profile.blocks.length,
    });
    expect(seen[1]).toMatchObject({
      tenantId,
      dryRun: false,
      noOp: false,
      version: 1,
      digest: liveBody.digest,
    });
    expect(seen[1]?.profile.blocks.length).toBeGreaterThan(0);

    // A repeat apply changes nothing but still reconciles, so drift on the host is repaired.
    const repeat = await apply(app, { tenantId, profile: loadPilotProfile(), expectedVersion: 1 });
    expect(repeat.status).toBe(200);
    expect(seen[2]).toMatchObject({ dryRun: false, noOp: true, version: 1 });
  });

  it("rolls back a failed host sync so retry can use the original version and digest", async () => {
    const tenantId = await h.provisionTenant("7004", false);
    let attempts = 0;
    const app = appWith({
      reconcileFunctions: async () => {
        if (++attempts === 1) throw new Error("private-host-error");
        return { ok: true };
      },
    });
    const exported = await h.app.request("/v1/config/export?tenantId=" + tenantId, {
      headers: { authorization: `Bearer ${ADMIN_TOKEN.reveal()}` },
    });
    const { digest } = (await exported.json()) as { digest: string };
    const input = {
      tenantId,
      profile: loadPilotProfile(),
      expectedVersion: 0,
      expectedDigest: digest,
    };
    const failed = await apply(app, input);
    expect(failed.status).toBe(502);
    expect(await failed.json()).toEqual({ error: "function_sync_failed", applied: false });
    const retry = await apply(app, input);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({
      version: 1,
      applied: true,
      functionSync: { ok: true },
    });
    expect((await apply(app, input)).status).toBe(409);
    expect(attempts).toBe(2);
  });

  it("does not reconcile a refused apply", async () => {
    const tenantId = await h.provisionTenant("7003", false);
    let called = 0;
    const app = appWith({
      reconcileFunctions: () => {
        called += 1;
        return Promise.resolve({});
      },
    });
    const stale = await apply(app, { tenantId, profile: loadPilotProfile(), expectedVersion: 9 });
    expect(stale.status).toBe(409);
    const invalid = await apply(app, { tenantId, profile: { nope: true }, expectedVersion: 0 });
    expect(invalid.status).toBe(400);
    expect(called).toBe(0);
  });
});
