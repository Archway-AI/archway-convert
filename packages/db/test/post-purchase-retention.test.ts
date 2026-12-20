import { createHash, randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { migrate, provisionTenant } from "../src/index.ts";
import { createTestDb, type TestDb } from "./support/db.ts";

const MIGRATIONS = fileURLToPath(new URL("../migrations/", import.meta.url));
const PURGE = "convert.purge_expired_post_purchase_rows(timestamptz,integer)";
const PURGE_SQL =
  "select deleted_funnel_rows, deleted_ledger_rows, skipped from convert.purge_expired_post_purchase_rows($1::timestamptz, $2)";
const SWEEP_LOCK_KEY = 7_918_450_319;
const NEW_INDEXES = [
  "idx_convert_pp_funnel_tenant_updated",
  "idx_convert_pp_funnel_updated",
  "idx_convert_pp_ledger_signed",
  "idx_convert_pp_ledger_tenant_signed",
];

/** SHA-256 of every migration before 0016, as released. They are immutable. */
const RELEASED_CHECKSUMS: Record<string, string> = {
  "0001_init.sql": "2ada918e78e684e2bdd4afdda7988893f7a6a698de11daf06e2f1ea3c819b74d",
  "0002_c2_webhook_receipts.sql":
    "fdf0b2fa9f4da10638aa83d5c98bb5e6681493690e5051a9e63f27472b919f48",
  "0003_w4a_surveys_and_impressions.sql":
    "b0c88a128739ae76249f21bdb55ad8aabd50a9caba2b76755c7b97183a4af474",
  "0004_w4b_surveys_and_bindings.sql":
    "9376ecd49d071f81b2062781fb6f8264637b547bffb3d69779a9ad5b48157535",
  "0005_w5_survey_incentives_and_promos.sql":
    "dddbeec1367a4addd5da888acc48e1afba6d66c8642cc329efddae1b5bf66cd4",
  "0006_w6d_scale_indexes.sql": "e993086e8c4c088b780327a46ee2444523cecf8da881d9801869a6fe2c96850c",
  "0007_hardening_b_currency_and_surveys.sql":
    "e6b57c6cc41519b62010a6c3e09876a5d32ce66d36122c55611044213ddfa4ea",
  "0008_hardening_c_scale_and_counters.sql":
    "471677d0797ac2f750c6a89ff576feb069f0aa6b23fbb0f45722b184570baf1f",
  "0009_hardening_d_gdpr_and_ledgers.sql":
    "4bd72c6feb9d5367778f230d895fa8acf3400840e380a294145f1fd89bb49ef4",
  "0010_config_v1_apply_receipts.sql":
    "dcc6260d560a32c5feebe20a24e14c09dc2fa5518d38a3b8ec052a3b40dceabe",
  "0011_hot_path_indexes.sql": "25758e8ca755995152f62637da1a0e511c82c9915085fd8c73f97cd5430ff5da",
  "0012_shopify_shop_tenant_lookup.sql":
    "07fc769cccff3e4109baf6b621f4d24e8b5dd802f594feb6a88793909979c011",
  "0013_security_wave_s1.sql": "65221f660a95e87695f2ed1f61e9e899cc41d5d4389a317e73573d1ad791571f",
  "0014_post_purchase_funnel_state.sql":
    "fa58279a609d7a92729e2276f6ffca07593b83b32c8a080fdeb956263654fdd3",
  "0015_security_wave_s4.sql": "7294cacd510e9e9e1f23f4c30844ed6df3e92a407524170aae5f1b5f051ce45d",
};

type Queryable = Pick<pg.Pool, "query">;

async function newTenant(pool: pg.Pool): Promise<string> {
  const { tenantId } = await provisionTenant(pool, {
    tenantKey: `shop:shopify:shopify:${randomUUID()}`,
    host: "shopify",
    deployment: "shopify",
  });
  return tenantId;
}

/** Seeds one purchase reference directly (the admin connection bypasses RLS). Ages are SQL intervals or null. */
async function seedReference(
  db: Queryable,
  tenantId: string,
  referenceId: string,
  ages: { funnel: string | null; ledger: string | null; orderId?: string | null },
): Promise<void> {
  if (ages.funnel !== null) {
    await db.query(
      `insert into convert.post_purchase_funnel_state
         (tenant_id, reference_id, funnel_key, current_step_key, step_started_at, order_id, created_at, updated_at)
       values ($1, $2, 'funnel', 'step_1', now() - $3::interval, $4, now() - $3::interval, now() - $3::interval)`,
      [tenantId, referenceId, ages.funnel, ages.orderId ?? null],
    );
  }
  if (ages.ledger !== null) {
    await db.query(
      `insert into convert.post_purchase_changeset_ledger
         (tenant_id, reference_id, funnel_key, step_key, order_id, signed_at)
       values ($1, $2, 'funnel', 'step_1', $4, now() - $3::interval)`,
      [tenantId, referenceId, ages.ledger, ages.orderId ?? null],
    );
  }
}

async function references(db: Queryable, tenantId: string) {
  const res = await db.query<{ funnel: string[] | null; ledger: string[] | null }>(
    `select (select array_agg(reference_id order by reference_id)
               from convert.post_purchase_funnel_state where tenant_id = $1) as funnel,
            (select array_agg(reference_id order by reference_id)
               from convert.post_purchase_changeset_ledger where tenant_id = $1) as ledger`,
    [tenantId],
  );
  return { funnel: res.rows[0]!.funnel ?? [], ledger: res.rows[0]!.ledger ?? [] };
}

/** Calls the purge in one transaction as `role`, with a cutoff `cutoff` before now(). */
async function purgeAs(
  pool: pg.Pool,
  role: string,
  cutoff = "30 days",
  batchLimit = 1000,
): Promise<{ deleted_funnel_rows: number; deleted_ledger_rows: number; skipped: boolean }> {
  const client = await pool.connect();
  try {
    await client.query(`begin; set local role ${role}`);
    const res = await client.query(
      `select deleted_funnel_rows, deleted_ledger_rows, skipped
         from convert.purge_expired_post_purchase_rows(now() - $1::interval, $2)`,
      [cutoff, batchLimit],
    );
    await client.query("commit");
    return res.rows[0];
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

describe("post-purchase retention purge (migration 0016)", () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await createTestDb(6);
  });

  afterAll(async () => {
    await db.drop();
  });

  it("leaves migrations 0001 to 0015 byte for byte as released", () => {
    const released = readdirSync(MIGRATIONS)
      .filter((file) => file.endsWith(".sql") && file < "0016")
      .toSorted();
    expect(released).toEqual(Object.keys(RELEASED_CHECKSUMS).toSorted());
    for (const file of released) {
      const sha = createHash("sha256")
        .update(readFileSync(join(MIGRATIONS, file), "utf8"), "utf8")
        .digest("hex");
      expect([file, sha]).toEqual([file, RELEASED_CHECKSUMS[file]]);
    }
  });

  it("adds the four sweep indexes", async () => {
    const res = await db.pool.query<{ indexname: string }>(
      `select indexname from pg_indexes where schemaname = 'convert' and indexname = any($1) order by indexname`,
      [NEW_INDEXES],
    );
    expect(res.rows.map((r) => r.indexname)).toEqual(NEW_INDEXES);
  });

  it("is SECURITY DEFINER with pg_temp last and row_security off, owned by a NOLOGIN BYPASSRLS owner that can only read and delete", async () => {
    const fn = await db.pool.query<{
      owner: string;
      secdef: boolean;
      config: string[];
    }>(
      `select proowner::regrole::text as owner, prosecdef as secdef, proconfig as config
         from pg_proc where oid = $1::regprocedure`,
      [PURGE],
    );
    expect(fn.rows).toEqual([
      {
        owner: "convert_retention_owner",
        secdef: true,
        config: ["search_path=pg_catalog, convert, pg_temp", "row_security=off"],
      },
    ]);
    const role = await db.pool.query(
      // TEMP is checked on a freshly migrated database below: a cloned database gets default database ACLs.
      `select rolsuper, rolbypassrls, rolcanlogin, rolreplication,
              has_schema_privilege(rolname, 'convert', 'CREATE') as create_schema
         from pg_roles where rolname = 'convert_retention_owner'`,
    );
    expect(role.rows).toEqual([
      {
        rolsuper: false,
        rolbypassrls: true,
        rolcanlogin: false,
        rolreplication: false,
        create_schema: false,
      },
    ]);
    const tables = await db.pool.query<{ relname: string; privileges: string[] }>(
      `select c.relname, array(
                select p from unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p
                 where has_table_privilege('convert_retention_owner', c.oid, p) order by p) as privileges
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'convert' and c.relkind = 'r'
          and has_table_privilege('convert_retention_owner', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        order by c.relname`,
    );
    expect(tables.rows).toEqual([
      { relname: "post_purchase_changeset_ledger", privileges: ["DELETE", "SELECT"] },
      { relname: "post_purchase_funnel_state", privileges: ["DELETE", "SELECT"] },
    ]);
  });

  it("grants EXECUTE to convert_workflow_worker only, never to PUBLIC or convert_app", async () => {
    const res = await db.pool.query(
      `select has_function_privilege('convert_workflow_worker', $1::regprocedure, 'EXECUTE') as worker,
              has_function_privilege('convert_app', $1::regprocedure, 'EXECUTE') as app,
              exists (select 1 from pg_proc p, aclexplode(p.proacl) a
                       where p.oid = $1::regprocedure and a.grantee = 0) as public`,
      [PURGE],
    );
    expect(res.rows).toEqual([{ worker: true, app: false, public: false }]);
    await expect(purgeAs(db.pool, "convert_app")).rejects.toMatchObject({ code: "42501" });
  });

  it("runs for a real NOSUPERUSER NOBYPASSRLS login role that is a member of convert_workflow_worker", async () => {
    const tenant = await newTenant(db.pool);
    await seedReference(db.pool, tenant, "login-old", { funnel: "31 days", ledger: "31 days" });
    const user = {
      name: `w_${randomBytes(5).toString("hex")}`,
      password: randomBytes(12).toString("hex"),
    };
    await db.pool.query(
      `create role ${user.name} login nosuperuser nobypassrls password '${user.password}'`,
    );
    await db.pool.query(`grant convert_workflow_worker to ${user.name}`);
    const url = new URL(db.connectionString);
    url.username = user.name;
    url.password = user.password;
    const worker = new pg.Pool({ connectionString: url.toString(), max: 1 });
    try {
      const attrs = await worker.query(
        "select rolsuper, rolbypassrls from pg_roles where rolname = current_user",
      );
      expect(attrs.rows).toEqual([{ rolsuper: false, rolbypassrls: false }]);
      // The worker still sees no post-purchase row directly.
      await expect(
        worker.query("select 1 from convert.post_purchase_funnel_state"),
      ).rejects.toMatchObject({ code: "42501" });
      const res = await worker.query(
        `select deleted_funnel_rows, deleted_ledger_rows, skipped
           from convert.purge_expired_post_purchase_rows(now() - make_interval(days => $1), $2)`,
        [30, 1000],
      );
      expect(res.rows[0]).toMatchObject({ skipped: false });
      expect(res.rows[0].deleted_funnel_rows).toBeGreaterThanOrEqual(1);
      expect(await references(db.pool, tenant)).toEqual({ funnel: [], ledger: [] });
    } finally {
      await worker.end();
      await db.pool.query(`drop role if exists ${user.name}`);
    }
  });

  it("refuses a cutoff under 24 hours old, a null cutoff and a batch limit outside 1 to 10000 with 22023", async () => {
    for (const [cutoff, limit] of [
      ["0 seconds", 10],
      ["23 hours", 10],
      ["23 hours 59 minutes", 10],
      ["30 days", 0],
      ["30 days", 10_001],
      ["30 days", -1],
    ] as const) {
      await expect(
        purgeAs(db.pool, "convert_workflow_worker", cutoff, limit),
      ).rejects.toMatchObject({ code: "22023" });
    }
    for (const params of [
      [null, 10],
      ["2000-01-01T00:00:00Z", null],
    ] as unknown[][]) {
      await expect(db.pool.query(PURGE_SQL, params)).rejects.toMatchObject({ code: "22023" });
    }
    // Exactly 24 hours is the floor, and 1 and 10000 are the batch bounds.
    await expect(purgeAs(db.pool, "convert_workflow_worker", "24 hours", 1)).resolves.toMatchObject(
      { skipped: false },
    );
    await expect(
      purgeAs(db.pool, "convert_workflow_worker", "24 hours", 10_000),
    ).resolves.toMatchObject({ skipped: false });
  });

  it("purges expired unlinked and linked references across tenants and keeps any reference with a recent row", async () => {
    const tenants = [await newTenant(db.pool), await newTenant(db.pool)];
    for (const tenant of tenants) {
      // Written before 0015: no order id was ever recorded.
      await seedReference(db.pool, tenant, "expired-unlinked", {
        funnel: "31 days",
        ledger: "31 days",
      });
      await seedReference(db.pool, tenant, "expired-linked", {
        funnel: "31 days",
        ledger: "31 days",
        orderId: "1001",
      });
      await seedReference(db.pool, tenant, "expired-funnel-only", {
        funnel: "40 days",
        ledger: null,
      });
      await seedReference(db.pool, tenant, "expired-ledger-only", {
        funnel: null,
        ledger: "40 days",
      });
      await seedReference(db.pool, tenant, "recent", { funnel: "2 hours", ledger: "2 hours" });
      await seedReference(db.pool, tenant, "old-ledger-recent-funnel", {
        funnel: "2 hours",
        ledger: "31 days",
      });
      await seedReference(db.pool, tenant, "old-funnel-recent-ledger", {
        funnel: "31 days",
        ledger: "2 hours",
      });
    }
    const result = await purgeAs(db.pool, "convert_workflow_worker");
    expect(result).toEqual({ deleted_funnel_rows: 6, deleted_ledger_rows: 6, skipped: false });
    for (const tenant of tenants) {
      expect(await references(db.pool, tenant)).toEqual({
        funnel: ["old-funnel-recent-ledger", "old-ledger-recent-funnel", "recent"],
        ledger: ["old-funnel-recent-ledger", "old-ledger-recent-funnel", "recent"],
      });
    }
    expect(await purgeAs(db.pool, "convert_workflow_worker")).toEqual({
      deleted_funnel_rows: 0,
      deleted_ledger_rows: 0,
      skipped: false,
    });
  });

  it("deletes at most the batch limit from each table, oldest first", async () => {
    const tenant = await newTenant(db.pool);
    for (const days of [31, 32, 33, 34, 35]) {
      await seedReference(db.pool, tenant, `batch-${days}`, {
        funnel: `${days} days`,
        ledger: `${days} days`,
      });
    }
    expect(await purgeAs(db.pool, "convert_workflow_worker", "30 days", 2)).toEqual({
      deleted_funnel_rows: 2,
      deleted_ledger_rows: 2,
      skipped: false,
    });
    expect(await references(db.pool, tenant)).toEqual({
      funnel: ["batch-31", "batch-32", "batch-33"],
      ledger: ["batch-31", "batch-32", "batch-33"],
    });
    expect(await purgeAs(db.pool, "convert_workflow_worker", "30 days", 10)).toMatchObject({
      deleted_funnel_rows: 3,
      deleted_ledger_rows: 3,
    });
  });

  it("returns skipped at once, without waiting, while another session holds the sweep lock", async () => {
    const tenant = await newTenant(db.pool);
    await seedReference(db.pool, tenant, "locked-out", { funnel: "31 days", ledger: "31 days" });
    const holder = await db.pool.connect();
    try {
      await holder.query("select pg_advisory_lock($1)", [SWEEP_LOCK_KEY]);
      const started = Date.now();
      expect(await purgeAs(db.pool, "convert_workflow_worker")).toEqual({
        deleted_funnel_rows: 0,
        deleted_ledger_rows: 0,
        skipped: true,
      });
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(await references(db.pool, tenant)).toEqual({
        funnel: ["locked-out"],
        ledger: ["locked-out"],
      });
    } finally {
      await holder.query("select pg_advisory_unlock($1)", [SWEEP_LOCK_KEY]);
      holder.release();
    }
    expect(await purgeAs(db.pool, "convert_workflow_worker")).toMatchObject({ skipped: false });
    expect(await references(db.pool, tenant)).toEqual({ funnel: [], ledger: [] });
  });
});

