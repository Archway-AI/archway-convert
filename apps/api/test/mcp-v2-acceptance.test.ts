import {
  applyProfile,
  CONVERT_CONFIG_MCP_TOOLS,
  CONVERT_MCP_TOOLS,
  exportConfigV1,
} from "@archwayai/convert-config";
import { withTenantTransaction } from "@archwayai/convert-db";
import { Secret } from "@archwayai/convert-host";
import { serve, type ServerType } from "@hono/node-server";
import { spawn } from "node:child_process";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeSampleProfile } from "../../../packages/config/test/support/fixtures.ts";
import { createTenantSnapshotCache, type WorkspaceSnapshot } from "../src/cache.ts";
import { ADMIN_TOKEN, createHarness, P, V, type Harness } from "./support/harness.ts";

const SCOPED_TOKEN = new Secret("scoped-admin-token-for-mcp-v2-0123456789");
const NO_STORE = "private, no-store";
const UNKNOWN_TENANT = "00000000-0000-4000-8000-00000000abcd";

let h: Harness;
let tenantA: string;
let tenantB: string;
let versionA: number;
const invalidated: string[] = [];

const guardrails = { minExposuresPerArm: 1, minConversionsPerArm: 0 };

/** The sample profile, claiming a shop domain of its own (one active Shopify tenant per shop). */
function profile(shop: string) {
  const base = makeSampleProfile();
  return {
    ...base,
    host: { ...base.host, shopDomain: `mcp-${shop}.myshopify.com` },
    experiments: base.experiments.map((e) => ({ ...e, guardrails })),
    promoPlacements: [
      { key: "free_ship_bar", kind: "promo_bar", messages: ["Free shipping over $50"] },
      { key: "paused_bar", kind: "promo_bar", enabled: false, messages: ["Back soon"] },
    ],
  };
}

