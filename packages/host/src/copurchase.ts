import { withTenantTransaction, type DbClient } from "@archwayai/convert-db";
import type pg from "pg";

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

interface CopurchasePair {
  readonly source: string;
  readonly targetProduct: string;
  readonly targetVariant: string;
}

/**
 * One order's distinct products, distinct variants, and the distinct (source product -> target variant) pairs it adds.
 * One variant listed under two products (A,v1), (B,v2), (C,v2) still pairs A with v2 once: an order adds at most one
 * co-occurrence per edge, exactly as `rebuildCopurchaseMatrix` counts distinct orders. The pair keeps the last-seen
 * target product, as sequential upserts of the duplicates would.
 */
function expandOrder(items: readonly ProductVariantRef[]): {
  products: string[];
  variants: string[];
  pairs: CopurchasePair[];
} {
  const products = [...new Set(items.map((item) => item.productId))].toSorted(byAscii);
  const variants = [...new Set(items.map((item) => item.variantId))].toSorted(byAscii);
  const pairProducts = products.slice(0, MAX_COPURCHASE_PRODUCTS);
  const pairProductSet = new Set(pairProducts);
  const pairItems = items.filter((item) => pairProductSet.has(item.productId));
  const pairs = new Map<string, CopurchasePair>();
  for (const source of pairProducts) {
    for (const target of pairItems) {
      if (target.productId !== source) {
        const key = `${source}\0${target.variantId}`;
        // Delete first so the pair takes the position (and product) of its last occurrence.
        pairs.delete(key);
        pairs.set(key, {
          source,
          targetProduct: target.productId,
          targetVariant: target.variantId,
        });
      }
    }
  }
  return { products, variants, pairs: [...pairs.values()] };
}

/**
 * Adds one order to product counts, variant counts, and every (source product -> target variant) edge of
 * distinct products in one batched PostgreSQL CTE with canonical sorted key order (deadlock-free under concurrency).
 */
export async function applyOrderToCopurchase(
  client: DbClient,
  tenantId: string,
  items: readonly ProductVariantRef[],
): Promise<number> {
  const [edgesUpdated] = await applyOrdersToCopurchaseBatch(client, tenantId, [items]);
  return edgesUpdated ?? 0;
}

/**
 * Applies several orders of one tenant in a single round-trip, as `applyOrderToCopurchase` applied to each in
 * turn: every count moves by the number of the batch's orders that contain it, and every edge by the number
 * that contain its pair. Returns each order's edge count, in the order given.
 *
 * Two orders of the batch sharing an edge would collide in one statement ("cannot affect row a second time"),
 * so the per-order deltas are summed here instead. An edge's `target_product_id` is the last writer's, which
 * for sequential application is the batch's last order that pairs that source with that target variant.
 */
