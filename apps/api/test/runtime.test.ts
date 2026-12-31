import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { signShopifyWebhook, signStorefrontSessionToken } from "../src/index.ts";
import { createSignedStorefrontSessionResolver } from "../src/storefront-auth.ts";
import { provisionTenant, withTenantTransaction } from "@archwayai/convert-db";
import {
  createFetchRouter,
  Secret,
  SHOPIFY_ADMIN_API_VERSION,
  SHOPIFY_SHELL_CATALOG_PATH,
  signShopifyShellCatalogRequest,
  startExportSurveyResponses,
  startRebuildCopurchaseMatrix,
} from "@archwayai/convert-host";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createTestDb, type TestDb } from "../../../packages/db/test/support/db.ts";
import {
  bootConvertApiServer,
  bootConvertWorker,
  createShopifyRuntimeAdapters,
  parseRuntimeEnv,
  SHOPIFY_REQUIRED_SCOPES,
  summarizeRuntimeConfig,
  SUPPORTED_SHOPIFY_API_VERSION,
} from "../src/runtime/index.ts";

const required = {
  DATABASE_URL: "postgresql://localhost/test",
  CONVERT_SUBJECT_HASH_KEY: randomUUID(),
  CONVERT_PROVIDER_SECRET: randomUUID(),
};
const env = {
  ...required,
  CONVERT_ADMIN_TOKEN: randomUUID(),
  CONVERT_ADMIN_TENANT_IDS: "all",
};

function parseAdmins(entries: unknown[]) {
  return parseRuntimeEnv({ ...required, CONVERT_ADMIN_TOKENS_JSON: JSON.stringify(entries) });
}

function parseTargets(entries: unknown[]) {
  return parseRuntimeEnv({ ...env, CONVERT_LEAD_TARGETS_JSON: JSON.stringify(entries) });
}