const post = (path: string, body: unknown, token: string | null = ADMIN_TOKEN.reveal()) =>
  Promise.resolve(
    h.app.request(path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );

type Row = Record<string, unknown>;
interface RpcBody {
  readonly id?: unknown;
  readonly result?: Row;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}
const names = (tools: unknown) => (tools as Array<{ name: string }>).map((t) => t.name);

let rpcId = 0;
async function rpc(method: string, params?: unknown, token?: string | null) {
  const res = await post(
    "/v1/mcp",
    { jsonrpc: "2.0", id: ++rpcId, method, ...(params === undefined ? {} : { params }) },
    token,
  );
  expect(res.headers.get("cache-control")).toBe(NO_STORE);
  return { status: res.status, body: (await res.json()) as RpcBody };
}

async function tool(name: string, args: Record<string, unknown>, token?: string | null) {
  const { body } = await rpc("tools/call", { name, arguments: args }, token);
  return body.result as { isError: boolean; structuredContent: Row };
}

async function seedExposures(
  tenantId: string,
  variant: string,
  count: number,
  conversions: number,
) {
  await withTenantTransaction(h.db.pool, tenantId, (client) =>
    client.query(
      `insert into convert.experiment_exposures
         (workspace_id, experiment_key, variant_key, is_holdout, subject_token_hash, slot, converted_at, exposed_at)
       select $1, 'exp_ty_monetize', $2, $2 = 'control', $2 || 'seed' || i, 'thank_you_after_details',
              case when i <= $3 then now() end, now()
       from generate_series(1, $4::int) i`,
      [tenantId, variant, conversions, count],
    ),
  );
}

const exposureCount = async (tenantId: string) =>
  (
    await withTenantTransaction(h.db.pool, tenantId, (client) =>
      client.query<{ n: number }>("select count(*)::int as n from convert.experiment_exposures"),
    )
  ).rows[0]!.n;

const cart = {
  currencyCode: "USD",
  subtotalCents: 3000,
  lines: [
    {
      lineId: "line-1",
      productId: P(1),
      variantId: V(1),
      quantity: 1,
      unitPriceCents: 3000,
      attributes: [{ key: "Character", value: "Ava" }],
    },
  ],
};

beforeAll(async () => {
  const snapshotCache = createTenantSnapshotCache<WorkspaceSnapshot>();
  snapshotCache.onInvalidate((tenantId) => {
    if (tenantId !== null) invalidated.push(tenantId);
  });
  h = await createHarness({
    snapshotCache,
    resolveAdminSession: (token) =>
      token === ADMIN_TOKEN.reveal()
        ? { actor: "ops-bot", allowedTenantIds: "all" }
        : token === SCOPED_TOKEN.reveal()
          ? { actor: "scoped-bot", allowedTenantIds: [tenantA] }
          : null,
  });
  tenantA = await h.provisionTenant("8101", false);
  tenantB = await h.provisionTenant("8102", false);
  for (const tenantId of [tenantA, tenantB]) {
    const applied = await applyProfile(h.db.pool, tenantId, profile(tenantId), {
      actor: "seed",
      force: true,
    });
    if (tenantId === tenantA) versionA = applied.version;
  }
  await withTenantTransaction(h.db.pool, tenantA, (client) =>
    client.query(
      `insert into convert.copurchase_edges
         (workspace_id, source_product_id, target_product_id, target_variant_id, cooccurrence_count, support, confidence, lift)
       values ($1, 'p-a', 'p-b', 'v-b', 40, 0.2, 0.5, 3.0),
              ($1, 'p-a', 'p-c', 'v-c', 90, 0.3, 0.6, 1.5),
              ($1, 'p-x', 'p-y', 'v-y', 10, 0.01, 0.1, 3.0)`,
      [tenantA],
    ),
  );
});

afterAll(async () => h.db.drop());

describe("GET /mcp/manifest", () => {
  it("advertises both transports, the trace and MCP endpoints and all nineteen tools", async () => {
    const res = await h.app.request("/mcp/manifest");
    const body = (await res.json()) as { server: Row; endpoints: Row; tools: unknown };
    expect(body.server["transports"]).toEqual([
      { type: "streamable-http", path: "/v1/mcp", auth: "bearer" },
      { type: "stdio", command: "archway-convert-config", args: ["mcp"] },
    ]);
    expect(body.endpoints).toMatchObject({
      mcp: { method: "POST", path: "/v1/mcp", auth: "bearer" },
      traceOffer: { method: "POST", path: "/v1/debug/trace-offer", auth: "bearer" },
      tracePromo: { method: "POST", path: "/v1/debug/trace-promo", auth: "bearer" },
    });
    expect(names(body.tools)).toEqual(CONVERT_MCP_TOOLS.map((t) => t.name));
    expect(CONVERT_MCP_TOOLS).toHaveLength(20);
    expect(CONVERT_CONFIG_MCP_TOOLS.map((t) => t.name)).toEqual(
      CONVERT_MCP_TOOLS.slice(0, 4).map((t) => t.name),
    );
    for (const t of CONVERT_MCP_TOOLS) {
      expect(t.annotations.openWorldHint).toBe(false);
      expect(t.annotations.readOnlyHint).toBe(
        t.name !== "convert_config_apply" &&
          t.name !== "convert_experiment_promote_winner" &&
          t.name !== "convert_page_patch_apply" &&
          t.name !== "convert_brand_kit_update",
      );
      expect(JSON.stringify(t.inputSchema)).not.toContain('"force"');
      expect(t.inputSchema).not.toHaveProperty("anyOf");
      expect(t.inputSchema).not.toHaveProperty("oneOf");
      expect(t.inputSchema).not.toHaveProperty("allOf");
    }
    const brandKitTool = CONVERT_MCP_TOOLS.find((t) => t.name === "convert_brand_kit_update")!;
    const brandKitProp = (
      brandKitTool.inputSchema.properties as Record<
        string,
        { type?: unknown; description?: string }
      >
    )["brand_kit"]!;
    expect(brandKitProp.type).toEqual(["object", "null"]);
    expect(brandKitProp.description).not.toContain("JSON string");
    expect(brandKitProp.description).toContain("auto_theme");
  });
});

describe("POST /v1/mcp protocol", () => {
  it("negotiates, lists and reads like an MCP server", async () => {
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {} });
    expect(init.body.result).toMatchObject({
      protocolVersion: "2025-06-18",
      serverInfo: { name: "archway-convert" },
    });
    const note = await post("/v1/mcp", { jsonrpc: "2.0", method: "notifications/initialized" });
    expect(note.status).toBe(202);
    expect(await note.text()).toBe("");
    expect(note.headers.get("cache-control")).toBe(NO_STORE);
    expect((await rpc("ping")).body.result).toEqual({});
    const listed = (await rpc("tools/list")).body.result!["tools"];
    expect(names(listed)).toEqual(CONVERT_MCP_TOOLS.map((t) => t.name));
    expect((await rpc("resources/list")).body.result!["resources"]).toHaveLength(1);
    const read = await rpc("resources/read", { uri: "archway://convert/config/schema" });
    const contents = read.body.result!["contents"] as Array<{ text: string }>;
    expect(JSON.parse(contents[0]!.text)).toHaveProperty("$id");
  });

  it("rejects malformed envelopes, batches, unknown methods and tools, and oversize bodies", async () => {
    for (const [body, code] of [
      ["{not json", -32700],
      [[{ jsonrpc: "2.0", id: 1, method: "ping" }], -32600],
      [{ id: 1, method: "ping" }, -32600],
      [{ jsonrpc: "2.0", id: { nested: true }, method: "ping" }, -32600],
    ] as const) {
      const res = await post("/v1/mcp", body);
      expect(res.status).toBe(400);
      expect(res.headers.get("cache-control")).toBe(NO_STORE);
      expect(((await res.json()) as RpcBody).error!.code).toBe(code);
    }
    expect((await rpc("sampling/createMessage")).body.error!.code).toBe(-32601);
    expect(
      (await rpc("tools/call", { name: "convert_nope", arguments: {} })).body.error!.code,
    ).toBe(-32602);
    expect((await rpc("resources/read", { uri: "archway://nope" })).body.error!.code).toBe(-32602);
    const big = await post("/v1/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "ping",
      params: { pad: "x".repeat(1024 * 1024) },
    });
    expect(big.status).toBe(413);
    expect(big.headers.get("cache-control")).toBe(NO_STORE);
  });

  it("enforces strict JSON-RPC ids, params and tool arguments", async () => {
    const nullId = await post("/v1/mcp", { jsonrpc: "2.0", id: null, method: "ping" });
    expect(nullId.status).toBe(400);
    expect((await nullId.json()) as RpcBody).toMatchObject({ id: null, error: { code: -32600 } });
    for (const id of [true, [1], Number.POSITIVE_INFINITY]) {
      const res = await post(
        "/v1/mcp",
        `{"jsonrpc":"2.0","id":${JSON.stringify(id) ?? "null"},"method":"ping"}`,
      );
      expect(((await res.json()) as RpcBody).error!.code).toBe(-32600);
    }
    for (const params of [[], "x", 1, null]) {
      const res = await post("/v1/mcp", { jsonrpc: "2.0", id: 7, method: "initialize", params });
      expect(res.status).toBe(200);
      expect((await res.json()) as RpcBody).toMatchObject({ id: 7, error: { code: -32602 } });
    }
    for (const args of [null, [], "x", 1]) {
      const { body } = await rpc("tools/call", {
        name: "convert_config_export",
        arguments: args,
      });
      expect(body.result).toBeUndefined();
      expect(body.error!.code).toBe(-32602);
    }
    // A notification with array params is still a notification: accepted, never answered.
    const note = await post("/v1/mcp", { jsonrpc: "2.0", method: "notifications/x", params: [] });
    expect(note.status).toBe(202);
  });

  it("requires a bearer token and keeps refusals private", async () => {
    const res = await post("/v1/mcp", { jsonrpc: "2.0", id: 1, method: "ping" }, null);
    expect(res.status).toBe(401);
    expect(res.headers.get("cache-control")).toBe(NO_STORE);
    const debug = await post(
      "/v1/debug/trace-promo",
      { tenantId: tenantA },
      "wrong-token-wrong-token-wrong",
    );
    expect(debug.status).toBe(401);
    expect(debug.headers.get("cache-control")).toBe(NO_STORE);
  });

  it("fails closed for a foreign or unknown tenant on every tenant-scoped tool", async () => {
    for (const t of CONVERT_MCP_TOOLS) {
      if (t.name === "convert_config_validate" || t.name === "convert_skills_get") continue;
      for (const tenantId of [tenantB, UNKNOWN_TENANT]) {
        const { body } = await rpc(
          "tools/call",
          { name: t.name, arguments: { tenant_id: tenantId } },
          SCOPED_TOKEN.reveal(),
        );
        expect(body.error, t.name).toEqual({
          code: -32003,
          message: "forbidden_tenant",
          data: { error: "forbidden_tenant" },
        });
      }
    }
    const scoped = await tool(
      "convert_config_export",
      { tenant_id: tenantA },
      SCOPED_TOKEN.reveal(),
    );
    expect(scoped.isError).toBe(false);
  });

  it("refuses secrets and PII in tool arguments", async () => {
    const result = await tool("convert_copurchase_opportunities", {
      tenant_id: tenantA,
      source_product_id: "shopper@example.test",
    });
    expect(result).toMatchObject({
      isError: true,
      structuredContent: { error: "unsafe_arguments" },
    });
  });
});