export async function applyOrdersToCopurchaseBatch(
  client: DbClient,
  tenantId: string,
  orderItemsList: readonly (readonly ProductVariantRef[])[],
): Promise<number[]> {
  const shapes = orderItemsList.map(expandOrder);
  const edgesUpdated = shapes.map((shape) => shape.pairs.length);
  const productCounts = new Map<string, number>();
  const variantCounts = new Map<string, number>();
  const edges = new Map<string, CopurchasePair & { delta: number }>();
  for (const shape of shapes) {
    for (const product of shape.products) {
      productCounts.set(product, (productCounts.get(product) ?? 0) + 1);
    }
    for (const variant of shape.variants) {
      variantCounts.set(variant, (variantCounts.get(variant) ?? 0) + 1);
    }
    for (const pair of shape.pairs) {
      const key = `${pair.source}\0${pair.targetVariant}`;
      edges.set(key, { ...pair, delta: (edges.get(key)?.delta ?? 0) + 1 });
    }
  }
  if (productCounts.size === 0) {
    return edgesUpdated;
  }

  const products = [...productCounts.keys()].toSorted(byAscii);
  const variants = [...variantCounts.keys()].toSorted(byAscii);
  const pairs = [...edges.values()].toSorted(
    (a, b) => byAscii(a.source, b.source) || byAscii(a.targetVariant, b.targetVariant),
  );
  await client.query(
    `with pc as (
       insert into convert.copurchase_product_counts (workspace_id, product_id, order_count)
       select $1, p, d from unnest($2::text[], $3::bigint[]) as x(p, d)
       on conflict (workspace_id, product_id) do update set
         order_count = convert.copurchase_product_counts.order_count + excluded.order_count,
         updated_at = now()
     ), vc as (
       insert into convert.copurchase_variant_counts (workspace_id, variant_id, order_count)
       select $1, v, d from unnest($4::text[], $5::bigint[]) as x(v, d)
       on conflict (workspace_id, variant_id) do update set
         order_count = convert.copurchase_variant_counts.order_count + excluded.order_count,
         updated_at = now()
     )
     insert into convert.copurchase_edges
       (workspace_id, source_product_id, target_product_id, target_variant_id, cooccurrence_count)
     select $1, s, tp, tv, d from unnest($6::text[], $7::text[], $8::text[], $9::bigint[])
       as e(s, tp, tv, d)
     on conflict (workspace_id, source_product_id, target_variant_id) do update set
       target_product_id = excluded.target_product_id,
       cooccurrence_count = convert.copurchase_edges.cooccurrence_count + excluded.cooccurrence_count,
       updated_at = now()`,
    [
      tenantId,
      products,
      products.map((product) => productCounts.get(product)!),
      variants,
      variants.map((variant) => variantCounts.get(variant)!),
      pairs.map((pair) => pair.source),
      pairs.map((pair) => pair.targetProduct),
      pairs.map((pair) => pair.targetVariant),
      pairs.map((pair) => pair.delta),
    ],
  );
  return edgesUpdated;
}

/** Orders through this count always refresh every edge inline: the edge set is small, so it stays fast and exact. */
export const COPURCHASE_INLINE_REFRESH_MAX_ORDERS = 100;

/**
 * The order count at which the next full co-purchase refresh runs: every order through 100, then every
 * max(100, floor(N / 100)) orders, i.e. whenever the tenant has grown by about 1%.
 */
export function computeNextCopurchaseRefreshAtOrder(orderCount: number): number {
  if (orderCount < COPURCHASE_INLINE_REFRESH_MAX_ORDERS) {
    return orderCount + 1;
  }
  return orderCount + Math.max(100, Math.floor(orderCount / 100));
}

export interface TenantOrderCounterBump {
  readonly orderCount: number;
  readonly needsFullRefresh: boolean;
}

/** Counts one more order; see `bumpTenantOrderCounterBatch`. */
export async function bumpTenantOrderCounter(
  client: DbClient,
  tenantId: string,
): Promise<TenantOrderCounterBump> {
  return bumpTenantOrderCounterBatch(client, tenantId, 1);
}

/**
 * Atomically counts `delta` more orders and, only when the count reaches the stored threshold, moves the threshold
 * to `computeNextCopurchaseRefreshAtOrder`. The counter row is locked by the update, so concurrent orders of one
 * tenant never share a count and exactly one transaction crosses each threshold.
 *
 * The threshold lands where `delta` single bumps would leave it, and `needsFullRefresh` is true exactly when one
 * of them would have crossed. Below the inline limit every order crosses, so the threshold walks to the new count
 * plus one; at or above it a batch crosses at most once, because the next interval is at least 100 orders wide
 * and a batch is far smaller.
 *
 * A tenant with no counter row yet (a first order, or a row that was lost while receipts exist) is seeded from
 * the receipts, which already include the orders this transaction just inserted, so `support` stays exact. That
 * count only runs on this rare path; every other batch is one single-row update.
 */
