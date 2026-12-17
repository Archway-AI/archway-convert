import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeProfileDigest } from "@archwayai/convert-config";
import {
  allowedTenantIds,
  resolveAdminSession,
  signAdminGatewayHeaders,
  type AdminSessionResult,
} from "../src/auth";
import { GET as overview } from "../src/app/api/analytics/overview/route";
import { GET as surveys } from "../src/app/api/surveys/summary/route";
import { POST as sampleSize } from "../src/app/api/analytics/sample-size/route";
import { POST as apply } from "../src/app/api/config/apply/route";
import { POST as plan } from "../src/app/api/config/plan/route";
import { POST as promote } from "../src/app/api/experiments/promote-winner/route";
import { loadConfigBaseline } from "../src/plan";
import { loadReport } from "../src/live-data";
import { sample } from "../src/sample";

const tenantA = "0b5e6f2c-1d1a-4c3e-9f7a-2b8c9d0e1f2a";
const tenantB = "7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f";
const unlisted = "11111111-2222-4333-8444-555555555555";
const secret = "s".repeat(32);
const bearer = "Bearer gateway-user-credential";
const now = Date.UTC(2026, 11, 17, 12, 0, 0);
const base = "https://api.example.org";

const env = (vars: Record<string, string | undefined>) => vars as NodeJS.ProcessEnv;
const headers = (extra: Record<string, string> = {}) =>
  new Headers({ authorization: bearer, ...extra });
const denied = (result: AdminSessionResult) => (result.ok ? null : [result.status, result.error]);

const report = (tenantId: string) => ({
  tenantId,
  days: 30,
  currencyCode: "USD",
  activeExperimentsCount: 0,
  incrementalRevenueCents: 0,
  surveyImpressions: 0,
  surveyResponses: 0,
  surveyResponseRate: null,
  experiments: [],
});
const get = (path: string, extra: Record<string, string> = {}) =>
  new Request(`https://admin.example.org${path}`, { headers: headers(extra) });
