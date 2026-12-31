import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { migrate } from "../src/migrate.ts";
import { resolveActiveShopifyTenant, withTenantTransaction } from "../src/rls.ts";
import { createTestDb, TestPool, type TestDb } from "./support/db.ts";
import { MIGRATIONS, migrationPrefix } from "./support/migration-prefix.ts";
import { dumpNormalizedSchema } from "./support/schema-dump.ts";
import { CONVERT_TABLES, seedPopulatedWorkspaces } from "./support/wave3b-data.ts";

const CONTRACT = "0027_contract_drop_tenant_id.sql";
const ROOT_INDEX = "tenants_workspace_id_pkey_idx";
// SHA-256 of the normalized schema.sql at base-v5, before migration 0028.
const CONTRACT_SCHEMA_SHA256 = "f33a07522b19622e0de2c0758ae184a08092279c9b49f2e025f3005d81284e69";
const WORKFLOWS = ["workflow_runs", "workflow_signals", "workflow_steps"] as const;
const TABLES = [
  ...CONVERT_TABLES.map((table) => `convert.${table}`),
  ...WORKFLOWS.map((table) => `public.${table}`),
];
const ROOT_RESTRICT = ["config_audit_log", "gdpr_redaction_audit"];
const SNAPSHOT_TABLES = [
  "blocks",
  "experiments",
  "promo_placements",
  "quizzes",
  "rulesets",
  "survey_questions",
];
const RETENTION_INDEXES = [
  "idx_convert_hosted_survey_submissions_created",
  "idx_convert_pp_funnel_updated",
  "idx_convert_pp_ledger_signed",
  "idx_convert_survey_impressions_impressed",
  "idx_convert_survey_responses_submitted",
];
const PRIMARY_KEYS = {
  config_apply_receipts: ["workspace_id", "idempotency_key"],
  copurchase_edges: ["workspace_id", "source_product_id", "target_variant_id"],
  copurchase_product_counts: ["workspace_id", "product_id"],
  copurchase_variant_counts: ["workspace_id", "variant_id"],
  events_rollup_daily: [
    "workspace_id",
    "rollup_date",
    "surface",
    "slot",
    "block_key",
    "experiment_key",
    "variant_key",
    "currency_code",
  ],
  hosted_survey_submissions: ["workspace_id", "token_jti"],
  installed_app_extensions: ["workspace_id", "app_slug"],
  order_receipts: ["workspace_id", "order_id"],
  post_purchase_changeset_ledger: ["workspace_id", "reference_id", "funnel_key", "step_key"],
  post_purchase_funnel_state: ["workspace_id", "reference_id"],
  quizzes: ["workspace_id", "key"],
  redacted_orders: ["workspace_id", "order_id_hash"],
  tenant_order_counters: ["workspace_id"],
  tenants: ["workspace_id"],
};

async function ledger(pool: pg.Pool) {
  return (
    await pool.query<{ name: string; checksum: string }>(
      "select * from public.convert_schema_migrations order by name",
    )
  ).rows;
}

function receipts(files: readonly string[]) {
  return files.map((name) => ({
    name,
    checksum: createHash("sha256")
      .update(readFileSync(new URL(name, MIGRATIONS)))
      .digest("hex"),
    applied_at: expect.any(Date),
  }));
}

async function rowsByTable(pool: pg.Pool, omitLegacy = false) {
  return Promise.all(
    TABLES.map(async (table) => {
      const { rows } = await pool.query(
        `select to_jsonb(t)${omitLegacy ? " - 'tenant_id'" : ""} as data
       from ${table} t order by data`,
      );
      return [table, rows] as const;
    }),
  );
}

async function retainedObjects(pool: pg.Pool) {
  return (
    await pool.query(`
    select 'routine' as kind, p.oid, pg_get_functiondef(p.oid) as definition,
           to_jsonb(p) as metadata
      from pg_proc p where p.pronamespace = 'convert'::regnamespace
        and p.proname <> 'sync_tenant_workspace_id'
    union all
    select 'trigger', t.oid, pg_get_triggerdef(t.oid), to_jsonb(t)
      from pg_trigger t join pg_class r on r.oid = t.tgrelid
      left join pg_constraint c on c.oid = t.tgconstraint
     where r.relnamespace = 'convert'::regnamespace
       and t.tgname <> 'sync_tenant_workspace_id'
       and (not t.tgisinternal or c.conname like '%\\_workspace\\_%')
    union all
    select 'policy', p.oid, pg_get_expr(p.polqual, p.polrelid), to_jsonb(p)
      from pg_policy p
     where p.polrelid in ('public.workflow_runs'::regclass,
                          'public.workflow_signals'::regclass, 'public.workflow_steps'::regclass)
    union all
    select 'grants', c.oid, c.oid::regclass::text,
           jsonb_build_array(c.relowner, c.relacl, c.relrowsecurity, c.relforcerowsecurity)
      from pg_class c where c.relnamespace = 'convert'::regnamespace and c.relkind = 'r'
        or c.oid in ('public.workflow_runs'::regclass,
                     'public.workflow_signals'::regclass, 'public.workflow_steps'::regclass)
    order by kind, oid
  `)
  ).rows;
}

async function migrateThroughContract(pool: pg.Pool) {
  const prefix = migrationPrefix(27);
  try {
    return await migrate(pool, prefix.directory);
  } finally {
    prefix.clean();
  }
}

