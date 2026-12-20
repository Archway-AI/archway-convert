import { createHmac, randomUUID } from "node:crypto";
import { Secret } from "@archwayai/convert-host";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createReplayGuard,
  createTenantProviderSecretResolver,
  deriveTenantProviderSecret,
  signPayload,
} from "../src/signature.ts";
import { bootConvertApiServer, parseRuntimeEnv } from "../src/runtime/index.ts";
import { createHarness, nowSeconds, PROVIDER_SECRET, type Harness } from "./support/harness.ts";

const offerPath = "/v1/post-purchase/offer";
const MASTER = new Secret("master-provider-secret-0123456789abcdef");
const tenantA = randomUUID();
const tenantB = randomUUID();
const purchase = (tenantId: string) => ({ tenantId, referenceId: randomUUID() });
const context = { cart: { currencyCode: "USD", subtotalCents: 1500, lines: [] } };
const body = (tenantId: string) => ({ ...purchase(tenantId), context });

describe("derived and explicit per-tenant provider secrets", () => {
  it("derives HMAC-SHA256(master, context + lowercase tenant) as 64 hex chars", () => {
    const derived = deriveTenantProviderSecret(MASTER, tenantA.toUpperCase());
    expect(derived.reveal()).toBe(
      createHmac("sha256", MASTER.reveal())
        .update(`archway-convert-provider-v1:${tenantA}`)
        .digest("hex"),
    );
    expect(derived.reveal()).toMatch(/^[0-9a-f]{64}$/);
    expect(deriveTenantProviderSecret(MASTER, tenantB).reveal()).not.toBe(derived.reveal());
    expect(() => deriveTenantProviderSecret(MASTER, "not-a-uuid")).toThrow();
    expect(() => deriveTenantProviderSecret(new Secret("short"), tenantA)).toThrow();
  });

  it("only derives when the fallback is explicitly enabled", async () => {
    const off = createTenantProviderSecretResolver({ masterSecret: MASTER });
    expect(await off(tenantA)).toBeNull();
    const on = createTenantProviderSecretResolver({ masterSecret: MASTER, deriveFallback: true });
    expect((await on(tenantA))?.reveal()).toBe(
      deriveTenantProviderSecret(MASTER, tenantA).reveal(),
    );
    expect(() => createTenantProviderSecretResolver({ deriveFallback: true })).toThrow();
  });

  it("prefers an explicit tenant secret over the derived one", async () => {
    const explicit = new Secret("explicit-tenant-a-secret-0123456789");
    const resolve = createTenantProviderSecretResolver({
      explicit: [[tenantA, explicit]],
      masterSecret: MASTER,
      deriveFallback: true,
    });
    expect(await resolve(tenantA)).toBe(explicit);
    expect((await resolve(tenantB))?.reveal()).toBe(
      deriveTenantProviderSecret(MASTER, tenantB).reveal(),
    );
  });
});

describe("per-tenant keys on the signed API", () => {
  const explicitA = new Secret("explicit-tenant-a-secret-0123456789");
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness({
      postPurchaseSigningKey: new Secret(randomUUID()),
      resolveProviderSecret: createTenantProviderSecretResolver({
        explicit: [[tenantA, explicitA]],
        masterSecret: MASTER,
        deriveFallback: true,
      }),
    });
  });
  afterAll(async () => h.db.drop());

  const post = (tenantId: string, secret: Secret, tenantHeader: string = tenantId) =>
    h.signedPost(offerPath, body(tenantId), { secret, tenantHeader });

  it("accepts each tenant's own key, explicit or derived", async () => {
    expect((await post(tenantA, explicitA)).status).toBe(200);
    expect((await post(tenantB, deriveTenantProviderSecret(MASTER, tenantB))).status).toBe(200);
  });

  it("refuses tenant A's key (explicit or derived) for tenant B", async () => {
    expect((await post(tenantB, explicitA)).status).toBe(401);
    expect((await post(tenantB, deriveTenantProviderSecret(MASTER, tenantA))).status).toBe(401);
    // Body naming another tenant than the signed header is refused even with a valid key.
    expect((await post(tenantB, explicitA, tenantA)).status).toBe(403);
  });

  it("makes the explicit key override the derived fallback", async () => {
    expect((await post(tenantA, deriveTenantProviderSecret(MASTER, tenantA))).status).toBe(401);
  });
});

