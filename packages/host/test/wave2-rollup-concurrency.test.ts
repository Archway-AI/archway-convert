import { provisionTenant, withTenantTransaction } from "@archwayai/convert-db";
import { computeExposureHash } from "@archwayai/convert-rules-engine";
import { Secret, SHOPIFY_DEPLOYMENT, shopIdFromGid, type TenantKey } from "@archwayai/host-kit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "../../db/test/support/db.ts";
import {
  consumeOrderCreated,
  createConvertCustomerRedactHandler,
  hashCartToken,
  purgeShop,
  recordExposuresBatchDetailed,
  type ExposureRecord,
  type OrderCreated,
} from "../src/index.ts";
import { createInMemoryHostPort } from "../src/testing.ts";

const SUBJECT_KEY = new Secret("subject-hash-key-for-wave2-concurrency-0123456789");

async function recordLegacyBatch(
  pool: TestDb["pool"],
  tenantId: string,
  exposures: readonly ExposureRecord[],
  ready: () => Promise<void>,
) {
  const client = await pool.connect();
  try {
    await client.query("begin; set local role convert_app");
    await client.query("select set_config('app.current_tenant_id', $1, true)", [tenantId]);
    await ready();
    const query = client.query.bind(client);
    // The Dec 25 writer uses tenant_id keys and predates the exposure advisory locks.
    const legacy = Object.assign(Object.create(client) as typeof client, {
      query: ((sql: string, params: unknown[]) =>
        query(
          sql
            .replace(
              /^with exposure_locks as materialized \([\s\S]*?\), upserted as \(/,
              "with upserted as (",
            )
            .replace(
              /^ +cross join \(select count\(\*\) from exposure_locks\) _exposure_locked\n/m,
              "",
            )
            .replace(/\bworkspace_id\b/g, "tenant_id"),
          params.slice(0, 13),
        )) as typeof client.query,
    });
    const inserted = await recordExposuresBatchDetailed(legacy, tenantId, exposures);
    await client.query("commit");
    return inserted;
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

function twoWritersReady(): () => Promise<void> {
  let releaseStart!: () => void;
  const start = new Promise<void>((resolve) => {
    releaseStart = resolve;
  });
  let arrived = 0;
  return async () => {
    if (++arrived === 2) releaseStart();
    await start;
  };
}

interface RollupRow {
  rollup_date: string;
  experiment_key: string;
  variant_key: string;
  currency_code: string | null;
  conversion_currency: string | null;
  unit_verified: boolean;
  exposures: string;
  orders: string;
  revenue_cents: string;
  sum_sq_revenue_cents: string;
}

async function assertRollupMatchesRaw(db: TestDb, tenantId: string): Promise<void> {
  const { raw, rollup } = await withTenantTransaction(db.pool, tenantId, async (client) => {
    const rawRes = await client.query<RollupRow>(
      `select
         to_char((exposed_at at time zone 'utc')::date, 'YYYY-MM-DD') as rollup_date,
         experiment_key,
         variant_key,
         currency_code,
         case when converted_at is not null
              then coalesce(attributed_currency_code, currency_code) end as conversion_currency,
         case when converted_at is not null then monetary_unit_verified else true end as unit_verified,
         count(*)::text as exposures,
         count(converted_at)::text as orders,
         coalesce(sum(attributed_revenue_cents) filter (where converted_at is not null), 0)::numeric::text as revenue_cents,
         coalesce(sum(attributed_revenue_cents::numeric * attributed_revenue_cents)
           filter (where converted_at is not null), 0)::numeric::text as sum_sq_revenue_cents
       from convert.experiment_exposures
       where tenant_id = $1
       group by 1, 2, 3, 4, 5, 6
       order by 1, 2, 3, 4 nulls first, 5 nulls first, 6`,
      [tenantId],
    );
    const rollupRes = await client.query<RollupRow>(
      `select
         to_char(rollup_date, 'YYYY-MM-DD') as rollup_date,
         experiment_key,
         variant_key,
         currency_code,
         conversion_currency,
         unit_verified,
         exposures::text,
         orders::text,
         revenue_cents::text,
         sum_sq_revenue_cents::text
       from convert.experiment_exposures_rollup_daily
       where tenant_id = $1 and exposures > 0
       order by 1, 2, 3, 4 nulls first, 5 nulls first, 6`,
      [tenantId],
    );
    const residual = await client.query(
      `select 1 from convert.experiment_exposures_rollup_daily
         where exposures < 0 or (exposures = 0 and
           (orders <> 0 or revenue_cents <> 0 or sum_sq_revenue_cents <> 0))`,
    );
    expect(residual.rows).toEqual([]);
    return { raw: rawRes.rows, rollup: rollupRes.rows };
  });
  expect(rollup).toEqual(raw);
}

describe("Wave 2 production concurrency: render, attribution, customers/redact, >64-day escalation, and purgeShop", () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await createTestDb(12);
  });

  afterAll(async () => {
    await db.drop();
  });

  let nextShopNum = 77_000;
  async function seedTenant(_label: string): Promise<{ tenantId: string; key: TenantKey }> {
    const digits = String(++nextShopNum);
    const parsedShopId = shopIdFromGid(`gid://shopify/Shop/${digits}`);
    if (!parsedShopId.ok) throw new Error("invalid shop id");
    const tenant = await provisionTenant(db.pool, {
      tenantKey: `shop:shopify:shopify:${digits}`,
      host: "shopify",
      deployment: "shopify",
      shopId: digits,
    });
    return {
      tenantId: tenant.tenantId,
      key: {
        kind: "shop",
        host: "shopify",
        deployment: SHOPIFY_DEPLOYMENT,
        shopId: parsedShopId.value,
      },
    };
  }

  it("handles concurrent production render, attribution, and customers/redact on the exact same overlapping subjects and orders with zero 40P01 deadlocks", async () => {
    const { tenantId, key } = await seedTenant("overlap");
    const hostPort = createInMemoryHostPort();
    const orderDeps = { pool: db.pool, hostPort, subjectHashKey: SUBJECT_KEY };
    const redactCustomer = createConvertCustomerRedactHandler({
      pool: db.pool,
      resolveTenantId: async () => tenantId,
    });

    const experiments = ["exp_a", "exp_b", "exp_c", "exp_d"];
    const subjects = Array.from({ length: 24 }, (_, idx) => {
      const token = `overlap_cart_${idx}`;
      const orderId = `gid://shopify/Order/${900_000 + idx}`;
      return { idx, token, orderId };
    });

    const redactedSubjects = subjects.slice(0, 16);
    // Redaction can win every race. Keep one seeded order outside the redaction requests.
    const orderedSubjects = subjects.slice(0, redactedSubjects.length + 1);

    await withTenantTransaction(db.pool, tenantId, async (client) => {
      const initial = orderedSubjects.flatMap(({ idx, token, orderId }) =>
        experiments.map((experimentKey, eIdx) => ({
          experimentKey,
          experimentId: null,
          variantKey: (idx + eIdx) % 2 === 0 ? "control" : "treatment",
          isHoldout: (idx + eIdx) % 2 === 0,
          exposureHash: computeExposureHash(SUBJECT_KEY.reveal(), tenantId, experimentKey, token),
          cartTokenHash: hashCartToken(SUBJECT_KEY, tenantId, token),
          // Pre-link subjects 0..3 to their orders so concurrent customers/redact always deletes real exposure rows.
          orderId: idx < 4 ? orderId : null,
          surface: "checkout",
          slot: "top",
          currencyCode: idx % 4 === 0 ? "CAD" : "USD",
          subtotalCents: 4000,
        })),
      );
      await recordExposuresBatchDetailed(client, tenantId, initial);
      // Spread seeded exposures across 4 UTC days to exercise multi-day lock ordering.
      await client.query(
        `update convert.experiment_exposures
            set exposed_at = exposed_at - make_interval(days => (abs(hashtext(subject_token_hash)) % 4))
          where tenant_id = $1`,
        [tenantId],
      );
    });

    const work: Array<Promise<unknown>> = [];
    // 1. Concurrent production renders touching overlapping existing subjects (with order_id backfill) AND new subjects.
    for (let w = 0; w < 8; w++) {
      const batch = subjects.slice(w * 3, w * 3 + 6).flatMap(({ idx, token, orderId }) =>
        experiments.map((experimentKey, eIdx) => ({
          experimentKey,
          experimentId: null,
          variantKey: (idx + eIdx) % 2 === 0 ? "control" : "treatment",
          isHoldout: (idx + eIdx) % 2 === 0,
          exposureHash: computeExposureHash(SUBJECT_KEY.reveal(), tenantId, experimentKey, token),
          cartTokenHash: hashCartToken(SUBJECT_KEY, tenantId, token),
          orderId: idx % 2 === 0 ? orderId : null,
          surface: "checkout",
          slot: "top",
          currencyCode: "USD",
          subtotalCents: 4200,
        })),
      );
      work.push(
        withTenantTransaction(db.pool, tenantId, (client) =>
          recordExposuresBatchDetailed(client, tenantId, batch),
        ),
      );
    }
    const orderPromises: Array<ReturnType<typeof consumeOrderCreated>> = [];
    // 2. Concurrent production order attributions colliding on the same subjects and orders.
    for (const { idx, token, orderId } of orderedSubjects) {
      const order: OrderCreated = {
        orderId,
        cartToken: token,
        subtotalCents: 5000 + idx * 100,
        currencyCode: "USD",
        orderedAt: new Date(),
        lines: [
          {
            productId: "gid://shopify/Product/1",
            variantId: "gid://shopify/ProductVariant/11",
            quantity: 1,
          },
        ],
        checkoutExperiments: {},
      };
      const p = consumeOrderCreated(orderDeps, tenantId, order);
      orderPromises.push(p);
      work.push(p);
    }
    const redactPromises: Array<Promise<{ readonly deletedRows: number }>> = [];
    // 3. Concurrent production customers/redact erasing overlapping orders from the same set.
    for (let start = 0; start < redactedSubjects.length; start += 4) {
      const ordersToRedact = redactedSubjects.slice(start, start + 4).map((s) => s.orderId);
      const p = redactCustomer({
        kind: "customer_redact",
        tenant: key,
        webhookId: `wh_redact_${start}`,
        receivedAt: new Date(),
        customerId: `cust_${start}`,
        ordersToRedact,
      });
      redactPromises.push(p);
      work.push(p);
    }

    const settled = await Promise.allSettled(work);
    const failures = settled
      .filter((s): s is PromiseRejectedResult => s.status === "rejected")
      .map((s) => ({
        code: (s.reason as { code?: string })?.code,
        message: String(s.reason),
      }));
    expect(failures).toEqual([]);
    const results = await Promise.all(orderPromises);
    const attributed = { status: "processed", attributed: experiments.length };
    expect(results[redactedSubjects.length]).toMatchObject(attributed);
    for (const result of results.slice(0, redactedSubjects.length)) {
      if (result.status !== "ignored_redacted_order") expect(result).toMatchObject(attributed);
    }
    const totalRedacted = (await Promise.all(redactPromises)).reduce(
      (sum, r) => sum + r.deletedRows,
      0,
    );
    expect(totalRedacted).toBeGreaterThan(0);
    await assertRollupMatchesRaw(db, tenantId);
  });

  it.each([64, 65, 70])("matches mixed writer rollups at %i experiment-days", async (days) => {
    const { tenantId } = await seedTenant("gt64");
    const hostPort = createInMemoryHostPort();
    const orderDeps = { pool: db.pool, hostPort, subjectHashKey: SUBJECT_KEY };

    const makeExposures = (prefix: string, token: string) =>
      Array.from({ length: days }, (_, idx) => {
        const experimentKey = `exp_gt64_${String(idx).padStart(2, "0")}`;
        return {
          experimentKey,
          experimentId: null,
          variantKey: idx % 2 === 0 ? "control" : "treatment",
          isHoldout: idx % 2 === 0,
          exposureHash: computeExposureHash(
            SUBJECT_KEY.reveal(),
            tenantId,
            experimentKey,
            `${prefix}_${token}`,
          ),
          cartTokenHash: hashCartToken(SUBJECT_KEY, tenantId, token),
          orderId: null,
          surface: "checkout",
          slot: "top",
          currencyCode: "USD",
          subtotalCents: 3000,
        };
      });

    // Both scopes enter their first insert on the same experiment-days together.
    const readyFirst = twoWritersReady();
    const insSettled = await Promise.allSettled([
      recordLegacyBatch(db.pool, tenantId, makeExposures("a", "cart_gt64_a"), readyFirst),
      withTenantTransaction(db.pool, tenantId, async (client) => {
        await readyFirst();
        return recordExposuresBatchDetailed(client, tenantId, makeExposures("b", "cart_gt64_b"));
      }),
    ]);
    expect(insSettled.filter((s) => s.status === "rejected")).toEqual([]);

    // Two renderers race on the same new subjects while two orders attribute other subjects.
    const orderFor = (id: string, token: string): OrderCreated => ({
      orderId: id,
      cartToken: token,
      subtotalCents: 6500,
      currencyCode: "USD",
      orderedAt: new Date(),
      lines: [
        {
          productId: "gid://shopify/Product/2",
          variantId: "gid://shopify/ProductVariant/22",
          quantity: 1,
        },
      ],
      checkoutExperiments: {},
    });
    const readyRepeat = twoWritersReady();
    const overlapping = makeExposures("c", "cart_gt64_c");
    const renderResults = Promise.all([
      recordLegacyBatch(db.pool, tenantId, overlapping, readyRepeat),
      withTenantTransaction(db.pool, tenantId, async (client) => {
        await readyRepeat();
        return recordExposuresBatchDetailed(client, tenantId, overlapping.toReversed());
      }),
    ]);
    const mixedSettled = await Promise.allSettled([
      consumeOrderCreated(
        orderDeps,
        tenantId,
        orderFor("gid://shopify/Order/990001", "cart_gt64_a"),
      ),
      consumeOrderCreated(
        orderDeps,
        tenantId,
        orderFor("gid://shopify/Order/990002", "cart_gt64_b"),
      ),
      renderResults,
    ]);
    expect(mixedSettled.filter((s) => s.status === "rejected")).toEqual([]);
    expect((await renderResults).map((inserted) => inserted.length).sort((a, b) => a - b)).toEqual([
      0,
      days,
    ]);
    const counts = await withTenantTransaction(db.pool, tenantId, async (client) => {
      const res = await client.query(
        `select count(*)::int as total, count(converted_at)::int as converted,
                (select sum(impressions)::int from convert.events_rollup_daily) as impressions,
                (select sum(orders_count)::int from convert.events_rollup_daily) as orders
         from convert.experiment_exposures
         where workspace_id = $1`,
        [tenantId],
      );
      return res.rows[0];
    });
    expect(counts).toEqual({
      total: 3 * days,
      converted: 2 * days,
      impressions: 3 * days,
      orders: 2 * days,
    });
    await assertRollupMatchesRaw(db, tenantId);
  });

  it("purges a tenant with 10,500 experiment-days through production purgeShop without 53200 shared lock memory exhaustion", async () => {
    const { tenantId } = await seedTenant("purge10k");
    await withTenantTransaction(db.pool, tenantId, (client) =>
      client.query(
        `insert into convert.experiment_exposures
           (tenant_id, experiment_key, variant_key, subject_token_hash, slot, currency_code, exposed_at)
         select $1,
                'exp_p_' || e,
                'ctrl',
                'p_' || e || '_' || d,
                'top',
                'USD',
                timestamptz '2026-01-01T12:00:00Z' + make_interval(days => d)
           from generate_series(1, 30) e
          cross join generate_series(0, 349) d`,
        [tenantId],
      ),
    );
    const retained = await withTenantTransaction(db.pool, tenantId, async (client) => {
      await client.query("select 1 from convert.tenants where tenant_id = $1 for update", [
        tenantId,
      ]);
      return purgeShop(client, tenantId);
    });
    expect(retained).toEqual([]);
    const counts = await withTenantTransaction(db.pool, tenantId, async (client) => {
      const exp = await client.query<{ n: number }>(
        "select count(*)::int as n from convert.experiment_exposures",
      );
      const roll = await client.query<{ n: number }>(
        "select count(*)::int as n from convert.experiment_exposures_rollup_daily",
      );
      return { exp: exp.rows[0]?.n, roll: roll.rows[0]?.n };
    });
    expect(counts).toEqual({ exp: 0, roll: 0 });
  });
});
