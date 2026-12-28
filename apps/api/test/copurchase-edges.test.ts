import { withTenantTransaction } from "@archwayai/convert-db";
import { Secret } from "@archwayai/convert-host";
import type { Ruleset } from "@archwayai/convert-rules-engine";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { loadFunnel } from "../src/routes/post-purchase.ts";
import { liveEdges, MAX_EDGES_PER_SOURCE_PRODUCT } from "../src/cache.ts";
import type { ApiDeps } from "../src/app.ts";
import { createHarness, SUBJECT_KEY, P, V, type Harness } from "./support/harness.ts";

const copurchaseRuleset = {
  id: "items",
  name: "Items",
  enabled: true,
  version: 1,
  maxResults: 50,
  rules: [
    {
      id: "related",
      match: "all",
      conditions: [],
      action: { type: "copurchase", minConfidence: 0, minSupport: 0 },
    },
  ],
} as unknown as Ruleset;

async function seedEdges(h: Harness, tenantId: string): Promise<void> {
  await withTenantTransaction(h.db.pool, tenantId, async (client) => {
    // prod_a: 210 edges, all more confident than prod_b's single edge.
    await client.query(
      `insert into convert.copurchase_edges
         (workspace_id, source_product_id, target_product_id, target_variant_id, cooccurrence_count, support, confidence, lift)
       select $1, $2, 'gid://shopify/Product/' || (1000 + g), 'gid://shopify/ProductVariant/' || (1000 + g),
              50, 0.9, 0.9 - g / 1000.0, 1
       from generate_series(1, 210) g`,
      [tenantId, P(1)],
    );
    await client.query(
      `insert into convert.copurchase_edges
         (workspace_id, source_product_id, target_product_id, target_variant_id, cooccurrence_count, support, confidence, lift)
       values ($1, $2, $3, $4, 3, 0.9, 0.1, 1)`,
      [tenantId, P(2), P(4), V(4)],
    );
  });
}