const post = (path: string, body: unknown, extra: Record<string, string> = {}) =>
  new Request(`https://admin.example.org${path}`, {
    method: "POST",
    headers: headers({ "content-type": "application/json", ...extra }),
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
const request = (body: unknown, extra: Record<string, string> = {}) =>
  post("/api/analytics/sample-size", body, extra);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("allowedTenantIds", () => {
  it("parses, lowercases and deduplicates the allowlist and default tenant", () => {
    expect(
      allowedTenantIds(
        env({
          CONVERT_TENANT_IDS: ` ${tenantA.toUpperCase()}, ${tenantB},${tenantA},`,
          CONVERT_TENANT_ID: tenantB.toUpperCase(),
        }),
      ),
    ).toEqual([tenantA, tenantB]);
    expect(allowedTenantIds(env({ CONVERT_TENANT_ID: tenantA }))).toEqual([tenantA]);
    expect(allowedTenantIds(env({}))).toEqual([]);
  });

  it("fails closed when any configured entry is malformed", () => {
    for (const bad of ["tenant-1", `${tenantA}0`, `{${tenantA}}`])
      expect(allowedTenantIds(env({ CONVERT_TENANT_IDS: `${tenantA},${bad}` }))).toEqual([]);
    expect(allowedTenantIds(env({ CONVERT_TENANT_IDS: tenantA, CONVERT_TENANT_ID: "x" }))).toEqual(
      [],
    );
  });
});

describe("resolveAdminSession", () => {
  const multi = env({ CONVERT_TENANT_IDS: `${tenantA},${tenantB}`, CONVERT_TENANT_ID: tenantA });

  it("selects the single-tenant default", () => {
    for (const vars of [
      { CONVERT_TENANT_ID: tenantA.toUpperCase() },
      { CONVERT_TENANT_IDS: tenantA },
    ])
      expect(resolveAdminSession(headers(), { env: env(vars) })).toEqual({
        ok: true,
        context: { authorization: bearer, tenantId: tenantA, verifiedGatewaySignature: false },
      });
  });

  it("selects an allowlisted tenant from the gateway header or query", () => {
    const viaHeader = resolveAdminSession(
      headers({ "x-archway-tenant-id": tenantB.toUpperCase() }),
      { env: multi },
    );
    expect(viaHeader.ok && viaHeader.context.tenantId).toBe(tenantB);
    const viaQuery = resolveAdminSession(headers(), { env: multi, requestedTenantId: tenantB });
    expect(viaQuery.ok && viaQuery.context.tenantId).toBe(tenantB);
    const both = resolveAdminSession(headers({ "x-archway-tenant-id": tenantB }), {
      env: multi,
      requestedTenantId: tenantB.toUpperCase(),
    });
    expect(both.ok && both.context.tenantId).toBe(tenantB);
  });

  it("rejects unlisted, malformed and mismatched tenants", () => {
    for (const tenant of [unlisted, "not-a-uuid", ""])
      expect(
        denied(resolveAdminSession(headers({ "x-archway-tenant-id": tenant }), { env: multi })),
      ).toEqual([403, "tenant_mismatch"]);
    expect(
      denied(resolveAdminSession(headers(), { env: multi, requestedTenantId: unlisted })),
    ).toEqual([403, "tenant_mismatch"]);
    expect(
      denied(
        resolveAdminSession(headers({ "x-archway-tenant-id": tenantA }), {
          env: multi,
          requestedTenantId: tenantB,
        }),
      ),
    ).toEqual([403, "tenant_mismatch"]);
  });

  it("requires a tenant when several are allowlisted without a default", () => {
    const vars = env({ CONVERT_TENANT_IDS: `${tenantA},${tenantB}` });
    expect(denied(resolveAdminSession(headers(), { env: vars }))).toEqual([403, "tenant_required"]);
  });

  it("requires exactly one bearer credential and a valid configuration", () => {
    const single = env({ CONVERT_TENANT_ID: tenantA });
    for (const authorization of ["", "Bearer ", "Bearer a b", "Basic abc", "bearer x"])
      expect(denied(resolveAdminSession(new Headers({ authorization }), { env: single }))).toEqual([
        401,
        "unauthorized",
      ]);
    expect(denied(resolveAdminSession(new Headers(), { env: single }))).toEqual([
      401,
      "unauthorized",
    ]);
    expect(denied(resolveAdminSession(headers(), { env: env({}) }))).toEqual([
      503,
      "api_unconfigured",
    ]);
  });

  it("sanitizes optional identity metadata", () => {
    const single = env({ CONVERT_TENANT_ID: tenantA });
    const ok = resolveAdminSession(
      headers({
        "x-archway-org-id": "org_1",
        "x-archway-actor-id": "user|42",
        "x-archway-role": "analyst",
      }),
      { env: single },
    );
    expect(ok.ok && ok.context).toMatchObject({
      orgId: "org_1",
      actorId: "user|42",
      role: "analyst",
    });
    for (const [header, value] of [
      ["x-archway-org-id", "a".repeat(129)],
      ["x-archway-actor-id", "user\tname"],
      ["x-archway-actor-id", "<script>"],
      ["x-archway-role", "Owner"],
    ] as const)
      expect(denied(resolveAdminSession(headers({ [header]: value }), { env: single }))).toEqual([
        401,
        "unauthorized",
      ]);
  });
});

describe("signed gateway attestation", () => {
  const vars = env({
    CONVERT_TENANT_IDS: `${tenantA},${tenantB}`,
    CONVERT_TENANT_ID: tenantA,
    CONVERT_ADMIN_GATEWAY_SECRET: secret,
  });
  const identity = { tenantId: tenantB, orgId: "org-9", actorId: "actor-7", role: "admin" };
  const signed = (overrides: Record<string, string> = {}, nowMs = now) =>
    headers({ ...signAdminGatewayHeaders({ secret, nowMs, ...identity }), ...overrides });

  it("accepts a fresh, valid signature", () => {
    const result = resolveAdminSession(signed(), { env: vars, nowMs: now + 299_000 });
    expect(result).toEqual({
      ok: true,
      context: { authorization: bearer, ...identity, verifiedGatewaySignature: true },
    });
    const bare = signed();
    bare.set(
      "x-archway-gateway-signature",
      bare.get("x-archway-gateway-signature")!.slice("sha256=".length).toUpperCase(),
    );
    expect(resolveAdminSession(bare, { env: vars, nowMs: now }).ok).toBe(true);

    // Dots inside identifiers cannot be re-partitioned across orgId and actorId boundaries.
    const dotted = signAdminGatewayHeaders({
      secret,
      tenantId: tenantA,
      orgId: "org.actor",
      nowMs: now,
    });
    const swapped = new Headers({
      authorization: bearer,
      ...dotted,
      "x-archway-org-id": "org",
      "x-archway-actor-id": "actor",
    });
    expect(denied(resolveAdminSession(swapped, { env: vars, nowMs: now }))).toEqual([
      401,
      "unauthorized",
    ]);
  });

  it("rejects missing, expired, future and malformed attestations", () => {
    const unsigned = headers({ "x-archway-tenant-id": tenantB });
    expect(denied(resolveAdminSession(unsigned, { env: vars, nowMs: now }))).toEqual([
      401,
      "unauthorized",
    ]);
    for (const nowMs of [now + 301_000, now - 301_000])
      expect(denied(resolveAdminSession(signed(), { env: vars, nowMs }))).toEqual([
        401,
        "unauthorized",
      ]);
    for (const override of [
      { "x-archway-gateway-timestamp": "1.5" },
      { "x-archway-gateway-signature": "sha256=zz" },
      { "x-archway-gateway-signature": "sha512=" + "a".repeat(64) },
    ])
      expect(denied(resolveAdminSession(signed(override), { env: vars, nowMs: now }))).toEqual([
        401,
        "unauthorized",
      ]);
  });

  it("rejects tampered tenant and identity claims", () => {
    for (const tampered of [
      { "x-archway-tenant-id": tenantA },
      { "x-archway-org-id": "org-1" },
      { "x-archway-actor-id": "actor-8" },
      { "x-archway-role": "owner" },
    ])
      expect(denied(resolveAdminSession(signed(tampered), { env: vars, nowMs: now }))).toEqual([
        401,
        "unauthorized",
      ]);
    const stripped = signed();
    stripped.delete("x-archway-role");
    expect(denied(resolveAdminSession(stripped, { env: vars, nowMs: now }))).toEqual([
      401,
      "unauthorized",
    ]);
    const otherSecret = headers(
      signAdminGatewayHeaders({ secret: "t".repeat(32), nowMs: now, ...identity }),
    );
    expect(denied(resolveAdminSession(otherSecret, { env: vars, nowMs: now }))).toEqual([
      401,
      "unauthorized",
    ]);
  });

  it("fails closed when the configured secret is too short", () => {
    const weak = env({ ...vars, CONVERT_ADMIN_GATEWAY_SECRET: "s".repeat(31) });
    expect(denied(resolveAdminSession(signed(), { env: weak, nowMs: now }))).toEqual([
      503,
      "api_unconfigured",
    ]);
  });

  it("never echoes the secret or bearer in errors", () => {
    const result = resolveAdminSession(signed({ "x-archway-role": "owner" }), { env: vars });
    expect(JSON.stringify(result)).not.toMatch(/gateway-user-credential|ssss/);
  });
});

describe("API routes honour the tenant allowlist and gateway attestation", () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("CONVERT_API_URL", base);
    vi.stubEnv("CONVERT_TENANT_IDS", `${tenantA},${tenantB}`);
    vi.stubEnv("CONVERT_TENANT_ID", tenantA);
    vi.stubEnv("CONVERT_CONFIG_APPLY_URL", undefined);
    vi.stubEnv("CONVERT_CONFIG_EXPORT_URL", undefined);
    vi.stubEnv("CONVERT_ADMIN_ORIGIN", undefined);
    vi.stubEnv("CONVERT_ADMIN_GATEWAY_SECRET", undefined);
  });

  it("reads analytics for the gateway-selected tenant and rejects unlisted tenants", async () => {
    fetchMock.mockResolvedValueOnce(Response.json(report(tenantB)));
    const ok = await overview(get("/api/analytics/overview", { "x-archway-tenant-id": tenantB }));
    expect(ok.status).toBe(200);
    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      `${base}/v1/analytics/overview?tenantId=${tenantB}&days=30`,
    );
    const rejected = await overview(
      get("/api/analytics/overview", { "x-archway-tenant-id": unlisted }),
    );
    expect(rejected.status).toBe(403);
    expect(await rejected.json()).toEqual({ error: "tenant_mismatch" });
    const crossed = await surveys(
      get(`/api/surveys/summary?tenantId=${tenantA}`, { "x-archway-tenant-id": tenantB }),
    );
    expect(crossed.status).toBe(403);
    vi.stubEnv("CONVERT_TENANT_ID", undefined);
    const required = await overview(get("/api/analytics/overview"));
    expect(await required.json()).toEqual({ error: "tenant_required" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects unsigned analytics and promotions once a gateway secret is configured", async () => {
    vi.stubEnv("CONVERT_ADMIN_GATEWAY_SECRET", secret);
    expect((await overview(get("/api/analytics/overview"))).status).toBe(401);
    const draft = { experimentKey: "pair", winnerVariantKey: "variant" };
    expect((await promote(post("/api/experiments/promote-winner", draft))).status).toBe(401);
    const tampered = {
      ...signAdminGatewayHeaders({ secret, tenantId: tenantB }),
      "x-archway-tenant-id": tenantA,
    };
    expect((await promote(post("/api/experiments/promote-winner", draft, tampered))).status).toBe(
      401,
    );
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockResolvedValueOnce(Response.json({ ...draft, status: "concluded" }));
    const signed = signAdminGatewayHeaders({ secret, tenantId: tenantB, role: "owner" });
    const ok = await promote(post("/api/experiments/promote-winner", draft, signed));
    expect(ok.status).toBe(200);
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]!.body))).toEqual({
      tenantId: tenantB,
      ...draft,
    });
    fetchMock.mockResolvedValueOnce(Response.json(report(tenantB)));
    expect((await overview(get("/api/analytics/overview", signed))).status).toBe(200);
  });

  it("binds config apply to the selected allowlisted tenant", async () => {
    vi.stubEnv("CONVERT_CONFIG_APPLY_URL", "https://config.example.org/v1/config/apply");
    const digest = "a".repeat(64);
    const draft = { profile: sample, expectedVersion: 1, expectedDigest: digest };
    const rejected = await apply(
      post("/api/config/apply", draft, { "x-archway-tenant-id": unlisted }),
    );
    expect(rejected.status).toBe(403);
    expect(await rejected.json()).toEqual({
      error: "You do not have permission to modify this tenant.",
    });
    fetchMock.mockResolvedValueOnce(
      Response.json({ applied: true, noOp: false, dryRun: false, version: 2, digest }),
    );
    const ok = await apply(post("/api/config/apply", draft, { "x-archway-tenant-id": tenantB }));
    expect(ok.status).toBe(200);
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]!.body))).toMatchObject({
      tenantId: tenantB,
    });
    vi.stubEnv("CONVERT_ADMIN_GATEWAY_SECRET", secret);
    expect((await apply(post("/api/config/apply", draft))).status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps config planning in preview and verifies live sessions", async () => {
    vi.stubEnv("CONVERT_API_URL", undefined);
    expect((await plan(post("/api/config/plan", sample))).status).toBe(200);
    vi.stubEnv("CONVERT_API_URL", base);
    vi.stubEnv("CONVERT_ADMIN_GATEWAY_SECRET", secret);
    expect((await plan(post("/api/config/plan", sample))).status).toBe(401);
    fetchMock.mockResolvedValueOnce(
      Response.json({
        tenantId: tenantB,
        version: 3,
        digest: computeProfileDigest(sample),
        profile: sample,
      }),
    );
    const signed = signAdminGatewayHeaders({ secret, tenantId: tenantB });
    const ok = await plan(post("/api/config/plan", sample, signed));
    expect(ok.status).toBe(200);
    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      `${base}/v1/config/export?tenantId=${tenantB}`,
    );
  });

  it("keeps bare-credential loaders working and accepts request headers", async () => {
    fetchMock.mockResolvedValueOnce(Response.json(report(tenantA)));
    expect((await loadReport("analytics/overview", bearer)).source).toBe("live");
    fetchMock.mockResolvedValueOnce(Response.json(report(tenantB)));
    const live = await loadReport(
      "analytics/overview",
      headers({ "x-archway-tenant-id": tenantB }),
    );
    expect(live.source === "live" && live.data.tenantId).toBe(tenantB);
    expect((await loadReport("analytics/overview", null)).source).toBe("error");
    const baseline = await loadConfigBaseline(headers({ "x-archway-tenant-id": unlisted }));
    expect(baseline.source).toBe("sample");
  });
});