function expectContractSchema(db: TestDb) {
  const schema = dumpNormalizedSchema(db.connectionString);
  expect(createHash("sha256").update(schema).digest("hex")).toBe(CONTRACT_SCHEMA_SHA256);
}

async function contractWithTiming(db: TestDb) {
  const migrator = new TestPool({ connectionString: db.connectionString, max: 1 });
  const monitor = await db.pool.connect();
  const client = await migrator.connect();
  const pid = (await client.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]!.pid;
  client.release();
  const query = client.query.bind(client);
  let start = 0;
  let end = 0;
  const spy = vi.spyOn(client, "query").mockImplementation((...args) => {
    if (args[0] === "begin") start = performance.now();
    if (args[0] === "commit") {
      return (async () => {
        const locks = await monitor.query<{ name: string }>(
          `
          select c.relname as name from pg_locks l join pg_class c on c.oid = l.relation
          where l.pid = $1 and l.granted and l.mode = 'AccessExclusiveLock'
            and l.database = (select oid from pg_database where datname = current_database())
            and c.relnamespace = 'convert'::regnamespace and c.relkind = 'r'
          order by name
        `,
          [pid],
        );
        expect(locks.rows.map(({ name }) => name)).toEqual(CONVERT_TABLES);
        const result = await query("commit");
        end = performance.now();
        return result;
      })();
    }
    return Reflect.apply(query, client, args);
  });
  try {
    expect((await migrateThroughContract(migrator)).applied).toEqual([CONTRACT]);
  } finally {
    spy.mockRestore();
    monitor.release();
    await migrator.end();
  }
  // pg_locks exposes current ownership, without grant timestamps. The measured
  // BEGIN-to-COMMIT round trips bound every granted lock, including observer overhead.
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  const ms = end - start;
  console.info(
    `0027 populated lock interval upper bound: ${ms.toFixed(1)} ms (27 locks observed before COMMIT)`,
  );
  expect(ms).toBeLessThan(5_000);
}

async function preparePopulatedCutover(db: TestDb) {
  const base = migrationPrefix(23);
  const cutover = migrationPrefix(26);
  try {
    expect((await migrate(db.pool, base.directory)).applied).toEqual(base.files);
    const workspaces = await seedPopulatedWorkspaces(db.pool);
    expect((await migrate(db.pool, cutover.directory)).applied).toEqual(cutover.files.slice(23));
    expect(await ledger(db.pool)).toEqual(receipts(cutover.files));
    return workspaces;
  } finally {
    base.clean();
    cutover.clean();
  }
}

async function prebuildRootIndex(pool: pg.Pool) {
  await pool.query(
    `create unique index concurrently ${ROOT_INDEX} on convert.tenants (workspace_id)`,
  );
}

async function databaseState(db: TestDb) {
  return {
    schema: dumpNormalizedSchema(db.connectionString),
    ledger: await ledger(db.pool),
    rows: await rowsByTable(db.pool),
  };
}

async function guardContractionDdl(pool: pg.Pool) {
  await pool.query(`
    create function public.reject_contraction_ddl() returns event_trigger
    language plpgsql as $$
    begin
      -- The runner initializes its ledger before 0027 acquires this lock.
      if exists (
        select 1 from pg_locks
         where pid = pg_backend_pid() and relation = 'convert.tenants'::regclass
           and mode = 'AccessExclusiveLock' and granted
      ) then
        raise exception '0027 attempted DDL before rejecting drift: %', tg_tag;
      end if;
    end;
    $$;
    create event trigger reject_contraction_ddl on ddl_command_start
      execute function public.reject_contraction_ddl();
  `);
}

async function expectPreflightRejection(db: TestDb, reason: RegExp) {
  await guardContractionDdl(db.pool);
  const state = await databaseState(db);
  await expect(migrateThroughContract(db.pool)).rejects.toThrow(reason);
  expect(await databaseState(db)).toEqual(state);
}

async function withHeldReadLock(
  db: TestDb,
  table: "convert.survey_responses" | "public.blocks_archive",
  check: () => Promise<void>,
) {
  const pool = new TestPool({ connectionString: db.connectionString, max: 1 });
  const blocker = await pool.connect();
  try {
    await blocker.query(`begin; lock table only ${table} in access share mode`);
    await check();
  } finally {
    try {
      await blocker.query("rollback");
    } finally {
      blocker.release();
      await pool.end();
    }
  }
}

async function rootTupleReads(pool: pg.Pool): Promise<number> {
  await pool.query("select pg_stat_force_next_flush()");
  const { rows } = await pool.query<{ reads: number }>(`
    select (
      (select seq_tup_read from pg_stat_user_tables where relid = 'convert.tenants'::regclass)
      + (select coalesce(sum(idx_tup_read), 0) from pg_stat_user_indexes
         where relid = 'convert.tenants'::regclass)
    )::int as reads
  `);
  return rows[0]!.reads;
}

