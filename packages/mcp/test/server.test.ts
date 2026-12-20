import { beforeAll, afterAll, it, expect } from "vitest";
import { provisionTenant, withTenantTransaction } from "@archwayai/convert-db";
import { createTestDb, type TestDb } from "../../db/test/support/db.ts";
import { makeSampleProfile } from "../../config/test/support/fixtures.ts";
import type { ProfileRuleset } from "@archwayai/convert-config";
import { createConvertMcpServer } from "../src/index.ts";

let db: TestDb, tenantId: string, other: string, server: ReturnType<typeof createConvertMcpServer>;
const profile = makeSampleProfile();
const cart = { currencyCode: "USD", subtotalCents: 3000, lines: [] };
const names = [
  "convert_config_export",
  "convert_config_plan",
  "convert_config_apply",
  "convert_rules_preview",
  "convert_sample_size",
  "convert_draft_bundle",
  "convert_draft_experiment",
  "convert_promote_winner",
  "convert_promote_winner_plan",
  "convert_survey_summary",
];
function rpc(name: string, args: unknown) {
  return server.dispatch({
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: { name, arguments: args },
  });
}
/** A live legacy apply needs `confirm: true` and the `planHash` of the reviewed plan. */
async function confirmed(
  target: ReturnType<typeof createConvertMcpServer>,
  tenant: string,
  desired: unknown,
) {
  const reviewed = await target.callTool("convert_config_plan", {
    tenantId: tenant,
    profile: desired as typeof profile,
  });
  return { confirm: true as const, planHash: reviewed.planHash };
}
beforeAll(async () => {
  db = await createTestDb();
  async function tenant(shopId: string) {
    return (
      await provisionTenant(db.pool, {
        tenantKey: "shop:shopify:shopify:" + shopId,
        host: "shopify",
        deployment: "shopify",
        shopId,
      })
    ).tenantId;
  }
  tenantId = await tenant("987654321");
  other = await tenant("123");
  server = createConvertMcpServer({
    pool: db.pool,
    allowedTenantIds: [tenantId],
    actor: "session-agent",
  });
});
afterAll(async () => {
  await db.drop();
});

