import { randomUUID } from "node:crypto";
import { applyProfile } from "@archwayai/convert-config";
import { withTenantTransaction } from "@archwayai/convert-db";
import * as host from "@archwayai/convert-host";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { makeSampleProfile } from "../../../packages/config/test/support/fixtures.ts";
import { createTenantSnapshotCache, type WorkspaceSnapshot } from "../src/cache.ts";
import { ConvertTelemetry } from "../src/telemetry.ts";
import { ADMIN_TOKEN, createHarness, type Harness } from "./support/harness.ts";

const slow = { capacity: 2, refillPerSecond: 0.001 } as const;
const json = { "content-type": "application/json" };
const postJson = (h: Harness, path: string, headers: Record<string, string> = {}) =>
  h.app.request(path, { method: "POST", headers: { ...json, ...headers }, body: "{}" });
const bearer = { authorization: `Bearer ${ADMIN_TOKEN.reveal()}` };
const resolveStorefrontSession = (req: Request) => {
  const tenantId = req.headers.get("x-session-tenant");
  return tenantId ? { tenantId } : null;
};
/** An authenticated storefront request: the session resolver (not the spoofable headers) names the tenant. */
const postAuthed = (
  h: Harness,
  path: string,
  tenantId: string,
  headers: Record<string, string> = {},
) => postJson(h, path, { "x-session-tenant": tenantId, ...headers });
const surveyBody = (tenantId: string) => ({
  tenantId,
  surveyKey: "how-did-you-hear",
  orderId: "7001",
  selectedOptionKey: "instagram",
});