it("installs through 0027 on an empty database and reruns with an empty plan", async () => {
  const fresh = await createTestDb(2, "empty");
  const prefix = migrationPrefix(27);
  try {
    const version = await fresh.pool.query<{ version: number }>(
      "select current_setting('server_version_num')::int as version",
    );
    expect(Math.trunc(version.rows[0]!.version / 10_000)).toBe(18);
    expect(prefix.files).toHaveLength(27);
    // Pin the filename and SHA-256 of every historical migration at base-1a.
    const history = receipts(prefix.files.slice(0, 26))
      .map(({ name, checksum }) => `${name} ${checksum}\n`)
      .join("");
    expect(createHash("sha256").update(history).digest("hex")).toBe(
      "f0dc05f382f45a0beb18eec4719563d1f3b2b6e2a53d8e72daed07f8a8f0b93f",
    );
    expect((await migrate(fresh.pool, prefix.directory)).applied).toEqual(prefix.files);
    expect(await ledger(fresh.pool)).toEqual(receipts(prefix.files));
    expect((await migrate(fresh.pool, prefix.directory)).applied).toEqual([]);
    expectContractSchema(fresh);

    const internalTriggers = await fresh.pool.query<{ type: string; states: string[] }>(`
      select c.contype as type, array_agg(t.tgenabled::text) as states
        from pg_constraint c
        left join pg_trigger t on t.tgconstraint = c.oid and t.tgisinternal
       where c.connamespace = 'convert'::regnamespace
         and (c.contype = 'f' or (c.contype = 'u' and c.condeferrable))
       group by c.oid
    `);
    const fks = internalTriggers.rows.filter(({ type }) => type === "f");
    expect(fks).toHaveLength(29);
    for (const fk of fks) expect(fk.states).toEqual(["O", "O", "O", "O"]);
    expect(internalTriggers.rows.filter(({ type }) => type === "u")).toEqual([
      { type: "u", states: ["O"] },
    ]);
  } finally {
    prefix.clean();
    await fresh.drop();
  }
});

it("refuses an empty root with an allocated main fork without the concurrent prebuild", async () => {
  const db = await createTestDb(1, "empty");
  const cutover = migrationPrefix(26);
  try {
    expect((await migrate(db.pool, cutover.directory)).applied).toEqual(cutover.files);
    await db.pool.query("alter table convert.tenants set (autovacuum_enabled = false)");
    const inserted = await db.pool.query(`
      insert into convert.tenants (workspace_id, tenant_key, host, deployment)
      select uuidv7(), 'deleted-root-' || i, 'shopify', 'shopify'
        from generate_series(1, 128) as i
    `);
    expect(inserted.rowCount).toBe(128);
    const deleted = await db.pool.query("delete from convert.tenants");
    expect(deleted.rowCount).toBe(128);
    const { rows } = await db.pool.query(`
      select exists (select 1 from convert.tenants) as has_rows,
             pg_relation_size('convert.tenants'::regclass, 'main') > 0 as has_pages,
             to_regclass('convert.tenants_workspace_id_pkey_idx') as prebuild
    `);
    expect(rows).toEqual([{ has_rows: false, has_pages: true, prebuild: null }]);
    await expectPreflightRejection(
      db,
      /CREATE UNIQUE INDEX CONCURRENTLY tenants_workspace_id_pkey_idx ON convert.tenants \(workspace_id\)/,
    );
  } finally {
    cutover.clean();
    await db.drop();
  }
});