it("advertises schemas and handles malformed RPC without executing tools", async () => {
  const list = await server.dispatch({ jsonrpc: "2.0", id: 0, method: "tools/list", params: {} });
  expect(list).toMatchObject({
    id: 0,
    result: {
      tools: names.map((name) => ({
        name,
        inputSchema: { type: "object", required: expect.arrayContaining(["tenantId"]) },
      })),
    },
  });
  expect(await server.dispatch({ id: 4, method: "tools/list" })).toMatchObject({
    error: { code: -32600 },
  });
  expect(await server.dispatch({ jsonrpc: "2.0", id: 4, method: "write" })).toMatchObject({
    error: { code: -32601 },
  });
  expect(await rpc("unknown", {})).toMatchObject({ error: { code: -32602 } });
  expect(await server.dispatch({ jsonrpc: "2.0", id: null, method: "tools/list" })).toEqual({
    jsonrpc: "2.0",
    id: null,
    error: { code: -32600, message: "Invalid request" },
  });
});
it("fails fast on unsafe session actors or tenant scopes without echoing them", () => {
  const options = { pool: db.pool, actor: "session-agent", allowedTenantIds: [tenantId] };
  for (const bad of [
    { actor: "private@example.test" },
    { actor: "   " },
    { actor: "a".repeat(129) },
    { allowedTenantIds: [] },
    { allowedTenantIds: [tenantId, "private@example.test"] },
  ]) {
    expect(() => createConvertMcpServer({ ...options, ...bad })).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining("private") }),
    );
  }
});
it("accepts canonical UUIDs case-insensitively and reports unknown tenants", async () => {
  const canonical = "11111111-1111-1111-1111-111111111111";
  const missing = createConvertMcpServer({
    pool: db.pool,
    actor: "missing-agent",
    allowedTenantIds: [canonical.toUpperCase()],
  });
  for (const id of [canonical, canonical.toUpperCase()]) {
    await expect(
      missing.callTool("convert_survey_summary", { tenantId: id, surveyKey: "source" }),
    ).rejects.toMatchObject({ status: 404, message: "Tenant not found" });
    await expect(missing.callTool("convert_config_export", { tenantId: id })).rejects.toMatchObject(
      { status: 404 },
    );
  }
});
it("denies every out-of-scope tenant before parsing tool data", async () => {
  for (const name of names) {
    expect(await rpc(name, { tenantId: other })).toMatchObject({
      id: 7,
      error: { data: { status: 403 } },
    });
    expect(await rpc(name, {})).toMatchObject({ error: { code: -32602 } });
  }
  await expect(server.callTool("convert_config_export", { tenantId: other })).rejects.toMatchObject(
    { status: 403 },
  );
});
it("rejects impersonation, bypasses, unguarded writes and sensitive data", async () => {
  for (const extra of [
    { actor: "other", expectedVersion: 0 },
    { force: true, expectedVersion: 0 },
    {},
  ]) {
    expect(await rpc("convert_config_apply", { tenantId, profile, ...extra })).toMatchObject({
      error: { code: -32602 },
    });
  }
  for (const name of ["convert_config_plan", "convert_config_apply"]) {
    const result = await rpc(name, {
      tenantId,
      profile: { ...profile, host: { ...profile.host, shopDomain: "private@example.test" } },
      ...(name === "convert_config_apply"
        ? { expectedVersion: 0, confirm: true, planHash: `sha256:${"0".repeat(64)}` }
        : {}),
    });
    expect(result).toMatchObject({ error: { code: -32602 } });
    expect(JSON.stringify(result)).not.toContain("private");
  }
});
it("refuses a live legacy apply without confirm and the reviewed plan hash", async () => {
  const agent = createConvertMcpServer({
    pool: db.pool,
    actor: "confirm-agent",
    allowedTenantIds: [other],
  });
  const desired = {
    ...profile,
    host: { ...profile.host, shopId: "123", shopDomain: "confirm-123.myshopify.com" },
  };
  const before = await agent.callTool("convert_config_export", { tenantId: other });
  const reviewed = await agent.callTool("convert_config_plan", {
    tenantId: other,
    profile: desired,
  });
  expect(reviewed.planHash).toMatch(/^sha256:[0-9a-f]{64}$/);
  const guard = { expectedVersion: before.version };
  for (const extra of [
    {},
    { confirm: true },
    { planHash: reviewed.planHash },
    { confirm: false, planHash: reviewed.planHash },
  ]) {
    const response = await agent.dispatch({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "convert_config_apply",
        arguments: { tenantId: other, profile: desired, ...guard, ...extra },
      },
    });
    expect(response).toMatchObject({ error: { code: -32602 } });
  }
  await expect(
    agent.callTool("convert_config_apply", {
      tenantId: other,
      profile: {
        ...desired,
        rulesets: desired.rulesets.map((ruleset) => ({ ...ruleset, name: "Changed after review" })),
      },
      ...guard,
      confirm: true,
      planHash: reviewed.planHash,
    }),
  ).rejects.toMatchObject({ status: 409, data: { error: "plan_hash_mismatch" } });
  expect(
    await agent.callTool("convert_config_apply", {
      tenantId: other,
      profile: desired,
      ...guard,
      dryRun: true,
    }),
  ).toMatchObject({ dryRun: true, applied: false });
  expect(await agent.callTool("convert_config_export", { tenantId: other })).toEqual(before);
});
it("plans without writing, applies once under the session actor and reports conflicts", async () => {
  const initial = await server.callTool("convert_config_export", {
    tenantId: tenantId.toUpperCase(),
  });
  expect(initial.version).toBe(0);
  expect(await rpc("convert_config_plan", { tenantId, profile })).toMatchObject({
    result: { structuredContent: { plan: { hasChanges: true } } },
  });
  expect(await server.callTool("convert_config_export", { tenantId })).toEqual(initial);
  const review = await confirmed(server, tenantId, profile);
  expect(
    await rpc("convert_config_apply", {
      tenantId,
      profile,
      expectedDigest: initial.digest,
      ...review,
    }),
  ).toMatchObject({ result: { structuredContent: { applied: true, version: 1 } } });
  const current = await server.callTool("convert_config_export", { tenantId });
  const conflict = {
    status: 409,
    error: "config_conflict",
    actualVersion: 1,
    actualDigest: current.digest,
  };
  expect(
    await rpc("convert_config_apply", { tenantId, profile, expectedVersion: 0, ...review }),
  ).toMatchObject({ error: { code: -32009, data: conflict } });
  await expect(
    server.callTool("convert_config_apply", {
      tenantId,
      profile,
      expectedDigest: initial.digest,
      ...review,
    }),
  ).rejects.toMatchObject({ status: 409, data: conflict });
  expect(
    await server.callTool("convert_config_apply", {
      tenantId,
      profile,
      expectedVersion: 1,
      ...(await confirmed(server, tenantId, profile)),
    }),
  ).toMatchObject({ noOp: true });
  const audit = await withTenantTransaction(
    db.pool,
    tenantId,
    async (c) => (await c.query("select actor from convert.config_audit_log")).rows,
  );
  expect(audit).toEqual([{ actor: "session-agent" }]);
  expect(await rpc("convert_config_export", { tenantId })).toMatchObject({
    result: { structuredContent: { version: 1 } },
  });
});
it("previews draft and stored rules without changing config", async () => {
  const preview = createConvertMcpServer({
    pool: db.pool,
    actor: "preview-agent",
    allowedTenantIds: [other],
  });

  const previewRpc = (args: unknown) =>
    preview.dispatch({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "convert_rules_preview", arguments: args },
    });
  // One active Shopify tenant per shop domain.
  const desired = {
    ...profile,
    host: { ...profile.host, shopId: "123", shopDomain: "preview-123.myshopify.com" },
  };
  await preview.callTool("convert_config_apply", {
    tenantId: other,
    profile: desired,
    ...(await confirmed(preview, other, desired)),
    expectedVersion: 0,
  });
  const stored = { tenantId: other, cart, rulesetKey: "rs_ty_upsell" };
  expect(await previewRpc(stored)).toMatchObject({
    result: { structuredContent: { matchedRuleIds: ["r_default"] } },
  });
  const draft = { ...profile.rulesets[0]!, id: "draft" };
  expect(
    await preview.callTool("convert_rules_preview", { tenantId: other, cart, ruleset: draft }),
  ).toMatchObject({
    rulesetId: "draft",
    candidates: [{ variantId: "var_upsell_1" }, { variantId: "var_upsell_2" }],
  });
  expect(await previewRpc({ ...stored, ruleset: draft })).toMatchObject({
    error: { code: -32602 },
  });
  expect(await previewRpc({ ...stored, cart: { ...cart, subtotalCents: -1 } })).toMatchObject({
    error: { code: -32602 },
  });
  const line = {
    lineId: "l1",
    productId: "p1",
    variantId: "v1",
    quantity: 1,
    unitPriceCents: 3000,
  };
  for (const capped of [
    { ...cart, lines: Array.from({ length: 251 }, (_, i) => ({ ...line, lineId: `l${i}` })) },
    { ...cart, lines: [{ ...line, quantity: 10_001 }] },
    { ...cart, lines: [{ ...line, tags: Array.from({ length: 251 }, (_, i) => `t${i}`) }] },
    {
      ...cart,
      lines: [{ ...line, collectionIds: Array.from({ length: 101 }, (_, i) => `c${i}`) }],
    },
    {
      ...cart,
      lines: [
        {
          ...line,
          attributes: Array.from({ length: 51 }, (_, i) => ({ key: `k${i}`, value: "v" })),
        },
      ],
    },
  ]) {
    expect(await previewRpc({ ...stored, cart: capped })).toMatchObject({
      error: { code: -32602 },
    });
  }
  expect((await preview.callTool("convert_config_export", { tenantId: other })).version).toBe(1);
});
it("previews drafts against bounded catalog, customer, country, utm and copurchase context", async () => {
  const draft: ProfileRuleset = {
    id: "context",
    name: "Context",
    version: 1,
    enabled: true,
    maxResults: 10,
    rules: [
      {
        id: "r_country",
        match: "all",
        conditions: [{ type: "country_code", operator: "in", countries: ["CA"] }],
        action: { type: "collection_filter", collectionId: "gifts" },
      },
      {
        id: "r_customer",
        match: "all",
        conditions: [
          { type: "customer_tag", operator: "any", tags: ["vip"] },
          { type: "utm_param", param: "utm_source", operator: "equals", value: "newsletter" },
        ],
        action: { type: "copurchase", source: "cart_products" },
      },
    ],
    fallbackAction: { type: "static_variants", variantIds: ["v_fallback"] },
  };
  const context = {
    tenantId,
    ruleset: draft,
    cart: {
      ...cart,
      lines: [
        { lineId: "l1", productId: "p1", variantId: "v1", quantity: 1, unitPriceCents: 3000 },
      ],
    },
    countryCode: "CA",
    customer: { tags: ["vip"], isSubscriber: true, orderCount: 2 },
    utm: { utm_source: "newsletter" },
    catalog: [
      {
        productId: "p2",
        variantId: "v_gift",
        priceCents: 900,
        collectionIds: ["gifts"],
        available: true,
      },
    ],
    copurchaseEdges: [
      {
        sourceProductId: "p1",
        targetProductId: "p3",
        targetVariantId: "v_pair",
        cooccurrenceCount: 12,
        support: 0.2,
        confidence: 0.6,
        lift: 1.4,
      },
    ],
  };
  expect(await server.callTool("convert_rules_preview", context)).toMatchObject({
    matchedRuleIds: ["r_country", "r_customer"],
    candidates: expect.arrayContaining([
      expect.objectContaining({ variantId: "v_gift" }),
      expect.objectContaining({ variantId: "v_pair" }),
    ]),
  });
  expect(
    await server.callTool("convert_rules_preview", {
      ...context,
      countryCode: "US",
      customer: { tags: [] },
    }),
  ).toMatchObject({ matchedRuleIds: [], usedFallback: true });
  for (const bad of [
    { countryCode: "Canada" },
    { customer: { tags: ["private@example.test"] } },
    { utm: { utm_source: "x", extra: "y" } },
    { catalog: Array.from({ length: 501 }, () => context.catalog[0]) },
    { copurchaseEdges: [{ ...context.copurchaseEdges[0], confidence: 2 }] },
  ]) {
    const response = await rpc("convert_rules_preview", { ...context, ...bad });
    expect(response).toMatchObject({ error: { code: -32602, data: { status: 400 } } });
    expect(JSON.stringify(response)).not.toContain("private");
  }
});
it("returns only grouped option counts and percentages under PG18 FORCE RLS", async () => {
  const { rows } = await db.pool.query<{ version: number; relforcerowsecurity: boolean }>(
    "select current_setting('server_version_num')::int as version,relforcerowsecurity from pg_class where oid='convert.survey_responses'::regclass",
  );
  expect(rows[0]?.version).toBeGreaterThanOrEqual(180000);
  expect(rows[0]?.version).toBeLessThan(190000);
  expect(rows[0]?.relforcerowsecurity).toBe(true);
  for (const id of [tenantId, other]) {
    await withTenantTransaction(db.pool, id, async (c) => {
      await c.query(
        "insert into convert.survey_responses(tenant_id,survey_key,order_id,selected_option_key,other_text) select $1,'source',i::text,opt,'private@example.test' from unnest($2::text[]) with ordinality as t(opt,i)",
        [id, id === other ? ["foreign"] : ["a", "a", "a", "b"]],
      );
    });
  }
  const args = { tenantId, surveyKey: "source" };
  const summary = {
    total: 4,
    options: [
      { optionKey: "a", count: 3, percentage: 75 },
      { optionKey: "b", count: 1, percentage: 25 },
    ],
  };
  expect(await server.callTool("convert_survey_summary", args)).toEqual(summary);
  expect(await rpc("convert_survey_summary", args)).toMatchObject({
    result: { structuredContent: summary },
  });
  expect(await server.callTool("convert_survey_summary", { tenantId, surveyKey: "empty" })).toEqual(
    { total: 0, options: [] },
  );
  const visible = await withTenantTransaction(
    db.pool,
    tenantId,
    async (c) =>
      (await c.query<{ tenant_id: string }>("select tenant_id from convert.survey_responses")).rows,
  );
  expect(visible).toHaveLength(4);
  expect(visible.every((row) => row.tenant_id === tenantId)).toBe(true);
});
it("rounds percentages to one decimal and fails closed on corrupt historical rows", async () => {
  await withTenantTransaction(db.pool, tenantId, async (c) => {
    await c.query(
      "insert into convert.survey_responses(tenant_id,survey_key,order_id,selected_option_key) select $1,$2,'o'||i,opt from unnest($3::text[]) with ordinality as t(opt,i)",
      [tenantId, "split", ["a", "b", "c"]],
    );
    await c.query(
      "insert into convert.survey_responses(tenant_id,survey_key,order_id,selected_option_key) values ($1,'corrupt','o1','Not A Key')",
      [tenantId],
    );
  });
  expect(await server.callTool("convert_survey_summary", { tenantId, surveyKey: "split" })).toEqual(
    {
      total: 3,
      options: ["a", "b", "c"].map((optionKey) => ({ optionKey, count: 1, percentage: 33.3 })),
    },
  );
  const corrupt = await rpc("convert_survey_summary", { tenantId, surveyKey: "corrupt" });
  expect(corrupt).toMatchObject({ error: { code: -32603, data: { status: 500 } } });
  expect(JSON.stringify(corrupt)).not.toContain("Not A Key");
});

