import { randomUUID } from "node:crypto";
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

  it.each([
    ["DATABASE_URL", "https://localhost/test"],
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