describe("storefront rate limiting wiring", () => {
  let h: Harness;
  let telemetry: ConvertTelemetry;
  beforeAll(async () => {
    telemetry = new ConvertTelemetry();
    h = await createHarness({
      telemetry,
      resolveStorefrontSession,
      rateLimits: { offers: slow, promos: slow, surveys: slow },
    });
  });
  afterAll(async () => {
    await h.db.drop();
  });

  it.each(["/v1/offers", "/v1/promos", "/v1/promos/impression", "/v1/surveys/submit"])(
    "limits POST %s per verified tenant with 429, X-RateLimit-* and Retry-After",
    async (path) => {
      // A distinct verified tenant gives each route its own key space.
      const tenantId = randomUUID();
      const send = () =>
        path.startsWith("/v1/surveys")
          ? h.signedPost(path, surveyBody(tenantId))
          : postAuthed(h, path, tenantId);
      const first = await send();
      expect(first.status).not.toBe(429);
      expect(first.headers.get("x-ratelimit-limit")).toBe("2");
      expect(first.headers.get("x-ratelimit-remaining")).toBe("1");
      await send();
      const denied = await send();
      expect(denied.status).toBe(429);
      expect(await denied.json()).toEqual({ error: "rate_limited" });
      expect(denied.headers.get("x-ratelimit-limit")).toBe("2");
      expect(denied.headers.get("x-ratelimit-remaining")).toBe("0");
      expect(denied.headers.get("x-ratelimit-reset")).toMatch(/^\d+$/);
      expect(Number(denied.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
      expect(denied.headers.get("cache-control")).toBe("private, no-store");
    },
  );

  it("keeps impression traffic separate from promo reads and other tenants", async () => {
    const tenantId = randomUUID();
    const impression = () => postAuthed(h, "/v1/promos/impression", tenantId);
    await impression();
    await impression();
    const read = await postAuthed(h, "/v1/promos", tenantId);
    expect(read.headers.get("x-ratelimit-remaining")).toBe("1");
    const other = await postAuthed(h, "/v1/promos/impression", randomUUID());
    expect(other.headers.get("x-ratelimit-remaining")).toBe("1");
  });

  it("gives /v1/promos/leads its own limit of 10 and never double-counts /v1/promos", async () => {
    const tenantId = randomUUID();
    const statuses: number[] = [];
    const limits = new Set<string | null>();
    for (let i = 0; i < 11; i++) {
      const res = await postAuthed(h, "/v1/promos/leads", tenantId);
      statuses.push(res.status);
      limits.add(res.headers.get("x-ratelimit-limit"));
    }
    expect(limits).toEqual(new Set(["10"]));
    expect(statuses.slice(0, 10).every((s) => s !== 429)).toBe(true);
    expect(statuses[10]).toBe(429);
    // The promos bucket for the same verified tenant is untouched by those 11 lead posts.
    const promos = await postAuthed(h, "/v1/promos", tenantId);
    expect(promos.status).not.toBe(429);
    expect(promos.headers.get("x-ratelimit-limit")).toBe("2");
    expect(promos.headers.get("x-ratelimit-remaining")).toBe("1");
  });

  it("ignores spoofed X-Forwarded-For by default", async () => {
    const tenantId = randomUUID();
    await postAuthed(h, "/v1/offers", tenantId, { "x-forwarded-for": "1.1.1.1" });
    await postAuthed(h, "/v1/offers", tenantId, { "x-forwarded-for": "2.2.2.2" });
    const denied = await postAuthed(h, "/v1/offers", tenantId, { "x-forwarded-for": "3.3.3.3" });
    expect(denied.status).toBe(429);
  });

  it("does not rate limit GET reads or unrelated routes", async () => {
    for (let i = 0; i < 5; i++) {
      const res = await h.app.request("/health");
      expect(res.status).toBe(200);
      expect(res.headers.get("x-ratelimit-limit")).toBeNull();
    }
  });

  it("records denials and route-template requests in zero-PII telemetry", async () => {
    const text = telemetry.toPrometheusText();
    expect(text).toContain("/v1/offers");
    expect(text).toContain("/v1/promos/leads");
    expect(text).toMatch(/limited/);
    expect(text).not.toContain("1.1.1.1");
    const snap = telemetry.snapshot();
    const limited = Object.fromEntries(snap.rateLimitStats.map((r) => [r.route, r.limited]));
    expect(limited["/v1/offers/tenant"]).toBeGreaterThanOrEqual(2);
    expect(limited["/v1/promos/impression/tenant"]).toBe(1);
    expect(limited["/v1/promos/leads/tenant"]).toBe(1);
  });
});

describe("storefront rate limiting is keyed on verified tenants only", () => {
  it("does not let unauthenticated x-tenant-id spoofing drain a victim's authenticated bucket", async () => {
    const h = await createHarness({ resolveStorefrontSession, rateLimits: { offers: slow } });
    try {
      const victim = randomUUID();
      for (let i = 0; i < 8; i++) {
        const spoofed = await postJson(h, "/v1/offers", { "x-tenant-id": victim });
        expect(spoofed.status).toBe(401);
      }
      const first = await postAuthed(h, "/v1/offers", victim);
      expect(first.status).not.toBe(429);
      expect(first.headers.get("x-ratelimit-remaining")).toBe("1");
      expect((await postAuthed(h, "/v1/offers", victim)).status).not.toBe(429);
      expect((await postAuthed(h, "/v1/offers", victim)).status).toBe(429);
    } finally {
      await h.db.drop();
    }
  });

  it("keeps rotating unauthenticated tenant headers inside one pre-auth client bucket", async () => {
    const telemetry = new ConvertTelemetry();
    const h = await createHarness({
      telemetry,
      resolveStorefrontSession,
      rateLimits: { offers: slow },
    });
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 30; i++) {
        statuses.push((await postJson(h, "/v1/offers", { "x-tenant-id": randomUUID() })).status);
      }
      // Pre-auth budget is PRE_AUTH_BURST_MULTIPLIER x capacity for the single client key.
      expect(statuses.slice(0, 20).every((status) => status === 401)).toBe(true);
      expect(statuses.slice(20).every((status) => status === 429)).toBe(true);
      const snap = telemetry.snapshot();
      expect(snap.rateLimitStats.map((r) => r.route)).not.toContain("/v1/offers/tenant");
    } finally {
      await h.db.drop();
    }
  });
});

describe("rate-limit decision telemetry", () => {
  it("counts both allowed and limited decisions in Prometheus text", async () => {
    const fresh = new ConvertTelemetry();
    const h = await createHarness({
      telemetry: fresh,
      resolveStorefrontSession,
      rateLimits: { offers: { capacity: 2, refillPerSecond: 0.001 } },
    });
    try {
      const tenantId = randomUUID();
      expect((await postAuthed(h, "/v1/offers", tenantId)).status).not.toBe(429);
      expect((await postAuthed(h, "/v1/offers", tenantId)).status).not.toBe(429);
      expect((await postAuthed(h, "/v1/offers", tenantId)).status).toBe(429);
      const res = await h.app.request("/v1/metrics", { headers: bearer });
      const text = await res.text();
      expect(text).toContain('decision="allowed"} 2');
      expect(text).toContain('decision="limited"} 1');
    } finally {
      await h.db.drop();
    }
  });
});

