import type { DbClient } from "@archwayai/convert-db";

export interface ProductVariantRef {
  readonly productId: string;
  readonly variantId: string;
}

/**
 * Exclusive tenant co-purchase lock for order ingestion, rebuilds, and metric refreshes.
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
 * Pair expansion is quadratic in distinct products. Past this many (the first 50 in ASCII order, so the choice is
 * deterministic and identical on incremental ingest and rebuild) an order contributes no further edges, which
 * bounds one order to at most 50 x 49 = 2,450 product-to-product pairs for single-variant products.
 */
export const MAX_COPURCHASE_PRODUCTS = 50;

const byAscii = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Adds one order to product counts, variant counts, and every (source product -> target variant) edge of
 * distinct products in one batched PostgreSQL CTE with canonical sorted key order (deadlock-free under concurrency).
 */
export async function applyOrderToCopurchase(
  client: DbClient,
  tenantId: string,
  items: readonly ProductVariantRef[],
): Promise<number> {
  const products = [...new Set(items.map((item) => item.productId))].toSorted(byAscii);
  if (products.length === 0) {
    return 0;
  }
  const variants = [...new Set(items.map((item) => item.variantId))].toSorted(byAscii);

  const pairProducts = products.slice(0, MAX_COPURCHASE_PRODUCTS);
  const pairProductSet = new Set(pairProducts);
  const pairItems = items.filter((item) => pairProductSet.has(item.productId));
  const pairs: Array<{ source: string; targetProduct: string; targetVariant: string }> = [];
  for (const source of pairProducts) {
    for (const target of pairItems) {
      if (target.productId !== source) {
        pairs.push({
          source,
          targetProduct: target.productId,
          targetVariant: target.variantId,
        });
      }
    }
  }
  pairs.sort((a, b) => byAscii(a.source, b.source) || byAscii(a.targetVariant, b.targetVariant));

  if (pairs.length === 0) {
    await client.query(
      `with pc as (
         insert into convert.copurchase_product_counts (tenant_id, product_id, order_count)
         select $1, product_id, 1 from unnest($2::text[]) as product_id
         on conflict (tenant_id, product_id) do update set
           order_count = convert.copurchase_product_counts.order_count + 1,
           updated_at = now()
       )
       insert into convert.copurchase_variant_counts (tenant_id, variant_id, order_count)
       select $1, variant_id, 1 from unnest($3::text[]) as variant_id
       on conflict (tenant_id, variant_id) do update set
         order_count = convert.copurchase_variant_counts.order_count + 1,
         updated_at = now()`,
      [tenantId, products, variants],
    );
    return 0;
  }

  const res = await client.query<{ edges_updated: number }>(
    `with pc as (
       insert into convert.copurchase_product_counts (tenant_id, product_id, order_count)
       select $1, product_id, 1 from unnest($2::text[]) as product_id
       on conflict (tenant_id, product_id) do update set
         order_count = convert.copurchase_product_counts.order_count + 1,
         updated_at = now()
     ), vc as (
       insert into convert.copurchase_variant_counts (tenant_id, variant_id, order_count)
       select $1, variant_id, 1 from unnest($3::text[]) as variant_id
       on conflict (tenant_id, variant_id) do update set
         order_count = convert.copurchase_variant_counts.order_count + 1,
         updated_at = now()
     ), ed as (
       insert into convert.copurchase_edges
         (tenant_id, source_product_id, target_product_id, target_variant_id, cooccurrence_count)
       select $1, s, tp, tv, 1 from unnest($4::text[], $5::text[], $6::text[]) as e(s, tp, tv)
       on conflict (tenant_id, source_product_id, target_variant_id) do update set
         target_product_id = excluded.target_product_id,
         cooccurrence_count = convert.copurchase_edges.cooccurrence_count + 1,
         updated_at = now()
       returning 1
     )
     select count(*)::int as edges_updated from ed`,
    [
      tenantId,
      products,
      variants,
      pairs.map((p) => p.source),
      pairs.map((p) => p.targetProduct),
      pairs.map((p) => p.targetVariant),
    ],
  );
  return res.rows[0]?.edges_updated ?? 0;
}

/**
 * Targeted O(touched edges) metric refresh for a single order:
 * - Always updates `confidence`, `support`, and `lift` for every edge touching this order's products/variants
 *   (so `confidence = n(s,t)/n(s)`, which ranks all checkout/cart queries, is 100% exact on every order).
 * - For small catalogs (`N <= 100`) or at every >=1% order-volume milestone (`N % max(100, floor(N/100)) == 0`),
 *   runs a full refresh of untouched edges' `support` and `lift` so global metrics stay exact at small N and
 *   within <1% drift at large N without O(E) MVCC bloat on every webhook.
 */
export async function refreshCopurchaseMetricsForOrder(
  client: DbClient,
  tenantId: string,
  items: readonly ProductVariantRef[],
): Promise<void> {
  const totalRes = await client.query<{ n: number }>(
    "select count(*)::int as n from convert.order_receipts where tenant_id = $1",
    [tenantId],
  );
  const totalOrders = totalRes.rows[0]?.n ?? 0;
  if (totalOrders <= 0) {
    return;
  }
  const fullRefreshInterval = Math.max(100, Math.floor(totalOrders / 100));
  if (totalOrders <= 100 || totalOrders % fullRefreshInterval === 0) {
    await refreshCopurchaseMetrics(client, tenantId);
    return;
  }

  const products = [...new Set(items.map((item) => item.productId))].toSorted(byAscii);
  const variants = [...new Set(items.map((item) => item.variantId))].toSorted(byAscii);
  if (products.length === 0 && variants.length === 0) {
    return;
  }

  await client.query(
    `update convert.copurchase_edges e set
       support = least(1, e.cooccurrence_count / $2::float8),
       confidence = least(1, e.cooccurrence_count::float8 / sc.order_count),
       lift = (e.cooccurrence_count::double precision * $2::float8)
              / (sc.order_count::double precision * vc.order_count),
       updated_at = now()
     from convert.copurchase_product_counts sc, convert.copurchase_variant_counts vc
     where e.tenant_id = $1
       and (e.source_product_id = any($3::text[]) or e.target_variant_id = any($4::text[]))
       and sc.tenant_id = $1 and sc.product_id = e.source_product_id and sc.order_count > 0
       and vc.tenant_id = $1 and vc.variant_id = e.target_variant_id and vc.order_count > 0`,
    [tenantId, totalOrders, products, variants],
  );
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
  const active = await client.query(
    "select 1 from convert.tenants where tenant_id = $1 and status = 'active' for share",
    [tenantId],
  );
  if (!active.rowCount) return 0;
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
    `with items as (
       select distinct r.order_id, l->>'productId' as product_id, l->>'variantId' as variant_id
       from convert.order_receipts r, jsonb_array_elements(r.lines_json) l
       where r.tenant_id = $1
     ), capped as (
       select order_id, product_id, variant_id
       from (
         select i.*, dense_rank() over (partition by order_id order by product_id collate "C") as rank
         from items i
       ) ranked
       where rank <= $2
     )
     insert into convert.copurchase_edges
       (tenant_id, source_product_id, target_product_id, target_variant_id, cooccurrence_count)
     select $1, s.product_id, min(t.product_id), t.variant_id, count(distinct s.order_id)
     from capped s
     join capped t on t.order_id = s.order_id and t.product_id <> s.product_id
     group by s.product_id, t.variant_id`,
    [tenantId, MAX_COPURCHASE_PRODUCTS],
  );
  await refreshCopurchaseMetrics(client, tenantId);
  return res.rowCount ?? 0;
}