export async function bumpTenantOrderCounterBatch(
  client: DbClient,
  tenantId: string,
  delta: number,
): Promise<TenantOrderCounterBump> {
  if (!Number.isSafeInteger(delta) || delta < 1) {
    throw new RangeError("tenant order counter delta must be an integer of at least 1");
  }
  // A single order keeps the plain one-step update; a batch walks the threshold as `delta` single bumps would.
  const bump = async () =>
    (delta === 1
      ? await client.query<{ order_count: string; needs_full_refresh: boolean }>(
          `update convert.tenant_order_counters c set
               order_count = c.order_count + 1,
               next_copurchase_refresh_at_order = case
                 when c.order_count + 1 >= c.next_copurchase_refresh_at_order then
                   case when c.order_count + 1 < $2::bigint then c.order_count + 2
                        else c.order_count + 1 + greatest(100::bigint, (c.order_count + 1) / 100) end
                 else c.next_copurchase_refresh_at_order
               end,
               updated_at = now()
             where c.workspace_id = $1
             returning c.order_count::text,
               (c.order_count >= old.next_copurchase_refresh_at_order) as needs_full_refresh`,
          [tenantId, COPURCHASE_INLINE_REFRESH_MAX_ORDERS],
        )
      : await client.query<{ order_count: string; needs_full_refresh: boolean }>(
          // greatest(next, order_count + 1) is the first count of this batch that reaches the threshold.
          `update convert.tenant_order_counters c set
           order_count = c.order_count + $3::bigint,
           next_copurchase_refresh_at_order = case
             when c.order_count + $3::bigint < c.next_copurchase_refresh_at_order
               then c.next_copurchase_refresh_at_order
             when greatest(c.next_copurchase_refresh_at_order, c.order_count + 1) >= $2::bigint
               then greatest(c.next_copurchase_refresh_at_order, c.order_count + 1)
                  + greatest(100::bigint,
                             greatest(c.next_copurchase_refresh_at_order, c.order_count + 1) / 100)
             when c.order_count + $3::bigint < $2::bigint then c.order_count + $3::bigint + 1
             else $2::bigint + greatest(100::bigint, $2::bigint / 100)
           end,
           updated_at = now()
         where c.workspace_id = $1
         returning c.order_count::text,
           (c.order_count >= old.next_copurchase_refresh_at_order) as needs_full_refresh`,
          [tenantId, COPURCHASE_INLINE_REFRESH_MAX_ORDERS, delta],
        )
    ).rows[0];
  let row = await bump();
  if (!row) {
    const counted = await client.query<{ n: string }>(
      "select count(*)::text as n from convert.order_receipts where workspace_id = $1",
      [tenantId],
    );
    // The receipts include this batch's `delta` orders. Sequentially, the first of them would have seeded the row
    // at `firstCount` and each later one bumped it, moving the threshold only when it was reached.
    const seeded = Math.max(delta, Number(counted.rows[0]?.n ?? 0));
    const firstCount = Math.max(1, seeded - delta + 1);
    let next = computeNextCopurchaseRefreshAtOrder(firstCount);
    for (let n = firstCount + 1; n <= seeded; n++) {
      if (n >= next) next = computeNextCopurchaseRefreshAtOrder(n);
    }
    const inserted = await client.query(
      `insert into convert.tenant_order_counters
         (workspace_id, order_count, next_copurchase_refresh_at_order)
       values ($1, $2::bigint, $3::bigint)
       on conflict (workspace_id) do nothing`,
      [tenantId, seeded, next],
    );
    if (inserted.rowCount === 1) {
      // The counts were just derived from scratch, so past the inline limit every edge needs a refresh.
      return {
        orderCount: seeded,
        needsFullRefresh: seeded > COPURCHASE_INLINE_REFRESH_MAX_ORDERS,
      };
    }
    row = await bump();
  }
  if (!row) throw new Error("tenant order counter update returned no row");
  return { orderCount: Number(row.order_count), needsFullRefresh: row.needs_full_refresh };
}

/**
 * Makes the tenant order counter equal the receipt count (the caller holds the tenant co-purchase lock, so no
 * order is half-counted). Returns the exact order count; self-heals a missing or stale counter.
 */
