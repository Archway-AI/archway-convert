import { randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";
import { migrate, MigrationChecksumError } from "../src/migrate.ts";
import { readTenantRevision } from "../src/rls.ts";
import { createTestDb, TestPool, type TestDb } from "./support/db.ts";
import { migrationPrefix } from "./support/migration-prefix.ts";
import { CONVERT_TABLES, seedPopulatedWorkspaces } from "./support/wave3b-data.ts";

const HELPER = "0023_rls_tenant_helper_and_comments.sql";
const EXPAND = "0024_expand_workspace_id.sql";
const REDACTION_LOCK = "0025_redaction_exposure_lock_order.sql";
const CUTOVER = "0026_cutover_workspace_id.sql";
const MIGRATIONS = new URL("../migrations/", import.meta.url);
const MIGRATION_FILES = readdirSync(MIGRATIONS)
  .filter((name) => /^\d{4}_.+\.sql$/.test(name) && name <= CUTOVER)
  .sort();
const GUARD_LOCK_ARGUMENTS = new Map([
  ["experiment_exposures", "25002"],
  ["hosted_survey_submissions", "25005"],
  ["survey_impressions", "survey_impressions"],
  ["survey_responses", "25004"],
  ["tenants", "25001"],
]);
const COMPOSITE_REFERENCES = [
  ["experiment_exposures", "experiments", "experiment_id"],
  ["survey_impressions", "survey_questions", "survey_id"],
  ["survey_responses", "survey_questions", "survey_id"],
] as const;

type Writer = "legacy" | "workspace";
type Scope = Writer | "workspace-only";

async function beginScope(
  client: pg.PoolClient,
  workspace: string,
  scope: Scope,
  transactionMode = "",
): Promise<number> {
  await client.query(`begin ${transactionMode}`);
  await client.query("set local role convert_app");
  if (scope !== "workspace-only") {
    await client.query("select set_config('app.current_tenant_id', $1, true)", [workspace]);
  }
  if (scope !== "legacy") {
    await client.query("select set_config('app.workspace_id', $1, true)", [workspace]);
  }
  const result = await client.query<{ pid: number }>(
    "select pg_backend_pid() as pid, set_config('statement_timeout', '10s', true)",
  );
  return result.rows[0]!.pid;
}

async function scoped<T>(
  pool: pg.Pool,
  workspace: string,
  scope: Scope,
  body: (client: pg.PoolClient, pid: number) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    const pid = await beginScope(client, workspace, scope);
    const value = await body(client, pid);
    await client.query("commit");
    return value;
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

async function seedRoot(pool: pg.Pool, workspace: string): Promise<void> {
  await scoped(pool, workspace, "legacy", async (client) => {
    await client.query(
      `insert into convert.tenants (tenant_id, tenant_key, host, deployment)
       values ($1, $2, 'shopify', 'shopify')`,
      [workspace, `test:${workspace}`],
    );
  });
}

interface RaceTarget {
  table: string;
  lockClass?: number;
  columns: string;
  values: string;
  businessKey: string;
}

const RACE_TARGETS: RaceTarget[] = [
  {
    table: "tenants",
    lockClass: 25001,
    columns: "tenant_key, host, deployment",
    values: "$2, 'shopify', 'shopify'",
    businessKey: "",
  },
  {
    table: "experiment_exposures",
    lockClass: 25002,
    columns: "experiment_key, variant_key, subject_token_hash, slot",
    values: "'rollout', 'control', $2, 'top'",
    businessKey: ", experiment_key, subject_token_hash",
  },
  {
    table: "survey_impressions",
    columns: "survey_key, order_id",
    values: "'rollout', $2",
    businessKey: ", survey_key, order_id",
  },
  {
    table: "survey_responses",
    lockClass: 25004,
    columns: "survey_key, order_id, selected_option_key",
    values: "'rollout', $2, 'yes'",
    businessKey: ", survey_key, order_id",
  },
  {
    table: "hosted_survey_submissions",
    lockClass: 25005,
    columns: "token_jti, survey_key, status",
    values: "$2, 'rollout', 'claimed'",
    businessKey: ", token_jti",
  },
  {
    table: "order_receipts",
    columns: "order_id, lines_json, subtotal_cents, currency_code, ordered_at",
    values: "$2, '[]'::jsonb, 25, 'USD', now()",
    businessKey: ", order_id",
  },
];

async function insertRaceTarget(
  client: pg.PoolClient,
  target: RaceTarget,
  writer: Writer,
  workspace: string,
  key: string,
): Promise<number | null> {
  const column = writer === "legacy" ? "tenant_id" : "workspace_id";
  if (target.table === "order_receipts") {
    // The order writer acquires this lock in its own statement before exclusion reads and arbitration.
    await client.query(
      "select pg_advisory_xact_lock(hashtextextended('convert.copurchase:' || $1, 0))",
      [workspace],
    );
  }
  const result = await client.query(
    `insert into convert.${target.table} (${column}, ${target.columns})
     values ($1, ${target.values})
     on conflict (${column}${target.businessKey}) do nothing
     returning 1`,
    [workspace, key],
  );
  return result.rowCount;
}

async function race(
  pool: pg.Pool,
  target: RaceTarget,
  writers: [Writer, Writer],
  workspace: string,
  key: string,
  { rollbackWinner = false, control = false, firstWriterLeads = false } = {},
): Promise<void> {
  const clients = await Promise.all([pool.connect(), pool.connect()]);
  try {
    const pids = await Promise.all(
      clients.map((client, i) => beginScope(client, workspace, writers[i]!)),
    );
    expect(pids[0]).not.toBe(pids[1]);
    let releaseStart!: () => void;
    const start = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const attempt = async (client: pg.PoolClient, i: number) => {
      await start;
      return { count: await insertRaceTarget(client, target, writers[i]!, workspace, key), i };
    };
    const leading = attempt(clients[0]!, 0);
    const following =
      firstWriterLeads || control
        ? leading.then(() => attempt(clients[1]!, 1))
        : attempt(clients[1]!, 1);
    releaseStart();
    const attempts = [leading, following];
    const first = await Promise.race(attempts);
    const other = 1 - first.i;
    if (firstWriterLeads) expect(first.i).toBe(0);
    expect(first.count).toBe(1);
    await vi.waitFor(
      async () => {
        const waiting = await pool.query(
          `select 1
           from pg_locks w
           join pg_locks h on h.pid = $2 and h.granted
            and h.locktype = w.locktype
            and h.database is not distinct from w.database
            and h.classid is not distinct from w.classid
            and h.objid is not distinct from w.objid
            and h.objsubid is not distinct from w.objsubid
            and h.transactionid is not distinct from w.transactionid
          where w.pid = $1 and not w.granted
            and (case when $3::boolean then w.locktype = 'transactionid'
                      when $6::text = 'survey_impressions' then w.locktype = 'advisory' and w.objsubid = 1
                        and ((w.classid::bigint << 32) | w.objid::bigint) = hashtextextended(
                          'convert.survey_impressions:' || jsonb_build_array($5::uuid, 'rollout'::text, $7::text)::text, 0)
                      when $6::text = 'experiment_exposures' then w.locktype = 'advisory' and w.objsubid = 2
                        and w.classid = $4::int::oid and w.objid = hashtext($5::uuid::text || ':rollout')::oid
                      when $4::int is null then w.locktype = 'advisory' and w.objsubid = 1
                        and ((w.classid::bigint << 32) | w.objid::bigint)
                          = hashtextextended('convert.copurchase:' || $5::uuid::text, 0)
                      else w.locktype = 'advisory' and w.objsubid = 2
                        and w.classid = $4::int::oid and w.objid = hashtext($5::uuid::text)::oid end)`,
          [
            pids[other],
            pids[first.i],
            control,
            target.lockClass ?? null,
            workspace,
            target.table,
            key,
          ],
        );
        expect(waiting.rows).toHaveLength(1);
      },
      { timeout: 3_000, interval: 10 },
    );
    await clients[first.i]!.query(rollbackWinner ? "rollback" : "commit");
    expect((await attempts[other]!).count).toBe(rollbackWinner ? 1 : 0);
    await clients[other]!.query("commit");
    await scoped(pool, workspace, "legacy", async (client) => {
      // Each race gets its own workspace, so a second row of any kind means a lost invariant.
      expect((await client.query(`select 1 from convert.${target.table}`)).rows).toHaveLength(1);
      expect(await insertRaceTarget(client, target, "legacy", workspace, key)).toBe(0);
    });
    await scoped(pool, workspace, "workspace", async (client) => {
      expect(await insertRaceTarget(client, target, "workspace", workspace, key)).toBe(0);
    });
  } finally {
    await Promise.all(
      clients.map(async (client) => {
        await client.query("rollback");
        client.release();
      }),
    );
  }
}

async function withEmptyDatabase(
  adminUrl: string,
  body: (pool: TestPool) => Promise<void>,
): Promise<void> {
  const name = `cutover_${randomUUID().replaceAll("-", "")}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const pool = new TestPool({ connectionString: url.toString(), max: 8 });
  try {
    await admin.query(`create database ${name} template template0`);
    await body(pool);
  } finally {
    await pool.end();
    await admin.query(`drop database if exists ${name} with (force)`);
    await admin.end();
  }
}

function historicalMigrations(last: number): { directory: string; clean: () => void } {
  const directory = mkdtempSync(join(tmpdir(), "convert-cutover-stage-"));
  for (const file of MIGRATION_FILES.slice(0, last)) {
    copyFileSync(new URL(file, MIGRATIONS), join(directory, file));
  }
  return { directory, clean: () => rmSync(directory, { recursive: true, force: true }) };
}

async function changeNames(pool: pg.Pool): Promise<Map<string, string>> {
  const result = await pool.query<{ name: string; checksum: string }>(
    "select name, checksum from public.convert_schema_migrations order by name",
  );
  return new Map(result.rows.map((row) => [row.name, row.checksum]));
}

async function cutoverCatalog(pool: pg.Pool) {
  const { rows } = await pool.query(`
    select jsonb_build_object(
      'schema', (select to_jsonb(n) from pg_namespace n where nspname = 'convert'),
      'relations', (select jsonb_agg(to_jsonb(c) order by c.oid) from pg_class c
                    where relnamespace = 'convert'::regnamespace),
      'functions', (select jsonb_agg(jsonb_build_array(to_jsonb(p), pg_get_functiondef(p.oid)) order by p.oid)
                    from pg_proc p where pronamespace = 'convert'::regnamespace),
      'indexes', (select jsonb_agg(jsonb_build_array(to_jsonb(i), pg_get_indexdef(i.indexrelid)) order by i.indexrelid)
                  from pg_index i join pg_class c on c.oid = i.indrelid
                  where c.relnamespace = 'convert'::regnamespace),
      'constraints', (select jsonb_agg(to_jsonb(c) order by c.oid) from pg_constraint c
                      where connamespace = 'convert'::regnamespace),
      'policies', (select jsonb_agg(to_jsonb(p) order by p.oid) from pg_policy p
                   join pg_class c on c.oid = p.polrelid where c.relnamespace = 'convert'::regnamespace),
      'triggers', (select jsonb_agg(to_jsonb(t) order by t.oid) from pg_trigger t
                   join pg_class c on c.oid = t.tgrelid where c.relnamespace = 'convert'::regnamespace)
    ) as catalog`);
  return rows[0]!.catalog as unknown;
}

async function workflowCatalog(pool: pg.Pool) {
  return (
    await pool.query(`
      select c.relname, c.relkind, c.relowner, c.relacl, c.relrowsecurity, c.relforcerowsecurity,
             obj_description(c.oid, 'pg_class') as comment,
             (select jsonb_agg(jsonb_build_array(a.attname, a.atttypid, a.attnotnull, a.attacl,
                                               pg_get_expr(d.adbin, d.adrelid)) order by a.attnum)
                from pg_attribute a left join pg_attrdef d
                     on (d.adrelid, d.adnum) = (a.attrelid, a.attnum)
               where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped) as columns,
             (select jsonb_agg(to_jsonb(p) order by p.polname)
                from pg_policy p where p.polrelid = c.oid) as policies,
             (select array_agg(pg_get_constraintdef(x.oid) order by x.conname)
                from pg_constraint x where x.conrelid = c.oid) as constraints,
             (select array_agg(pg_get_triggerdef(t.oid) order by t.tgname)
                from pg_trigger t where t.tgrelid = c.oid) as triggers,
             case when c.relkind = 'i' then pg_get_indexdef(c.oid) end as index,
             (select to_jsonb(s) from pg_sequence s where s.seqrelid = c.oid) as sequence
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public'
         and (c.relname like 'workflow_%' or c.relname like 'idx_workflow_%')
       order by c.relname
    `)
  ).rows;
}

async function convertKeyCatalog(pool: pg.Pool) {
  return (
    await pool.query<{
      kind: string;
      name: string;
      table_name: string;
      definition: string;
      flags: boolean[];
    }>(`
      with tables as (
        select oid, relname::text as table_name from pg_class
         where relnamespace = 'convert'::regnamespace and relkind = 'r'
      )
      select 'trigger' as kind, tgname::text as name, table_name, pg_get_triggerdef(t.oid) as definition,
             array[t.tgenabled = 'O'] as flags
        from tables join pg_trigger t on t.tgrelid = tables.oid where not t.tgisinternal
      union all
      select 'constraint', conname::text, table_name, pg_get_constraintdef(c.oid),
             array[c.convalidated, c.condeferrable, c.condeferred, c.conenforced]
        from tables join pg_constraint c on c.conrelid = tables.oid
      union all
      select 'index', c.relname::text, table_name, pg_get_indexdef(i.indexrelid),
             array[i.indisvalid, i.indisready, i.indimmediate, i.indnullsnotdistinct, i.indislive]
        from tables join pg_index i on i.indrelid = tables.oid
        join pg_class c on c.oid = i.indexrelid
      order by kind, table_name, name
    `)
  ).rows;
}

function readRoot(client: pg.PoolClient, workspace: string, writer: Writer) {
  const id = writer === "legacy" ? "tenant_id" : "workspace_id";
  return client.query<{ id: string }>(
    `select ${id}::text as id from convert.tenants where ${id} = $1`,
    [workspace],
  );
}

interface ImpressionCard {
  surveyKey: string;
  orderId: string;
}

async function flushImpressions(
  client: pg.PoolClient,
  writer: Writer,
  workspace: string,
  cards: readonly ImpressionCard[],
) {
  const column = writer === "legacy" ? "tenant_id" : "workspace_id";
  await client.query("savepoint impressions; set local lock_timeout = '20ms'");
  try {
    const result = await client.query<{ order_id: string }>(
      `insert into convert.survey_impressions (${column}, survey_id, survey_key, order_id, surface, slot)
       select q.${column}, q.survey_id, q.key, x.order_id, 'thank_you', 'thank_you_after_details'
       from unnest($2::text[], $3::text[]) with ordinality as x(survey_key, order_id, ord)
       join convert.survey_questions q on q.${column} = $1 and q.key = x.survey_key and q.enabled
       order by x.ord
       on conflict (${column}, survey_key, order_id) do nothing returning order_id`,
      [workspace, cards.map((card) => card.surveyKey), cards.map((card) => card.orderId)],
    );
    return { orders: result.rows.map((row) => row.order_id), rollbacks: 0 };
  } catch (error) {
    await client.query("rollback to savepoint impressions");
    return { orders: [], rollbacks: 1, error };
  }
}

describe("PG18 Wave 3B cutover", () => {
  let db: TestDb;
  let cutover: ReturnType<typeof migrationPrefix>;
  beforeAll(async () => {
    cutover = migrationPrefix(26);
    db = await createTestDb(8, "empty");
    await migrate(db.pool, cutover.directory);
  });
  afterAll(async () => {
    cutover?.clean();
    await db?.drop();
  });

  it.each(RACE_TARGETS)(
    "serializes first and duplicate writes across all version pairings on $table",
    async (target) => {
      const pairings: [Writer, Writer][] = [
        ["legacy", "legacy"],
        ["legacy", "workspace"],
        ["workspace", "legacy"],
        ["workspace", "workspace"],
      ];
      for (const writers of pairings) {
        for (const rollbackWinner of [false, true]) {
          const workspace = randomUUID();
          if (target.table !== "tenants") await seedRoot(db.pool, workspace);
          await race(db.pool, target, writers, workspace, `first:${workspace}`, { rollbackWinner });
        }
        if (writers[0] !== writers[1])
          for (const rollbackWinner of [false, true]) {
            const workspace = randomUUID();
            if (target.table !== "tenants") await seedRoot(db.pool, workspace);
            await race(db.pool, target, writers, workspace, `lead:${workspace}`, {
              firstWriterLeads: true,
              rollbackWinner,
            });
          }
      }
    },
  );

  it("keeps independent workspaces writable during uncommitted claims", async () => {
    const a = randomUUID();
    const b = randomUUID();
    await seedRoot(db.pool, a);
    await seedRoot(db.pool, b);
    const target = RACE_TARGETS.find((row) => row.table === "hosted_survey_submissions")!;
    await scoped(db.pool, a, "legacy", async (held, aPid) => {
      expect(await insertRaceTarget(held, target, "legacy", a, "same-jti")).toBe(1);
      await scoped(db.pool, b, "workspace", async (other, bPid) => {
        expect(bPid).not.toBe(aPid);
        await other.query("set local lock_timeout = '100ms'");
        expect(await insertRaceTarget(other, target, "workspace", b, "same-jti")).toBe(1);
      });
    });
  });

  it("keeps disjoint impression claims writable with the 20 ms checkout lock timeout", async () => {
    const workspace = randomUUID();
    await seedRoot(db.pool, workspace);
    const insert = (client: pg.PoolClient, writer: Writer, survey: string, order: string) => {
      const column = writer === "legacy" ? "tenant_id" : "workspace_id";
      return client.query(
        `insert into convert.survey_impressions (${column}, survey_key, order_id)
         values ($1, $2, $3) on conflict (${column}, survey_key, order_id) do nothing`,
        [workspace, survey, order],
      );
    };
    await scoped(db.pool, workspace, "legacy", async (held, heldPid) => {
      expect((await insert(held, "legacy", "survey", "order-A")).rowCount).toBe(1);
      // These two tuples would serialize to the same key with a plain delimiter join.
      expect((await insert(held, "legacy", "a\u001fb", "c")).rowCount).toBe(1);
      await scoped(db.pool, workspace, "workspace", async (other, otherPid) => {
        expect(otherPid).not.toBe(heldPid);
        await other.query("set local lock_timeout = '20ms'");
        expect((await insert(other, "workspace", "survey", "order-B")).rowCount).toBe(1);
        expect((await insert(other, "workspace", "a", "b\u001fc")).rowCount).toBe(1);
      });
    });
    expect(
      (
        await db.pool.query("select 1 from convert.survey_impressions where workspace_id = $1", [
          workspace,
        ])
      ).rowCount,
    ).toBe(4);
  });

  it.each([
    ["legacy", "legacy"],
    ["legacy", "workspace"],
    ["workspace", "legacy"],
    ["workspace", "workspace"],
  ] as const)(
    "persists B while a %s replay of A is held and a %s checkout flushes A and B",
    async (leader, follower) => {
      const workspace = randomUUID();
      const a = { surveyKey: "checkout-replay", orderId: "order-A" };
      const b = { ...a, orderId: "order-B" };
      await seedRoot(db.pool, workspace);
      await db.pool.query(
        "insert into convert.survey_questions (workspace_id, key, prompt, options_json) values ($1, $2, 'Question', '[]')",
        [workspace, a.surveyKey],
      );
      expect(
        await scoped(db.pool, workspace, leader, (client) =>
          flushImpressions(client, leader, workspace, [a]),
        ),
      ).toEqual({ orders: [a.orderId], rollbacks: 0 });

      await scoped(db.pool, workspace, leader, async (held, heldPid) => {
        expect(await flushImpressions(held, leader, workspace, [a])).toEqual({
          orders: [],
          rollbacks: 0,
        });
        await scoped(db.pool, workspace, follower, async (checkout, checkoutPid) => {
          expect(checkoutPid).not.toBe(heldPid);
          expect(await flushImpressions(checkout, follower, workspace, [a, b])).toEqual({
            orders: [b.orderId],
            rollbacks: 0,
          });
        });
        expect(
          (
            await db.pool.query("select 1 from pg_locks where pid = $1 and locktype = 'advisory'", [
              heldPid,
            ])
          ).rows,
        ).toEqual([]);
      });
      const { rows } = await db.pool.query(
        "select survey_key, order_id from convert.survey_impressions where workspace_id = $1 order by order_id",
        [workspace],
      );
      expect(rows).toEqual(
        [a, b].map(({ surveyKey, orderId }) => ({ survey_key: surveyKey, order_id: orderId })),
      );
    },
  );

  it.each(["delete", "replay"] as const)(
    "serializes impression deletion and insertion with %s first",
    async (first) => {
      const workspace = randomUUID();
      const target = RACE_TARGETS.find((row) => row.table === "survey_impressions")!;
      await seedRoot(db.pool, workspace);
      await scoped(db.pool, workspace, "legacy", async (client) => {
        expect(await insertRaceTarget(client, target, "legacy", workspace, "order-A")).toBe(1);
      });
      const [deleter, replayer] = await Promise.all([db.pool.connect(), db.pool.connect()]);
      try {
        const [deletePid, replayPid] = await Promise.all([
          beginScope(deleter, workspace, "legacy"),
          beginScope(replayer, workspace, "workspace"),
        ]);
        const remove = async () =>
          (
            await deleter.query(
              "delete from convert.survey_impressions where tenant_id = $1 and order_id = 'order-A'",
              [workspace],
            )
          ).rowCount;
        const replay = () => insertRaceTarget(replayer, target, "workspace", workspace, "order-A");
        const deleteFirst = first === "delete";
        const [leader, follower] = deleteFirst ? [deleter, replayer] : [replayer, deleter];
        expect(await (deleteFirst ? remove() : replay())).toBe(deleteFirst ? 1 : 0);
        const pending = deleteFirst ? replay() : remove();
        void pending.catch(() => {});
        await vi.waitFor(async () => {
          const { rows } = await db.pool.query("select pg_blocking_pids($1) as blockers", [
            deleteFirst ? replayPid : deletePid,
          ]);
          expect(rows).toEqual([{ blockers: [deleteFirst ? deletePid : replayPid] }]);
        });
        if (deleteFirst) {
          expect(
            (
              await db.pool.query(
                "select 1 from pg_locks where pid = $1 and locktype = 'advisory' and granted",
                [replayPid],
              )
            ).rows,
          ).toHaveLength(1);
        }
        await leader.query("commit");
        expect(await pending).toBe(1);
        await follower.query("commit");
      } finally {
        await Promise.all(
          [deleter, replayer].map(async (client) => {
            await client.query("rollback");
            client.release();
          }),
        );
      }
      const { rows } = await db.pool.query(
        "select order_id from convert.survey_impressions where workspace_id = $1",
        [workspace],
      );
      expect(rows).toEqual(first === "delete" ? [{ order_id: "order-A" }] : []);
    },
  );

  it("persists all 25,600 disjoint impressions with the checkout savepoint and 20 ms lock budget", async () => {
    const workspace = randomUUID();
    await seedRoot(db.pool, workspace);
    await db.pool.query(
      `insert into convert.survey_questions (workspace_id, key, prompt, options_json)
       values ($1, 'checkout-budget', 'Question', '[]')`,
      [workspace],
    );
    const errors: unknown[] = [];
    const writerCount = 4;
    const rounds = 50;
    const batchSize = 128;
    const orderKey = (writer: number, round: number, order: number) =>
      `checkout-${writer}-${round}-${order.toString().padStart(3, "0")}`;
    const clients = await Promise.all(Array.from({ length: writerCount }, () => db.pool.connect()));
    const pids = new Set<number>();
    let start!: () => void;
    const ready = new Promise<void>((resolve) => (start = resolve));
    const results = await Promise.all(
      clients.map(async (client, i) => {
        const writer: Writer = i % 2 === 0 ? "legacy" : "workspace";
        const column = writer === "legacy" ? "tenant_id" : "workspace_id";
        let inserted = 0;
        try {
          for (let round = 0; round < rounds; round++) {
            const pid = await beginScope(client, workspace, writer);
            if (round === 0) {
              pids.add(pid);
              if (pids.size === writerCount) start();
              await ready;
            }
            await client.query("savepoint impressions; set local lock_timeout = '20ms'");
            const orders = Array.from({ length: batchSize }, (_, order) =>
              orderKey(i, round, order),
            );
            let count = 0;
            try {
              const result = await client.query(
                `insert into convert.survey_impressions (${column}, survey_id, survey_key, order_id, surface, slot)
                 select q.${column}, q.survey_id, q.key, x.order_id, 'thank_you', 'thank_you_after_details'
                 from unnest($2::text[]) with ordinality as x(order_id, ord)
                 join convert.survey_questions q
                   on q.${column} = $1 and q.key = 'checkout-budget' and q.enabled
                 order by x.ord
                 on conflict (${column}, survey_key, order_id) do nothing`,
                [workspace, orders],
              );
              count = result.rowCount!;
            } catch (error) {
              errors.push(error);
              await client.query("rollback to savepoint impressions");
            }
            expect((await client.query("commit")).command).toBe("COMMIT");
            inserted += count;
          }
          return inserted;
        } finally {
          start();
          await client.query("rollback");
          client.release();
        }
      }),
    );
    expect(pids.size).toBe(writerCount);
    expect(errors).toEqual([]);
    expect(results).toEqual(Array(writerCount).fill(rounds * batchSize));
    const expectedOrders = clients.flatMap((_, writer) =>
      Array.from({ length: rounds }, (_, round) =>
        Array.from({ length: batchSize }, (_, order) => orderKey(writer, round, order)),
      ).flat(),
    );
    const { rows } = await db.pool.query<{ order_id: string }>(
      "select order_id from convert.survey_impressions where workspace_id = $1 and survey_key = 'checkout-budget'",
      [workspace],
    );
    expect(rows.map((row) => row.order_id).sort()).toEqual(expectedOrders.sort());
  }, 60_000);

  it("holds one first-claim lock per card with four full multi-card checkout batches", async () => {
    const workspace = randomUUID();
    const surveys = ["card-a", "card-b", "card-c"];
    const rendersPerBatch = 128;
    const writers = ["legacy", "workspace", "legacy", "workspace"] as const;
    await seedRoot(db.pool, workspace);
    await db.pool.query(
      `insert into convert.survey_questions (workspace_id, key, prompt, options_json)
       select $1, key, 'Question', '[]' from unnest($2::text[]) as s(key)`,
      [workspace, surveys],
    );
    const clients = await Promise.all(writers.map(() => db.pool.connect()));
    try {
      const pids = await Promise.all(
        clients.map((client, i) => beginScope(client, workspace, writers[i]!)),
      );
      expect(new Set(pids).size).toBe(writers.length);
      const counts = await Promise.all(
        clients.map(async (client, i) => {
          const cards = surveys.flatMap((surveyKey) =>
            Array.from({ length: rendersPerBatch }, (_, order) => ({
              surveyKey,
              orderId: `order-${i}-${order}`,
            })),
          );
          const result = await flushImpressions(client, writers[i]!, workspace, cards);
          expect(result.error).toBeUndefined();
          expect(result.rollbacks).toBe(0);
          expect(result.orders).toHaveLength(cards.length);
          return cards.length;
        }),
      );
      const { rows } = await db.pool.query<{ pid: number; locks: number }>(
        `select pid, count(*)::int as locks from pg_locks
         where pid = any($1::int[]) and locktype = 'advisory' and granted group by pid`,
        [pids],
      );
      const locks = new Map(rows.map((row) => [row.pid, row.locks]));
      expect(pids.map((pid) => locks.get(pid))).toEqual(counts);
      for (const client of clients) expect((await client.query("commit")).command).toBe("COMMIT");
    } finally {
      await Promise.all(
        clients.map(async (client) => {
          await client.query("rollback");
          client.release();
        }),
      );
    }
    const { rows } = await db.pool.query(
      `select survey_key, count(*)::int as impressions from convert.survey_impressions
       where workspace_id = $1 group by survey_key order by survey_key`,
      [workspace],
    );
    expect(rows).toEqual(
      surveys.map((survey_key) => ({ survey_key, impressions: writers.length * rendersPerBatch })),
    );
  });

  it("rolls back a partially processed exposure batch and releases its guard", async () => {
    const workspace = randomUUID();
    await seedRoot(db.pool, workspace);
    await scoped(db.pool, workspace, "legacy", async (legacy) => {
      await legacy.query("savepoint exposure_batch");
      await expect(
        legacy.query(
          `insert into convert.experiment_exposures
          (tenant_id, experiment_key, variant_key, subject_token_hash, slot, subtotal_cents)
         values ($1, 'rollout', 'control', 'first', 'top', 30),
                ($1, 'rollout', 'control', 'invalid', 'top', -1)`,
          [workspace],
        ),
      ).rejects.toMatchObject({ code: "23514" });
      await legacy.query("rollback to savepoint exposure_batch");
      expect((await legacy.query("select 1 from convert.experiment_exposures")).rows).toEqual([]);
      expect(
        (await legacy.query("select 1 from convert.experiment_exposures_rollup_daily")).rows,
      ).toEqual([]);
      await scoped(db.pool, workspace, "workspace", async (current) => {
        await current.query("set local lock_timeout = '100ms'");
        expect(
          await insertRaceTarget(current, RACE_TARGETS[1]!, "workspace", workspace, "first"),
        ).toBe(1);
      });
    });
  });

  it("publishes the exact workspace UUID on committed snapshot changes and suppresses rollback", async () => {
    const workspace = randomUUID();
    await seedRoot(db.pool, workspace);
    const signals: string[] = [];
    const listener = new pg.Client({ connectionString: db.connectionString });
    listener.on("notification", ({ channel, payload }) => {
      if (channel === "convert_snapshot_changed" && payload) signals.push(payload);
    });
    await listener.connect();
    try {
      await listener.query("listen convert_snapshot_changed");
      const fixtures = [
        [
          "blocks",
          "surface, slot, block_type, config_json",
          "'checkout', 'top', 'callout_banner', '{}'",
        ],
        [
          "experiments",
          "name, surface, slot, variants_json",
          "'Experiment', 'checkout', 'top', '[]'",
        ],
        ["promo_placements", "kind, config_json", "'promo_bar', '{}'"],
        ["quizzes", "definition_json", "'{}'"],
        ["rulesets", "name, definition_json", "'Rules', '{}'"],
        ["survey_questions", "prompt, options_json", "'Why?', '[]'"],
      ];
      let lastRevision = "0";
      for (const [table, columns, values] of fixtures) {
        await scoped(db.pool, workspace, "workspace", async (client) => {
          await client.query(
            `insert into convert.${table} (workspace_id, key, ${columns})
             values ($1, 'changed', ${values})`,
            [workspace],
          );
          const revision = async () =>
            (
              await client.query<{ revision: string }>(
                "select snapshot_revision::text as revision from convert.tenants",
              )
            ).rows[0]!.revision;
          const inserted = await revision();
          expect(inserted).not.toBe(lastRevision);
          await client.query(
            `update convert.${table} set updated_at = now() where workspace_id = $1`,
            [workspace],
          );
          expect(await revision()).toBe(inserted);
          lastRevision = inserted;
        });
      }
      await expect(
        scoped(db.pool, workspace, "legacy", async (client) => {
          await client.query("delete from convert.quizzes where tenant_id = $1", [workspace]);
          throw new Error("roll back snapshot change");
        }),
      ).rejects.toThrow("roll back snapshot change");
      expect((await readTenantRevision(db.pool, workspace))?.snapshot_revision).toBe(lastRevision);
      await scoped(db.pool, workspace, "legacy", async (client) => {
        expect(
          (await client.query("delete from convert.quizzes where tenant_id = $1", [workspace]))
            .rowCount,
        ).toBe(1);
      });
      await db.pool.query("delete from convert.tenants where workspace_id = $1", [workspace]);
      // A committed fence on the same channel lets the listener drain without a sleep or a negative timing assertion.
      await db.pool.query("select pg_notify('convert_snapshot_changed', 'fence')");
      await vi.waitFor(() => expect(signals).toContain("fence"));
      expect(signals).toEqual([...Array<string>(fixtures.length + 2).fill(workspace), "fence"]);
    } finally {
      await listener.end();
    }
  });

  it("rejects foreign workspace parent IDs and preserves history when optional parents are deleted", async () => {
    const a = randomUUID();
    const b = randomUUID();
    const parents = new Map<string, { experiment: string; survey: string }>();
    for (const id of [a, b]) {
      await seedRoot(db.pool, id);
      await scoped(db.pool, id, "workspace", async (client) => {
        const exp = await client.query<{ id: string }>(
          `insert into convert.experiments (workspace_id, key, name, surface, slot, variants_json)
           values ($1, 'exp', 'Experiment', 'checkout', 'top', '[]') returning experiment_id as id`,
          [id],
        );
        const survey = await client.query<{ id: string }>(
          `insert into convert.survey_questions (workspace_id, key, prompt, options_json)
           values ($1, 'survey', 'Why?', '[]') returning survey_id as id`,
          [id],
        );
        parents.set(id, { experiment: exp.rows[0]!.id, survey: survey.rows[0]!.id });
      });
    }
    const children = [
      {
        table: "experiment_exposures",
        column: "experiment_id",
        local: parents.get(a)!.experiment,
        foreign: parents.get(b)!.experiment,
        fields: "experiment_key, variant_key, subject_token_hash, slot",
        values: "'exp', 'control', 'subject', 'top'",
      },
      {
        table: "survey_impressions",
        column: "survey_id",
        local: parents.get(a)!.survey,
        foreign: parents.get(b)!.survey,
        fields: "survey_key, order_id",
        values: "'survey', 'order-1'",
      },
      {
        table: "survey_responses",
        column: "survey_id",
        local: parents.get(a)!.survey,
        foreign: parents.get(b)!.survey,
        fields: "survey_key, order_id, selected_option_key",
        values: "'survey', 'order-1', 'yes'",
      },
    ];
    for (const child of children) {
      const insert = `insert into convert.${child.table} (workspace_id, ${child.column}, ${child.fields})
                       values ($1, $2, ${child.values})`;
      await expect(
        scoped(db.pool, a, "workspace", (client) => client.query(insert, [a, child.foreign])),
      ).rejects.toMatchObject({ code: "23503" });
      await scoped(db.pool, a, "workspace", (client) => client.query(insert, [a, child.local]));
    }
    await scoped(db.pool, a, "legacy", async (client) => {
      const before = await client.query(
        "select exposures, orders from convert.experiment_exposures_rollup_daily",
      );
      expect(before.rows).toEqual([{ exposures: "1", orders: "0" }]);
      expect(
        (await client.query("delete from convert.experiments where tenant_id = $1", [a])).rowCount,
      ).toBe(1);
      expect(
        (await client.query("delete from convert.survey_questions where tenant_id = $1", [a]))
          .rowCount,
      ).toBe(1);
      for (const { table, column } of children) {
        const row = await client.query(
          `select tenant_id, workspace_id, ${column} as parent_id from convert.${table}`,
        );
        expect(row.rows).toEqual([{ tenant_id: a, workspace_id: a, parent_id: null }]);
      }
      const after = await client.query(
        "select exposures, orders from convert.experiment_exposures_rollup_daily",
      );
      expect(after.rows).toEqual(before.rows);
    });
    await scoped(db.pool, b, "workspace", async (client) => {
      expect((await client.query("select 1 from convert.experiments")).rowCount).toBe(1);
      expect((await client.query("select 1 from convert.survey_questions")).rowCount).toBe(1);
    });
  });

  it("allows deferred slug swaps for both writer generations and rejects duplicates at commit", async () => {
    for (const writer of ["legacy", "workspace"] as const) {
      const id = randomUUID();
      await seedRoot(db.pool, id);
      const column = writer === "legacy" ? "tenant_id" : "workspace_id";
      await scoped(db.pool, id, writer, async (client) => {
        await client.query(
          `insert into convert.landing_pages (${column}, key, slug, title, cms_document_ref)
           values ($1, 'key-a', 'slug-a', 'A', 'cms://a'), ($1, 'key-b', 'slug-b', 'B', 'cms://b')`,
          [id],
        );
        await client.query(
          `update convert.landing_pages set slug = 'slug-b' where ${column} = $1 and key = 'key-a'`,
          [id],
        );
        await client.query(
          `update convert.landing_pages set slug = 'slug-a' where ${column} = $1 and key = 'key-b'`,
          [id],
        );
      });
      let updated = false;
      await expect(
        scoped(db.pool, id, writer, async (client) => {
          updated =
            (
              await client.query(
                `update convert.landing_pages set slug = 'slug-b' where ${column} = $1 and key = 'key-b'`,
                [id],
              )
            ).rowCount === 1;
        }),
      ).rejects.toMatchObject({ code: "23505" });
      expect(updated).toBe(true);
      await scoped(db.pool, id, writer, async (client) => {
        expect(
          (await client.query("select slug from convert.landing_pages order by key")).rows,
        ).toEqual([{ slug: "slug-b" }, { slug: "slug-a" }]);
      });
    }
  });

  it("keeps scope local on one PID across commit, savepoint rollback, and workspace changes", async () => {
    const a = randomUUID();
    const b = randomUUID();
    await seedRoot(db.pool, a);
    await seedRoot(db.pool, b);
    const reused = new TestPool({ connectionString: db.connectionString, max: 1 });
    const query = {
      name: "dec25_root_read",
      text: "select tenant_id::text as id from convert.tenants",
    };
    try {
      const firstPid = await scoped(reused, a, "legacy", async (client, pid) => {
        expect((await client.query(query)).rows).toEqual([{ id: a }]);
        const role = await client.query(
          "select rolsuper, rolbypassrls from pg_roles where rolname = current_user",
        );
        expect(role.rows).toEqual([{ rolsuper: false, rolbypassrls: false }]);
        await client.query("savepoint scoped");
        await client.query("select set_config('app.workspace_id', $1, true)", [b]);
        await expect(client.query(query)).rejects.toMatchObject({ code: "22023" });
        await client.query("rollback to savepoint scoped");
        expect((await client.query(query)).rows).toEqual([{ id: a }]);
        return pid;
      });
      expect(await readTenantRevision(reused, a)).toMatchObject({
        snapshot_revision: "0",
        config_version: 0,
        status: "active",
      });
      await scoped(reused, "", "workspace-only", async (client, pid) => {
        expect(pid).toBe(firstPid);
        expect((await client.query(query)).rows).toEqual([]);
      });
      await expect(
        scoped(reused, b, "workspace", async (client, pid) => {
          expect(pid).toBe(firstPid);
          expect((await client.query(query)).rows).toEqual([{ id: b }]);
          await client.query("select set_config('app.current_tenant_id', 'malformed', true)");
          await client.query(query);
        }),
      ).rejects.toMatchObject({ code: "22P02" });
      await scoped(reused, a, "workspace-only", async (client, pid) => {
        expect(pid).toBe(firstPid);
        expect((await client.query(query)).rows).toEqual([{ id: a }]);
      });
    } finally {
      await reused.end();
    }
  });

  it("installs the same redaction function on a fresh database and an upgrade from 0025", async () => {
    const definition = async (pool: pg.Pool) => {
      const { rows } = await pool.query<{ definition: string }>(
        "select pg_get_functiondef('convert.redact_customer_orders(uuid,text[])'::regprocedure) as definition",
      );
      return rows[0]!.definition;
    };
    const previous = historicalMigrations(25);
    try {
      await withEmptyDatabase(inject("pgAdminUrl"), async (pool) => {
        const before = await migrate(pool, previous.directory);
        expect(before.applied.at(-1)).toBe(REDACTION_LOCK);
        expect((await migrate(pool, cutover.directory)).applied).toEqual([CUTOVER]);
        expect(await definition(pool)).toEqual(await definition(db.pool));
        expect((await migrate(pool, cutover.directory)).applied).toEqual([]);
      });
    } finally {
      previous.clean();
    }
  });

  it("upgrades a populated 0022 ledger in one run and treats fresh installs and reruns identically", async () => {
    const adminUrl = inject("pgAdminUrl");
    const legacy = historicalMigrations(22);
    try {
      await withEmptyDatabase(adminUrl, async (pool) => {
        expect((await migrate(pool, legacy.directory)).applied).toEqual(
          MIGRATION_FILES.slice(0, 22),
        );
        const previous = await changeNames(pool);
        const workspaces = [randomUUID(), randomUUID()];
        const target = RACE_TARGETS.find((row) => row.table === "survey_responses")!;
        for (const workspace of workspaces) {
          await seedRoot(pool, workspace);
          await scoped(pool, workspace, "legacy", async (client) => {
            expect(await insertRaceTarget(client, target, "legacy", workspace, "order-22")).toBe(1);
          });
        }
        expect((await migrate(pool, cutover.directory)).applied).toEqual([
          HELPER,
          EXPAND,
          REDACTION_LOCK,
          CUTOVER,
        ]);
        const upgraded = await changeNames(pool);
        expect([...upgraded.keys()]).toEqual(MIGRATION_FILES);
        expect(new Map([...upgraded].slice(0, 22))).toEqual(previous);
        expect((await migrate(pool, cutover.directory)).applied).toEqual([]);
        for (const workspace of workspaces) {
          await scoped(pool, workspace, "workspace", async (client) => {
            const persisted = await client.query(
              "select tenant_id::text, workspace_id::text, order_id from convert.survey_responses",
            );
            expect(persisted.rows).toEqual([
              { tenant_id: workspace, workspace_id: workspace, order_id: "order-22" },
            ]);
          });
        }
        await withEmptyDatabase(adminUrl, async (fresh) => {
          expect((await migrate(fresh, cutover.directory)).applied).toEqual(MIGRATION_FILES);
          expect(await changeNames(fresh)).toEqual(upgraded);
          expect((await migrate(fresh, cutover.directory)).applied).toEqual([]);
          const version = await fresh.query(
            "select current_setting('server_version_num')::int / 10000 as major, uuid_extract_version(uuidv7()) as uuid_version",
          );
          expect(version.rows).toEqual([{ major: 18, uuid_version: 7 }]);
        });
      });
    } finally {
      legacy.clean();
    }
  });

  it("preserves both workspaces and the existing catalog through the staged 0025 to 0026 cutover", async () => {
    const base = historicalMigrations(23);
    const preCutover = historicalMigrations(25);
    try {
      await withEmptyDatabase(inject("pgAdminUrl"), async (pool) => {
        expect((await migrate(pool, base.directory)).applied).toEqual(MIGRATION_FILES.slice(0, 23));
        const workspaces = await seedPopulatedWorkspaces(pool);
        expect((await migrate(pool, preCutover.directory)).applied).toEqual([
          EXPAND,
          REDACTION_LOCK,
        ]);
        const ledgerBefore = await changeNames(pool);
        expect([...ledgerBefore.keys()]).toEqual(MIGRATION_FILES.slice(0, 25));

        const verifyClientAccess = async (policyColumn: "tenant_id" | "workspace_id") => {
          const expectedPredicate = `(${policyColumn} = ( SELECT archway_tenant_id() AS archway_tenant_id))`;
          const { rows: policies } = await pool.query<{
            table_name: string;
            using_expr: string;
            check_expr: string;
          }>(`
            select r.relname as table_name, pg_get_expr(p.polqual, r.oid) as using_expr,
                   pg_get_expr(p.polwithcheck, r.oid) as check_expr
              from pg_policy p join pg_class r on r.oid = p.polrelid
             where r.relnamespace = 'convert'::regnamespace
             order by r.relname
          `);
          expect(
            policies.map(({ table_name, using_expr, check_expr }) => ({
              table_name,
              using_expr: using_expr.replace("public.archway_tenant_id", "archway_tenant_id"),
              check_expr: check_expr.replace("public.archway_tenant_id", "archway_tenant_id"),
            })),
          ).toEqual(
            CONVERT_TABLES.map((table_name) => ({
              table_name,
              using_expr: expectedPredicate,
              check_expr: expectedPredicate,
            })),
          );
          for (const workspace of workspaces) {
            for (const [scope, column] of [
              ["legacy", "tenant_id"],
              ["workspace", "workspace_id"],
            ] as const) {
              await scoped(pool, workspace, scope, async (client) => {
                for (const table of CONVERT_TABLES) {
                  const { rows } = await client.query(
                    `select ${column}::text as id from convert.${table}`,
                  );
                  expect(rows, `${scope} ${table}`).toEqual([{ id: workspace }]);
                }
              });
            }
          }
        };
        const readRows = async () =>
          Promise.all(
            CONVERT_TABLES.map(
              async (table) =>
                (
                  await pool.query(
                    `select to_jsonb(t) as data from convert.${table} t order by data`,
                  )
                ).rows,
            ),
          );

        await verifyClientAccess("tenant_id");
        const dataBefore = await readRows();
        for (const rows of dataBefore) expect(rows).toHaveLength(2);
        const workflowBefore = await workflowCatalog(pool);
        const keysBefore = await convertKeyCatalog(pool);
        expect(workflowBefore).not.toHaveLength(0);
        expect(keysBefore.filter((row) => row.kind === "trigger")).toHaveLength(37);

        expect((await migrate(pool, cutover.directory)).applied).toEqual([CUTOVER]);
        const updatedLedger = await changeNames(pool);
        expect([...updatedLedger.keys()]).toEqual(MIGRATION_FILES);
        expect(new Map([...updatedLedger].slice(0, 25))).toEqual(ledgerBefore);
        expect((await migrate(pool, cutover.directory)).applied).toEqual([]);
        await verifyClientAccess("workspace_id");
        expect(await readRows()).toEqual(dataBefore);
        expect(await workflowCatalog(pool)).toEqual(workflowBefore);

        const catalog = await convertKeyCatalog(pool);
        const key = ({ kind, table_name, name }: (typeof catalog)[number]) =>
          `${kind}:${table_name}:${name}`;
        const originalKeys = new Set(keysBefore.map(key));
        expect(catalog.filter((row) => originalKeys.has(key(row)))).toEqual(keysBefore);
        expect(
          catalog.filter((row) => row.kind === "index" && (!row.flags[0] || !row.flags[1])),
        ).toEqual([]);

        const guards = catalog.filter(
          (row) => row.kind === "trigger" && row.name === "zz_guard_workspace_insert",
        );
        expect(catalog.filter((row) => row.kind === "trigger")).toHaveLength(42);
        expect(guards.map((row) => row.table_name)).toEqual([...GUARD_LOCK_ARGUMENTS.keys()]);
        for (const row of guards) {
          expect(row.definition).toBe(
            `CREATE TRIGGER zz_guard_workspace_insert BEFORE INSERT ON convert.${row.table_name} FOR EACH ROW EXECUTE FUNCTION convert.guard_workspace_insert('${GUARD_LOCK_ARGUMENTS.get(row.table_name)}')`,
          );
          expect(row.flags).toEqual([true]);
        }
        for (const [table, parent, column] of COMPOSITE_REFERENCES) {
          for (const scope of ["tenant_id", "workspace_id"]) {
            const name = `${table}_${scope}_${column}_fkey`;
            expect(catalog.find((row) => row.kind === "constraint" && row.name === name)).toEqual({
              kind: "constraint",
              name,
              table_name: table,
              definition: `FOREIGN KEY (${scope}, ${column}) REFERENCES convert.${parent}(${scope}, ${column}) ON DELETE SET NULL (${column})`,
              flags: [true, false, false, true],
            });
          }
        }

        const [firstWorkspace, secondWorkspace] = workspaces;
        await scoped(pool, firstWorkspace, "workspace", async (client) => {
          const runs = await client.query("select workspace_id from public.workflow_runs");
          expect(runs.rows).toEqual([{ workspace_id: firstWorkspace }]);
          const steps = await client.query("select step_id from public.workflow_steps");
          expect(steps.rows).toEqual([{ step_id: "step-1" }]);
          const signals = await client.query("select signal_name from public.workflow_signals");
          expect(signals.rows).toEqual([{ signal_name: "go" }]);
        });

        for (const [audit, otherAudit, workspace] of [
          ["config_audit_log", "gdpr_redaction_audit", secondWorkspace],
          ["gdpr_redaction_audit", "config_audit_log", firstWorkspace],
        ] as const) {
          await pool.query(`delete from convert.${otherAudit} where workspace_id = $1`, [
            workspace,
          ]);
          await expect(
            pool.query("delete from convert.tenants where workspace_id = $1", [workspace]),
          ).rejects.toMatchObject({
            code: "23001",
            constraint: expect.stringMatching(new RegExp(`^${audit}_(tenant|workspace)_id_fkey$`)),
          });
        }
        await pool.query("delete from convert.config_audit_log where workspace_id = $1", [
          secondWorkspace,
        ]);
        const deletedWorkspace = await pool.query(
          "delete from convert.tenants where workspace_id = $1",
          [secondWorkspace],
        );
        expect(deletedWorkspace.rowCount).toBe(1);
        for (const table of CONVERT_TABLES) {
          const { rows } = await pool.query(
            `select 1 from convert.${table} where workspace_id = $1`,
            [secondWorkspace],
          );
          expect(rows, table).toEqual([]);
        }
        const survivingReceipts = await pool.query(
          "select workspace_id::text, order_id from convert.order_receipts where workspace_id = $1",
          [firstWorkspace],
        );
        expect(survivingReceipts.rows).toEqual([
          { workspace_id: firstWorkspace, order_id: "ord-pre-1" },
        ]);
      });
    } finally {
      base.clean();
      preCutover.clean();
    }
  });

  it.each([
    ["missing definer", "invalid function convert.redact_tenant_order_receipts(uuid)"],
    ["missing receipt index", "invalid index convert.uq_convert_order_receipts_workspace_order"],
    ["nonunique receipt index", "invalid index convert.uq_convert_order_receipts_workspace_order"],
    ["disabled sync trigger", "invalid sync trigger on convert.order_receipts"],
    [
      "disabled rollup trigger",
      "invalid AFTER trigger sync_experiment_exposures_rollup_ins on convert.experiment_exposures",
    ],
    [
      "deferred receipt arbiter",
      "incompatible unique arbiter convert.cutover_deferred_receipt on convert.order_receipts",
    ],
    ["revoked exclusion SELECT", "convert_app lacks SELECT on convert.redacted_orders"],
    ["revoked impression SELECT", "convert_app lacks SELECT on convert.survey_impressions"],
    ["revoked impression UPDATE", "convert_app lacks UPDATE on convert.survey_impressions"],
  ])("rejects a valid 0025 ledger with a %s and retries after repair", async (fault, message) => {
    const preCutover = historicalMigrations(25);
    try {
      await withEmptyDatabase(inject("pgAdminUrl"), async (pool) => {
        expect((await migrate(pool, preCutover.directory)).applied).toEqual(
          MIGRATION_FILES.slice(0, 25),
        );
        const ledger = await changeNames(pool);
        const routine = "convert.redact_tenant_order_receipts(uuid)";
        const receiptIndex = "convert.uq_convert_order_receipts_workspace_order";
        const sync = "trigger sync_tenant_workspace_id";
        let repair: () => Promise<unknown>;
        if (fault === "missing definer") {
          const { rows } = await pool.query<{ definition: string }>(
            "select pg_get_functiondef($1::regprocedure) as definition",
            [routine],
          );
          await pool.query(`drop function ${routine}`);
          repair = () =>
            pool.query(`${rows[0]!.definition};
            revoke all on function ${routine} from public;
            grant execute on function ${routine} to convert_app`);
        } else if (fault === "disabled sync trigger") {
          await pool.query(`alter table convert.order_receipts disable ${sync}`);
          repair = () => pool.query(`alter table convert.order_receipts enable ${sync}`);
        } else if (fault === "disabled rollup trigger") {
          await pool.query(
            "alter table convert.experiment_exposures disable trigger sync_experiment_exposures_rollup_ins",
          );
          repair = () =>
            pool.query(
              "alter table convert.experiment_exposures enable trigger sync_experiment_exposures_rollup_ins",
            );
        } else if (fault === "deferred receipt arbiter") {
          await pool.query(`alter table convert.order_receipts add constraint cutover_deferred_receipt
                            unique (workspace_id, order_id) deferrable initially deferred`);
          repair = () =>
            pool.query(
              "alter table convert.order_receipts drop constraint cutover_deferred_receipt",
            );
        } else if (fault === "revoked exclusion SELECT") {
          await pool.query("revoke select on convert.redacted_orders from convert_app");
          repair = () => pool.query("grant select on convert.redacted_orders to convert_app");
        } else if (fault === "revoked impression SELECT") {
          await pool.query("revoke select on convert.survey_impressions from convert_app");
          repair = () => pool.query("grant select on convert.survey_impressions to convert_app");
        } else if (fault === "revoked impression UPDATE") {
          await pool.query("revoke update on convert.survey_impressions from convert_app");
          repair = () => pool.query("grant update on convert.survey_impressions to convert_app");
        } else {
          const { rows } = await pool.query<{ definition: string }>(
            "select pg_get_indexdef($1::regclass) as definition",
            [receiptIndex],
          );
          const definition = rows[0]!.definition;
          await pool.query(`drop index ${receiptIndex}`);
          if (fault === "nonunique receipt index") {
            await pool.query(definition.replace("CREATE UNIQUE INDEX", "CREATE INDEX"));
          }
          repair = () => pool.query(`drop index if exists ${receiptIndex}; ${definition}`);
        }

        const before = await cutoverCatalog(pool);
        await expect(migrate(pool, cutover.directory)).rejects.toMatchObject({
          code: "P0001",
          message: `0026 preflight: ${message}`,
        });
        expect(await cutoverCatalog(pool)).toEqual(before);
        expect(await changeNames(pool)).toEqual(ledger);

        await repair();
        expect((await migrate(pool, cutover.directory)).applied).toEqual([CUTOVER]);
        const repaired = await changeNames(pool);
        expect([...repaired.keys()]).toEqual(MIGRATION_FILES);
        repaired.delete(CUTOVER);
        expect(repaired).toEqual(ledger);
        expect((await migrate(pool, cutover.directory)).applied).toEqual([]);
      });
    } finally {
      preCutover.clean();
    }
  });

  it("rehearses DDL blocking, a stale snapshot, failed-file rollback, and a drained restart", async () => {
    const adminUrl = inject("pgAdminUrl");
    const legacy = historicalMigrations(22);
    const helper = historicalMigrations(23);
    const expand = historicalMigrations(24);
    const preCutover = historicalMigrations(25);
    try {
      await withEmptyDatabase(adminUrl, async (pool) => {
        await migrate(pool, legacy.directory);
        const workspace = randomUUID();
        await seedRoot(pool, workspace);
        const old = await pool.connect();
        const blocker = await pool.connect();
        try {
          const prepared = {
            name: "legacy_root_before_expand",
            text: "select tenant_id::text as id from convert.tenants where tenant_id = $1",
            values: [workspace],
          };
          const phaseRead = async (expanded: boolean) => {
            await beginScope(old, workspace, "legacy");
            expect((await old.query(prepared)).rows).toEqual([{ id: workspace }]);
            await old.query("commit");
            await beginScope(old, workspace, "workspace");
            expect((await readRoot(old, workspace, "legacy")).rows).toEqual([{ id: workspace }]);
            if (expanded) {
              expect((await readRoot(old, workspace, "workspace")).rows).toEqual([
                { id: workspace },
              ]);
            } else {
              await expect(readRoot(old, workspace, "workspace")).rejects.toMatchObject({
                code: "42703",
              });
            }
            await old.query(expanded ? "commit" : "rollback");
          };
          await phaseRead(false);
          expect((await migrate(pool, helper.directory)).applied).toEqual([HELPER]);
          await phaseRead(false);

          await blocker.query("begin; lock table convert.blocks in access share mode");
          const expansion = migrate(pool, expand.directory);
          // Attach a handler immediately so a failed DDL statement can never escape as an unhandled rejection.
          void expansion.catch(() => {});
          try {
            await vi.waitFor(
              async () => {
                const locks = await pool.query(
                  `select 1 from pg_locks w join pg_locks h on h.pid = w.pid
                  where w.relation = 'convert.blocks'::regclass and not w.granted
                    and h.relation = 'convert.tenants'::regclass
                    and h.mode = 'AccessExclusiveLock' and h.granted`,
                );
                expect(locks.rows).toHaveLength(1);
              },
              { timeout: 2_000, interval: 10 },
            );
            await beginScope(old, workspace, "legacy");
            await old.query("set local lock_timeout = '100ms'");
            await expect(old.query(prepared)).rejects.toMatchObject({ code: "55P03" });
            await old.query("rollback");
          } finally {
            await blocker.query("rollback");
          }
          expect((await expansion).applied).toEqual([EXPAND]);
          await phaseRead(true);

          const control = RACE_TARGETS.find((row) => row.table === "survey_impressions")!;
          await race(pool, control, ["legacy", "legacy"], workspace, "unprotected-0024", {
            control: true,
          });
          expect((await migrate(pool, preCutover.directory)).applied).toEqual([REDACTION_LOCK]);
          const previous = await changeNames(pool);
          await blocker.query("begin; lock table convert.blocks in access share mode");
          try {
            await expect(migrate(pool, cutover.directory)).rejects.toMatchObject({ code: "55P03" });
          } finally {
            await blocker.query("rollback");
          }
          expect(await changeNames(pool)).toEqual(previous);
          const state = await pool.query(
            `select to_regprocedure('convert.guard_workspace_insert()') as guard,
                    pg_get_expr(polqual, polrelid) as predicate from pg_policy
              where polrelid = 'convert.tenants'::regclass`,
          );
          expect(state.rows[0]).toMatchObject({
            guard: null,
            predicate: expect.stringMatching(/tenant_id =/),
          });

          // The connected old backend stays idle outside a transaction while the current runner resumes.
          expect((await migrate(pool, cutover.directory)).applied).toEqual([CUTOVER]);
          await expect(migrate(pool, legacy.directory)).rejects.toMatchObject({
            name: MigrationChecksumError.name,
            migration: HELPER,
          });
          // Rollback startup disables migrations. Both prepared legacy reads and current reads now succeed.
          await phaseRead(true);
          expect((await migrate(pool, cutover.directory)).applied).toEqual([]);
        } finally {
          await Promise.all(
            [old, blocker].map(async (client) => {
              await client.query("rollback");
              client.release();
            }),
          );
        }
      });

      // A preamble pins an old snapshot without touching a Convert relation or blocking the DDL.
      await withEmptyDatabase(adminUrl, async (pool) => {
        await migrate(pool, helper.directory);
        const workspace = randomUUID();
        await seedRoot(pool, workspace);
        const old = await pool.connect();
        try {
          const pid = await beginScope(
            old,
            workspace,
            "legacy",
            "isolation level repeatable read read only",
          );
          expect((await migrate(pool, cutover.directory)).applied).toEqual([
            EXPAND,
            REDACTION_LOCK,
            CUTOVER,
          ]);
          expect((await readRoot(old, workspace, "legacy")).rows).toEqual([]);
          await old.query("commit");
          expect(await beginScope(old, workspace, "legacy")).toBe(pid);
          expect((await readRoot(old, workspace, "legacy")).rows).toEqual([{ id: workspace }]);
          await old.query("commit");
        } finally {
          await old.query("rollback");
          old.release();
        }
      });
    } finally {
      legacy.clean();
      helper.clean();
      expand.clean();
      preCutover.clean();
    }
  }, 30_000);
});
