import type { DbClient } from "@archwayai/convert-db";

export interface ProductVariantRef {
  readonly productId: string;
  readonly variantId: string;
}

/**
 * Serializes co-purchase writers of one tenant until the transaction ends. Every order refreshes every edge of the
 * tenant, so two concurrent writers that each upserted different edges would otherwise deadlock.
 */
export async function lockTenantCopurchase(client: DbClient, tenantId: string): Promise<void> {
  await client.query(
    "select pg_advisory_xact_lock(hashtextextended('convert.copurchase:' || $1, 0))",
    // One tenant, one lock: an upper-case UUID must not take a different lock than its canonical form.
    [tenantId.toLowerCase()],
  );
}

/** Distinct (product, variant) pairs of an order, in first-seen order. Quantity never affects co-purchase counts. */
export function distinctOrderItems(lines: readonly ProductVariantRef[]): ProductVariantRef[] {
  const seen = new Set<string>();
  const out: ProductVariantRef[] = [];
  for (const line of lines) {
    const key = `${line.productId}\0${line.variantId}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ productId: line.productId, variantId: line.variantId });
    }
  }
  return out;
}

/**
 * Adds one order to the product and variant counts and to every (source product -> target variant) edge of distinct
 * products.
 */
export async function applyOrderToCopurchase(
  client: DbClient,
  tenantId: string,
  items: readonly ProductVariantRef[],
): Promise<number> {
  const products = [...new Set(items.map((item) => item.productId))];
  if (products.length === 0) {
    return 0;
  }
  await client.query(
    `insert into convert.copurchase_product_counts (tenant_id, product_id, order_count)
     select $1, product_id, 1 from unnest($2::text[]) as product_id
     on conflict (tenant_id, product_id) do update set
       order_count = convert.copurchase_product_counts.order_count + 1,
       updated_at = now()`,
    [tenantId, products],
  );
  await client.query(
    `insert into convert.copurchase_variant_counts (tenant_id, variant_id, order_count)
     select $1, variant_id, 1 from unnest($2::text[]) as variant_id
     on conflict (tenant_id, variant_id) do update set
       order_count = convert.copurchase_variant_counts.order_count + 1,
       updated_at = now()`,
    [tenantId, [...new Set(items.map((item) => item.variantId))]],
  );

  const sources: string[] = [];
  const targetProducts: string[] = [];
  const targetVariants: string[] = [];
  for (const source of products) {
    for (const target of items) {
      if (target.productId !== source) {
        sources.push(source);
        targetProducts.push(target.productId);
        targetVariants.push(target.variantId);
      }
    }
  }
  if (sources.length === 0) {
    return 0;
  }
  const res = await client.query(
    `insert into convert.copurchase_edges
       (tenant_id, source_product_id, target_product_id, target_variant_id, cooccurrence_count)
     select $1, s, tp, tv, 1 from unnest($2::text[], $3::text[], $4::text[]) as e(s, tp, tv)
     on conflict (tenant_id, source_product_id, target_variant_id) do update set
       target_product_id = excluded.target_product_id,
       cooccurrence_count = convert.copurchase_edges.cooccurrence_count + 1,
       updated_at = now()`,
    [tenantId, sources, targetProducts, targetVariants],
  );
  return res.rowCount ?? 0;
}

/**
 * Recomputes support, confidence, and lift for every edge of the tenant from integer counts, where s is the source
 * product and t the target variant the edge recommends:
 * support = n(s,t)/N, confidence = n(s,t)/n(s), lift = n(s,t)·N / (n(s)·n(t)).
 */
export async function refreshCopurchaseMetrics(client: DbClient, tenantId: string): Promise<void> {
  await client.query(
    `with total as (
       select count(*)::float8 as n from convert.order_receipts where tenant_id = $1
     )
     update convert.copurchase_edges e set
       support = least(1, e.cooccurrence_count / total.n),
       confidence = least(1, e.cooccurrence_count::float8 / sc.order_count),
       lift = (e.cooccurrence_count::double precision * total.n)
              / (sc.order_count::double precision * vc.order_count),
       updated_at = now()
     from total, convert.copurchase_product_counts sc, convert.copurchase_variant_counts vc
     where e.tenant_id = $1
       and total.n > 0
       and sc.tenant_id = $1 and sc.product_id = e.source_product_id and sc.order_count > 0
       and vc.tenant_id = $1 and vc.variant_id = e.target_variant_id and vc.order_count > 0`,
    [tenantId],
  );
}

/** Rebuilds counts and edges from the IDs-only order receipts, then recomputes every metric. */
export async function rebuildCopurchaseMatrix(client: DbClient, tenantId: string): Promise<number> {
  await lockTenantCopurchase(client, tenantId);
  await client.query("delete from convert.copurchase_edges where tenant_id = $1", [tenantId]);
  await client.query("delete from convert.copurchase_product_counts where tenant_id = $1", [
    tenantId,
  ]);
  await client.query("delete from convert.copurchase_variant_counts where tenant_id = $1", [
    tenantId,
  ]);
  await client.query(
    `insert into convert.copurchase_product_counts (tenant_id, product_id, order_count)
     select $1, product_id, count(*)
     from (
       select distinct r.order_id, l->>'productId' as product_id
       from convert.order_receipts r, jsonb_array_elements(r.lines_json) l
       where r.tenant_id = $1
     ) per_order
     group by product_id`,
    [tenantId],
  );
  await client.query(
    `insert into convert.copurchase_variant_counts (tenant_id, variant_id, order_count)
     select $1, variant_id, count(*)
     from (
       select distinct r.order_id, l->>'variantId' as variant_id
       from convert.order_receipts r, jsonb_array_elements(r.lines_json) l
       where r.tenant_id = $1
     ) per_order
     group by variant_id`,
    [tenantId],
  );
  const res = await client.query(
    `insert into convert.copurchase_edges
       (tenant_id, source_product_id, target_product_id, target_variant_id, cooccurrence_count)
     select $1, s.product_id, min(t.product_id), t.variant_id, count(distinct s.order_id)
     from (
       select distinct r.order_id, l->>'productId' as product_id
       from convert.order_receipts r, jsonb_array_elements(r.lines_json) l
       where r.tenant_id = $1
     ) s
     join (
       select distinct r.order_id, l->>'productId' as product_id, l->>'variantId' as variant_id
       from convert.order_receipts r, jsonb_array_elements(r.lines_json) l
       where r.tenant_id = $1
     ) t on t.order_id = s.order_id and t.product_id <> s.product_id
     group by s.product_id, t.variant_id`,
    [tenantId],
  );
  await refreshCopurchaseMetrics(client, tenantId);
  return res.rowCount ?? 0;
}