describe("signed request replay protection", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness({
      dedupeReplays: true,
      postPurchaseSigningKey: new Secret(randomUUID()),
    });
  });
  afterAll(async () => h.db.drop());

  it("rejects an identical signed request replayed inside the window", async () => {
    const payload = body(tenantA);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const first = await h.signedPost(offerPath, payload, { timestamp });
    expect(first.status).toBe(200);
    const replay = await h.signedPost(offerPath, payload, { timestamp });
    expect(replay.status).toBe(401);
    expect(await replay.json()).toEqual({ error: "replayed_request" });
    // A different timestamp is a distinct request.
    const next = await h.signedPost(offerPath, payload, {
      timestamp: String(Number(timestamp) + 1),
    });
    expect(next.status).toBe(200);
  });

  it("bounds memory, sweeps expired entries and never evicts a live one", () => {
    const guard = createReplayGuard({ maxEntries: 3 });
    expect(guard.claim("a", "t1", 1_000, 0)).toBe("claimed");
    expect(guard.claim("a", "t1", 1_000, 1)).toBe("replay");
    expect(guard.claim("a", "t1", 2_000, 1_000)).toBe("claimed");
    // A late-expiring head must not shield expired entries behind it from the full sweep.
    const full = createReplayGuard({ maxEntries: 3 });
    expect(full.claim("late", "t1", 100_000, 0)).toBe("claimed");
    expect(full.claim("x", "t1", 10, 0)).toBe("claimed");
    expect(full.claim("y", "t1", 10, 0)).toBe("claimed");
    expect(full.claim("z", "t1", 100_000, 50)).toBe("claimed");
    expect(full.claim("late", "t1", 100_000, 51)).toBe("replay");
    // With only live entries a full window refuses new claims and still remembers every live one.
    const live = createReplayGuard({ maxEntries: 2 });
    for (const key of ["a", "b"]) expect(live.claim(key, "t1", 100_000, 0)).toBe("claimed");
    expect(live.claim("c", "t2", 100_000, 1)).toBe("capacity");
    expect(live.claim("a", "t1", 100_000, 2)).toBe("replay");
    expect(live.claim("b", "t1", 100_000, 3)).toBe("replay");
    expect(live.claim("c", "t2", 100_001, 100_000)).toBe("claimed");
  });

  it("caps each tenant inside the global window so one tenant cannot exhaust it", () => {
    const guard = createReplayGuard({ maxEntries: 10, maxPerTenant: 2 });
    expect(guard.claim("a1", "a", 100_000, 0)).toBe("claimed");
    expect(guard.claim("a2", "a", 100_000, 0)).toBe("claimed");
    expect(guard.claim("a3", "a", 100_000, 0)).toBe("capacity");
    expect(guard.claim("b1", "b", 100_000, 0)).toBe("claimed");
    expect(guard.claim("a1", "a", 100_000, 1)).toBe("replay");
    expect(guard.claim("a3", "a", 200_000, 100_000)).toBe("claimed");
    expect(() => createReplayGuard({ maxEntries: 0 })).toThrow(RangeError);
    expect(() => createReplayGuard({ maxPerTenant: 0 })).toThrow(RangeError);
  });

  it("keeps a replay rejected until the signed timestamp itself goes stale", async () => {
    let nowMs = 1_000_000;
    const clock = await createHarness({
      dedupeReplays: true,
      timestampToleranceSeconds: 300,
      postPurchaseSigningKey: new Secret(randomUUID()),
      now: () => new Date(nowMs),
    });
    try {
      const payload = body(tenantA);
      const send = async (atSeconds: number) => {
        nowMs = atSeconds * 1000;
        const res = await clock.signedPost(offerPath, payload, { timestamp: "1001" });
        return [res.status, ((await res.json()) as { error?: string }).error] as const;
      };
      expect((await send(1000))[0]).toBe(200);
      expect(await send(1001)).toEqual([401, "replayed_request"]);
      expect(await send(1301)).toEqual([401, "replayed_request"]);
      expect(await send(1302)).toEqual([401, "invalid_signature"]);
    } finally {
      await clock.db.drop();
    }
  });

  it("shares one replay key with and without a matching X-Archway-Tenant-Id", async () => {
    const payload = body(tenantA);
    const timestamp = String(Math.floor(Date.now() / 1000) + 11);
    const first = await h.signedPost(offerPath, payload, { timestamp });
    expect(first.status).toBe(200);
    const replay = await h.signedPost(offerPath, payload, { timestamp, tenantHeader: tenantA });
    expect(replay.status).toBe(401);
    expect(await replay.json()).toEqual({ error: "replayed_request" });
  });

  it("does not consume a Commerce replay slot on a body clientId/orgId mismatch", async () => {
    const tenant = await h.provisionTenant("98077", true);
    const timestamp = nowSeconds();
    const payload = {
      orgId: tenant,
      clientId: "other_client",
      slot: "thank_you_after_details",
      cartToken: "pub_commerce_replay_0",
      cartLines: [],
      subtotal: "10.00",
      countryCode: "US",
      currencyCode: "USD",
    };
    const send = (extra: Record<string, unknown> = {}) => {
      const rawBody = JSON.stringify({ ...payload, ...extra });
      return h.app.request("/v1/checkout-blocks/commerce-render", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-archway-timestamp": timestamp,
          "x-archway-signature": signPayload(PROVIDER_SECRET, rawBody, timestamp),
          "x-archway-org-id": tenant,
          "x-archway-client-id": "app_convert_pilot",
        },
        body: rawBody,
      });
    };
    for (let i = 0; i < 2; i++) {
      const res = await send();
      expect([res.status, ((await res.json()) as { error?: string }).error]).toEqual([
        403,
        "tenant_mismatch",
      ]);
    }
    const otherOrg = randomUUID();
    for (let i = 0; i < 2; i++) {
      const res = await send({ clientId: "app_convert_pilot", orgId: otherOrg });
      expect([res.status, ((await res.json()) as { error?: string }).error]).toEqual([
        403,
        "tenant_mismatch",
      ]);
    }
  });

  it("does not consume a claim on tenant mismatch and refuses the same signature on another endpoint", async () => {
    const payload = body(tenantA);
    const timestamp = String(Math.floor(Date.now() / 1000) + 7);
    const mismatch = await h.signedPost(offerPath, payload, {
      timestamp,
      tenantHeader: tenantB,
    });
    expect(mismatch.status).toBe(403);
    const spent = await h.signedPost(offerPath, payload, { timestamp });
    expect(spent.status).toBe(200);
    // A v1 signature does not cover the path, so the same signature on another signed route is a replay.
    const other = await h.signedPost("/v1/post-purchase/sign-changeset", payload, { timestamp });
    expect(other.status).toBe(401);
    expect(await other.json()).toEqual({ error: "replayed_request" });
  });
});