describe("growth, trace and config tools over /v1/mcp", () => {
  it("reads analytics, surveys and co-purchase opportunities", async () => {
    const overview = await tool("convert_analytics_overview", { tenant_id: tenantA, days: 30 });
    expect(overview.isError).toBe(false);
    expect(overview.structuredContent).toMatchObject({ tenantId: tenantA, days: 30 });
    const surveys = await tool("convert_surveys_summary", { tenant_id: tenantA });
    expect(surveys.structuredContent["surveys"]).toBeInstanceOf(Array);
    const pairs = await tool("convert_copurchase_opportunities", {
      tenant_id: tenantA,
      min_confidence: 0.2,
      limit: 500,
    });
    expect(pairs.isError).toBe(true);
    const ok = await tool("convert_copurchase_opportunities", {
      tenant_id: tenantA,
      min_confidence: 0.2,
    });
    expect(
      (ok.structuredContent["opportunities"] as Row[]).map((o) => o["targetVariantId"]),
    ).toEqual(["v-b", "v-c"]);
    const isolated = await tool("convert_copurchase_opportunities", { tenant_id: tenantB });
    expect(isolated.structuredContent["opportunities"]).toEqual([]);
  });

  it("traces offers and promos read-only", async () => {
    const before = await exposureCount(tenantA);
    const offer = await tool("convert_trace_offer", {
      tenant_id: tenantA,
      ruleset_id: "rs_ty_upsell",
      context: { cart },
      block_key: "blk_ty_upsell",
      subject_token: "cart-token-123",
    });
    expect(offer.isError, JSON.stringify(offer.structuredContent)).toBe(false);
    expect(offer.structuredContent).toMatchObject({
      rulesetSource: "stored",
      catalogSource: "host",
      trace: { matchedRuleIds: ["r_default"] },
      block: { found: true, experimentKey: "exp_ty_monetize", recordsExposure: false },
    });
    const promo = await tool("convert_trace_promo", {
      tenant_id: tenantA,
      subject_token: "cart-token-123",
    });
    expect(
      (promo.structuredContent["promos"] as Row[]).map((p) => [p["promoKey"], p["wouldShow"]]),
    ).toEqual([
      ["free_ship_bar", true],
      ["paused_bar", false],
    ]);
    expect(await exposureCount(tenantA)).toBe(before);
  });

  it("sizes, plans and drafts experiments and bundles without writing", async () => {
    const before = await exportConfigV1(h.db.pool, tenantA);
    const size = await tool("convert_experiment_sample_size", {
      tenant_id: tenantA,
      baseline_rate: 0.05,
      mde_relative: 0.2,
    });
    expect(size.isError).toBe(false);
    expect(size.structuredContent["controlExposures"] as number).toBeGreaterThan(0);
    const plan = await tool("convert_experiment_promote_plan", {
      tenant_id: tenantA,
      experiment_key: "exp_ty_monetize",
    });
    expect(plan.isError).toBe(false);
    expect(plan.structuredContent).toHaveProperty("treatments");
    const bundle = await tool("convert_draft_bundle", {
      tenant_id: tenantA,
      block_key: "blk_cart_bundle",
      surface: "cart",
      slot: "cart_drawer_footer",
      heading: "Complete the set",
      bundle_type: "quantity_break",
      quantity_break_tiers: [{ minQuantity: 2, percentOff: 10 }],
      variant_ids: [V(4)],
    });
    expect(bundle.isError, JSON.stringify(bundle.structuredContent)).toBe(false);
    expect(bundle.structuredContent).toHaveProperty("draftProfile");
    const experiment = await tool("convert_draft_experiment", {
      tenant_id: tenantA,
      experiment_key: "exp_cart_bundle",
      name: "Cart bundle test",
      surface: "thank_you",
      slot: "thank_you_after_details",
      guardrails,
      sample_size: { baselineRate: 0.05, mdeRelative: 0.2 },
    });
    expect(experiment.isError, JSON.stringify(experiment.structuredContent)).toBe(false);
    expect(experiment.structuredContent["experiment"]).toMatchObject({ key: "exp_cart_bundle" });
    expect((await exportConfigV1(h.db.pool, tenantA)).revision).toBe(before.revision);
  });

  it("gates live config apply on confirmation, then applies and invalidates the cache", async () => {
    const exported = await tool("convert_config_export", { tenant_id: tenantA });
    const config = exported.structuredContent["config"] as Row & {
      content_sha256: string;
      resources: Row & { promo_placements: Row[] };
    };
    const validated = await tool("convert_config_validate", { config });
    expect(validated.structuredContent["valid"]).toBe(true);
    const { content_sha256: _stale, ...edited } = config;
    const next = {
      ...edited,
      resources: {
        ...edited.resources,
        promo_placements: config.resources.promo_placements.map((p) =>
          p.key === "free_ship_bar" ? { ...p, messages: ["Free shipping over $75"] } : p,
        ),
      },
    };
    const diff = await tool("convert_config_diff", { tenant_id: tenantA, config: next });
    expect(diff.isError, JSON.stringify(diff.structuredContent)).toBe(false);
    const { base_revision, plan_hash } = diff.structuredContent;
    const dry = await tool("convert_config_apply", { tenant_id: tenantA, config: next });
    expect(dry.structuredContent).toMatchObject({ dry_run: true });
    const unconfirmed = await tool("convert_config_apply", {
      tenant_id: tenantA,
      config: next,
      dry_run: false,
      expected_revision: base_revision,
      plan_hash,
      idempotency_key: "mcp-v2-apply-1",
    });
    expect(unconfirmed).toMatchObject({
      isError: true,
      structuredContent: { error: "confirmation_required" },
    });
    invalidated.length = 0;
    const live = await tool("convert_config_apply", {
      tenant_id: tenantA,
      config: next,
      dry_run: false,
      confirm: true,
      expected_revision: base_revision,
      plan_hash,
      idempotency_key: "mcp-v2-apply-1",
    });
    expect(live.isError, JSON.stringify(live.structuredContent)).toBe(false);
    expect(live.structuredContent).toMatchObject({ dry_run: false, applied: true });
    expect(invalidated).toContain(tenantA);
    versionA = (await exportConfigV1(h.db.pool, tenantA)).version;
  });

  it("refuses unconfirmed, forced and premature promotion, then promotes and invalidates the cache", async () => {
    const args = {
      tenant_id: tenantA,
      experiment_key: "exp_ty_monetize",
      winner_variant_key: "upsell_v1",
    };
    expect(
      (
        await tool("convert_experiment_promote_winner", {
          ...args,
          confirm: false,
          expected_version: versionA,
        })
      ).structuredContent,
    ).toMatchObject({ error: "confirmation_required" });
    expect(
      (await tool("convert_experiment_promote_winner", { ...args, confirm: true }))
        .structuredContent,
    ).toMatchObject({ error: "precondition_required" });
    expect(
      (
        await tool("convert_experiment_promote_winner", {
          ...args,
          confirm: true,
          expected_version: versionA,
          force: true,
        })
      ).structuredContent,
    ).toMatchObject({ error: "invalid_arguments" });
    const premature = await tool("convert_experiment_promote_winner", {
      ...args,
      confirm: true,
      expected_version: versionA,
    });
    expect(premature).toMatchObject({
      isError: true,
      structuredContent: { error: "guardrails_not_met", status: 409 },
    });

    await seedExposures(tenantA, "control", 200, 20);
    await seedExposures(tenantA, "upsell_v1", 800, 560);
    const stale = await tool("convert_experiment_promote_winner", {
      ...args,
      confirm: true,
      expected_revision: "cfg_0000000000000000",
    });
    expect(stale.structuredContent).toMatchObject({ error: "config_conflict" });

    invalidated.length = 0;
    const { revision } = await exportConfigV1(h.db.pool, tenantA);
    const promoted = await tool("convert_experiment_promote_winner", {
      ...args,
      confirm: true,
      expected_revision: revision,
    });
    expect(promoted.isError, JSON.stringify(promoted.structuredContent)).toBe(false);
    expect(promoted.structuredContent).toMatchObject({
      status: "concluded",
      version: versionA + 1,
    });
    expect(invalidated).toContain(tenantA);
  });
});