describe("rateLimits: false", () => {
  it("bypasses limiting entirely", async () => {
    const h = await createHarness({ rateLimits: false });
    try {
      for (let i = 0; i < 80; i++) {
        const res = await postJson(h, "/v1/offers", { "x-archway-tenant-id": "burst" });
        expect(res.status).not.toBe(429);
        expect(res.headers.get("x-ratelimit-limit")).toBeNull();
      }
    } finally {
      await h.db.drop();
    }
  });
});

describe("telemetry middleware and GET /v1/metrics", () => {
  it("emits zero-PII log lines only when a log sink is supplied and guards metrics with admin auth", async () => {
    const lines: string[] = [];
    const h = await createHarness({ onTelemetryLog: (l) => lines.push(l) });
    try {
      await h.app.request("/health");
      await h.app.request("/v1/unknown/secret-looking-path-123");
      expect(lines.length).toBe(2);
      expect(JSON.parse(lines[0]!)).toMatchObject({
        event: "http_request",
        route: "/health",
        method: "GET",
        status: 200,
      });
      expect(lines.join("\n")).not.toContain("secret-looking-path-123");

      expect((await h.app.request("/v1/metrics")).status).toBe(401);
      const ok = await h.app.request("/v1/metrics", { headers: bearer });
      expect(ok.status).toBe(200);
      expect(ok.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
      expect(ok.headers.get("cache-control")).toBe("private, no-store");
      const body = await ok.text();
      expect(body).toContain("/health");
      expect(body).not.toContain("secret-looking-path-123");
    } finally {
      await h.db.drop();
    }
  });

  it("logs nothing when no sink is supplied", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const h = await createHarness();
    try {
      await h.app.request("/health");
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      await h.db.drop();
    }
  });
});

describe("snapshot cache invalidation on config changes", () => {
  let h: Harness;
  let tenantId: string;
  const cache = createTenantSnapshotCache<WorkspaceSnapshot>();
  const invalidate = vi.spyOn(cache, "invalidateTenant");
  const admin = (method: string, path: string, body: unknown) =>
    h.app.request(path, {
      method,
      headers: { ...bearer, ...json },
      body: JSON.stringify(body),
    });

  beforeAll(async () => {
    h = await createHarness({ snapshotCache: cache });
    tenantId = await h.provisionTenant("7001", false);
  });
  afterAll(async () => {
    await h.db.drop();
  });

  it("invalidates only on a committed live apply, not dry-run or no-op", async () => {
    const profile = makeSampleProfile();
    const dry = await admin("PUT", "/v1/config/apply", { tenantId, profile, dryRun: true });
    expect(dry.status).toBe(200);
    expect(invalidate).not.toHaveBeenCalled();

    const live = await admin("PUT", "/v1/config/apply", { tenantId, profile, force: true });
    expect(await live.json()).toMatchObject({ applied: true, noOp: false });
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenLastCalledWith(tenantId);

    const noOp = await admin("PUT", "/v1/config/apply", { tenantId, profile, force: true });
    expect(await noOp.json()).toMatchObject({ applied: false, noOp: true });
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it("invalidates after promote-winner commits, not when it is rejected", async () => {
    invalidate.mockClear();
    const profile = makeSampleProfile();
    await applyProfile(h.db.pool, tenantId, profile, { actor: "setup", force: true });
    const body = { tenantId, experimentKey: "exp_ty_monetize", winnerVariantKey: "upsell_v1" };
    // No exposures yet, so guardrails block the promotion.
    expect((await admin("POST", "/v1/experiments/promote-winner", body)).status).toBe(409);
    expect(invalidate).not.toHaveBeenCalled();

    await withTenantTransaction(h.db.pool, tenantId, async (client) => {
      await client.query(
        `insert into convert.experiment_exposures(workspace_id,experiment_key,variant_key,subject_token_hash,slot,converted_at)
         values ($1,'exp_ty_monetize','control','c1','thank_you_after_details',null)`,
        [tenantId],
      );
    });
    const promoted = await admin("POST", "/v1/experiments/promote-winner", {
      ...body,
      force: true,
    });
    expect(promoted.status).toBe(200);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenLastCalledWith(tenantId);
  });
});

describe("@archwayai/convert-host cross-estate sinks", () => {
  it("re-exports the sink factories and event schema from the package root", () => {
    expect(typeof host.createArchwayPixelSink).toBe("function");
    expect(typeof host.createArchwayCampaignsSink).toBe("function");
    expect(typeof host.createCompositeEventSink).toBe("function");
    expect(typeof host.ConvertSinkEventSchema.safeParse).toBe("function");
  });
});