export async function syncTenantOrderCounter(client: DbClient, tenantId: string): Promise<number> {
  const counted = await client.query<{ n: string }>(
    "select count(*)::text as n from convert.order_receipts where workspace_id = $1",
    [tenantId],
  );
  const total = Number(counted.rows[0]?.n ?? 0);
  const current = await client.query<{ order_count: string }>(
    "select order_count::text from convert.tenant_order_counters where workspace_id = $1",
    [tenantId],
  );
  const existing = current.rows[0];
  if (existing ? Number(existing.order_count) === total : total === 0) return total;
  await client.query(
    `insert into convert.tenant_order_counters as c
       (workspace_id, order_count, next_copurchase_refresh_at_order)
     values ($1, $2::bigint, $3::bigint)
     on conflict (workspace_id) do update set
       order_count = excluded.order_count,
       next_copurchase_refresh_at_order = excluded.next_copurchase_refresh_at_order,
       updated_at = now()`,
    [tenantId, total, Math.max(1, computeNextCopurchaseRefreshAtOrder(total))],
  );
  return total;
}

export interface RefreshCopurchaseForOrderOptions {
  /** A counter bump already made by the caller; omitted, this function bumps the counter itself. */
  readonly counter?: TenantOrderCounterBump | undefined;
  /** Past the inline limit, report a due full refresh instead of running it while the caller holds the tenant lock. */
  readonly deferFullRefresh?: boolean | undefined;
}

export interface RefreshCopurchaseForOrderResult {
  readonly orderCount: number;
  readonly fullRefreshNeeded: boolean;
}

/**
 * Targeted O(touched edges) metric refresh for a single order:
 * - Always updates `confidence` and `lift` for every edge touching this order's products/variants, so
 *   `confidence = n(s,t)/n(s)`, which ranks every checkout/cart query, is exact after each order. (`support` is
 *   computed on read from the tenant order counter, so it is exact too.)
 * - Through 100 orders, or when the tenant order counter crosses its refresh threshold, refreshes every edge so
 *   untouched edges' `lift` stays within about 1% of exact without O(E) row churn on every webhook.
 * - With `deferFullRefresh`, a due full refresh past 100 orders is reported to the caller instead of being run.
 */
export async function refreshCopurchaseMetricsForOrder(
  client: DbClient,
  tenantId: string,
  items: readonly ProductVariantRef[],
  options: RefreshCopurchaseForOrderOptions = {},
): Promise<RefreshCopurchaseForOrderResult> {
  const { orderCount, needsFullRefresh } =
    options.counter ?? (await bumpTenantOrderCounter(client, tenantId));
  if (orderCount <= COPURCHASE_INLINE_REFRESH_MAX_ORDERS) {
    await refreshCopurchaseMetrics(client, tenantId, orderCount);
    return { orderCount, fullRefreshNeeded: false };
  }

  const products = [...new Set(items.map((item) => item.productId))].toSorted(byAscii);
  const variants = [...new Set(items.map((item) => item.variantId))].toSorted(byAscii);
  if (products.length > 0 || variants.length > 0) {
    await client.query(
      `update convert.copurchase_edges e set
         support = least(1, e.cooccurrence_count / $2::float8),
         confidence = least(1, e.cooccurrence_count::float8 / sc.order_count),
         lift = (e.cooccurrence_count::double precision * $2::float8)
                / (sc.order_count::double precision * vc.order_count),
         updated_at = now()
       from convert.copurchase_product_counts sc, convert.copurchase_variant_counts vc
       where e.workspace_id = $1
         and (e.source_product_id = any($3::text[]) or e.target_variant_id = any($4::text[]))
         and sc.workspace_id = $1 and sc.product_id = e.source_product_id and sc.order_count > 0
         and vc.workspace_id = $1 and vc.variant_id = e.target_variant_id and vc.order_count > 0`,
      [tenantId, orderCount, products, variants],
    );
  }
  if (!needsFullRefresh) {
    return { orderCount, fullRefreshNeeded: false };
  }
  if (options.deferFullRefresh) {
    return { orderCount, fullRefreshNeeded: true };
  }
  await refreshCopurchaseMetrics(client, tenantId, orderCount);
  return { orderCount, fullRefreshNeeded: false };
}