describe("POST /api/analytics/sample-size", () => {
  const fetchMock = vi.fn<typeof fetch>();
  const input = { baselineRate: 0.1, mdeRelative: 0.1, dailyTraffic: 1000 };

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("CONVERT_API_URL", undefined);
    vi.stubEnv("CONVERT_TENANT_IDS", undefined);
    vi.stubEnv("CONVERT_TENANT_ID", tenantA);
    vi.stubEnv("CONVERT_ADMIN_ORIGIN", undefined);
    vi.stubEnv("CONVERT_ADMIN_GATEWAY_SECRET", undefined);
  });

  it("computes deterministically with the WASM kernel in preview", async () => {
    const first = await sampleSize(request(input));
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("private, no-store");
    const result = await first.json();
    expect(result).toEqual({
      controlExposures: expect.any(Number),
      treatmentExposures: expect.any(Number),
      totalExposures: expect.any(Number),
      estimatedDays: expect.any(Number),
    });
    expect(result.totalExposures).toBe(result.controlExposures + result.treatmentExposures);
    expect(await (await sampleSize(request(input))).json()).toEqual(result);
    const absolute = await sampleSize(request({ baselineRate: 0.1, mdeAbsolute: 0.02 }));
    expect(absolute.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects invalid, oversized and cross-origin requests", async () => {
    for (const body of [
      null,
      [],
      "{",
      {},
      { baselineRate: 0.1 },
      { ...input, mdeAbsolute: 0.01 },
      { ...input, tenantId: tenantA },
      { ...input, extra: 1 },
      { ...input, baselineRate: 0 },
      { ...input, baselineRate: 1 },
      { ...input, baselineRate: "0.1" },
      { ...input, mdeRelative: -0.1 },
      { ...input, mdeRelative: 9 },
      { ...input, alpha: 0.9 },
      { ...input, power: 0.5 },
      { ...input, controlWeight: 0 },
      { ...input, dailyTraffic: 1.5 },
      { ...input, dailyTraffic: null },
    ]) {
      const response = await sampleSize(request(body));
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid_request" });
      expect(response.headers.get("cache-control")).toBe("private, no-store");
    }
    const big = await sampleSize(request({ ...input, pad: "x".repeat(5000) }));
    expect(big.status).toBe(413);
    expect(big.headers.get("cache-control")).toBe("private, no-store");
    const crossed = await sampleSize(request(input, { origin: "https://evil.example" }));
    expect(crossed.status).toBe(403);
    expect(crossed.headers.get("cache-control")).toBe("private, no-store");
  });

  it("proxies to apps/api for the verified tenant when live", async () => {
    vi.stubEnv("CONVERT_API_URL", base + "/");
    vi.stubEnv("CONVERT_TENANT_IDS", `${tenantA},${tenantB}`);
    const upstream = { controlExposures: 10, treatmentExposures: 10, totalExposures: 20 };
    fetchMock.mockResolvedValueOnce(Response.json({ ...upstream, secret: "leak" }));
    const ok = await sampleSize(request(input, { "x-archway-tenant-id": tenantB }));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual(upstream);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`${base}/v1/analytics/sample-size`);
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    expect(new Headers(init!.headers).get("authorization")).toBe(bearer);
    expect(JSON.parse(String(init!.body))).toEqual({ tenantId: tenantB, ...input });

    fetchMock.mockResolvedValueOnce(Response.json({ ...upstream, totalExposures: -1 }));
    expect((await sampleSize(request(input))).status).toBe(502);
    fetchMock.mockResolvedValueOnce(Response.json({ error: "forbidden" }, { status: 403 }));
    expect(await (await sampleSize(request(input))).json()).toEqual({ error: "forbidden" });
    fetchMock.mockResolvedValueOnce(new Response("boom", { status: 500 }));
    expect((await sampleSize(request(input))).status).toBe(502);
    fetchMock.mockRejectedValueOnce(new Error("network"));
    expect((await sampleSize(request(input))).status).toBe(502);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it("fails closed on live sessions before reading the body", async () => {
    vi.stubEnv("CONVERT_API_URL", base);
    expect((await sampleSize(request(input, { authorization: "" }))).status).toBe(401);
    expect((await sampleSize(request(input, { "x-archway-tenant-id": unlisted }))).status).toBe(
      403,
    );
    vi.stubEnv("CONVERT_ADMIN_GATEWAY_SECRET", secret);
    expect((await sampleSize(request(input))).status).toBe(401);
    vi.stubEnv("CONVERT_TENANT_ID", "bad");
    expect((await sampleSize(request(input))).status).toBe(503);
    vi.stubEnv("CONVERT_API_URL", "http://169.254.169.254");
    expect((await sampleSize(request(input))).status).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