describe("PG18 Wave 3B contraction admission and rollback", () => {
  let db: TestDb;
  let a: string;

  beforeEach(async () => {
    db = await createTestDb(1, "empty");
    [a] = await preparePopulatedCutover(db);
  });

  afterEach(async () => {
    await db?.drop();
  });

  it("refuses a held lock without changing the catalog, rows or ledger", async () => {
    await prebuildRootIndex(db.pool);
    const state = await databaseState(db);
    await withHeldReadLock(db, "convert.survey_responses", async () => {
      await expect(migrateThroughContract(db.pool)).rejects.toMatchObject({ code: "55P03" });
    });
    expect(await databaseState(db)).toEqual(state);
  });

  it("refuses an unexpected cross-schema legacy FK", async () => {
    await prebuildRootIndex(db.pool);
    await db.pool.query(
      "create table public.legacy_client (id uuid references convert.tenants(tenant_id))",
    );
    await expectPreflightRejection(db, /unexpected legacy FK/);
  });

  it("refuses a root index prebuilt on the wrong column", async () => {
    await db.pool.query(`create unique index ${ROOT_INDEX} on convert.tenants (tenant_key)`);
    await expectPreflightRejection(db, /invalid primary key candidate/);
  });

  it("refuses a populated upgrade without the concurrent root index prebuild", async () => {
    await guardContractionDdl(db.pool);
    const state = await databaseState(db);
    expect(state.rows.find(([table]) => table === "convert.tenants")?.[1]).toHaveLength(2);
    const reads = await rootTupleReads(db.pool);
    await expect(migrateThroughContract(db.pool)).rejects.toThrow(
      /CREATE UNIQUE INDEX CONCURRENTLY tenants_workspace_id_pkey_idx ON convert.tenants \(workspace_id\)/,
    );
    expect((await rootTupleReads(db.pool)) - reads).toBeLessThanOrEqual(1);
    expect(await databaseState(db)).toEqual(state);
  });

  it("refuses an audit row hidden behind a NOT VALID workspace NOT NULL constraint", async () => {
    await prebuildRootIndex(db.pool);
    await db.pool.query(`
      alter table convert.config_audit_log alter column workspace_id drop not null;
      alter table convert.config_audit_log disable trigger sync_tenant_workspace_id;
    `);
    await db.pool.query(
      "update convert.config_audit_log set workspace_id = null where tenant_id = $1",
      [a],
    );
    await db.pool.query(`
      alter table convert.config_audit_log enable trigger sync_tenant_workspace_id;
      alter table convert.config_audit_log add constraint audit_workspace_required
        not null workspace_id not valid;
    `);
    const trap = await db.pool.query(`
      select a.attnotnull, c.conenforced, c.convalidated
        from pg_attribute a join pg_constraint c
          on c.conrelid = a.attrelid and c.conkey = array[a.attnum]
       where a.attrelid = 'convert.config_audit_log'::regclass and a.attname = 'workspace_id'
         and c.contype = 'n';
    `);
    expect(trap.rows).toEqual([{ attnotnull: true, conenforced: true, convalidated: false }]);
    const auditRows = () =>
      db.pool.query("select * from convert.config_audit_log where tenant_id = $1", [a]);
    const original = (await auditRows()).rows;
    expect(original).toEqual([expect.objectContaining({ tenant_id: a, workspace_id: null })]);
    await expectPreflightRejection(
      db,
      /invalid workspace column or RLS on convert.config_audit_log/,
    );
    expect((await auditRows()).rows).toEqual(original);
  });

  it("refuses a disabled workspace FK delete trigger while the legacy FK still protects the audit row", async () => {
    await prebuildRootIndex(db.pool);
    await db.pool.query("delete from convert.gdpr_redaction_audit where workspace_id = $1", [a]);
    const readDeleteTrigger = () =>
      db.pool.query<{ disable_ddl: string; enabled: string }>(`
        select format('alter table convert.tenants disable trigger %I', t.tgname) as disable_ddl,
               t.tgenabled as enabled
          from pg_trigger t join pg_constraint c on c.oid = t.tgconstraint
         where c.conrelid = 'convert.config_audit_log'::regclass
           and c.conname = 'config_audit_log_workspace_id_fkey'
           and t.tgrelid = 'convert.tenants'::regclass
           and t.tgisinternal and (t.tgtype & 8) <> 0
      `);
    const trigger = (await readDeleteTrigger()).rows;
    expect(trigger).toEqual([{ disable_ddl: expect.any(String), enabled: "O" }]);
    await db.pool.query(trigger[0]!.disable_ddl);
    await expect(
      db.pool.query("delete from convert.tenants where workspace_id = $1", [a]),
    ).rejects.toMatchObject({ code: "23001", constraint: "config_audit_log_tenant_id_fkey" });

    await expectPreflightRejection(
      db,
      /invalid internal triggers for constraint.*config_audit_log_workspace_id_fkey/,
    );
    expect((await readDeleteTrigger()).rows).toEqual([{ ...trigger[0], enabled: "D" }]);
  });

  it("refuses cross-schema inheritance without locking or changing the archive", async () => {
    await prebuildRootIndex(db.pool);
    await db.pool.query(`
      create table public.blocks_archive () inherits (convert.blocks);
      insert into public.blocks_archive select * from only convert.blocks;
      create index blocks_archive_tenant_id_idx on public.blocks_archive (tenant_id);
    `);
    const archiveRows = () =>
      db.pool.query("select * from public.blocks_archive order by tenant_id");
    const original = (await archiveRows()).rows;
    expect(original).toHaveLength(2);
    await withHeldReadLock(db, "public.blocks_archive", async () => {
      await expectPreflightRejection(db, /unexpected Convert inheritance link/);
    });
    expect((await archiveRows()).rows).toEqual(original);
    const index = await db.pool.query(
      "select pg_get_indexdef('public.blocks_archive_tenant_id_idx'::regclass) as definition",
    );
    expect(index.rows).toEqual([
      {
        definition:
          "CREATE INDEX blocks_archive_tenant_id_idx ON public.blocks_archive USING btree (tenant_id)",
      },
    ]);
  });

  it("refuses an unrelated unique index reusing a legacy index name", async () => {
    await prebuildRootIndex(db.pool);
    await db.pool.query(`
      drop index convert.idx_blocks_enabled_tenant_surface_slot;
      create unique index idx_blocks_enabled_tenant_surface_slot
        on convert.blocks (workspace_id, surface, slot, display_order);
    `);
    await expectPreflightRejection(
      db,
      /invalid legacy index convert.idx_blocks_enabled_tenant_surface_slot/,
    );
  });

  it("refuses a disabled required snapshot trigger", async () => {
    await prebuildRootIndex(db.pool);
    await db.pool.query("alter table convert.blocks disable trigger mark_snapshot_changed");
    await expectPreflightRejection(db, /invalid trigger mark_snapshot_changed on convert.blocks/);
  });

  it("refuses the historical snapshot notification function body", async () => {
    await prebuildRootIndex(db.pool);
    const historical = readFileSync(
      new URL("0020_wave2_listen_and_exposure_rollups.sql", MIGRATIONS),
      "utf8",
    ).match(/^CREATE OR REPLACE FUNCTION convert\.notify_snapshot_changed\(\)[\s\S]*?^\$\$;$/m);
    expect(historical?.[0]).toContain("NEW.tenant_id");
    await db.pool.query(historical![0]!);
    await expectPreflightRejection(
      db,
      /invalid trigger function convert\.notify_snapshot_changed\(\)/,
    );
  });

  it("refuses to replace an explicitly selected legacy replica identity index", async () => {
    await prebuildRootIndex(db.pool);
    await db.pool.query(
      "alter table convert.order_receipts replica identity using index order_receipts_pkey",
    );
    const readIdentity = () =>
      db.pool.query(`
        select i.indexrelid as oid, i.indexrelid::regclass::text as index, r.relreplident as mode
          from pg_index i join pg_class r on r.oid = i.indrelid
         where i.indrelid = 'convert.order_receipts'::regclass and i.indisreplident
      `);
    const identity = (await readIdentity()).rows;
    expect(identity).toEqual([
      { oid: expect.any(Number), index: "convert.order_receipts_pkey", mode: "i" },
    ]);
    await expectPreflightRejection(db, /replica identity.*convert\.order_receipts_pkey/);
    expect((await readIdentity()).rows).toEqual(identity);
  });

  it("rolls back all DDL and ledger changes after an injected late failure", async () => {
    await prebuildRootIndex(db.pool);
    const state = await databaseState(db);
    const broken = migrationPrefix(27);
    try {
      appendFileSync(
        join(broken.directory, CONTRACT),
        "\ndo $$ begin raise exception 'injected postflight failure'; end $$;\n",
      );
      await expect(migrate(db.pool, broken.directory)).rejects.toThrow(
        "injected postflight failure",
      );
    } finally {
      broken.clean();
    }
    expect(await databaseState(db)).toEqual(state);
  });
});