/**
 * The same targeted refresh for a batch of orders: the union of their touched products and variants is one edge
 * set, so one `refreshCopurchaseMetricsForOrder` over the concatenated items is exactly the batch's refresh.
 * `counter` carries the batch's single counter bump.
 */
export async function refreshCopurchaseMetricsForOrderBatch(
  client: DbClient,
  tenantId: string,
  allItems: readonly ProductVariantRef[],
  options: RefreshCopurchaseForOrderOptions = {},
): Promise<RefreshCopurchaseForOrderResult> {
  return refreshCopurchaseMetricsForOrder(client, tenantId, allItems, options);
}

/**
 * Recomputes support, confidence, and lift for every edge of the tenant from integer counts, where s is the source
 * product and t the target variant the edge recommends:
 * support = n(s,t)/N, confidence = n(s,t)/n(s), lift = n(s,t)·N / (n(s)·n(t)).
 * `totalOrders` is N when the caller already knows it (the tenant order counter); otherwise it is counted.
 */
export async function refreshCopurchaseMetrics(
  client: DbClient,
  tenantId: string,
  totalOrders?: number,
): Promise<void> {
  await client.query(
    `with total as (
       select coalesce($2::bigint, (select count(*) from convert.order_receipts where workspace_id = $1))::float8 as n
     )
     update convert.copurchase_edges e set
       support = least(1, e.cooccurrence_count / total.n),
       confidence = least(1, e.cooccurrence_count::float8 / sc.order_count),
       lift = (e.cooccurrence_count::double precision * total.n)
              / (sc.order_count::double precision * vc.order_count),
       updated_at = now()
     from total, convert.copurchase_product_counts sc, convert.copurchase_variant_counts vc
     where e.workspace_id = $1
       and total.n > 0
       and sc.workspace_id = $1 and sc.product_id = e.source_product_id and sc.order_count > 0
       and vc.workspace_id = $1 and vc.variant_id = e.target_variant_id and vc.order_count > 0`,
    [tenantId, totalOrders ?? null],
  );
}

/**
 * The full refresh a webhook deferred: runs in its own short tenant transaction, so the order that crossed the
 * threshold never held the tenant co-purchase lock across a full-table update.
 */
export async function runDeferredCopurchaseRefresh(pool: pg.Pool, tenantId: string): Promise<void> {
  await withTenantTransaction(
    pool,
    tenantId,
    async (client) => {
      const active = await client.query(
        "select 1 from convert.tenants where workspace_id = $1 and status = 'active' for share",
        [tenantId],
      );
      if (!active.rowCount) return;
      await lockTenantCopurchase(client, tenantId);
      // A scheduled full refresh also reconciles the counter against the receipts, so drift cannot persist.
      const total = await syncTenantOrderCounter(client, tenantId);
      if (total > 0) await refreshCopurchaseMetrics(client, tenantId, total);
    },
    { lockTimeoutMs: 5_000, statementTimeoutMs: 60_000 },
  );
}

/** Rebuilds counts and edges from the IDs-only order receipts, then recomputes every metric. */
export async function rebuildCopurchaseMatrix(client: DbClient, tenantId: string): Promise<number> {
  const active = await client.query(
    "select 1 from convert.tenants where workspace_id = $1 and status = 'active' for share",
    [tenantId],
  );
  if (!active.rowCount) return 0;
  await lockTenantCopurchase(client, tenantId);
  return (await rebuildCopurchaseFromReceipts(client, tenantId)).edges;
}

/**
 * True when `customers/redact` erased receipts and dropped the counts and edges built from them, so the matrix must
 * be rebuilt from the surviving receipts. The caller holds the tenant co-purchase lock.
 */