describe("GET /v1/metrics scope", () => {
  it("is for platform operators only", async () => {
    const tenantId = randomUUID();
    const scoped = new Secret("tenant-scoped-admin-token-0123456789");
    const all = new Secret("platform-admin-token-0123456789abcd");
    const h = await createHarness({
      resolveAdminSession: (token) =>
        token === scoped.reveal()
          ? { actor: "tenant", allowedTenantIds: [tenantId] }
          : token === all.reveal()
            ? { actor: "ops", allowedTenantIds: "all" }
            : null,
    });
    try {
      const get = (token: Secret) =>
        h.app.request("/v1/metrics", { headers: { authorization: `Bearer ${token.reveal()}` } });
      const denied = await get(scoped);
      expect(denied.status).toBe(403);
      expect(await denied.json()).toEqual({ error: "forbidden" });
      expect((await get(all)).status).toBe(200);
    } finally {
      await h.db.drop();
    }
  });
});

describe("runtime configuration hardening", () => {
  const base = {
    DATABASE_URL: "postgresql://localhost/test",
    CONVERT_SUBJECT_HASH_KEY: "s".repeat(32),
    CONVERT_PROVIDER_SECRET: "p".repeat(32),
    CONVERT_ADMIN_TOKEN: "a".repeat(32),
    CONVERT_ADMIN_TENANT_IDS: "all",
  };

  it("keeps the shared pilot mode by default and selects per_tenant and derived explicitly", async () => {
    const shared = parseRuntimeEnv(base);
    expect(shared.providerKeyMode).toBe("shared");
    expect(shared.providerSecret).toBeInstanceOf(Secret);
    expect(shared.resolveProviderSecret).toBeUndefined();

    const json = JSON.stringify({ [tenantA]: "x".repeat(20) });
    const { CONVERT_PROVIDER_SECRET: _omit, ...noShared } = base;
    const perTenant = parseRuntimeEnv({ ...noShared, CONVERT_TENANT_PROVIDER_SECRETS_JSON: json });
    expect(perTenant.providerKeyMode).toBe("per_tenant");
    expect(perTenant.providerSecret).toBeUndefined();
    expect(await perTenant.resolveProviderSecret!(tenantA)).toBeInstanceOf(Secret);
    expect(await perTenant.resolveProviderSecret!(tenantB)).toBeNull();

    const derived = parseRuntimeEnv({
      ...base,
      CONVERT_PROVIDER_KEY_MODE: "derived",
      CONVERT_TENANT_PROVIDER_SECRETS_JSON: json,
    });
    expect(derived.providerKeyMode).toBe("derived");
    expect((await derived.resolveProviderSecret!(tenantB))?.reveal()).toBe(
      deriveTenantProviderSecret(new Secret(base.CONVERT_PROVIDER_SECRET), tenantB).reveal(),
    );

    expect(() => parseRuntimeEnv({ ...noShared })).toThrow();
    expect(() =>
      parseRuntimeEnv({
        ...base,
        CONVERT_TENANT_PROVIDER_SECRETS_JSON: json,
        CONVERT_PROVIDER_KEY_MODE: "shared",
      }),
    ).toThrow();
    expect(() => parseRuntimeEnv({ ...base, CONVERT_TENANT_PROVIDER_SECRETS_JSON: "{" })).toThrow(
      "CONVERT_TENANT_PROVIDER_SECRETS_JSON",
    );
    expect(() => parseRuntimeEnv({ ...noShared, CONVERT_PROVIDER_KEY_MODE: "derived" })).toThrow();
  });

  it("requires 32-byte secrets in production", () => {
    const production = { ...base, NODE_ENV: "production" };
    expect(() => parseRuntimeEnv(production)).not.toThrow();
    for (const key of ["CONVERT_SUBJECT_HASH_KEY", "CONVERT_PROVIDER_SECRET"] as const) {
      expect(() => parseRuntimeEnv({ ...production, [key]: "w".repeat(20) })).toThrow(key);
      expect(() => parseRuntimeEnv({ ...base, [key]: "w".repeat(20) })).not.toThrow();
    }
    expect(() =>
      parseRuntimeEnv({ ...production, CONVERT_STOREFRONT_SESSION_SECRET: "w".repeat(20) }),
    ).toThrow("CONVERT_STOREFRONT_SESSION_SECRET");
    expect(() => parseRuntimeEnv({ ...production, CONVERT_ADMIN_TOKEN: "w".repeat(20) })).toThrow();
  });

  it("enforces the trimmed 32-byte floor on every production secret source", () => {
    const production = { ...base, NODE_ENV: "production" };
    const strong = "k".repeat(32);
    const weak = "w".repeat(20);
    const padded = `  ${weak}${" ".repeat(20)}  `;
    const commerce = {
      COMMERCE_ORG_ID: tenantA,
      COMMERCE_CLIENT_ID: "client-1",
      COMMERCE_SHOP_DOMAIN: "shop.example.com",
    };
    const leadTargets = (secret: string) =>
      JSON.stringify([
        { tenantId: tenantA, slotRef: "slot", url: "https://hooks.example.com/lead", secret },
      ]);
    const adminTokens = (token: string) =>
      JSON.stringify([{ token, actor: "ops", allowedTenantIds: "all" }]);
    const { CONVERT_ADMIN_TOKEN: _token, CONVERT_ADMIN_TENANT_IDS: _ids, ...noAdmin } = production;
    const { CONVERT_PROVIDER_SECRET: _provider, ...noProvider } = production;
    const cases: readonly [string, (secret: string) => Record<string, string>][] = [
      ["CONVERT_SUBJECT_HASH_KEY", (v) => ({ ...production, CONVERT_SUBJECT_HASH_KEY: v })],
      ["CONVERT_PROVIDER_SECRET", (v) => ({ ...production, CONVERT_PROVIDER_SECRET: v })],
      [
        "CONVERT_PROVIDER_SECRET",
        (v) => ({
          ...noProvider,
          CONVERT_TENANT_PROVIDER_SECRETS_JSON: JSON.stringify({ [tenantA]: v }),
        }),
      ],
      [
        "CONVERT_POST_PURCHASE_SIGNING_KEY",
        (v) => ({ ...production, CONVERT_POST_PURCHASE_SIGNING_KEY: v }),
      ],
      [
        "CONVERT_STOREFRONT_SESSION_SECRET",
        (v) => ({ ...production, CONVERT_STOREFRONT_SESSION_SECRET: v }),
      ],
      [
        "CONVERT_STOREFRONT_SESSION_PREVIOUS_SECRETS_JSON",
        (v) => ({
          ...production,
          CONVERT_STOREFRONT_SESSION_SECRET: strong,
          CONVERT_STOREFRONT_SESSION_PREVIOUS_SECRETS_JSON: JSON.stringify([strong, v]),
        }),
      ],
      [
        "COMMERCE_CLIENT_SECRET",
        (v) => ({ ...production, ...commerce, COMMERCE_CLIENT_SECRET: v }),
      ],
      [
        "CONVERT_LEAD_TARGETS_JSON",
        (v) => ({ ...production, CONVERT_LEAD_TARGETS_JSON: leadTargets(v) }),
      ],
      ["CONVERT_ADMIN_TOKEN", (v) => ({ ...production, CONVERT_ADMIN_TOKEN: v })],
      [
        "CONVERT_ADMIN_TOKENS_JSON",
        (v) => ({ ...noAdmin, CONVERT_ADMIN_TOKENS_JSON: adminTokens(v) }),
      ],
    ];
    for (const [key, build] of cases) {
      expect(() => parseRuntimeEnv(build(strong)), `${key} strong`).not.toThrow();
      if (!key.includes("ADMIN")) {
        // Admin bearer tokens must contain no whitespace at all; every other source is trimmed first.
        expect(() => parseRuntimeEnv(build(`  ${strong}  `)), `${key} padded strong`).not.toThrow();
      }
      expect(() => parseRuntimeEnv(build(weak)), `${key} weak`).toThrow();
      // Padding a 20-byte key never reaches the production floor.
      expect(() => parseRuntimeEnv(build(padded)), `${key} padded`).toThrow();
      // Outside production the 16-byte floor still applies.
      const lax = build(weak);
      expect(() => parseRuntimeEnv({ ...lax, NODE_ENV: "test" }), `${key} non-prod`).not.toThrow();
    }
  });

  it("requires TLS for a non-loopback production database unless explicitly relaxed", () => {
    const production = { ...base, NODE_ENV: "production" };
    const remote = "postgresql://db.internal.example/app";
    expect(() => parseRuntimeEnv({ ...production, DATABASE_URL: remote })).toThrow("sslmode");
    expect(() =>
      parseRuntimeEnv({ ...production, DATABASE_URL: `${remote}?sslmode=disable` }),
    ).toThrow("sslmode");
    for (const mode of ["require", "verify-ca", "verify-full"]) {
      expect(() =>
        parseRuntimeEnv({ ...production, DATABASE_URL: `${remote}?sslmode=${mode}` }),
      ).not.toThrow();
    }
    expect(() =>
      parseRuntimeEnv({
        ...production,
        DATABASE_URL: remote,
        CONVERT_DATABASE_SSL_OPTIONAL: "true",
      }),
    ).not.toThrow();
    expect(() =>
      parseRuntimeEnv({ ...production, DATABASE_URL: "postgresql://[::1]/app" }),
    ).not.toThrow();
    expect(() => parseRuntimeEnv({ ...base, DATABASE_URL: remote })).not.toThrow();
  });

  it("rejects ambiguous or redirected production database URLs", () => {
    const production = { ...base, NODE_ENV: "production" };
    const parse = (url: string) => parseRuntimeEnv({ ...production, DATABASE_URL: url });
    expect(() => parse("postgres://db.internal/app?sslmode=require&sslmode=disable")).toThrow(
      "Ambiguous sslmode",
    );
    expect(() => parse("postgres://db.internal/app?sslmode=require&SSLMODE=disable")).toThrow(
      "Ambiguous sslmode",
    );
    expect(() => parse("postgres://127.0.0.1/app?host=db.internal")).toThrow("sslmode");
    expect(() => parse("postgres://127.0.0.1/app?hostaddr=203.0.113.10")).toThrow("sslmode");
    expect(() => parse("postgres://127.0.0.1,db.internal/app")).toThrow("sslmode");
    expect(() =>
      parse("postgres://127.0.0.1/app?host=db.internal&sslmode=verify-full"),
    ).not.toThrow();
    expect(() => parse("postgres://[::1]/app")).not.toThrow();
    // pg-connection-string is case-sensitive: only exact lowercase key and value actually enable TLS.
    expect(() => parse("postgres://db.internal/app?SSLMODE=require")).toThrow("sslmode");
    expect(() => parse("postgres://db.internal/app?sslmode=REQUIRE")).toThrow("sslmode");
    expect(() => parse("postgres://db.internal/app?sslmode=require")).not.toThrow();
    expect(() => parse("postgres://db.internal/app?sslmode=verify-full")).not.toThrow();
  });

  it("enforces the production length floor on CONVERT_PROVIDER_SECRET even in per_tenant mode", () => {
    const json = JSON.stringify({ [tenantA]: "x".repeat(32) });
    const env = {
      ...base,
      NODE_ENV: "production",
      DATABASE_URL: "postgresql://localhost/test",
      CONVERT_PROVIDER_KEY_MODE: "per_tenant",
      CONVERT_TENANT_PROVIDER_SECRETS_JSON: json,
    };
    expect(() => parseRuntimeEnv({ ...env, CONVERT_PROVIDER_SECRET: "p".repeat(20) })).toThrow(
      "CONVERT_PROVIDER_SECRET",
    );
    expect(() =>
      parseRuntimeEnv({ ...env, CONVERT_PROVIDER_SECRET: "p".repeat(32) }),
    ).not.toThrow();
  });

  it("fails closed on an unbound host in production", async () => {
    await expect(bootConvertApiServer({ ...base, NODE_ENV: "production" })).rejects.toThrow(
      "Production startup requires a bound hostPort",
    );
  });
});