describe("standalone runtime configuration", () => {
  it("wraps keys, defaults the admin actor and exposes only operational settings", async () => {
    const config = parseRuntimeEnv(env);
    expect(config.subjectHashKey).toBeInstanceOf(Secret);
    expect(config.providerSecret).toBeInstanceOf(Secret);
    expect(await config.resolveAdminSession!(env.CONVERT_ADMIN_TOKEN)).toEqual({
      actor: "admin",
      allowedTenantIds: "all",
    });
    expect(summarizeRuntimeConfig(config)).toStrictEqual({
      host: "127.0.0.1",
      port: 4420,
      pgPoolMax: 10,
      renderTimeoutMs: undefined,
      workerPollMs: 1000,
      workerConcurrency: 4,
      workerMaxPerTenantConcurrency: undefined,
      postPurchaseRetentionDays: 30,
      postPurchaseSweepIntervalMs: 3_600_000,
      runMigrations: false,
      providerKeyMode: "shared",
      approvalSigningEnabled: false,
      mcpAllowedOrigins: 0,
      commerceEnabled: false,
      shopifyEnabled: false,
      shopifyAdminSessionAuthEnabled: false,
      shopifyShellBridgeEnabled: false,
      shopifyCatalogBridgeEnabled: false,
      hostedSurveysEnabled: false,
      quizzesEnabled: false,
      snapshotListenEnabled: false,
      snapshotListenDirectUrlConfigured: false,
      snapshotProbeTtlMs: 30_000,
    });
  });

  it("parses agent actor kinds and exact scopes fail-closed", async () => {
    const tenantId = randomUUID();
    const agent = {
      token: randomUUID(),
      actor: "agent:claude",
      allowedTenantIds: [tenantId],
      actorKind: "agent",
      scopes: ["config:read"],
    };
    const config = parseAdmins([agent]);
    expect(await config.resolveAdminSession!(agent.token)).toEqual({
      actor: "agent:claude",
      allowedTenantIds: [tenantId],
      actorKind: "agent",
      scopes: ["config:read"],
    });
    for (const bad of [
      { actorKind: "robot" },
      { scopes: ["config:admin"] },
      { scopes: [] },
      { scopes: ["config:read", "config:read"] },
      { scopes: "config:read" },
    ]) {
      expect(() => parseAdmins([{ ...agent, ...bad }]), JSON.stringify(bad)).toThrow(
        /CONVERT_ADMIN_TOKENS_JSON/,
      );
    }
  });

  it("validates the approval signing key and MCP allowed origins", () => {
    const strong = "approval-signing-key-0123456789abcdef";
    const config = parseRuntimeEnv({
      ...env,
      CONVERT_APPROVAL_SIGNING_KEY: strong,
      CONVERT_MCP_ALLOWED_ORIGINS: "https://console.archway.example, https://admin.example:8443",
    });
    expect(config.approvalSigningKey).toBeInstanceOf(Secret);
    expect(config.approvalSigningKey!.reveal()).toBe(strong);
    expect(config.mcpAllowedOrigins).toEqual([
      "https://console.archway.example",
      "https://admin.example:8443",
    ]);
    expect(parseRuntimeEnv(env).mcpAllowedOrigins).toEqual([]);
    expect(() => parseRuntimeEnv({ ...env, CONVERT_APPROVAL_SIGNING_KEY: "short" })).toThrow(
      /CONVERT_APPROVAL_SIGNING_KEY/,
    );
    for (const origins of [
      "http://console.archway.example",
      "https://console.archway.example/",
      "https://console.archway.example/path",
      "*",
      "null",
    ]) {
      expect(
        () => parseRuntimeEnv({ ...env, CONVERT_MCP_ALLOWED_ORIGINS: origins }),
        origins,
      ).toThrow(/CONVERT_MCP_ALLOWED_ORIGINS/);
    }
    expect(() =>
      parseRuntimeEnv({
        ...env,
        NODE_ENV: "production",
        DATABASE_URL: "postgresql://localhost/test",
        CONVERT_SUBJECT_HASH_KEY: "s".repeat(32),
        CONVERT_PROVIDER_SECRET: "p".repeat(32),
        CONVERT_ADMIN_TOKEN: "a".repeat(32),
        CONVERT_APPROVAL_SIGNING_KEY: "k".repeat(20),
      }),
    ).toThrow(/CONVERT_APPROVAL_SIGNING_KEY/);
  });

  it("validates all JSON principals before accepting a token", async () => {
    const tenantId = randomUUID();
    const first = { token: randomUUID(), actor: "reader", allowedTenantIds: [tenantId] };
    const second = { token: randomUUID(), actor: "operator", allowedTenantIds: "all" };
    const config = parseAdmins([first, second]);
    expect(await config.resolveAdminSession!(first.token)).toEqual({
      actor: first.actor,
      allowedTenantIds: [tenantId],
    });
    expect(await config.resolveAdminSession!(second.token)).toEqual({
      actor: second.actor,
      allowedTenantIds: "all",
    });
    expect(await config.resolveAdminSession!(randomUUID())).toBeNull();
    expect(() => parseAdmins([])).toThrow();
    expect(() => parseAdmins([first, { ...second, token: "short" }])).toThrow();
    expect(() => parseAdmins([first, first])).toThrow();
  });

  describe("Console OIDC flag", () => {
    const oidc = {
      NODE_ENV: "test",
      CONSOLE_OIDC_ENABLED: "true",
      CONSOLE_OIDC_ISSUER: "http://127.0.0.1:4555",
      CONSOLE_OIDC_AUDIENCE: "https://convert.example.test/api",
      CONSOLE_OIDC_CLIENT_ID: "convert-api",
      CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify([
        { orgId: "org_1", storeId: "store_1", tenantId: randomUUID() },
      ]),
    };

    it("keeps static tokens when the flag is unset, empty or false", async () => {
      for (const flag of [undefined, "", "false"]) {
        const config = parseRuntimeEnv({ ...env, CONSOLE_OIDC_ENABLED: flag });
        expect(await config.resolveAdminSession!(env.CONVERT_ADMIN_TOKEN)).toEqual({
          actor: "admin",
          allowedTenantIds: "all",
        });
      }
    });

    it("fails startup on a malformed flag", () => {
      for (const flag of ["TRUE", "1", "yes", " true"]) {
        expect(() => parseRuntimeEnv({ ...env, CONSOLE_OIDC_ENABLED: flag })).toThrow(
          "Invalid CONSOLE_OIDC_ENABLED",
        );
      }
    });

    it("fails startup when the flag is on with malformed OIDC settings", () => {
      for (const bad of [
        { CONSOLE_OIDC_ISSUER: "https://console.example.test/" },
        { CONSOLE_OIDC_AUDIENCE: undefined },
        { CONSOLE_OIDC_CLIENT_ID: "" },
        { CONSOLE_OIDC_STORE_BINDINGS_JSON: "[]" },
        { NODE_ENV: "production" },
      ]) {
        expect(() => parseRuntimeEnv({ ...required, ...oidc, ...bad })).toThrow(
          "Invalid CONSOLE_OIDC configuration",
        );
      }
    });

    it("boots config without static tokens and refuses to mix them, never falling back", async () => {
      const config = parseRuntimeEnv({ ...required, ...oidc });
      expect(await config.resolveAdminSession!(env.CONVERT_ADMIN_TOKEN)).toMatchObject({
        kind: "denied",
        status: 401,
      });
      expect(() =>
        parseRuntimeEnv({ ...required, ...oidc, CONVERT_ADMIN_TOKEN: randomUUID() }),
      ).toThrow("cannot be combined");
      expect(() =>
        parseRuntimeEnv({ ...required, ...oidc, CONVERT_ADMIN_TOKENS_JSON: "[]" }),
      ).toThrow("cannot be combined");
    });
  });

  it("resolves each lead endpoint only for its tenant and slot, without logging credentials", async () => {
    const target = {
      tenantId: randomUUID(),
      slotRef: "slot:leads",
      url: "https://campaigns.example/hook",
      secret: randomUUID(),
    };
    const config = parseTargets([target]);
    expect((await config.resolveLeadWebhookTarget?.(target))?.url).toBe(target.url);
    expect(
      await config.resolveLeadWebhookTarget?.({ ...target, tenantId: randomUUID() }),
    ).toBeNull();
    expect(
      await config.resolveLeadWebhookTarget?.({ ...target, slotRef: "slot:other" }),
    ).toBeNull();
    expect(JSON.stringify(summarizeRuntimeConfig(config))).not.toContain(target.secret);
    expect(() => parseTargets([target, target])).toThrow(/^Invalid CONVERT_LEAD_TARGETS_JSON$/);
    expect(() => parseTargets([{ ...target, url: "https://localhost" }])).toThrow(
      /^Invalid CONVERT_LEAD_TARGETS_JSON$/,
    );
  });

  it("rejects missing, blank and weak secrets without quoting inputs", () => {
    for (const key of [
      "CONVERT_SUBJECT_HASH_KEY",
      "CONVERT_PROVIDER_SECRET",
      "CONVERT_ADMIN_TOKEN",
    ]) {
      for (const value of [undefined, " ".repeat(20), "weak-canary"]) {
        const parse = () => parseRuntimeEnv({ ...env, [key]: value });
        expect(parse).toThrow();
        expect(parse).not.toThrow(/weak-canary/);
      }
    }
    expect(() =>
      parseRuntimeEnv({ ...required, CONVERT_ADMIN_TOKENS_JSON: "malformed-canary" }),
    ).toThrow(/^Invalid CONVERT_ADMIN_TOKENS_JSON$/);
  });

  describe("CONVERT_STOREFRONT_SESSION_PREVIOUS_SECRETS_JSON", () => {
    const active = "active-storefront-secret-0123456789-abcdef";
    const previous = "previous-storefront-secret-0123456789-abc";
    const parsePrevious = (value: string, withActive = true) =>
      parseRuntimeEnv({
        ...env,
        ...(withActive ? { CONVERT_STOREFRONT_SESSION_SECRET: active } : {}),
        CONVERT_STOREFRONT_SESSION_PREVIOUS_SECRETS_JSON: value,
      });
    const invalid = /^Invalid CONVERT_STOREFRONT_SESSION_PREVIOUS_SECRETS_JSON$/;

    it("parses a valid array of strong secrets and defaults to none", () => {
      const config = parsePrevious(JSON.stringify([previous]));
      expect(config.storefrontSessionPreviousSecrets).toHaveLength(1);
      expect(config.storefrontSessionPreviousSecrets?.[0]).toBeInstanceOf(Secret);
      expect(parseRuntimeEnv(env).storefrontSessionPreviousSecrets).toBeUndefined();
    });

    it("rejects malformed JSON, non-arrays, non-string elements and short secrets without echoing input", () => {
      for (const value of [
        "{not-json-canary",
        JSON.stringify({ secrets: [previous] }),
        JSON.stringify(previous),
        JSON.stringify([]),
        JSON.stringify([previous, 42]),
        JSON.stringify([null]),
        JSON.stringify(["short-canary-12"]),
        JSON.stringify([previous, "x".repeat(15)]),
      ]) {
        const parse = () => parsePrevious(value);
        expect(parse, value).toThrow(invalid);
        expect(parse).not.toThrow(/canary/);
      }
    });

    it("requires the active storefront session secret", () => {
      expect(() => parsePrevious(JSON.stringify([previous]), false)).toThrow(
        /requires CONVERT_STOREFRONT_SESSION_SECRET/,
      );
    });

    it("accepts tokens signed by the active and previous secrets and rejects unknown ones", () => {
      const config = parsePrevious(JSON.stringify([previous]));
      const resolve = createSignedStorefrontSessionResolver({
        secret: config.storefrontSessionSecret!,
        previousSecrets: config.storefrontSessionPreviousSecrets,
      });
      const tenantId = randomUUID();
      const request = (secretValue: string) =>
        new Request("https://convert.test/v1/promos/leads", {
          headers: {
            authorization: `Bearer ${signStorefrontSessionToken(new Secret(secretValue), { tenantId })}`,
          },
        });
      expect(resolve(request(active))).toEqual({ tenantId });
      expect(resolve(request(previous))).toEqual({ tenantId });
      expect(resolve(request("unknown-storefront-secret-0123456789-xyz"))).toBeNull();
    });
  });

  describe("SHOPIFY_* binding", () => {
    const shopify = {
      SHOPIFY_API_KEY: "shopify-client-id",
      SHOPIFY_APP_SECRET: "shopify-app-secret-" + "s".repeat(32),
      SHOPIFY_APP_ORIGIN: "https://convert.archway.test",
    };
    const prodBase = {
      ...env,
      NODE_ENV: "production",
      DATABASE_URL: "postgresql://db.internal/convert?sslmode=verify-full",
      CONVERT_SUBJECT_HASH_KEY: "k".repeat(32),
      CONVERT_PROVIDER_SECRET: "p".repeat(32),
      CONVERT_ADMIN_TOKEN: "a".repeat(32),
    };

    it("is off with no SHOPIFY_* key and parses a complete binding with defaults", () => {
      expect(parseRuntimeEnv(env).shopify).toBeUndefined();
      const config = parseRuntimeEnv({ ...env, ...shopify });
      expect(config.shopify).toMatchObject({
        apiKey: "shopify-client-id",
        appOrigin: "https://convert.archway.test",
        apiVersion: "2026-10",
        scopes: SHOPIFY_REQUIRED_SCOPES,
      });
      expect(config.shopify?.appSecret).toBeInstanceOf(Secret);
      const summary = summarizeRuntimeConfig(config);
      expect(summary.shopifyEnabled).toBe(true);
      expect(JSON.stringify(summary)).not.toContain(shopify.SHOPIFY_APP_SECRET);
      expect(SHOPIFY_REQUIRED_SCOPES).toEqual([
        "read_products",
        "read_orders",
        "write_orders",
        "read_discounts",
        "write_discounts",
        "write_cart_transforms",
      ]);
    });

    it("accepts the supported explicit version, extra scopes and a trailing slash origin", () => {
      const config = parseRuntimeEnv({
        ...env,
        ...shopify,
        SHOPIFY_APP_ORIGIN: "https://convert.archway.test/",
        SHOPIFY_API_VERSION: "2026-10",
        SHOPIFY_SCOPES: [...SHOPIFY_REQUIRED_SCOPES, "read_customers"].join(", "),
      });
      expect(config.shopify?.appOrigin).toBe("https://convert.archway.test");
      expect(config.shopify?.apiVersion).toBe(SUPPORTED_SHOPIFY_API_VERSION);
      expect(config.shopify?.scopes).toContain("read_customers");
    });

    it("pins the API version to the one host-kit actually sends", () => {
      expect(SUPPORTED_SHOPIFY_API_VERSION).toBe("2026-10");
      expect(SHOPIFY_ADMIN_API_VERSION).toBe(SUPPORTED_SHOPIFY_API_VERSION);
      expect(parseRuntimeEnv({ ...env, ...shopify }).shopify?.apiVersion).toBe(
        SUPPORTED_SHOPIFY_API_VERSION,
      );
    });

    it.each([
      ["a missing key", { SHOPIFY_API_KEY: undefined }],
      ["a missing secret", { SHOPIFY_APP_SECRET: undefined }],
      ["a missing origin", { SHOPIFY_APP_ORIGIN: undefined }],
      [
        "a lone optional key",
        {
          SHOPIFY_API_KEY: undefined,
          SHOPIFY_APP_SECRET: undefined,
          SHOPIFY_APP_ORIGIN: undefined,
          SHOPIFY_API_VERSION: "2026-10",
        },
      ],
      ["a weak secret", { SHOPIFY_APP_SECRET: "weak-canary" }],
      ["a control char key", { SHOPIFY_API_KEY: "a\u0007b" }],
      ["an over-long key", { SHOPIFY_API_KEY: "k".repeat(257) }],
      ["an http origin", { SHOPIFY_APP_ORIGIN: "http://convert.archway.test" }],
      ["an origin with a path", { SHOPIFY_APP_ORIGIN: "https://convert.archway.test/app" }],
      ["an origin with a query", { SHOPIFY_APP_ORIGIN: "https://convert.archway.test?x=1" }],
      ["an origin with a hash", { SHOPIFY_APP_ORIGIN: "https://convert.archway.test#x" }],
      ["an origin with userinfo", { SHOPIFY_APP_ORIGIN: "https://user:pw@convert.archway.test" }],
      ["a bad version", { SHOPIFY_API_VERSION: "2026-10-01" }],
      ["a newer version host-kit does not send", { SHOPIFY_API_VERSION: "2027-01" }],
      ["an older version host-kit does not send", { SHOPIFY_API_VERSION: "2026-07" }],
      ["an unstable version", { SHOPIFY_API_VERSION: "unstable" }],
      ["an empty version", { SHOPIFY_API_VERSION: "" }],
      ["scopes missing a required one", { SHOPIFY_SCOPES: "read_products,read_orders" }],
      ["malformed scopes", { SHOPIFY_SCOPES: SHOPIFY_REQUIRED_SCOPES.join(",") + ",Bad Scope" }],
    ])("rejects %s without quoting inputs", (_label, overrides) => {
      const parse = () => parseRuntimeEnv({ ...env, ...shopify, ...overrides });
      expect(parse).toThrow(/^Incomplete or invalid SHOPIFY binding$/);
      expect(parse).not.toThrow(/canary/);
    });

    it("allows loopback http only outside production and enforces the 32-byte secret floor", () => {
      for (const origin of ["http://127.0.0.1:3000", "http://localhost:3000"]) {
        expect(
          parseRuntimeEnv({ ...env, ...shopify, SHOPIFY_APP_ORIGIN: origin }).shopify?.appOrigin,
        ).toBe(origin);
        expect(() =>
          parseRuntimeEnv({ ...prodBase, ...shopify, SHOPIFY_APP_ORIGIN: origin }),
        ).toThrow(/SHOPIFY binding/);
      }
      expect(parseRuntimeEnv({ ...prodBase, ...shopify }).shopify).toBeDefined();
      expect(() =>
        parseRuntimeEnv({ ...prodBase, ...shopify, SHOPIFY_APP_SECRET: "x".repeat(20) }),
      ).toThrow(/SHOPIFY_APP_SECRET must be at least 32 bytes in production/);
    });

    it("refuses to compose adapters for an unsupported API version", () => {
      const config = parseRuntimeEnv({ ...env, ...shopify });
      expect(() =>
        createShopifyRuntimeAdapters({
          shopify: { ...config.shopify!, apiVersion: "2027-01" as never },
          router: createFetchRouter(),
        } as never),
      ).toThrow(/^Shopify API version must be 2026-10$/);
    });

    it("composes the Shopify adapters without a network call or a leaked secret", async () => {
      const config = parseRuntimeEnv({ ...env, ...shopify });
      const unused = new Proxy(
        {},
        {
          get() {
            throw new Error("store not expected in this test");
          },
        },
      ) as never;
      let lookups = 0;
      const adapters = createShopifyRuntimeAdapters({
        pool: unused,
        shopify: config.shopify!,
        subjectHashKey: config.subjectHashKey,
        custody: { get: async () => undefined } as never,
        states: unused,
        tenants: unused,
        deliveries: unused,
        replays: unused,
        resolveShopGrant: async (tenantId) => {
          lookups++;
          return tenantId === "known"
            ? ({ shop: "shop-a.myshopify.com", grant: {} } as never)
            : undefined;
        },
        resolveTenantId: async () => undefined,
        analytics: async () => {},
        sessionId: () => undefined,
        priorState: async () => ({ kind: "none" }) as never,
        onLifecycleRefused: async () => {},
        router: createFetchRouter(),
        admin: async () => {
          throw new Error("no network");
        },
      });
      expect(config.shopify!.apiVersion).toBe(SUPPORTED_SHOPIFY_API_VERSION);
      expect(adapters.host.id).toBe("shopify");
      expect(adapters.host.scopes).toEqual(SHOPIFY_REQUIRED_SCOPES);
      expect(adapters.host.appOrigin).toBe("https://convert.archway.test");
      expect(typeof adapters.webhooks.shopifyReceiver).toBe("object");
      await expect(
        adapters.reconcileFunctions({ tenantId: "unknown", profile: { blocks: [] }, dryRun: true }),
      ).rejects.toMatchObject({ reason: "unknown_tenant" });
      await expect(
        adapters.reconcileFunctions({ tenantId: "known", profile: { blocks: [] }, dryRun: true }),
      ).rejects.toMatchObject({ reason: "no_token" });
      expect(lookups).toBe(3);
      const start = await adapters.oauthHandler.start(
        new Request("https://convert.archway.test/oauth/start"),
      );
      expect(start.status).toBe(401);
      expect(JSON.stringify(adapters.host)).not.toContain(shopify.SHOPIFY_APP_SECRET);
    });
  });

  it("parses the post-purchase retention settings and reports them in the summary", () => {
    for (const [days, interval] of [
      ["1", "0"],
      ["365", "60000"],
      ["7", "86400000"],
    ] as const) {
      const config = parseRuntimeEnv({
        ...env,
        CONVERT_POST_PURCHASE_RETENTION_DAYS: days,
        CONVERT_POST_PURCHASE_SWEEP_INTERVAL_MS: interval,
      });
      expect(summarizeRuntimeConfig(config)).toMatchObject({
        postPurchaseRetentionDays: Number(days),
        postPurchaseSweepIntervalMs: Number(interval),
      });
    }
  });

  it.each([
    ["DATABASE_URL", "https://localhost/test"],
    ["CONVERT_STOREFRONT_SESSION_SECRET", "weak-canary"],
    ["CONVERT_LEAD_TARGETS_JSON", "invalid"],
    ["CONVERT_ADMIN_TENANT_IDS", "invalid"],
    ["CONVERT_ADMIN_TOKENS_JSON", "[]"],
    ["PORT", "65536"],
    ["PG_POOL_MAX", "0"],
    ["CONVERT_RENDER_TIMEOUT_MS", "801"],
    ["CONVERT_WORKER_CONCURRENCY", "33"],
    ["CONVERT_WORKER_MAX_PER_TENANT_CONCURRENCY", "0"],
    ["CONVERT_WORKER_MAX_PER_TENANT_CONCURRENCY", "33"],
    ["CONVERT_WORKER_POLL_MS", "99"],
    ["CONVERT_POST_PURCHASE_RETENTION_DAYS", "0"],
    ["CONVERT_POST_PURCHASE_RETENTION_DAYS", "366"],
    ["CONVERT_POST_PURCHASE_RETENTION_DAYS", "7.5"],
    ["CONVERT_POST_PURCHASE_SWEEP_INTERVAL_MS", "1"],
    ["CONVERT_POST_PURCHASE_SWEEP_INTERVAL_MS", "59999"],
    ["CONVERT_POST_PURCHASE_SWEEP_INTERVAL_MS", "86400001"],
    ["CONVERT_POST_PURCHASE_SWEEP_INTERVAL_MS", "-1"],
    ["CONVERT_RUN_MIGRATIONS", "1"],
    ["COMMERCE_ORG_ID", randomUUID()],
  ])("rejects invalid or conflicting %s", (key, value) => {
    expect(() => parseRuntimeEnv({ ...env, [key]: value })).toThrow();
  });
});