it("does not echo sensitive identifiers or draft values on either RPC path", async () => {
  const sensitive = "private@example.test";
  const result = await server.dispatch({ jsonrpc: "2.0", id: sensitive, method: "tools/list" });
  expect(result).toMatchObject({ id: null, error: { code: -32600 } });
  const draft = { ...profile.rulesets[0], name: sensitive };
  const response = await rpc("convert_rules_preview", { tenantId, cart, ruleset: draft });
  expect(response).toMatchObject({ error: { code: -32602 } });
  expect(JSON.stringify(response)).not.toContain(sensitive);
});

it("returns redacted profile validation issues without echoing raw values", async () => {
  const leaky = { ...profile, schemaVersion: "9", "leak@example.test": 1 };
  for (const name of ["convert_config_plan", "convert_config_apply"] as const) {
    const response = await rpc(name, {
      tenantId,
      profile: leaky,
      ...(name === "convert_config_apply"
        ? { expectedVersion: 1, confirm: true, planHash: `sha256:${"0".repeat(64)}` }
        : {}),
    });
    expect(response).toMatchObject({
      error: {
        code: -32602,
        message: "Invalid profile",
        data: {
          status: 400,
          error: "invalid_profile",
          issues: expect.arrayContaining([
            { path: "$", code: "unrecognized_keys", message: "[redacted]" },
            { path: "schemaVersion", code: "invalid", message: 'Invalid input: expected "1.0.0"' },
          ]),
        },
      },
    });
    expect(JSON.stringify(response)).not.toContain("leak");
  }
  await expect(
    server.callTool("convert_config_apply", {
      tenantId,
      profile: leaky as unknown as typeof profile,
      expectedVersion: 1,
      confirm: true,
      planHash: `sha256:${"0".repeat(64)}`,
    }),
  ).rejects.toMatchObject({ status: 400, data: { error: "invalid_profile" } });
});