export async function copurchaseRebuildRequired(
  client: DbClient,
  tenantId: string,
): Promise<boolean> {
  const res = await client.query<{ required: boolean }>(
    "select copurchase_rebuild_required as required from convert.tenant_order_counters where workspace_id = $1",
    [tenantId],
  );
  return res.rows[0]?.required === true;
}

/** Each order's edge count, as `applyOrdersToCopurchaseBatch` would report it. */
export function copurchaseEdgeCounts(
  orderItemsList: readonly (readonly ProductVariantRef[])[],
): number[] {
  return orderItemsList.map((items) => expandOrder(items).pairs.length);
}

/**
 * Replaces the tenant's counts, edges and order counter with what its surviving receipts give, recomputes every
 * metric, and clears `copurchase_rebuild_required`. The caller holds the tenant co-purchase lock.
 */
export async function rebuildCopurchaseFromReceipts(
  client: DbClient,
  tenantId: string,
): Promise<{ readonly edges: number; readonly orderCount: number }> {
  await client.query("delete from convert.copurchase_edges where workspace_id = $1", [tenantId]);
  await client.query("delete from convert.copurchase_product_counts where workspace_id = $1", [
    tenantId,
  ]);
  await client.query("delete from convert.copurchase_variant_counts where workspace_id = $1", [
    tenantId,
  ]);
  await client.query(
    `insert into convert.copurchase_product_counts (workspace_id, product_id, order_count)
     select $1, product_id, count(*)
     from (
       select distinct r.order_id, l->>'productId' as product_id
       from convert.order_receipts r, jsonb_array_elements(r.lines_json) l
       where r.workspace_id = $1
     ) per_order
     group by product_id`,
    [tenantId],
  );
  await client.query(
    `insert into convert.copurchase_variant_counts (workspace_id, variant_id, order_count)
     select $1, variant_id, count(*)
     from (
       select distinct r.order_id, l->>'variantId' as variant_id
       from convert.order_receipts r, jsonb_array_elements(r.lines_json) l
       where r.workspace_id = $1
     ) per_order
     group by variant_id`,
    [tenantId],
  );
  const res = await client.query(
    `with items as (
       select distinct r.order_id, l->>'productId' as product_id, l->>'variantId' as variant_id
       from convert.order_receipts r, jsonb_array_elements(r.lines_json) l
       where r.workspace_id = $1
     ), capped as (
       select order_id, product_id, variant_id
       from (
         select i.*, dense_rank() over (partition by order_id order by product_id collate "C") as rank
         from items i
       ) ranked
       where rank <= $2
     )
     insert into convert.copurchase_edges
       (workspace_id, source_product_id, target_product_id, target_variant_id, cooccurrence_count)
     select $1, s.product_id, min(t.product_id), t.variant_id, count(distinct s.order_id)
     from capped s
     join capped t on t.order_id = s.order_id and t.product_id <> s.product_id
     group by s.product_id, t.variant_id`,
    [tenantId, MAX_COPURCHASE_PRODUCTS],
  );
  const total = await client.query<{ n: string }>(
    "select count(*)::text as n from convert.order_receipts where workspace_id = $1",
    [tenantId],
  );
  const orderCount = Number(total.rows[0]?.n ?? 0);
  await client.query(
    `insert into convert.tenant_order_counters as c
       (workspace_id, order_count, next_copurchase_refresh_at_order, copurchase_rebuild_required)
     values ($1, $2::bigint, $3::bigint, false)
     on conflict (workspace_id) do update set
       order_count = excluded.order_count,
       next_copurchase_refresh_at_order = excluded.next_copurchase_refresh_at_order,
       copurchase_rebuild_required = false,
       updated_at = now()`,
    [tenantId, orderCount, Math.max(1, computeNextCopurchaseRefreshAtOrder(orderCount))],
  );
  await refreshCopurchaseMetrics(client, tenantId, orderCount);
  return { edges: res.rowCount ?? 0, orderCount };
}
