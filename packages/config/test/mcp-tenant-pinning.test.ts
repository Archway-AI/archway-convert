import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { provisionTenant } from "@archwayai/convert-db";
import { createTestDb, type TestDb } from "../../db/test/support/db.ts";
import { createConvertConfigMcpHandler } from "../src/mcp.ts";
import { applyProfile } from "../src/service.ts";
import { makeSampleProfile } from "./support/fixtures.ts";

const TENANT_A = "00000000-0000-4000-8000-00000000000a";
const TENANT_B = "00000000-0000-4000-8000-00000000000b";
/** Port 1 is never listening, so any connection attempt fails fast and visibly. */
const UNREACHABLE_DB = "postgres://nobody:nopass@127.0.0.1:1/none";

type ToolBody = Record<string, unknown>;

async function callTool(
  handler: ReturnType<typeof createConvertConfigMcpHandler>,
  name: string,
  args: unknown,
): Promise<{ body: ToolBody; isError: boolean }> {
  const response = await handler.handle({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  const result = response?.result as { structuredContent: ToolBody; isError: boolean };
  return { body: result.structuredContent, isError: result.isError };
}

describe("MCP tenant pinning (H-3)", () => {
  it("refuses a tenant outside the allowlist before it opens the database", async () => {
    const handler = createConvertConfigMcpHandler({
      actor: "test",
      databaseUrl: UNREACHABLE_DB,
      allowedTenantIds: [TENANT_A],
    });
    try {
      const calls: Array<[string, Record<string, unknown>]> = [
        ["convert_config_export", { tenant_id: TENANT_B }],
        ["convert_config_diff", { tenant_id: TENANT_B, config: {} }],
        ["convert_config_apply", { tenant_id: TENANT_B, config: {} }],
      ];
      for (const [tool, args] of calls) {
        const refused = await callTool(handler, tool, args);
        expect(refused.isError, tool).toBe(true);
        expect(refused.body["error"], tool).toBe("forbidden_tenant");
      }
      // The same unreachable URL reports a connection failure for an allowed tenant: the refusal above
      // therefore happened before any pool was opened, not because the database was unavailable.
      const allowed = await callTool(handler, "convert_config_export", { tenant_id: TENANT_A });
      expect(allowed.isError).toBe(true);
      expect(allowed.body["error"]).toBe("internal_error");
    } finally {
      await handler.close();
    }
  });

  it("fails closed on an empty or malformed allowlist instead of serving every tenant", () => {
    for (const allowedTenantIds of [[], ["not-a-uuid"], [TENANT_A, "nope"], ["all"]]) {
      expect(() => createConvertConfigMcpHandler({ actor: "test", allowedTenantIds })).toThrowError(
        /allowedTenantIds/,
      );
    }
  });

  it('serves any tenant only on the explicit "all" opt-in, and matches UUIDs case-insensitively', async () => {
    const all = createConvertConfigMcpHandler({
      actor: "test",
      databaseUrl: UNREACHABLE_DB,
      allowedTenantIds: "all",
    });
    const upper = createConvertConfigMcpHandler({
      actor: "test",
      databaseUrl: UNREACHABLE_DB,
      allowedTenantIds: [TENANT_A.toUpperCase()],
    });
    try {
      const anyTenant = await callTool(all, "convert_config_export", { tenant_id: TENANT_B });
      expect(anyTenant.body["error"]).toBe("internal_error");
      const canonical = await callTool(upper, "convert_config_export", { tenant_id: TENANT_A });
      expect(canonical.body["error"]).toBe("internal_error");
    } finally {
      await all.close();
      await upper.close();
    }
  });

  it("refuses an overlay carrying a prototype key rather than silently dropping it (M-6.3)", async () => {
    const handler = createConvertConfigMcpHandler({ actor: "test", allowedTenantIds: "all" });
    try {
      for (const key of ["__proto__", "constructor", "prototype"]) {
        const args = JSON.parse(
          `{"config":{"schema":"archway.convert.config.v1"},"overlay":{${JSON.stringify(key)}:{"polluted":true}}}`,
        ) as unknown;
        const refused = await callTool(handler, "convert_config_validate", args);
        expect(refused.isError, key).toBe(true);
        expect(refused.body["error"], key).toBe("invalid_arguments");
        expect(JSON.stringify(refused.body), key).toContain("overlay");
      }
      expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
      // A plain overlay object still validates.
      const ok = await callTool(handler, "convert_config_validate", {
        config: { schema: "archway.convert.config.v1" },
        overlay: { resources: {} },
      });
      expect(ok.body["error"]).toBeUndefined();
    } finally {
      await handler.close();
    }
  });
});

describe("MCP tool output scanning (H-3)", () => {
  let db: TestDb;
  let tenantId: string;
  /** The tenant's own exported document, captured before the stored config is poisoned. */
  let cleanConfig: unknown;

  beforeAll(async () => {
    db = await createTestDb();
    const tenant = await provisionTenant(db.pool, {
      tenantKey: "shop:shopify:shopify:987654321",
      host: "shopify",
      deployment: "shopify",
      shopId: "987654321",
      displayName: "Scan Tenant",
    });
    tenantId = tenant.tenantId;
    await applyProfile(db.pool, tenantId, makeSampleProfile(), {
      actor: "scan-test",
      expectedVersion: 0,
    });
  });

  afterAll(async () => {
    await db.drop();
  });

  it("blocks an export whose stored config carries PII injected past the write path", async () => {
    const handler = createConvertConfigMcpHandler({
      actor: "test",
      databaseUrl: db.connectionString,
      allowedTenantIds: [tenantId],
    });
    try {
      const clean = await callTool(handler, "convert_config_export", { tenant_id: tenantId });
      expect(clean.isError).toBe(false);
      cleanConfig = clean.body["config"];

      await db.pool.query("update convert.survey_questions set prompt = $2 where tenant_id = $1", [
        tenantId,
        "Email shopper-leak@example.com for your reward",
      ]);
      const poisoned = await callTool(handler, "convert_config_export", { tenant_id: tenantId });
      expect(poisoned.isError).toBe(true);
      expect(poisoned.body).toEqual({ error: "unsafe_tool_output" });
      expect(JSON.stringify(poisoned.body)).not.toContain("shopper-leak@example.com");
    } finally {
      await handler.close();
    }
  });

  it("blocks a secret stored in a config from reaching a diff result", async () => {
    const handler = createConvertConfigMcpHandler({
      actor: "test",
      databaseUrl: db.connectionString,
      allowedTenantIds: [tenantId],
    });
    try {
      await db.pool.query("update convert.survey_questions set prompt = $2 where tenant_id = $1", [
        tenantId,
        "Paste sk_live_0123456789abcdef0123 to continue",
      ]);
      // The desired document is the tenant's own clean export, so the plan is built from the poisoned
      // current state: the secret would otherwise surface in the diff's `before` values.
      const diff = await callTool(handler, "convert_config_diff", {
        tenant_id: tenantId,
        config: cleanConfig,
      });
      expect(diff.isError).toBe(true);
      expect(JSON.stringify(diff.body)).not.toContain("sk_live_0123456789abcdef0123");
      expect(["unsafe_tool_output", "tool_error"]).toContain(diff.body["error"]);
    } finally {
      await handler.close();
    }
  });
});
