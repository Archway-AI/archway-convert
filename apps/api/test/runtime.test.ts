import { randomUUID } from "node:crypto";
import { signShopifyWebhook, signStorefrontSessionToken } from "../src/index.ts";
import { createSignedStorefrontSessionResolver } from "../src/storefront-auth.ts";
import { provisionTenant } from "@archwayai/convert-db";
import { Secret, startRebuildCopurchaseMatrix } from "@archwayai/convert-host";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createTestDb, type TestDb } from "../../../packages/db/test/support/db.ts";
import {
  bootConvertApiServer,
  bootConvertWorker,
  parseRuntimeEnv,
  summarizeRuntimeConfig,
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
    expect(await config.resolveAdminSession(env.CONVERT_ADMIN_TOKEN)).toEqual({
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
      runMigrations: false,
      providerKeyMode: "shared",
      commerceEnabled: false,
    });
  });

  it("validates all JSON principals before accepting a token", async () => {
    const tenantId = randomUUID();
    const first = { token: randomUUID(), actor: "reader", allowedTenantIds: [tenantId] };
    const second = { token: randomUUID(), actor: "operator", allowedTenantIds: "all" };
    const config = parseAdmins([first, second]);
    expect(await config.resolveAdminSession(first.token)).toEqual({
      actor: first.actor,
      allowedTenantIds: [tenantId],
    });
    expect(await config.resolveAdminSession(second.token)).toEqual({
      actor: second.actor,
      allowedTenantIds: "all",
    });
    expect(await config.resolveAdminSession(randomUUID())).toBeNull();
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
        expect(await config.resolveAdminSession(env.CONVERT_ADMIN_TOKEN)).toEqual({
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
      expect(await config.resolveAdminSession(env.CONVERT_ADMIN_TOKEN)).toMatchObject({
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
    ["CONVERT_WORKER_POLL_MS", "99"],
    ["CONVERT_RUN_MIGRATIONS", "1"],
    ["COMMERCE_ORG_ID", randomUUID()],
  ])("rejects invalid or conflicting %s", (key, value) => {
    expect(() => parseRuntimeEnv({ ...env, [key]: value })).toThrow();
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
});
