import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { provisionTenant, withTenantTransaction } from "../src/index.ts";
import { createTestDb, type TestDb } from "./support/db.ts";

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

async function assertRollupMatchesRaw(pool: pg.Pool, tenantId: string): Promise<void> {
  const { raw, rollup } = await withTenantTransaction(pool, tenantId, async (client) => {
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
       where workspace_id = $1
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
       where workspace_id = $1 and exposures > 0
       order by 1, 2, 3, 4 nulls first, 5 nulls first, 6`,
      [tenantId],
    );
    return { raw: rawRes.rows, rollup: rollupRes.rows };
  });
  expect(rollup).toEqual(raw);
}

describe("PG18 migration 0020 (LISTEN/NOTIFY snapshot trigger and daily exposure rollups)", () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await createTestDb();
  });

  afterAll(async () => {
    await db.drop();
  });

  const makeTenant = async () =>
    (
      await provisionTenant(db.pool, {
        tenantKey: `shop:shopify:shopify:${randomUUID()}`,
        host: "shopify",
        deployment: "shopify",
      })
    ).tenantId;

  it("enforces FORCE RLS, least-privilege grants, and cross-tenant isolation on experiment_exposures_rollup_daily", async () => {
    const a = await makeTenant();
    const b = await makeTenant();

    const rls = await db.pool.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      "select relrowsecurity, relforcerowsecurity from pg_class where oid = 'convert.experiment_exposures_rollup_daily'::regclass",
    );
    expect(rls.rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);

    for (const [privilege, expected] of [
      ["SELECT", true],
      ["INSERT", true],
      ["UPDATE", true],
      ["DELETE", true],
      ["TRUNCATE", false],
      ["REFERENCES", false],
      ["TRIGGER", false],
    ] as const) {
      const granted = await db.pool.query<{ ok: boolean }>(
        "select has_table_privilege('convert_app', 'convert.experiment_exposures_rollup_daily', $1) as ok",
        [privilege],
      );
      expect(granted.rows, privilege).toEqual([{ ok: expected }]);
    }

    await withTenantTransaction(db.pool, a, (client) =>
      client.query(
        `insert into convert.experiment_exposures
           (workspace_id, experiment_key, variant_key, subject_token_hash, slot, currency_code)
         values ($1, 'exp_rls', 'a', 'sub_1', 'top', 'USD')`,
        [a],
      ),
    );
    const seenByB = await withTenantTransaction(db.pool, b, (client) =>
      client.query("select * from convert.experiment_exposures_rollup_daily"),
    );
    expect(seenByB.rows).toEqual([]);
    await expect(
      withTenantTransaction(db.pool, b, (client) =>
        client.query(
          `insert into convert.experiment_exposures_rollup_daily
             (workspace_id, rollup_date, experiment_key, variant_key, currency_code, conversion_currency, unit_verified, exposures, orders)
           values ($1, current_date, 'exp_rls', 'a', 'USD', null, true, 1, 0)`,
          [a],
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("keeps experiment_exposures_rollup_daily exact across inserts, conversions, updates, NULL currencies, redactions, and concurrent writes", async () => {
    const id = await makeTenant();
    await withTenantTransaction(db.pool, id, async (client) => {
      await client.query(
        `insert into convert.experiment_exposures
           (workspace_id, experiment_key, variant_key, subject_token_hash, order_id, slot, currency_code,
            converted_at, attributed_revenue_cents, attributed_currency_code, monetary_unit_verified, exposed_at)
         values
           ($1, 'e1', 'ctrl', 's1', null, 'top', 'USD', null, null, null, true, '2026-12-01T10:00:00Z'),
           ($1, 'e1', 'ctrl', 's2', 'ord-2', 'top', 'USD', '2026-12-01T11:00:00Z', 1500, 'USD', true, '2026-12-01T10:05:00Z'),
           ($1, 'e1', 'treat', 's3', 'ord-3', 'top', null, '2026-12-02T05:00:00Z', 2500, null, false, '2026-12-02T01:00:00Z'),
           ($1, 'e1', 'treat', 's4', null, 'top', null, null, null, null, true, '2026-12-02T01:30:00Z'),
           ($1, 'e1', 'treat', 's5', 'ord-5', 'top', 'CAD', '2026-12-02T06:00:00Z', 1000000001, 'EUR', true, '2026-12-02T02:00:00Z')`,
        [id],
      );
    });
    await assertRollupMatchesRaw(db.pool, id);

    // Convert s1, backfill order_id only on s4 (no rollup columns changed), flip monetary_unit_verified and exposed_at day on s2.
    await withTenantTransaction(db.pool, id, async (client) => {
      await client.query(
        `update convert.experiment_exposures
            set converted_at = '2026-12-01T12:00:00Z',
                attributed_revenue_cents = 4200,
                attributed_currency_code = 'USD',
                order_id = 'ord-1'
          where workspace_id = $1 and subject_token_hash = 's1'`,
        [id],
      );
      await client.query(
        `update convert.experiment_exposures set order_id = 'ord-4'
          where workspace_id = $1 and subject_token_hash = 's4'`,
        [id],
      );
      await client.query(
        `update convert.experiment_exposures
            set monetary_unit_verified = false,
                exposed_at = '2026-12-03T08:00:00Z',
                attributed_revenue_cents = 1750
          where workspace_id = $1 and subject_token_hash = 's2'`,
        [id],
      );
    });
    await assertRollupMatchesRaw(db.pool, id);

    // customers/redact erases ord-2 and ord-5; rollup must stay bit-for-bit identical.
    await withTenantTransaction(db.pool, id, (client) =>
      client.query("select convert.redact_customer_orders($1, $2::text[])", [
        id,
        ["ord-2", "ord-5"],
      ]),
    );
    await assertRollupMatchesRaw(db.pool, id);

    // Concurrent parallel inserts + conversion updates on the same buckets must neither deadlock nor drift.
    await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        withTenantTransaction(db.pool, id, async (client) => {
          const hash = `conc_${idx}`;
          await client.query(
            `insert into convert.experiment_exposures
               (workspace_id, experiment_key, variant_key, subject_token_hash, slot, currency_code, exposed_at)
             values ($1, 'e_conc', $2, $3, 'top', 'USD', '2026-12-10T12:00:00Z')`,
            [id, idx % 2 === 0 ? "ctrl" : "treat", hash],
          );
          if (idx % 3 === 0) {
            await client.query(
              `update convert.experiment_exposures
                  set converted_at = '2026-12-10T13:00:00Z',
                      attributed_revenue_cents = $2,
                      attributed_currency_code = 'USD'
                where workspace_id = $1 and subject_token_hash = $3`,
              [id, 1000 + idx * 100, hash],
            );
          }
        }),
      ),
    );
    await assertRollupMatchesRaw(db.pool, id);
  });

  it("emits NOTIFY convert_snapshot_changed on child-table mutations and direct tenant status changes", async () => {
    const id = await makeTenant();
    const received: string[] = [];
    const listener = new pg.Client(db.pool.options);
    await listener.connect();
    try {
      listener.on("notification", (msg) => {
        if (msg.channel === "convert_snapshot_changed" && msg.payload) received.push(msg.payload);
      });
      await listener.query("LISTEN convert_snapshot_changed");

      const waitForCount = async (target: number) => {
        const deadline = Date.now() + 2_000;
        while (received.length < target && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 15));
        }
        expect(received.length).toBeGreaterThanOrEqual(target);
      };

      await withTenantTransaction(db.pool, id, (client) =>
        client.query(
          `insert into convert.rulesets (workspace_id, key, name, version, enabled, definition_json)
           values ($1, 'rs_notify', 'Notify', 1, true, '{}')`,
          [id],
        ),
      );
      await waitForCount(1);
      expect(received.at(-1)).toBe(id);

      await withTenantTransaction(db.pool, id, (client) =>
        client.query(
          `insert into convert.quizzes (workspace_id, key, definition_json)
           values ($1, 'qz_notify', '{}')`,
          [id],
        ),
      );
      await waitForCount(2);
      expect(received.at(-1)).toBe(id);

      await withTenantTransaction(db.pool, id, (client) =>
        client.query("update convert.tenants set status = 'paused' where workspace_id = $1", [id]),
      );
      await waitForCount(3);
      expect(received.at(-1)).toBe(id);
    } finally {
      await listener.end();
    }
  });

  it("handles bulk deletion across >10,000 experiment-days without exhausting shared lock memory (53200)", async () => {
    const id = await makeTenant();
    // 30 experiments x 350 days = 10,500 distinct (experiment_key, rollup_date) pairs, above default PG max_locks_per_transaction.
    await withTenantTransaction(db.pool, id, (client) =>
      client.query(
        `insert into convert.experiment_exposures
           (workspace_id, experiment_key, variant_key, subject_token_hash, slot, currency_code, exposed_at)
         select $1,
                'exp_bulk_' || e,
                'ctrl',
                'bulk_' || e || '_' || d,
                'top',
                'USD',
                timestamptz '2026-01-01T12:00:00Z' + make_interval(days => d)
           from generate_series(1, 30) e
          cross join generate_series(0, 349) d`,
        [id],
      ),
    );
    const beforeCount = await withTenantTransaction(db.pool, id, (client) =>
      client.query<{ n: number }>(
        "select count(*)::int as n from convert.experiment_exposures_rollup_daily where exposures > 0",
      ),
    );
    expect(beforeCount.rows[0]?.n).toBe(10_500);

    // Single-transaction purge (matching shop/redact) escalates to one exclusive tenant rollup lock instead of 10,500 per-day locks.
    await withTenantTransaction(db.pool, id, (client) =>
      client.query("delete from convert.experiment_exposures where workspace_id = $1", [id]),
    );
    await assertRollupMatchesRaw(db.pool, id);
  });

  it.each([
    { experiment: "b", subject: "s" },
    { experiment: "a", subject: "t" },
  ])(
    "locks exposures in render order during customer redaction with $experiment/$subject second",
    async ({ experiment, subject }) => {
      const id = await makeTenant();
      // Insert in reverse order so a physical-order delete would take the second key before waiting on the first.
      await withTenantTransaction(db.pool, id, (client) =>
        client.query(
          `insert into convert.experiment_exposures
           (workspace_id, experiment_key, variant_key, subject_token_hash, order_id, slot, currency_code)
         values ($1, $2, 'control', $3, 'ord', 'top', 'USD'),
                ($1, 'a', 'control', 's', 'ord', 'top', 'USD')`,
          [id, experiment, subject],
        ),
      );

      let redaction: Promise<number> | undefined;
      let redactorPid: number | undefined;
      try {
        await withTenantTransaction(db.pool, id, async (render) => {
          const lock = `select experiment_key from convert.experiment_exposures
                       where workspace_id = $1 and experiment_key = $2 and subject_token_hash = $3 for update`;
          expect((await render.query(lock, [id, "a", "s"])).rowCount).toBe(1);
          redaction = withTenantTransaction(db.pool, id, async (client) => {
            const pid = await client.query<{ pid: number }>("select pg_backend_pid() as pid");
            redactorPid = pid.rows[0]!.pid;
            const result = await client.query<{ deleted: number }>(
              "select convert.redact_customer_orders($1, array['ord']) as deleted",
              [id],
            );
            return result.rows[0]!.deleted;
          });
          // Observe early failures immediately, then propagate them after releasing the render locks.
          void redaction.catch(() => {});

          await vi.waitFor(
            async () => {
              const wait = await render.query(
                "select 1 where pg_backend_pid() = any(pg_blocking_pids($1))",
                [redactorPid],
              );
              expect(wait.rowCount).toBe(1);
            },
            { timeout: 4_000, interval: 10 },
          );
          const second = await render.query(`${lock} skip locked`, [id, experiment, subject]);
          expect(second.rowCount).toBe(1);
        });
      } finally {
        await redaction;
      }
      expect(await redaction).toBe(2);
      await assertRollupMatchesRaw(db.pool, id);
    },
  );

  it("maintains exact parity with zero 40P01 deadlocks under concurrent multi-experiment, multi-day renders, conversions, and customer redactions", async () => {
    const id = await makeTenant();
    // Pre-seed overlapping subjects across 4 experiments and 4 days for conversions and redactions.
    await withTenantTransaction(db.pool, id, (client) =>
      client.query(
        `insert into convert.experiment_exposures
           (workspace_id, experiment_key, variant_key, subject_token_hash, order_id, slot, currency_code, exposed_at)
         select $1,
                'exp_m_' || ((g % 4) + 1),
                case when (g % 2) = 0 then 'ctrl' else 'treat' end,
                'seed_' || g,
                'ord_seed_' || g,
                'top',
                case when (g % 5) = 0 then 'CAD' else 'USD' end,
                timestamptz '2026-12-10T12:00:00Z' + make_interval(days => (g % 4))
           from generate_series(1, 40) g`,
        [id],
      ),
    );

    const tasks: Array<Promise<unknown>> = [];
    // Concurrent inserts across overlapping (experiment, day) buckets.
    for (let i = 0; i < 8; i++) {
      tasks.push(
        withTenantTransaction(db.pool, id, (client) =>
          client.query(
            `insert into convert.experiment_exposures
               (workspace_id, experiment_key, variant_key, subject_token_hash, slot, currency_code, exposed_at)
             select $1,
                    'exp_m_' || exp,
                    case when (exp + $2) % 2 = 0 then 'ctrl' else 'treat' end,
                    'ins_' || $2 || '_' || exp || '_' || d,
                    'top',
                    'USD',
                    timestamptz '2026-12-10T12:00:00Z' + make_interval(days => d)
               from generate_series(1, 4) exp
              cross join generate_series(0, 3) d
              order by ('exp_m_' || exp) collate "C", ('ins_' || $2 || '_' || exp || '_' || d) collate "C"`,
            [id, i],
          ),
        ),
      );
    }
    // Concurrent conversion updates on seeded exposures across experiments and days.
    for (let i = 1; i <= 20; i += 2) {
      tasks.push(
        withTenantTransaction(db.pool, id, (client) =>
          client.query(
            `update convert.experiment_exposures
                set converted_at = now(),
                    attributed_revenue_cents = $2,
                    attributed_currency_code = 'USD'
              where workspace_id = $1 and subject_token_hash in ($3, $4)`,
            [id, 1000 + i * 50, `seed_${i}`, `seed_${i + 1}`],
          ),
        ),
      );
    }
    // Concurrent customers/redact calls erasing overlapping orders.
    for (let i = 21; i <= 40; i += 4) {
      tasks.push(
        withTenantTransaction(db.pool, id, (client) =>
          client.query("select convert.redact_customer_orders($1, $2::text[])", [
            id,
            [`ord_seed_${i}`, `ord_seed_${i + 1}`, `ord_seed_${i + 2}`, `ord_seed_${i + 3}`],
          ]),
        ),
      );
    }

    const settled = await Promise.allSettled(tasks);
    const failures = settled.filter((s) => s.status === "rejected");
    expect(failures).toEqual([]);
    await assertRollupMatchesRaw(db.pool, id);
  });
});