describe("PG18 Wave 3B contraction", () => {
  let db: TestDb;
  let a: string;
  let b: string;

  beforeAll(async () => {
    db = await createTestDb(6, "empty");
    [a, b] = await preparePopulatedCutover(db);
    const initialLedger = await ledger(db.pool);
    const initialRows = await rowsByTable(db.pool);
    for (const [table, rows] of initialRows) expect(rows, table).toHaveLength(2);
    const expectedRows = await rowsByTable(db.pool, true);
    const retained = await retainedObjects(db.pool);

    await prebuildRootIndex(db.pool);
    await contractWithTiming(db);
    expect(await ledger(db.pool)).toEqual([...initialLedger, ...receipts([CONTRACT])]);
    expect((await migrateThroughContract(db.pool)).applied).toEqual([]);
    expect(await rowsByTable(db.pool)).toEqual(expectedRows);
    expect(await retainedObjects(db.pool)).toEqual(retained);
    expectContractSchema(db);
  });

  afterAll(async () => {
    await db?.drop();
  });

  it("keeps the identity, key, FK and retention manifests", async () => {
    const identityColumns = await db.pool.query(`
      select r.relname as name, a.attname as column, a.attnotnull as required,
             a.atttypid::regtype::text as type, pg_get_expr(d.adbin, d.adrelid) as "default"
        from pg_class r join pg_attribute a on a.attrelid = r.oid
        left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
       where r.relnamespace = 'convert'::regnamespace and r.relkind = 'r'
         and a.attname in ('tenant_id', 'workspace_id') and not a.attisdropped
       order by name
    `);
    expect(identityColumns.rows).toEqual(
      CONVERT_TABLES.map((name) => ({
        name,
        column: "workspace_id",
        required: true,
        type: "uuid",
        default: name === "tenants" ? "uuidv7()" : null,
      })),
    );

    const keys = await db.pool.query<{ table: string; name: string; columns: string[] }>(`
      select r.relname as table, k.relname as name, array(
        select a.attname::text from unnest(i.indkey) with ordinality as key(attnum, position)
          join pg_attribute a on a.attrelid = i.indrelid and a.attnum = key.attnum
         order by key.position
      ) as columns
        from pg_index i join pg_class r on r.oid = i.indrelid
        join pg_class k on k.oid = i.indexrelid
        join pg_attribute w on w.attrelid = r.oid and w.attname = 'workspace_id'
       where r.relnamespace = 'convert'::regnamespace and w.attnum = any(i.indkey)
         and i.indisprimary and i.indisvalid
       order by r.relname
    `);
    expect(keys.rows).toEqual(
      Object.entries(PRIMARY_KEYS).map(([table, columns]) => ({
        table,
        name: `${table}_pkey`,
        columns,
      })),
    );
    const fks = await db.pool.query(`
      select r.relname as table, c.conname as name, c.confrelid::regclass::text as parent,
             c.conindid::regclass::text as index, c.confdeltype as action,
             c.convalidated and c.conenforced as active,
             array(select a.attname::text from unnest(c.confdelsetcols) as k(attnum)
                   join pg_attribute a on a.attrelid = r.oid and a.attnum = k.attnum) as nullable
        from pg_constraint c join pg_class r on r.oid = c.conrelid
       where c.contype = 'f' and r.relnamespace = 'convert'::regnamespace
       order by r.relname, c.conname
    `);
    const root = fks.rows.filter((fk) => fk.parent === "convert.tenants");
    expect(root).toEqual(
      CONVERT_TABLES.filter((table) => table !== "tenants").map((table) => ({
        table,
        name: `${table}_workspace_id_fkey`,
        parent: "convert.tenants",
        index: "convert.tenants_workspace_id_key",
        action: ROOT_RESTRICT.includes(table) ? "r" : "c",
        active: true,
        nullable: [],
      })),
    );
    expect(fks.rows.filter((fk) => fk.parent !== "convert.tenants")).toEqual(
      [
        [
          "experiment_exposures",
          "experiments",
          "experiment_id",
          "uq_convert_experiments_workspace_experiment_id",
        ],
        [
          "survey_impressions",
          "survey_questions",
          "survey_id",
          "uq_convert_survey_questions_workspace_survey_id",
        ],
        [
          "survey_responses",
          "survey_questions",
          "survey_id",
          "uq_convert_survey_questions_workspace_survey_id",
        ],
      ].map(([table, parent, id, index]) => ({
        table,
        name: `${table}_workspace_id_${id}_fkey`,
        parent: `convert.${parent}`,
        index: `convert.${index}`,
        action: "n",
        active: true,
        nullable: [id],
      })),
    );

    const preserved = await db.pool.query(
      `
      select r.relname as name, i.indisunique as unique, i.indisvalid and i.indisready and i.indislive as usable
        from pg_index i join pg_class r on r.oid = i.indexrelid
       where r.relnamespace = 'convert'::regnamespace and r.relname = any($1)
       order by name
    `,
      [[...RETENTION_INDEXES, "uq_convert_host_connections_shopify_active_shop"]],
    );
    expect(preserved.rows).toEqual([
      ...RETENTION_INDEXES.map((name) => ({ name, unique: false, usable: true })),
      { name: "uq_convert_host_connections_shopify_active_shop", unique: true, usable: true },
    ]);
    await expect(db.pool.query("select tenant_id from convert.tenants")).rejects.toMatchObject({
      code: "42703",
    });
    const generated = await db.pool.query<{ version: number }>(`
      insert into convert.tenants (tenant_key, host, deployment)
      values ('0027-generated', 'shopify', 'shopify') returning uuid_extract_version(workspace_id) as version
    `);
    expect(generated.rows).toEqual([{ version: 7 }]);
  });

  it("isolates both populated workspaces and unscoped access across all 30 FORCE RLS tables", async () => {
    const flags = await db.pool.query<{ name: string }>(
      `
      select c.oid::regclass::text as name from pg_class c
       where c.relrowsecurity and c.relforcerowsecurity and c.oid::regclass::text = any(
         select case when t like 'public.%' then substring(t from 8) else t end from unnest($1::text[]) t
       )
       order by name
    `,
      [TABLES],
    );
    expect(flags.rows).toHaveLength(30);
    const expected = await rowsByTable(db.pool);
    const readScoped = async (client: pg.PoolClient, workspace?: string) => {
      const visibleRuns = (
        await db.pool.query<{ run_id: string }>(
          "select run_id from public.workflow_runs where workspace_id = $1",
          [workspace ?? ""],
        )
      ).rows.map(({ run_id }) => run_id);
      for (const [table, rows] of expected) {
        const actual = await client.query(
          `select to_jsonb(t) as data from ${table} t order by data`,
        );
        const visible = rows.filter(
          ({ data }) =>
            workspace !== undefined &&
            (data.workspace_id === workspace || visibleRuns.includes(data.run_id)),
        );
        expect(actual.rows, table).toEqual(visible);
      }
    };
    for (const workspace of [a, b]) {
      await withTenantTransaction(db.pool, workspace, (client) => readScoped(client, workspace));
    }
    const unscoped = await db.pool.connect();
    try {
      await unscoped.query("begin; set local role convert_app");
      await readScoped(unscoped);
    } finally {
      await unscoped.query("rollback");
      unscoped.release();
    }
  });

  it("can use workspace indexes for order lookups and covering exposure reads", async () => {
    await withTenantTransaction(db.pool, a, async (c) => {
      const linked = await c.query(
        "update convert.experiment_exposures set order_id = $2 where workspace_id = $1",
        [a, "ord-pre-1"],
      );
      expect(linked.rowCount).toBe(1);
    });
    await db.pool.query("vacuum analyze convert.experiment_exposures");
    // An older snapshot on the test cluster can temporarily keep indexes built over
    // pre-cutover HOT chains ineligible. Each attempt uses a fresh scoped transaction.
    await vi.waitFor(
      () =>
        withTenantTransaction(db.pool, a, async (c) => {
          // Prove index eligibility on this two-workspace fixture. The separate
          // production-shaped EXPLAIN suite also checks the default planner.
          await c.query("set local enable_seqscan = off; set local enable_bitmapscan = off");
          const order = await c.query<{ "QUERY PLAN": string }>(
            `
            explain (analyze, buffers, costs off)
            select exposure_id from convert.experiment_exposures
             where workspace_id = $1 and order_id = $2
          `,
            [a, "ord-pre-1"],
          );
          expect(order.rows.map((r) => r["QUERY PLAN"]).join("\n")).toContain(
            "Index Scan using idx_convert_exposures_workspace_order",
          );
          const cover = await c.query<{ "QUERY PLAN": string }>(
            `
            explain (analyze, buffers, costs off)
            select variant_key, converted_at, experiment_key from convert.experiment_exposures
             where workspace_id = $1 and experiment_id = (select experiment_id from convert.experiments)
             order by exposed_at desc
          `,
            [a],
          );
          expect(cover.rows.map((r) => r["QUERY PLAN"]).join("\n")).toContain(
            "Index Only Scan using idx_experiment_exposures_workspace_exp_cover",
          );
        }),
      { timeout: 15_000, interval: 100 },
    );
  });

  it("preserves deferred slugs, scoped references and both audit delete restrictions", async () => {
    await withTenantTransaction(db.pool, a, async (client) => {
      await client.query(
        `
        insert into convert.landing_pages (workspace_id, key, slug, title, cms_document_ref)
        values ($1, 'lp2', 'lp-2', 'LP 2', 'cms://lp2')
      `,
        [a],
      );
      await client.query("update convert.landing_pages set slug = 'lp-2' where key = 'lp1'");
      await client.query("update convert.landing_pages set slug = 'lp-a' where key = 'lp2'");
    });
    await expect(
      withTenantTransaction(db.pool, a, (c) =>
        c.query("update convert.landing_pages set slug = 'lp-a' where key = 'lp1'"),
      ),
    ).rejects.toMatchObject({
      code: "23505",
      constraint: "uq_convert_landing_pages_workspace_slug",
    });

    for (const [child, parent, optional] of [
      ["experiment_exposures", "experiments", "experiment_id"],
      ["survey_impressions", "survey_questions", "survey_id"],
      ["survey_responses", "survey_questions", "survey_id"],
    ] as const) {
      await expect(
        db.pool.query(
          `
        update convert.${child} set ${optional} =
          (select ${optional} from convert.${parent} where workspace_id = $2)
        where workspace_id = $1
      `,
          [a, b],
        ),
      ).rejects.toMatchObject({ code: "23503" });
    }
    await withTenantTransaction(db.pool, a, async (c) => {
      await c.query("delete from convert.experiments");
      await c.query("delete from convert.survey_questions");
      const children = await c.query(`
        select workspace_id, experiment_id as parent from convert.experiment_exposures
        union all select workspace_id, survey_id from convert.survey_impressions
        union all select workspace_id, survey_id from convert.survey_responses
      `);
      expect(children.rows).toEqual(
        Array.from({ length: 3 }, () => ({ workspace_id: a, parent: null })),
      );
    });

    const owner = await db.pool.connect();
    try {
      await owner.query("begin");
      for (const audit of ROOT_RESTRICT) {
        const other = ROOT_RESTRICT.find((table) => table !== audit)!;
        await owner.query("savepoint independent_restrict");
        await owner.query(`delete from convert.${other} where workspace_id = $1`, [a]);
        await expect(
          owner.query("delete from convert.tenants where workspace_id = $1", [a]),
        ).rejects.toMatchObject({ code: "23001", constraint: `${audit}_workspace_id_fkey` });
        await owner.query("rollback to savepoint independent_restrict");
      }
    } finally {
      await owner.query("rollback");
      owner.release();
    }
  });

  it("runs snapshot and nullable rollup triggers against workspace keys", async () => {
    const listener = await db.pool.connect();
    const payloads: string[] = [];
    const onNotify = ({ payload }: pg.Notification) => payloads.push(payload ?? "");
    listener.on("notification", onNotify);
    try {
      await listener.query("listen convert_snapshot_changed");
      const before = await db.pool.query<{ revision: string }>(
        "select snapshot_revision as revision from convert.tenants where workspace_id = $1",
        [b],
      );
      for (const table of SNAPSHOT_TABLES) {
        await withTenantTransaction(db.pool, b, (c) =>
          c.query(`update convert.${table} set key = key`),
        );
      }
      await vi.waitFor(() => expect(payloads).toEqual(SNAPSHOT_TABLES.map(() => b)));
      const after = await db.pool.query<{ revision: string }>(
        "select snapshot_revision as revision from convert.tenants where workspace_id = $1",
        [b],
      );
      expect(BigInt(after.rows[0]!.revision)).toBeGreaterThan(BigInt(before.rows[0]!.revision));
    } finally {
      listener.off("notification", onNotify);
      await listener.query("unlisten convert_snapshot_changed");
      listener.release();
    }

    await withTenantTransaction(db.pool, b, async (c) => {
      const counts = async () =>
        (
          await c.query(`
        select exposures::int, orders::int, conversion_currency
          from convert.experiment_exposures_rollup_daily where experiment_key = 'null-bucket'
          order by conversion_currency nulls first
      `)
        ).rows;
      await c.query(
        `
        insert into convert.experiment_exposures (workspace_id, experiment_key, variant_key, subject_token_hash, slot)
        values ($1, 'null-bucket', 'control', 'one', 'top'), ($1, 'null-bucket', 'control', 'two', 'top')
      `,
        [b],
      );
      expect(await counts()).toEqual([{ exposures: 2, orders: 0, conversion_currency: null }]);
      await c.query(`
        update convert.experiment_exposures set converted_at = now(), currency_code = 'USD',
          attributed_currency_code = 'USD' where subject_token_hash = 'one'
      `);
      expect(await counts()).toEqual([
        { exposures: 1, orders: 0, conversion_currency: null },
        { exposures: 1, orders: 1, conversion_currency: "USD" },
      ]);
      await c.query(
        "delete from convert.experiment_exposures where experiment_key = 'null-bucket'",
      );
      expect(await counts()).toEqual([
        { exposures: 0, orders: 0, conversion_currency: null },
        { exposures: 0, orders: 0, conversion_currency: "USD" },
      ]);
    });
  });

  it("locks exposures in render order during customer redaction", async () => {
    const id = b;
    // Insert in reverse order so a physical-order delete would take b before waiting on a.
    await withTenantTransaction(db.pool, id, (client) =>
      client.query(
        `insert into convert.experiment_exposures
           (workspace_id, experiment_key, variant_key, subject_token_hash, order_id, slot, currency_code)
         values ($1, 'contract-b', 'control', 's', 'redact-lock-order', 'top', 'USD'),
                ($1, 'contract-a', 'control', 's', 'redact-lock-order', 'top', 'USD')`,
        [id],
      ),
    );

    let redaction: Promise<number> | undefined;
    let redactorPid: number | undefined;
    try {
      await withTenantTransaction(db.pool, id, async (render) => {
        const lock = `select experiment_key from convert.experiment_exposures
                       where workspace_id = $1 and experiment_key = $2 for update`;
        await render.query(lock, [id, "contract-a"]);
        redaction = withTenantTransaction(db.pool, id, async (client) => {
          const pid = await client.query<{ pid: number }>("select pg_backend_pid() as pid");
          redactorPid = pid.rows[0]!.pid;
          const result = await client.query<{ deleted: number }>(
            "select convert.redact_customer_orders($1, array['redact-lock-order']) as deleted",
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
        const second = await render.query(`${lock} skip locked`, [id, "contract-b"]);
        expect(second.rowCount).toBe(1);
      });
    } finally {
      await redaction;
    }
    expect(await redaction).toBe(2);
    expect(
      (
        await db.pool.query(
          `
      select sum(exposures)::int as exposures
        from convert.experiment_exposures_rollup_daily
       where workspace_id = $1 and experiment_key in ('contract-a', 'contract-b')
    `,
          [id],
        )
      ).rows,
    ).toEqual([{ exposures: 0 }]);
  });

  it("preserves normalized shop lookup, per-workspace order claims, linking, retention and redaction", async () => {
    expect(await resolveActiveShopifyTenant(db.pool, "PRE0024-A.MYSHOPIFY.COM")).toBe(a);
    await withTenantTransaction(db.pool, b, async (c) => {
      const claimed = await c.query(
        "select convert.is_shopify_shop_claimed_by_other_tenant($1, $2) as claimed",
        [b, "pre0024-a.myshopify.com"],
      );
      expect(claimed.rows).toEqual([{ claimed: true }]);
    });
    await expect(
      db.pool.query(
        `
      update convert.host_connections set shop_domain = ' PRE0024-A.MYSHOPIFY.COM '
        where workspace_id = $1
    `,
        [b],
      ),
    ).rejects.toMatchObject({
      code: "23505",
      constraint: "uq_convert_host_connections_shopify_active_shop",
    });

    const claim = (workspace: string) =>
      withTenantTransaction(db.pool, workspace, (c) =>
        c.query(
          `
      insert into convert.order_receipts (workspace_id, order_id, lines_json, subtotal_cents, currency_code, ordered_at)
      values ($1, 'contract-order', '[]', 100, 'USD', now())
      on conflict (workspace_id, order_id) do nothing
    `,
          [workspace],
        ),
      );
    const claims = await Promise.all([claim(a), claim(a), claim(b)]);
    expect(
      claims
        .slice(0, 2)
        .map(({ rowCount }) => rowCount)
        .toSorted(),
    ).toEqual([0, 1]);
    expect(claims[2]!.rowCount).toBe(1);
    await withTenantTransaction(db.pool, a, async (c) => {
      const link = (order: string) =>
        c.query(
          "select convert.link_post_purchase_orders($1, array['ref-1'], array[$2::text]) as changed",
          [a, order],
        );
      expect((await link("contract-order")).rows).toEqual([{ changed: 2 }]);
      expect((await link("replacement")).rows).toEqual([{ changed: 0 }]);
      const redact = () =>
        c.query("select convert.redact_customer_orders($1, array['contract-order']) as count", [a]);
      expect((await redact()).rows[0]?.count).toBeGreaterThan(0);
      expect((await redact()).rows).toEqual([{ count: 0 }]);
    });
    expect(
      (
        await db.pool.query(
          "select workspace_id from convert.order_receipts where order_id = 'contract-order'",
        )
      ).rows,
    ).toEqual([{ workspace_id: b }]);

    await db.pool.query(
      `update convert.hosted_survey_submissions set created_at = now() - interval '14 months' where workspace_id = $1`,
      [b],
    );
    await db.pool.query(
      `update convert.post_purchase_changeset_ledger set signed_at = now() - interval '40 days' where workspace_id = $1`,
      [b],
    );
    await db.pool.query(
      `update convert.post_purchase_funnel_state set updated_at = now() - interval '40 days' where workspace_id = $1`,
      [b],
    );
    const worker = await db.pool.connect();
    try {
      await worker.query("begin; set local role convert_workflow_worker");
      expect(
        (await worker.query("select convert.purge_expired_survey_answers(1) as deleted")).rows,
      ).toEqual([{ deleted: 1 }]);
      expect(
        (
          await worker.query(`
        select deleted_funnel_rows, deleted_ledger_rows
          from convert.purge_expired_post_purchase_rows(now() - interval '30 days', 10)
      `)
        ).rows,
      ).toEqual([{ deleted_funnel_rows: 1, deleted_ledger_rows: 1 }]);
      await worker.query("commit");
    } finally {
      await worker.query("rollback");
      worker.release();
    }

    await db.pool.query(
      "update convert.tenants set status = 'uninstalled' where workspace_id = $1",
      [a],
    );
    await withTenantTransaction(db.pool, a, async (c) => {
      expect(
        (await c.query("select convert.redact_tenant_order_receipts($1) as deleted", [a])).rows,
      ).toEqual([{ deleted: 1 }]);
      expect(
        (await c.query("select convert.redact_tenant_shop_data($1) as changed", [a])).rows,
      ).toEqual([{ changed: 3 }]);
    });
    expect(
      (
        await db.pool.query(
          "select workspace_id, actor from convert.config_audit_log order by actor",
        )
      ).rows,
    ).toEqual([
      { workspace_id: a, actor: "redacted" },
      { workspace_id: b, actor: "seed" },
    ]);
  });
});