it("plans a sample and reports guardrails without changing configuration", async () => {
  expect(
    await server.callTool("convert_sample_size", {
      tenantId,
      baselineRate: 0.1,
      mdeRelative: 0.2,
      dailyTraffic: 1000,
    }),
  ).toMatchObject({ totalExposures: 7682, estimatedDays: 8 });
  const baseline = await server.callTool("convert_config_export", { tenantId });
  await server.callTool("convert_config_apply", {
    tenantId,
    profile,
    expectedVersion: baseline.version,
    ...(await confirmed(server, tenantId, profile)),
  });
  const before = await server.callTool("convert_config_export", { tenantId });
  const plan = await server.callTool("convert_promote_winner_plan", {
    tenantId,
    experimentKey: "exp_ty_monetize",
  });
  expect(plan.treatments).toMatchObject([
    { bayesianWinProbability: 0.5, srmWarning: false, guardrailsPassed: false },
  ]);
  expect(await server.callTool("convert_config_export", { tenantId })).toEqual(before);
});

it("evaluates bounded inventory, metafields and metadata without accepting prototype or sensitive keys", async () => {
  const field = { namespace: "details", key: "category", value: "fruit" };
  const line = {
    lineId: "a",
    productId: "p",
    variantId: "v",
    quantity: 1,
    unitPriceCents: 3000,
    inventoryQuantity: 3,
    metafields: [field],
  };
  const args = {
    tenantId,
    cart: { ...cart, lines: [line] },
    catalog: [
      {
        productId: "p2",
        variantId: "v2",
        available: true,
        collectionIds: [],
        priceCents: 500,
        metafields: [field],
        inventoryQuantity: null,
      },
    ],
    metadata: { season: "spring" },
    ruleset: {
      id: "preview",
      name: "Inventory",
      rules: [
        {
          id: "match",
          match: "all",
          conditions: [
            { type: "product_metafield", ...field, operator: "equals" },
            { type: "inventory_level", min: 3 },
          ],
          action: {
            type: "static_variants",
            variantIds: ["v2"],
            copyOverride: { heading: "For {{metadata.season}}" },
          },
        },
      ],
    },
  };
  expect(await rpc("convert_rules_preview", args)).toMatchObject({
    result: {
      structuredContent: { matchedRuleIds: ["match"], copyOverride: { heading: "For spring" } },
    },
  });
  for (const invalid of [
    ...[
      { private: "private@example.test" },
      { api_secret: "x" },
      { ["__proto__"]: "x" },
      { constructor: "x" },
      { prototype: "x" },
      { x: "x".repeat(257) },
      Object.fromEntries(Array.from({ length: 51 }, (_, i) => ["a" + i, "x"])),
    ].map((metadata) => ({ metadata })),
    { cart: { ...cart, lines: [{ ...line, inventoryQuantity: -1 }] } },
    {
      catalog: [
        { ...args.catalog[0], metafields: Array.from({ length: 51 }, () => ({ ...field })) },
      ],
    },
  ]) {
    expect(await rpc("convert_rules_preview", { ...args, ...invalid })).toMatchObject({
      error: { data: { status: 400 } },
    });
  }
});