describe("SHOPIFY_SHELL_PROVISIONING_SECRET", () => {
  const prod = {
    ...env,
    NODE_ENV: "production",
    DATABASE_URL: "postgresql://db.internal/convert?sslmode=verify-full",
    CONVERT_SUBJECT_HASH_KEY: "k".repeat(32),
    CONVERT_PROVIDER_SECRET: "p".repeat(32),
    CONVERT_ADMIN_TOKEN: "a".repeat(32),
  };

  it("is off by default and enables the bridge when set", () => {
    const off = parseRuntimeEnv(env);
    expect(off.shopifyShellProvisioningSecret).toBeUndefined();
    expect(summarizeRuntimeConfig(off).shopifyShellBridgeEnabled).toBe(false);
    const on = parseRuntimeEnv({ ...env, SHOPIFY_SHELL_PROVISIONING_SECRET: "s".repeat(16) });
    expect(on.shopifyShellProvisioningSecret?.reveal()).toBe("s".repeat(16));
    expect(summarizeRuntimeConfig(on).shopifyShellBridgeEnabled).toBe(true);
    expect(JSON.stringify(summarizeRuntimeConfig(on))).not.toContain("s".repeat(16));
  });

  it("refuses a weak or whitespace-padded secret without quoting it", () => {
    for (const value of ["weak-canary", " ".repeat(20), " weak-canary-pad "]) {
      const parse = () => parseRuntimeEnv({ ...env, SHOPIFY_SHELL_PROVISIONING_SECRET: value });
      expect(parse).toThrow(/SHOPIFY_SHELL_PROVISIONING_SECRET/);
      expect(parse).not.toThrow(/canary/);
    }
  });

  it("enforces the 32-byte trimmed floor in production", () => {
    expect(
      parseRuntimeEnv({ ...prod, SHOPIFY_SHELL_PROVISIONING_SECRET: "s".repeat(32) })
        .shopifyShellProvisioningSecret,
    ).toBeDefined();
    for (const value of ["s".repeat(20), "s".repeat(24) + " ".repeat(12)]) {
      expect(() => parseRuntimeEnv({ ...prod, SHOPIFY_SHELL_PROVISIONING_SECRET: value })).toThrow(
        /SHOPIFY_SHELL_PROVISIONING_SECRET must be at least 32 bytes in production/,
      );
    }
  });

  it("works alongside Shopify Admin session auth with no static admin token", () => {
    const { CONVERT_ADMIN_TOKEN: _token, CONVERT_ADMIN_TENANT_IDS: _ids, ...base } = env;
    const config = parseRuntimeEnv({
      ...base,
      SHOPIFY_API_KEY: "shopify-api-key",
      SHOPIFY_APP_SECRET: "shopify-app-secret-" + randomUUID(),
      SHOPIFY_APP_ORIGIN: "https://growthkit.archwayai.com",
      SHOPIFY_ADMIN_SESSION_AUTH_ENABLED: "true",
      SHOPIFY_SHELL_PROVISIONING_SECRET: "s".repeat(32),
    });
    expect(summarizeRuntimeConfig(config)).toMatchObject({
      shopifyAdminSessionAuthEnabled: true,
      shopifyShellBridgeEnabled: true,
    });
    expect(config.resolveAdminSession).toBeUndefined();
  });
});