describe("migration 0016 role contract", () => {
  let admin: pg.Client;
  const cleanups: (() => Promise<void>)[] = [];

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: inject("pgAdminUrl") });
    await admin.connect();
  });

  afterAll(async () => {
    for (const cleanup of cleanups.toReversed()) await cleanup().catch(() => {});
    await admin.end();
  });

  function urlFor(database: string, user?: { name: string; password: string }): string {
    const url = new URL(inject("pgAdminUrl"));
    url.pathname = `/${database}`;
    if (user) {
      url.username = user.name;
      url.password = user.password;
    }
    return url.toString();
  }

  async function freshDatabase(): Promise<pg.Pool> {
    const database = `r16_${randomBytes(5).toString("hex")}`;
    await admin.query(`create database ${database}`);
    const pool = new pg.Pool({ connectionString: urlFor(database), max: 2 });
    cleanups.push(async () => {
      await pool.end();
      await admin.query(`drop database if exists ${database} with (force)`);
    });
    return pool;
  }

  /** A login role with the given attributes that owns a new, empty database. */
  async function roleWithDatabase(attributes: string) {
    const suffix = randomBytes(5).toString("hex");
    const user = { name: `mig16_${suffix}`, password: randomBytes(12).toString("hex") };
    const database = `r16_role_${suffix}`;
    await admin.query(
      `create role ${user.name} login nosuperuser ${attributes} password '${user.password}'`,
    );
    await admin.query(`create database ${database} owner ${user.name}`);
    const asRole = new pg.Pool({ connectionString: urlFor(database, user), max: 1 });
    const asAdmin = new pg.Pool({ connectionString: urlFor(database), max: 2 });
    cleanups.push(async () => {
      await asRole.end();
      await asAdmin.end();
      await admin.query(`drop database if exists ${database} with (force)`);
      await admin.query(`drop role if exists ${user.name}`);
    });
    return { user, asRole, asAdmin };
  }

  /** Migrations before `bound` only, as an existing deployment has them before an upgrade. */
  function migrationsBefore(bound: string): string {
    const dir = mkdtempSync(join(tmpdir(), `convert-pre-${bound}-`));
    for (const file of readdirSync(MIGRATIONS)) {
      if (file.endsWith(".sql") && file < bound)
        copyFileSync(join(MIGRATIONS, file), join(dir, file));
    }
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  async function owner(pool: pg.Pool): Promise<string> {
    const res = await pool.query<{ owner: string }>(
      "select proowner::regrole::text as owner from pg_proc where oid = $1::regprocedure",
      [PURGE],
    );
    return res.rows[0]!.owner;
  }

  /** The purge answers convert_workflow_worker through FORCE RLS and removes an expired reference. */
  async function exercisePurge(asAdmin: pg.Pool): Promise<void> {
    const tenant = await newTenant(asAdmin);
    await seedReference(asAdmin, tenant, "expired", { funnel: "31 days", ledger: "31 days" });
    await seedReference(asAdmin, tenant, "recent", { funnel: "2 hours", ledger: "2 hours" });
    expect(await purgeAs(asAdmin, "convert_workflow_worker")).toEqual({
      deleted_funnel_rows: 1,
      deleted_ledger_rows: 1,
      skipped: false,
    });
    expect(await references(asAdmin, tenant)).toEqual({ funnel: ["recent"], ledger: ["recent"] });
  }

  async function recorded0016(asAdmin: pg.Pool) {
    const res = await asAdmin.query(
      `select (select count(*)::int from public.convert_schema_migrations where name like '0016%') as recorded,
              (select count(*)::int from pg_indexes where schemaname = 'convert' and indexname = any($1)) as indexes,
              to_regprocedure($2) is not null as purge`,
      [NEW_INDEXES, PURGE],
    );
    return res.rows[0];
  }

  it("applies on a fresh database as SUPERUSER and hands the purge to convert_retention_owner without TEMP", async () => {
    const pool = await freshDatabase();
    expect((await migrate(pool)).applied.at(-1)).toBe("0016_post_purchase_retention.sql");
    expect(await owner(pool)).toBe("convert_retention_owner");
    const temp = await pool.query(
      "select has_database_privilege('convert_retention_owner', current_database(), 'TEMP') as temp",
    );
    expect(temp.rows).toEqual([{ temp: false }]);
    await exercisePurge(pool);
  });

  it("upgrades a 0015 database holding pre-0015 and post-0015 rows, and leaves earlier checksums alone", async () => {
    const pool = await freshDatabase();
    await migrate(pool, migrationsBefore("0016"));
    const before = await pool.query<{ name: string; checksum: string }>(
      "select name, checksum from public.convert_schema_migrations order by name",
    );
    const tenant = await newTenant(pool);
    await seedReference(pool, tenant, "pre-0015", { funnel: "90 days", ledger: "90 days" });
    await seedReference(pool, tenant, "post-0015", {
      funnel: "31 days",
      ledger: "31 days",
      orderId: "2002",
    });
    await seedReference(pool, tenant, "live", { funnel: "1 hour", ledger: "1 hour" });

    expect((await migrate(pool)).applied).toEqual(["0016_post_purchase_retention.sql"]);
    const after = await pool.query<{ name: string; checksum: string }>(
      "select name, checksum from public.convert_schema_migrations where name < '0016' order by name",
    );
    expect(after.rows).toEqual(before.rows);
    expect(Object.fromEntries(after.rows.map((r) => [r.name, r.checksum]))).toEqual(
      RELEASED_CHECKSUMS,
    );
    expect(await purgeAs(pool, "convert_workflow_worker")).toEqual({
      deleted_funnel_rows: 2,
      deleted_ledger_rows: 2,
      skipped: false,
    });
    expect(await references(pool, tenant)).toEqual({ funnel: ["live"], ledger: ["live"] });
  });

  it("as a NOSUPERUSER BYPASSRLS managed role keeps the purge, and it answers through FORCE RLS", async () => {
    const { user, asRole, asAdmin } = await roleWithDatabase("bypassrls");
    expect((await migrate(asRole)).applied).toContain("0016_post_purchase_retention.sql");
    expect(await owner(asAdmin)).toBe(user.name);
    await exercisePurge(asAdmin);
  });

  it("refuses with 42501, before any change, a role with neither BYPASSRLS nor SET on convert_retention_owner", async () => {
    const { user, asRole, asAdmin } = await roleWithDatabase("bypassrls");
    await migrate(asRole, migrationsBefore("0016"));
    await admin.query(`alter role ${user.name} nobypassrls`);
    await expect(migrate(asRole)).rejects.toMatchObject({
      code: "42501",
      message: expect.stringContaining("0016_post_purchase_retention: the migration role must be"),
    });
    expect(await recorded0016(asAdmin)).toEqual({ recorded: 0, indexes: 0, purge: false });
  });

  it("refuses a member of convert_retention_owner WITH SET FALSE, and hands the purge over WITH SET TRUE", async () => {
    const { user, asRole, asAdmin } = await roleWithDatabase("bypassrls");
    await migrate(asRole, migrationsBefore("0016"));
    await admin.query(`alter role ${user.name} nobypassrls`);
    // Membership that inherits privileges but cannot SET ROLE, so ALTER ... OWNER TO would fail.
    await admin.query(`grant convert_retention_owner to ${user.name} with inherit true, set false`);
    await expect(migrate(asRole)).rejects.toMatchObject({
      code: "42501",
      message: expect.stringContaining("hold SET on a BYPASSRLS convert_retention_owner"),
    });
    expect(await recorded0016(asAdmin)).toEqual({ recorded: 0, indexes: 0, purge: false });

    await admin.query(`grant convert_retention_owner to ${user.name} with set true`);
    expect((await migrate(asRole)).applied).toEqual(["0016_post_purchase_retention.sql"]);
    expect(await owner(asAdmin)).toBe("convert_retention_owner");
    const schema = await asAdmin.query(
      "select has_schema_privilege('convert_retention_owner', 'convert', 'CREATE') as create",
    );
    expect(schema.rows).toEqual([{ create: false }]);
    await exercisePurge(asAdmin);
  });
});