describe("PG18 per-source bounded co-purchase edges", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness({});
  });
  afterAll(async () => h.db.drop());
  const funnelDeps = () =>
    ({
      pool: h.db.pool,
      subjectHashKey: SUBJECT_KEY,
      postPurchaseSigningKey: new Secret(randomUUID()),
    }) as unknown as ApiDeps;

  it("liveEdges returns the second product's edge even when the first has 210 stronger edges", async () => {
    const tenantId = await h.provisionTenant("edges-live", false);
    await seedEdges(h, tenantId);
    const edges = await withTenantTransaction(h.db.pool, tenantId, (client) =>
      liveEdges(client, tenantId, [P(1), P(2)], [copurchaseRuleset]),
    );
    expect(edges.filter((e) => e.sourceProductId === P(2))).toHaveLength(1);
    expect(edges.filter((e) => e.sourceProductId === P(1))).toHaveLength(
      MAX_EDGES_PER_SOURCE_PRODUCT,
    );
    // Still globally ordered by confidence.
    const confidences = edges.map((e) => e.confidence);
    expect(confidences).toEqual(confidences.toSorted((a, b) => b - a));
    expect(edges.at(-1)).toMatchObject({ sourceProductId: P(2), targetVariantId: V(4) });
  });

  it("computes support exactly on read from the tenant order counter, not from the stored column", async () => {
    const tenantId = await h.provisionTenant("edges-support", false);
    await seedEdges(h, tenantId);
    const read = () =>
      withTenantTransaction(h.db.pool, tenantId, (client) =>
        liveEdges(client, tenantId, [P(2)], [copurchaseRuleset]),
      );
    // No counter row: the stored (stale) support is served.
    expect((await read())[0]?.support).toBeCloseTo(0.9, 10);

    await withTenantTransaction(h.db.pool, tenantId, (client) =>
      client.query(
        "insert into convert.tenant_order_counters (workspace_id, order_count) values ($1, 12)",
        [tenantId],
      ),
    );
    // 3 co-occurrences in 12 orders, though the stored support column still says 0.9.
    expect((await read())[0]?.support).toBeCloseTo(0.25, 10);
    // More orders arrive; support stays exact with the same stored edge row.
    await withTenantTransaction(h.db.pool, tenantId, (client) =>
      client.query(
        "update convert.tenant_order_counters set order_count = 30 where workspace_id=$1",
        [tenantId],
      ),
    );
    expect((await read())[0]?.support).toBeCloseTo(0.1, 10);
    const stored = await h.db.pool.query<{ support: number }>(
      "select support from convert.copurchase_edges where workspace_id=$1 and source_product_id=$2",
      [tenantId, P(2)],
    );
    expect(stored.rows[0]?.support).toBeCloseTo(0.9, 10);
  });

  it("the post-purchase edge CTE uses the same per-source bound and exact support", async () => {
    const tenantId = await h.provisionTenant("edges-post-purchase", false);
    await seedEdges(h, tenantId);
    const funnel = {
      key: "recommend",
      enabled: true,
      blockType: "post_purchase_funnel",
      surface: "post_purchase",
      slot: "purchase.checkout.post-purchase.render",
      displayOrder: 0,
      steps: [{ stepKey: "first", heading: "More", rulesetKey: "items", timerSeconds: 60 }],
    };
    await withTenantTransaction(h.db.pool, tenantId, async (client) => {
      await client.query(
        "insert into convert.rulesets (workspace_id,key,name,definition_json) values ($1,$2,$3,$4)",
        [tenantId, "items", "Items", copurchaseRuleset],
      );
      await client.query(
        `insert into convert.blocks (workspace_id,key,surface,slot,block_type,config_json)
         values ($1,$2,$3,$4,$5,$6)`,
        [tenantId, funnel.key, funnel.surface, funnel.slot, funnel.blockType, funnel],
      );
    });
    const scope = await loadFunnel(
      funnelDeps(),
      { tenantId, referenceId: randomUUID(), orderId: "5001", funnelKey: "recommend" },
      true,
      [P(1), P(2)],
    );
    expect(scope).not.toBeNull();
    const edges = scope!.edges;
    // 210 stronger prod_a edges must not crowd out prod_b's lone edge.
    expect(edges.filter((e) => e.sourceProductId === P(1))).toHaveLength(
      MAX_EDGES_PER_SOURCE_PRODUCT,
    );
    expect(edges.filter((e) => e.sourceProductId === P(2))).toMatchObject([
      { targetVariantId: V(4) },
    ]);

    await withTenantTransaction(h.db.pool, tenantId, (client) =>
      client.query(
        "insert into convert.tenant_order_counters (workspace_id, order_count) values ($1, 12)",
        [tenantId],
      ),
    );
    const exact = await loadFunnel(
      funnelDeps(),
      { tenantId, referenceId: randomUUID(), orderId: "5001", funnelKey: "recommend" },
      true,
      [P(2)],
    );
    expect(exact!.edges[0]?.support).toBeCloseTo(0.25, 10);
  });
  it("breaks full ties across source products deterministically by sourceProductId ascending", async () => {
    const tenantId = await h.provisionTenant("edges-ties", false);
    await withTenantTransaction(h.db.pool, tenantId, async (client) => {
      for (const source of [P(3), P(1), P(2)]) {
        await client.query(
          `insert into convert.copurchase_edges
             (workspace_id, source_product_id, target_product_id, target_variant_id, cooccurrence_count, support, confidence, lift)
           values ($1, $2, $3, $4, 5, 0.5, 0.5, 1)`,
          [tenantId, source, P(4), V(4)],
        );
      }
      await client.query(
        "insert into convert.rulesets (workspace_id,key,name,definition_json) values ($1,$2,$3,$4)",
        [tenantId, "items", "Items", copurchaseRuleset],
      );
      const funnel = {
        key: "recommend",
        enabled: true,
        blockType: "post_purchase_funnel",
        surface: "post_purchase",
        slot: "purchase.checkout.post-purchase.render",
        displayOrder: 0,
        steps: [{ stepKey: "first", heading: "More", rulesetKey: "items", timerSeconds: 60 }],
      };
      await client.query(
        `insert into convert.blocks (workspace_id,key,surface,slot,block_type,config_json)
         values ($1,$2,$3,$4,$5,$6)`,
        [tenantId, funnel.key, funnel.surface, funnel.slot, funnel.blockType, funnel],
      );
    });
    const expected = [P(1), P(2), P(3)];
    const live = await withTenantTransaction(h.db.pool, tenantId, (client) =>
      liveEdges(client, tenantId, [P(3), P(2), P(1)], [copurchaseRuleset]),
    );
    expect(live.map((e) => e.sourceProductId)).toEqual(expected);
    const scope = await loadFunnel(
      funnelDeps(),
      { tenantId, referenceId: randomUUID(), orderId: "5002", funnelKey: "recommend" },
      true,
      [P(3), P(2), P(1)],
    );
    expect(scope!.edges.map((e) => e.sourceProductId)).toEqual(expected);
  });
});