describe("CONVERT_SHOPIFY_CATALOG_BRIDGE_URL", () => {
  const prod = {
    ...env,
    NODE_ENV: "production",
    DATABASE_URL: "postgresql://db.internal/convert?sslmode=verify-full",
    CONVERT_SUBJECT_HASH_KEY: "k".repeat(32),
    CONVERT_PROVIDER_SECRET: "p".repeat(32),
    CONVERT_ADMIN_TOKEN: "a".repeat(32),
    SHOPIFY_SHELL_PROVISIONING_SECRET: "s".repeat(32),
  };

  it("accepts https and loopback http origins with explicit ports even in production and redacts URL in summary", () => {
    for (const [raw, expected] of [
      ["https://growthkit.archwayai.com", "https://growthkit.archwayai.com"],
      ["https://growthkit.archwayai.com/", "https://growthkit.archwayai.com"],
      ["http://127.0.0.1:4320", "http://127.0.0.1:4320"],
      ["http://localhost:4320", "http://localhost:4320"],
      ["http://[::1]:4320", "http://[::1]:4320"],
    ] as const) {
      const config = parseRuntimeEnv({ ...prod, CONVERT_SHOPIFY_CATALOG_BRIDGE_URL: raw });
      expect(config.shopifyCatalogBridgeUrl).toBe(expected);
      const summary = summarizeRuntimeConfig(config);
      expect(summary.shopifyCatalogBridgeEnabled).toBe(true);
      expect(JSON.stringify(summary)).not.toContain(raw);
      expect(JSON.stringify(summary)).not.toContain("s".repeat(32));
    }
  });

  it("requires SHOPIFY_SHELL_PROVISIONING_SECRET and rejects malformed URLs without echoing input", () => {
    expect(() =>
      parseRuntimeEnv({
        ...env,
        CONVERT_SHOPIFY_CATALOG_BRIDGE_URL: "http://127.0.0.1:4320",
      }),
    ).toThrow(/CONVERT_SHOPIFY_CATALOG_BRIDGE_URL requires SHOPIFY_SHELL_PROVISIONING_SECRET/);

    for (const bad of [
      "",
      "http://growthkit-canary.example:4320",
      "http://127.0.0.1",
      "https://growthkit-canary.example/path",
      "https://user:canary@growthkit.example",
      "https://growthkit-canary.example?a=1",
      "https://growthkit-canary.example#frag",
    ]) {
      const parse = () =>
        parseRuntimeEnv({
          ...env,
          SHOPIFY_SHELL_PROVISIONING_SECRET: "s".repeat(32),
          CONVERT_SHOPIFY_CATALOG_BRIDGE_URL: bad,
        });
      expect(parse, bad).toThrow(/^Invalid CONVERT_SHOPIFY_CATALOG_BRIDGE_URL$/);
      expect(parse).not.toThrow(/canary/);
    }
  });
});