describe("convert_experiment_promote_winner expected_revision", () => {
  const promote = (tenantId: string, expected_revision: string) =>
    tool("convert_experiment_promote_winner", {
      tenant_id: tenantId,
      experiment_key: "exp_ty_monetize",
      winner_variant_key: "upsell_v1",
      confirm: true,
      expected_revision,
    });
  const experimentStatus = async (tenantId: string) =>
    (
      await withTenantTransaction(h.db.pool, tenantId, (client) =>
        client.query<{ status: string }>(
          "select status from convert.experiments where key = 'exp_ty_monetize'",
        ),
      )
    ).rows[0]!.status;
  const freshTenant = async (shopId: string) => {
    const tenantId = await h.provisionTenant(shopId, false);
    await applyProfile(h.db.pool, tenantId, profile(tenantId), { actor: "seed", force: true });
    await seedExposures(tenantId, "control", 200, 20);
    await seedExposures(tenantId, "upsell_v1", 800, 560);
    return tenantId;
  };

  it("rejects a revision made stale by a config or host change that keeps config_version", async () => {
    const tenantId = await freshTenant("8103");
    const before = await exportConfigV1(h.db.pool, tenantId);
    await withTenantTransaction(h.db.pool, tenantId, (client) =>
      client.query(
        "update convert.blocks set enabled = not enabled where workspace_id = $1 and key = 'blk_cart_progress'",
        [tenantId],
      ),
    );
    const afterBlock = await exportConfigV1(h.db.pool, tenantId);
    expect(afterBlock.version).toBe(before.version);
    expect(afterBlock.revision).not.toBe(before.revision);
    const staleConfig = await promote(tenantId, before.revision);
    expect(staleConfig).toMatchObject({
      isError: true,
      structuredContent: { error: "config_conflict", status: 409, actualVersion: before.version },
    });

    const changed = await withTenantTransaction(h.db.pool, tenantId, (client) =>
      client.query(
        "update convert.host_connections set scopes = array_append(scopes, 'read_trace_probe') where workspace_id = $1",
        [tenantId],
      ),
    );
    expect(changed.rowCount).toBe(1);
    const afterHost = await exportConfigV1(h.db.pool, tenantId);
    expect(afterHost.version).toBe(before.version);
    expect(afterHost.revision).not.toBe(afterBlock.revision);
    const staleHost = await promote(tenantId, afterBlock.revision);
    expect(staleHost.structuredContent).toMatchObject({ error: "config_conflict", status: 409 });
    expect(await experimentStatus(tenantId)).toBe("running");

    const promoted = await promote(tenantId, afterHost.revision);
    expect(promoted.isError, JSON.stringify(promoted.structuredContent)).toBe(false);
    expect(promoted.structuredContent).toMatchObject({
      status: "concluded",
      version: before.version + 1,
    });
    expect(await experimentStatus(tenantId)).toBe("concluded");
  });

  it("verifies the revision under the tenant lock, so a racing change is rejected atomically", async () => {
    const tenantId = await freshTenant("8105");
    const { revision, version } = await exportConfigV1(h.db.pool, tenantId);
    let pending: ReturnType<typeof promote> | undefined;
    await withTenantTransaction(h.db.pool, tenantId, async (client) => {
      await client.query("select 1 from convert.tenants where workspace_id = $1 for update", [
        tenantId,
      ]);
      await client.query(
        "update convert.blocks set enabled = not enabled where workspace_id = $1 and key = 'blk_cart_progress'",
        [tenantId],
      );
      // The promotion starts while the revision still matches committed state, then waits on the tenant lock.
      pending = promote(tenantId, revision);
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    const raced = await pending!;
    expect(raced).toMatchObject({
      isError: true,
      structuredContent: { error: "config_conflict", status: 409, actualVersion: version },
    });
    expect(await experimentStatus(tenantId)).toBe("running");
  });
});

describe("POST /v1/debug", () => {
  it("traces a stored offer with block experiment visibility and never records exposures", async () => {
    const before = await exposureCount(tenantB);
    const res = await post("/v1/debug/trace-offer", {
      tenantId: tenantB,
      rulesetId: "rs_ty_upsell",
      context: { cart },
      blockKey: "blk_ty_upsell",
      subjectToken: "visitor-1",
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe(NO_STORE);
    const body = (await res.json()) as {
      trace: { rules: unknown[] };
      offers: Array<{ variantId: string }>;
      block: unknown;
    };
    expect(body.trace.rules[0]).toMatchObject({
      ruleId: "r_default",
      status: "matched",
      conditions: [
        { type: "cart_subtotal", passed: true, detail: "subtotalCents=3000; required min=2500" },
      ],
    });
    expect(body.offers.map((o) => o.variantId)).toEqual(["var_upsell_1", "var_upsell_2"]);
    expect(body.block).toMatchObject({
      found: true,
      experimentStatus: "running",
      assignment: { assigned: true },
      recordsExposure: false,
    });
    expect(JSON.stringify(body)).not.toContain("Ava");
    expect(await exposureCount(tenantB)).toBe(before);
  });

  it("resolves a concluded experiment from its winner with or without a subject token", async () => {
    const tenantId = await h.provisionTenant("8104", false);
    await applyProfile(h.db.pool, tenantId, profile(tenantId), { actor: "seed", force: true });
    const trace = async (blockKey: string, subjectToken?: string) => {
      const res = await post("/v1/debug/trace-offer", {
        tenantId,
        rulesetId: "rs_ty_upsell",
        context: { cart },
        blockKey,
        ...(subjectToken === undefined ? {} : { subjectToken }),
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { block: Row }).block;
    };
    const conclude = (winner: string) =>
      withTenantTransaction(h.db.pool, tenantId, (client) =>
        client.query(
          "update convert.experiments set status = 'concluded', winner_variant_key = $2 where workspace_id = $1 and key = 'exp_ty_monetize'",
          [tenantId, winner],
        ),
      );

    // Running without a token: unassigned, explained as a missing subject token.
    expect(await trace("blk_ty_upsell")).toMatchObject({
      experimentStatus: "running",
      assignment: { assigned: false, reason: "missing_subject_token" },
    });

    await conclude("control");
    for (const token of [undefined, "visitor-1"]) {
      expect(await trace("blk_ty_upsell", token)).toMatchObject({
        experimentStatus: "concluded",
        assignment: { assigned: true, variantKey: "control", isHoldout: true },
        wouldShow: false,
        reasons: ["experiment_variant_hides_block"],
      });
    }

    await conclude("upsell_v1");
    for (const token of [undefined, "visitor-1"]) {
      expect(await trace("blk_ty_upsell", token)).toMatchObject({
        experimentStatus: "concluded",
        assignment: { assigned: true, variantKey: "upsell_v1", isHoldout: false },
        wouldShow: true,
        reasons: [],
      });
    }
  });

  it("traces an inline draft with a synthetic catalog and explains binding drops", async () => {
    const res = await post("/v1/debug/trace-offer", {
      tenantId: tenantB,
      ruleset: {
        id: "rs_draft",
        name: "Draft",
        version: 1,
        enabled: true,
        rules: [
          {
            id: "r_bound",
            match: "all",
            conditions: [],
            action: {
              type: "collection_filter",
              collectionId: "col-acc",
              attributeBinding: { mode: "inherit_from_cart", requiredKeys: ["Monogram"] },
            },
          },
        ],
      },
      context: {
        cart,
        catalog: [
          {
            productId: "p-cap",
            variantId: "v-cap",
            priceCents: 900,
            collectionIds: ["col-acc"],
            available: true,
          },
          {
            productId: "p-hat",
            variantId: "v-hat",
            priceCents: 900,
            collectionIds: ["col-other"],
            available: true,
          },
        ],
      },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Row & {
      trace: { rules: Array<{ action: { dropped: unknown } }> };
      bindingDrops: unknown;
    };
    expect(body).toMatchObject({
      rulesetSource: "inline",
      catalogSource: "synthetic",
      wouldServe: false,
    });
    expect(body.trace.rules[0]!.action.dropped).toEqual([
      { variantId: "v-hat", reason: "collection_mismatch", detail: "not in col-acc" },
    ]);
    expect(body.bindingDrops).toEqual([
      { variantId: "v-cap", sourceRuleId: "r_bound", reason: "missing_required_keys" },
    ]);
  });

  it("validates bodies and tenant access", async () => {
    const both = await post("/v1/debug/trace-offer", {
      tenantId: tenantA,
      rulesetId: "rs_ty_upsell",
      ruleset: {},
      context: { cart },
    });
    expect(both.status).toBe(400);
    expect(both.headers.get("cache-control")).toBe(NO_STORE);
    const missing = await post("/v1/debug/trace-offer", {
      tenantId: tenantA,
      rulesetId: "rs_absent",
      context: { cart },
    });
    expect(missing.status).toBe(404);
    for (const path of ["/v1/debug/trace-offer", "/v1/debug/trace-promo"]) {
      const res = await post(
        path,
        { tenantId: tenantB, rulesetId: "rs_ty_upsell", context: { cart } },
        SCOPED_TOKEN.reveal(),
      );
      expect([400, 403]).toContain(res.status);
      expect(res.headers.get("cache-control")).toBe(NO_STORE);
    }
    const foreign = await post(
      "/v1/debug/trace-promo",
      { tenantId: tenantB },
      SCOPED_TOKEN.reveal(),
    );
    expect(foreign.status).toBe(403);
    expect(await foreign.json()).toEqual({ error: "forbidden_tenant" });
  });

  it("explains every promo decision and reports a missing key", async () => {
    const res = await post("/v1/debug/trace-promo", { tenantId: tenantB, kind: "promo_bar" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { promos: unknown[] };
    expect(body.promos).toEqual([
      expect.objectContaining({
        promoKey: "free_ship_bar",
        found: true,
        experimentDecision: "no_experiment",
        wouldShow: true,
        piiScanBlocked: false,
        projectedPromo: expect.objectContaining({ kind: "promo_bar" }),
      }),
      expect.objectContaining({ promoKey: "paused_bar", wouldShow: false, reasons: ["disabled"] }),
    ]);
    expect(body.promos[1]).not.toHaveProperty("projectedPromo");
    const missing = await post("/v1/debug/trace-promo", { tenantId: tenantB, promoKey: "nope" });
    expect(((await missing.json()) as { promos: unknown }).promos).toEqual([
      expect.objectContaining({
        promoKey: "nope",
        found: false,
        wouldShow: false,
        reasons: ["promo_not_found"],
      }),
    ]);
  });
});

describe("archway-convert-config mcp --url (stdio proxy to /v1/mcp)", () => {
  it("serves all nineteen tools over stdio with only a URL and an admin token", async () => {
    const server = await new Promise<ServerType>((resolve) => {
      const s = serve({ fetch: h.app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolve(s));
    });
    const { port } = server.address() as AddressInfo;
    const cliPath = fileURLToPath(new URL("../../../packages/config/dist/cli.js", import.meta.url));
    const { DATABASE_URL: _db, ...env } = process.env;
    const child = spawn(process.execPath, [cliPath, "mcp"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...env,
        CONVERT_URL: `http://127.0.0.1:${port}`,
        CONVERT_ADMIN_TOKEN: ADMIN_TOKEN.reveal(),
      },
    });
    const lines: RpcBody[] = [];
    createInterface({ input: child.stdout }).on("line", (line) =>
      lines.push(JSON.parse(line) as RpcBody),
    );
    const send = (message: unknown) => child.stdin.write(`${JSON.stringify(message)}\n`);
    try {
      send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18" },
      });
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
      send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "convert_trace_promo", arguments: { tenant_id: tenantB } },
      });
      child.stdin.end();
      const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
      expect(code).toBe(0);
      expect(lines.map((l) => l.id)).toEqual([1, 2, 3]);
      expect(lines[0]!.result!["serverInfo"]).toMatchObject({ name: "archway-convert" });
      expect(names(lines[1]!.result!["tools"])).toEqual(CONVERT_MCP_TOOLS.map((t) => t.name));
      expect(lines[2]!.result).toMatchObject({
        isError: false,
        structuredContent: { tenantId: tenantB },
      });
      expect(JSON.stringify(lines)).not.toContain(ADMIN_TOKEN.reveal());
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("C-1: tool arguments cannot smuggle a second tenant past authorization", () => {
  const scopedCall = async (name: string, args: string) => {
    const res = await post(
      "/v1/mcp",
      `{"jsonrpc":"2.0","id":${++rpcId},"method":"tools/call","params":{"name":"${name}","arguments":${args}}}`,
      SCOPED_TOKEN.reveal(),
    );
    return ((await res.json()) as RpcBody).result as { isError: boolean; structuredContent: Row };
  };
  const victimState = async () => ({
    revision: (await exportConfigV1(h.db.pool, tenantB)).revision,
    status: (
      await withTenantTransaction(h.db.pool, tenantB, (client) =>
        client.query<{ status: string }>(
          "select status from convert.experiments where key = 'exp_ty_monetize'",
        ),
      )
    ).rows[0]!.status,
  });

  const READ_TOOLS: Record<string, Record<string, unknown>> = {
    convert_analytics_overview: { days: 30 },
    convert_surveys_summary: {},
    convert_copurchase_opportunities: {},
    convert_draft_bundle: {
      block_key: "blk_cart_bundle",
      surface: "cart",
      slot: "cart_drawer_footer",
      heading: "Complete the set",
      bundle_type: "quantity_break",
      quantity_break_tiers: [{ minQuantity: 2, percentOff: 10 }],
      variant_ids: [V(4)],
    },
    convert_trace_offer: {
      ruleset_id: "rs_ty_upsell",
      context: { cart },
      block_key: "blk_ty_upsell",
      subject_token: "cart-token-123",
    },
    convert_trace_promo: { subject_token: "cart-token-123" },
    convert_experiment_promote_plan: { experiment_key: "exp_ty_monetize" },
  };

  it("refuses tenant_id plus tenantId in either key order on read tools", async () => {
    for (const [name, extra] of Object.entries(READ_TOOLS)) {
      const body = JSON.stringify(extra).slice(1, -1);
      const tail = body.length > 0 ? `,${body}` : "";
      for (const args of [
        `{"tenant_id":"${tenantA}","tenantId":"${tenantB}"${tail}}`,
        `{"tenantId":"${tenantB}","tenant_id":"${tenantA}"${tail}}`,
      ]) {
        const result = await scopedCall(name, args);
        expect(result.isError, `${name} ${args}`).toBe(true);
        expect(result.structuredContent, name).toMatchObject({ error: "invalid_arguments" });
        expect(JSON.stringify(result.structuredContent)).not.toContain(tenantB);
      }
    }
  });

  it("refuses the collision on convert_experiment_promote_winner and never mutates the victim", async () => {
    await seedExposures(tenantB, "control", 200, 20);
    await seedExposures(tenantB, "upsell_v1", 800, 560);
    const before = await victimState();
    expect(before.status).toBe("running");
    for (const order of ["ab", "ba"]) {
      const a = `"tenant_id":"${tenantA}"`;
      const b = `"tenantId":"${tenantB}"`;
      const keys = order === "ab" ? `${a},${b}` : `${b},${a}`;
      const result = await scopedCall(
        "convert_experiment_promote_winner",
        `{${keys},"experiment_key":"exp_ty_monetize","winner_variant_key":"upsell_v1","confirm":true,"expected_revision":"${before.revision}"}`,
      );
      expect(result).toMatchObject({
        isError: true,
        structuredContent: { error: "invalid_arguments" },
      });
    }
    expect(await victimState()).toEqual(before);
  });

  it("refuses camelCase, colliding and prototype keys", async () => {
    for (const args of [
      `{"tenant_id":"${tenantA}","expectedVersion":1}`,
      `{"tenant_id":"${tenantA}","days":30,"__proto__":{"tenantId":"${tenantB}"}}`,
      `{"tenant_id":"${tenantA}","constructor":{}}`,
      `{"tenant_id":"${tenantA}","prototype":{}}`,
      `{"tenant_id":"${tenantA}","Days":30}`,
      `{"tenant_id":"${tenantA}","days_":30}`,
    ]) {
      const result = await scopedCall("convert_analytics_overview", args);
      expect(result, args).toMatchObject({
        isError: true,
        structuredContent: { error: "invalid_arguments" },
      });
    }
    const ok = await scopedCall("convert_analytics_overview", `{"tenant_id":"${tenantA}"}`);
    expect(ok.isError).toBe(false);
    expect(ok.structuredContent).toMatchObject({ tenantId: tenantA });
  });
});
