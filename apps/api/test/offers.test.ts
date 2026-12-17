import { randomUUID } from "node:crypto";
import { withTenantTransaction } from "@archwayai/convert-db";
import { afterAll, beforeAll, expect, it } from "vitest";
import { MAX_SIGNED_BODY_BYTES } from "../src/app.ts";
import { createHarness, type Harness } from "./support/harness.ts";

let h: Harness;
let tenantId: string;
let paused: string;
const context = {
  cart: {
    currencyCode: "USD",
    subtotalCents: 100,
    lines: [{ lineId: "a", productId: "p", variantId: "v", quantity: 1, unitPriceCents: 100 }],
  },
  copurchaseEdges: [
    {
      sourceProductId: "p",
      targetProductId: "untrusted",
      targetVariantId: "fake",
      cooccurrenceCount: 99,
      support: 1,
      confidence: 1,
      lift: 1,
    },
  ],
};
const body = { rulesetId: "related", context };
function post(headers: Record<string, string>, payload: unknown = body, server = h) {
  return server.app.request("/v1/offers", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(payload),
  });
}
beforeAll(async () => {
  h = await createHarness();
  tenantId = await h.provisionTenant("active", false);
  paused = await h.provisionTenant("paused", false);
  for (const id of [tenantId, paused]) {
    await withTenantTransaction(h.db.pool, id, async (client) => {
      const definition = {
        id: "related",
        name: "Related",
        enabled: true,
        version: 1,
        rules: [
          {
            id: "pair",
            match: "all",
            conditions: [{ type: "cart_contains_product", operator: "all", productIds: ["p"] }],
            action: { type: "copurchase" },
          },
        ],
      };
      await client.query(
        `insert into convert.rulesets(tenant_id,key,name,definition_json,enabled) values ($1,'related','Related',$2,true),($1,'disabled','Disabled',$2,false)`,
        [id, definition],
      );
      await client.query(
        `insert into convert.copurchase_edges(tenant_id,source_product_id,target_product_id,target_variant_id,cooccurrence_count,support,confidence) values ($1,'p','q',$2,10,0.2,0.5)`,
        [id, id === tenantId ? "live" : "foreign"],
      );
      if (id === paused)
        await client.query("update convert.tenants set status='paused' where tenant_id=$1", [id]);
    });
  }
});
afterAll(async () => h.db.drop());

it("evaluates the SDK body against only the active tenant's live edges", async () => {
  for (const header of ["x-tenant-id", "X-Archway-Tenant-Id"]) {
    const res = await post({ [header]: tenantId });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      rulesetId: "related",
      matchedRuleIds: ["pair"],
      candidates: [expect.objectContaining({ variantId: "live", sourceRuleId: "pair" })],
    });
  }
});
it("hides inactive, unknown and disabled rulesets behind one response", async () => {
  for (const [id, key] of [
    [paused, "related"],
    [randomUUID(), "related"],
    [tenantId, "disabled"],
    [tenantId, "missing"],
  ] as const) {
    const res = await post({ "x-tenant-id": id }, { ...body, rulesetId: key });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "ruleset_not_found" });
  }
});
it("rejects conflicting tenants, unbounded bodies and unexpected nested fields", async () => {
  const headers = { "x-tenant-id": tenantId };
  expect((await post({})).status).toBe(401);
  expect((await post({ ...headers, "x-archway-tenant-id": paused })).status).toBe(403);
  expect((await post(headers, "x".repeat(MAX_SIGNED_BODY_BYTES))).status).toBe(413);
  for (const invalid of [
    { ...body, rulesetId: "invalid key" },
    { ...body, context: { ...context, customer: { name: "invalid" } } },
    { ...body, context: { ...context, cart: { ...context.cart, lines: [{}] } } },
  ]) {
    expect((await post(headers, invalid)).status).toBe(400);
  }
});
it("never falls back to header authentication when a session resolver is configured", async () => {
  let scopedTenant = tenantId;
  const scoped = await createHarness({
    resolveStorefrontSession: (req) =>
      req.headers.has("authorization") ? { tenantId: scopedTenant } : null,
  });
  try {
    expect((await post({ "x-tenant-id": tenantId }, body, scoped)).status).toBe(401);
    expect(
      (await post({ "x-tenant-id": paused, authorization: "present" }, body, scoped)).status,
    ).toBe(403);
    scopedTenant = await scoped.provisionTenant("session", false);
    await withTenantTransaction(scoped.db.pool, scopedTenant, async (client) => {
      await client.query(
        `insert into convert.rulesets(tenant_id,key,name,definition_json)
        values ($1,'related','Related',$2)`,
        [
          scopedTenant,
          {
            id: "related",
            name: "Related",
            enabled: true,
            version: 1,
            rules: [],
            fallbackAction: { type: "static_variants", variantIds: ["session"] },
          },
        ],
      );
    });
    const res = await post({ authorization: "present" }, body, scoped);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ candidates: [{ variantId: "session" }] });
  } finally {
    await scoped.db.drop();
  }
});