describe("standalone services on PostgreSQL 18", () => {
  let db: TestDb;
  let tenantId: string;
  beforeAll(async () => {
    db = await createTestDb();
    ({ tenantId } = await provisionTenant(db.pool, {
      tenantKey: "shop:shopify:shopify:1234",
      host: "shopify",
      deployment: "shopify",
      shopId: "1234",
    }));
  });
  afterAll(async () => {
    await db.drop();
  });

  it("listens on an ephemeral port, checks readiness and scopes config exports", async () => {
    const { server, pool, close } = await bootConvertApiServer({
      ...env,
      DATABASE_URL: db.connectionString,
      PORT: "0",
      CONVERT_RUN_MIGRATIONS: "true",
      CONVERT_ADMIN_TENANT_IDS: tenantId,
    });
    const base = `http://127.0.0.1:${server.port}`;
    try {
      for (const path of ["/health", "/ready"]) {
        expect((await fetch(base + path)).status).toBe(200);
      }
      const url = base + "/v1/config/export?tenantId=";
      const headers = { authorization: `Bearer ${env.CONVERT_ADMIN_TOKEN}` };
      expect((await fetch(url + tenantId)).status).toBe(401);
      expect((await fetch(url + randomUUID(), { headers })).status).toBe(403);
      expect((await fetch(url + tenantId, { headers })).status).toBe(200);
    } finally {
      await Promise.all([close(), close()]);
    }
    expect(pool.ended).toBe(true);
    await expect(fetch(base + "/health")).rejects.toThrow();
  });

  it("boots with Console OIDC on and no static tokens, denying unauthenticated and static bearers", async () => {
    const { server, close } = await bootConvertApiServer({
      ...required,
      NODE_ENV: "test",
      DATABASE_URL: db.connectionString,
      PORT: "0",
      CONVERT_RUN_MIGRATIONS: "true",
      CONSOLE_OIDC_ENABLED: "true",
      CONSOLE_OIDC_ISSUER: "http://127.0.0.1:1",
      CONSOLE_OIDC_AUDIENCE: "https://convert.example.test/api",
      CONSOLE_OIDC_CLIENT_ID: "convert-api",
      CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify([
        { orgId: "org_1", storeId: "store_1", tenantId },
      ]),
    });
    try {
      const url = `http://127.0.0.1:${server.port}/v1/config/export?tenantId=${tenantId}`;
      expect((await fetch(url)).status).toBe(401);
      const res = await fetch(url, {
        headers: { authorization: `Bearer ${env.CONVERT_ADMIN_TOKEN}` },
      });
      expect(res.status).toBe(401);
    } finally {
      await close();
    }
  });

  it("requests retries for signed lifecycle and privacy topics without a Commerce receiver", async () => {
    const commerce = {
      COMMERCE_ORG_ID: tenantId,
      COMMERCE_CLIENT_ID: "commerce-test",
      COMMERCE_CLIENT_SECRET: randomUUID(),
      COMMERCE_SHOP_DOMAIN: "store.example",
    };
    const { server, close } = await bootConvertApiServer({
      ...env,
      ...commerce,
      DATABASE_URL: db.connectionString,
      PORT: "0",
    });
    try {
      const body = JSON.stringify({ shop_domain: commerce.COMMERCE_SHOP_DOMAIN });
      const mac = signShopifyWebhook(new Secret(commerce.COMMERCE_CLIENT_SECRET), body);
      const deliver = (topic: string, signature = mac) =>
        fetch(`http://127.0.0.1:${server.port}/v1/webhooks/commerce`, {
          method: "POST",
          headers: {
            "x-shopify-shop-domain": commerce.COMMERCE_SHOP_DOMAIN,
            "x-shopify-topic": topic,
            "x-shopify-hmac-sha256": signature,
          },
          body,
        });
      for (const topic of [
        "customers/redact",
        "customers/data_request",
        "shop/redact",
        "app/uninstalled",
      ]) {
        const response = await deliver(topic);
        expect(response.status, topic).toBe(503);
        expect(await response.json()).toEqual({ outcome: "receiver_unavailable" });
      }
      expect((await deliver("shop/redact", "invalid")).status).toBe(401);
      const other = await deliver("orders/paid");
      expect(other.status).toBe(200);
      expect(await other.json()).toEqual({ outcome: "unhandled_topic" });
    } finally {
      await close();
    }
  });

  it("boots the authenticated storefront, lead route and OAuth handler together", async () => {
    const sessionKey = randomUUID();
    const { server, close } = await bootConvertApiServer(
      {
        ...env,
        DATABASE_URL: db.connectionString,
        PORT: "0",
        CONVERT_STOREFRONT_SESSION_SECRET: sessionKey,
      },
      {
        oauthHandler: {
          start: async () => Response.redirect("https://host.example/authorize"),
          callback: async () => Response.json({ status: "installed" }),
        },
      },
    );
    const base = `http://127.0.0.1:${server.port}`;
    try {
      const token = signStorefrontSessionToken(new Secret(sessionKey), { tenantId });
      const post = (path: string, authorization: string) =>
        fetch(base + path, { method: "POST", headers: { authorization }, body: "{}" });
      expect((await post("/v1/promos", "Bearer invalid")).status).toBe(401);
      expect((await post("/v1/promos", "Bearer " + token)).status).toBe(200);
      expect((await post("/v1/promos/leads", "Bearer " + token)).status).toBe(400);
      const start = await fetch(base + "/oauth/start", { redirect: "manual" });
      expect(start.status).toBe(302);
      expect(start.headers.get("cache-control")).toBe("private, no-store");
      expect(await (await fetch(base + "/oauth/callback")).json()).toEqual({ status: "installed" });
    } finally {
      await close();
    }
  });

  it("passes the SHOPIFY_* binding into the app, enabling extension CORS and bearer auth", async () => {
    const { server, close } = await bootConvertApiServer({
      ...env,
      DATABASE_URL: db.connectionString,
      PORT: "0",
      SHOPIFY_API_KEY: "shopify-client-id",
      SHOPIFY_APP_SECRET: "shopify-app-secret-" + "s".repeat(32),
      SHOPIFY_APP_ORIGIN: "https://convert.archway.test",
    });
    const base = `http://127.0.0.1:${server.port}`;
    try {
      const preflight = await fetch(base + "/v1/checkout-blocks/render", {
        method: "OPTIONS",
        headers: { origin: "https://extensions.shopifycdn.com" },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
      expect(preflight.headers.get("access-control-allow-credentials")).toBeNull();
      const bearer = await fetch(base + "/v1/checkout-blocks/render", {
        method: "POST",
        headers: { authorization: "Bearer a.b.c", "content-type": "application/json" },
        body: "{}",
      });
      expect(bearer.status).toBe(401);
      expect(bearer.headers.get("access-control-allow-origin")).toBe("*");
      expect(await bearer.json()).toEqual({ error: "invalid_session_token" });
    } finally {
      await close();
    }
  });

  it("initializes workflow tables and processes work before draining the pool", async () => {
    const { worker, pool, close } = await bootConvertWorker({
      ...env,
      DATABASE_URL: db.connectionString,
      CONVERT_WORKER_POLL_MS: "100",
    });
    try {
      const { runId } = await startRebuildCopurchaseMatrix(worker.runner, {
        tenantId,
        requestedOn: "2026-01-01",
      });
      await vi.waitFor(
        async () => {
          expect((await worker.runner.getRun(runId))?.status).toBe("completed");
        },
        { timeout: 5000 },
      );
    } finally {
      await Promise.all([close(), close()]);
    }
    expect(pool.ended).toBe(true);
  });

  it("forwards the page sink and the per-tenant share to the worker", async () => {
    expect(
      parseRuntimeEnv({ ...env, CONVERT_WORKER_MAX_PER_TENANT_CONCURRENCY: "3" })
        .workerMaxPerTenantConcurrency,
    ).toBe(3);
    const completed: unknown[] = [];
    let wholeExport = false;
    const { worker, close } = await bootConvertWorker(
      {
        ...env,
        DATABASE_URL: db.connectionString,
        CONVERT_WORKER_POLL_MS: "100",
        CONVERT_WORKER_MAX_PER_TENANT_CONCURRENCY: "2",
      },
      {
        surveyExportSink: async () => {
          wholeExport = true;
          return { exportRef: "whole" };
        },
        surveyExportPageSink: {
          writePage: async () => {},
          complete: async (summary) => {
            completed.push(summary);
            return { exportRef: "paged" };
          },
        },
      },
    );
    try {
      const { runId } = await startExportSurveyResponses(worker.runner, {
        tenantId,
        surveyKey: "runtime_srv",
        exportId: "runtime-export",
      });
      await vi.waitFor(
        async () => {
          expect(await worker.runner.getRun(runId)).toMatchObject({
            status: "completed",
            output: { exported: 0, exportRef: "paged" },
          });
        },
        { timeout: 5000 },
      );
    } finally {
      await close();
    }
    expect(wholeExport).toBe(false);
    expect(completed).toEqual([
      {
        tenantId,
        exportId: "runtime-export",
        surveyKey: "runtime_srv",
        rowCount: 0,
        pageCount: 0,
      },
    ]);
    await expect(
      bootConvertWorker(
        { ...env, DATABASE_URL: db.connectionString },
        { maxPerTenantConcurrency: 0 },
      ),
    ).rejects.toThrow();
  });

  it("forwards the post-purchase retention settings to the worker's sweep", async () => {
    const referenceId = `retention-${randomUUID()}`;
    await db.pool.query(
      `insert into convert.post_purchase_funnel_state
         (workspace_id, reference_id, funnel_key, current_step_key, step_started_at, updated_at)
       values ($1, $2, 'funnel', 'step_1', now() - interval '10 days', now() - interval '10 days')`,
      [tenantId, referenceId],
    );
    const present = async () =>
      (
        await db.pool.query(
          "select 1 from convert.post_purchase_funnel_state where workspace_id = $1 and reference_id = $2",
          [tenantId, referenceId],
        )
      ).rowCount === 1;
    const boot = (extra: Record<string, string>, overrides = {}) =>
      bootConvertWorker(
        { ...env, DATABASE_URL: db.connectionString, CONVERT_WORKER_POLL_MS: "100", ...extra },
        overrides,
      );
    const settle = () => new Promise((resolve) => setTimeout(resolve, 500));

    // Disabled by the environment, and kept by an override's longer retention.
    for (const [extra, overrides] of [
      [
        { CONVERT_POST_PURCHASE_RETENTION_DAYS: "7", CONVERT_POST_PURCHASE_SWEEP_INTERVAL_MS: "0" },
        {},
      ],
      [{ CONVERT_POST_PURCHASE_RETENTION_DAYS: "7" }, { postPurchaseRetentionDays: 30 }],
      [{ CONVERT_POST_PURCHASE_RETENTION_DAYS: "7" }, { postPurchaseSweepIntervalMs: 0 }],
    ] as const) {
      const { close } = await boot(extra, overrides);
      await settle();
      await close();
      expect(await present()).toBe(true);
    }

    const { close } = await boot({ CONVERT_POST_PURCHASE_RETENTION_DAYS: "7" });
    try {
      await vi.waitFor(async () => expect(await present()).toBe(false), { timeout: 5000 });
    } finally {
      await close();
    }
    await expect(boot({}, { postPurchaseSweepIntervalMs: 999 })).rejects.toThrow();
    await expect(boot({}, { postPurchaseRetentionDays: 0 })).rejects.toThrow();
  });

  it("boots in production with CONVERT_SHOPIFY_CATALOG_BRIDGE_URL (no CONVERT_ALLOW_UNBOUND_HOST) and hydrates live catalog via S2S bridge", async () => {
    const shellSecret = "shell-catalog-prod-secret-0123456789abcdef";
    const sessionSecret = "storefront-session-prod-secret-0123456789ab";
    const received: Array<{
      url: string | undefined;
      signature: string | string[] | undefined;
      timestamp: string | string[] | undefined;
      nonce: string | string[] | undefined;
      body: string;
    }> = [];

    const bridge = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        received.push({
          url: req.url,
          signature: req.headers["x-archway-signature"],
          timestamp: req.headers["x-archway-timestamp"],
          nonce: req.headers["x-archway-nonce"],
          body,
        });
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            status: "ok",
            variants: [
              {
                variantId: "gid://shopify/ProductVariant/9001",
                productId: "gid://shopify/Product/900",
                title: "Travel Mug - Charcoal",
                variantTitle: "Charcoal",
                priceCents: 2800,
                currencyCode: "USD",
                available: true,
                imageUrl: "https://cdn.shopify.com/s/files/1/mug.jpg",
              },
            ],
          }),
        );
      });
    });
    await new Promise<void>((resolve) => bridge.listen(0, "127.0.0.1", () => resolve()));
    const bridgePort = (bridge.address() as AddressInfo).port;

    const { tenantId: bridgeTenant } = await provisionTenant(db.pool, {
      tenantKey: "shop:shopify:shopify:998877",
      host: "shopify",
      deployment: "shopify",
      shopId: "998877",
    });
    await withTenantTransaction(db.pool, bridgeTenant, async (client) => {
      await client.query(
        `insert into convert.host_connections
           (workspace_id, host, deployment, shop_domain, api_version, status)
         values ($1, 'shopify', 'shopify', 'bridge-live.myshopify.com', '2026-10', 'active')`,
        [bridgeTenant],
      );
      await client.query(
        `insert into convert.rulesets (workspace_id, key, name, definition_json, enabled)
         values ($1, 'cart_upsell', 'Cart Upsell', $2, true)`,
        [
          bridgeTenant,
          {
            id: "cart_upsell",
            name: "Cart Upsell",
            version: 1,
            enabled: true,
            rules: [
              {
                id: "static_r",
                match: "all",
                conditions: [],
                action: {
                  type: "static_variants",
                  variantIds: ["gid://shopify/ProductVariant/9001"],
                },
              },
            ],
          },
        ],
      );
      await client.query(
        `insert into convert.blocks (workspace_id, key, surface, slot, block_type, ruleset_key, display_order, enabled, config_json)
         values ($1, 'sc_cross', 'cart', 'drawer', 'smart_cart_cross_sell', 'cart_upsell', 0, true, $2)`,
        [
          bridgeTenant,
          {
            key: "sc_cross",
            surface: "cart",
            slot: "drawer",
            blockType: "smart_cart_cross_sell",
            rulesetKey: "cart_upsell",
            displayOrder: 0,
            enabled: true,
            heading: "Pairs well with your cart",
            maxItems: 3,
            ctaLabel: "Add",
          },
        ],
      );
    });

    const { server, close } = await bootConvertApiServer({
      NODE_ENV: "production",
      DATABASE_URL: db.connectionString,
      PORT: "0",
      CONVERT_SUBJECT_HASH_KEY: "k".repeat(32),
      CONVERT_PROVIDER_SECRET: "p".repeat(32),
      CONVERT_ADMIN_TOKEN: "a".repeat(32),
      CONVERT_ADMIN_TENANT_IDS: "all",
      CONVERT_STOREFRONT_SESSION_SECRET: sessionSecret,
      SHOPIFY_SHELL_PROVISIONING_SECRET: shellSecret,
      CONVERT_SHOPIFY_CATALOG_BRIDGE_URL: `http://127.0.0.1:${bridgePort}`,
    });
    try {
      const token = signStorefrontSessionToken(new Secret(sessionSecret), {
        tenantId: bridgeTenant,
      });
      const res = await fetch(`http://127.0.0.1:${server.port}/v1/offers`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          rulesetId: "cart_upsell",
          context: {
            cart: {
              currencyCode: "USD",
              subtotalCents: 3000,
              lines: [
                {
                  lineId: "l1",
                  productId: "p1",
                  variantId: "v1",
                  quantity: 1,
                  unitPriceCents: 3000,
                },
              ],
            },
          },
        }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        rulesetId: "cart_upsell",
        crossSellHeading: "Pairs well with your cart",
        crossSellCtaLabel: "Add",
        crossSellMaxItems: 3,
        noteEnabled: true,
        candidates: [
          expect.objectContaining({
            variantId: "gid://shopify/ProductVariant/9001",
            title: "Travel Mug - Charcoal",
            variantTitle: "Charcoal",
            priceCents: 2800,
            currencyCode: "USD",
            imageUrl: "https://cdn.shopify.com/s/files/1/mug.jpg",
            available: true,
          }),
        ],
      });
      expect(received).toHaveLength(1);
      expect(received[0]!.url).toBe(SHOPIFY_SHELL_CATALOG_PATH);
      expect(JSON.parse(received[0]!.body)).toEqual({
        shopDomain: "bridge-live.myshopify.com",
        action: "resolve_variants",
        ids: ["gid://shopify/ProductVariant/9001"],
      });
      expect(received[0]!.signature).toBe(
        signShopifyShellCatalogRequest({
          secret: new Secret(shellSecret),
          timestamp: String(received[0]!.timestamp),
          nonce: String(received[0]!.nonce),
          rawBody: received[0]!.body,
        }),
      );
    } finally {
      await close();
      await new Promise<void>((resolve) => bridge.close(() => resolve()));
    }
  });

  it("NEW-P1-01: binds order ownership lookup to CONVERT_SHOPIFY_CATALOG_BRIDGE_URL in catalog-only production mode", async () => {
    const shellSecret = "shell-order-lookup-prod-secret-0123456789ab";
    const orderLookupRequests: Array<{ shopId: string; orderId: string; signature: string }> = [];
    const ownershipModes = new Map<string, "confirmed" | "not_found" | "unavailable">([
      ["5501", "confirmed"],
      ["5502", "not_found"],
      ["5503", "unavailable"],
    ]);

    const shellStub = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        if (req.url === "/v1/host/convert/order") {
          const timestamp = String(req.headers["x-archway-timestamp"] ?? "");
          const nonce = String(req.headers["x-archway-nonce"] ?? "");
          const signature = String(req.headers["x-archway-signature"] ?? "");
          const expected = `v2=${createHmac("sha256", shellSecret)
            .update(
              [
                "shopify-shell-convert-order-v1",
                "POST",
                "/v1/host/convert/order",
                timestamp,
                nonce,
                rawBody,
              ].join("\n"),
            )
            .digest("hex")}`;
          expect(signature).toBe(expected);
          const parsed = JSON.parse(rawBody) as { shopId: string; orderId: string };
          orderLookupRequests.push({ ...parsed, signature });
          const verdict = ownershipModes.get(parsed.orderId) ?? "not_found";
          if (verdict === "unavailable") {
            res.statusCode = 503;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ error: "unavailable" }));
            return;
          }
          res.statusCode = 200;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ status: verdict }));
          return;
        }
        res.statusCode = 404;
        res.end();
      });
    });
    await new Promise<void>((resolve) => shellStub.listen(0, "127.0.0.1", () => resolve()));
    const stubPort = (shellStub.address() as AddressInfo).port;

    const { server, close } = await bootConvertApiServer({
      NODE_ENV: "production",
      DATABASE_URL: db.connectionString,
      PORT: "0",
      CONVERT_SUBJECT_HASH_KEY: "k".repeat(32),
      CONVERT_PROVIDER_SECRET: "p".repeat(32),
      CONVERT_ADMIN_TOKEN: "a".repeat(32),
      CONVERT_ADMIN_TENANT_IDS: "all",
      SHOPIFY_SHELL_PROVISIONING_SECRET: shellSecret,
      CONVERT_SHOPIFY_CATALOG_BRIDGE_URL: `http://127.0.0.1:${stubPort}`,
    });

    const signedShellPost = async (path: string, payload: unknown) => {
      const rawBody = JSON.stringify(payload);
      const timestamp = String(Math.floor(Date.now() / 1000));
      const nonce = randomBytes(16).toString("hex");
      const sig = `v2=${createHmac("sha256", shellSecret)
        .update(["shopify-shell-bridge-v1", "POST", path, timestamp, nonce, rawBody].join("\n"))
        .digest("hex")}`;
      return fetch(`http://127.0.0.1:${server.port}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-archway-timestamp": timestamp,
          "x-archway-nonce": nonce,
          "x-archway-signature": sig,
        },
        body: rawBody,
      });
    };

    try {
      const shopDomain = "catalog-only-orders.myshopify.com";
      const shopId = "88776655";
      const provRes = await signedShellPost("/v1/host/shopify/shell/provision", {
        shopDomain,
        shopId,
        scopes: ["read_orders", "read_products"],
      });
      expect(provRes.status).toBe(200);
      const { tenantId: shellTenantId } = (await provRes.json()) as { tenantId: string };

      const orderBody = (id: number) =>
        JSON.stringify({
          id,
          admin_graphql_api_id: `gid://shopify/Order/${id}`,
          subtotal_price: "45.00",
          currency: "USD",
          created_at: "2026-12-25T16:00:00Z",
          line_items: [
            { product_id: 10, variant_id: 100, quantity: 1 },
            { product_id: 20, variant_id: 200, quantity: 1 },
          ],
        });

      const okRes = await signedShellPost("/v1/host/shopify/shell/order-event", {
        shopDomain,
        shopId,
        topic: "orders/paid",
        body: orderBody(5501),
        webhookId: "wh-cat-only-5501",
      });
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toMatchObject({
        status: "processed",
        tenantId: shellTenantId,
      });

      const foreignRes = await signedShellPost("/v1/host/shopify/shell/order-event", {
        shopDomain,
        shopId,
        topic: "orders/paid",
        body: orderBody(5502),
        webhookId: "wh-cat-only-5502",
      });
      expect(foreignRes.status).toBe(200);
      expect(await foreignRes.json()).toEqual({
        status: "ignored_foreign_order",
        tenantId: shellTenantId,
      });

      const unavailRes = await signedShellPost("/v1/host/shopify/shell/order-event", {
        shopDomain,
        shopId,
        topic: "orders/paid",
        body: orderBody(5503),
        webhookId: "wh-cat-only-5503",
      });
      expect(unavailRes.status).toBe(503);
      expect(await unavailRes.json()).toEqual({ error: "order_ownership_unavailable" });

      expect(orderLookupRequests.map((r) => [r.shopId, r.orderId])).toEqual([
        [shopId, "5501"],
        [shopId, "5502"],
        [shopId, "5503"],
      ]);

      const stored = await withTenantTransaction(db.pool, shellTenantId, (client) =>
        client.query<{ order_id: string }>(
          "select order_id from convert.order_receipts where workspace_id = $1 order by order_id",
          [shellTenantId],
        ),
      );
      expect(stored.rows.map((r) => r.order_id)).toEqual(["gid://shopify/Order/5501"]);
    } finally {
      await close();
      await new Promise<void>((resolve) => shellStub.close(() => resolve()));
    }
  });
});
