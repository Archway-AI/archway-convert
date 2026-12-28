import { createHash, randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { migrate, provisionTenant, withTenantTransaction } from "../src/index.ts";
import { createTestDb, TestPool, type TestDb } from "./support/db.ts";
import { seedLegacyTenant } from "./support/legacy-tenant.ts";

const MIGRATIONS = fileURLToPath(new URL("../migrations/", import.meta.url));
const PURGE = "convert.purge_expired_post_purchase_rows(timestamptz,integer)";
const PURGE_SQL =
  "select deleted_funnel_rows, deleted_ledger_rows, skipped, has_more from convert.purge_expired_post_purchase_rows($1::timestamptz, $2)";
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

async function newTenant(
  pool: pg.Pool,
  seed: typeof seedLegacyTenant = provisionTenant,
): Promise<string> {
  const { tenantId } = await seed(pool, {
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
  identity: "workspace_id" | "tenant_id" = "workspace_id",
): Promise<void> {
  if (ages.funnel !== null) {
    await db.query(
      `insert into convert.post_purchase_funnel_state
         (${identity}, reference_id, funnel_key, current_step_key, step_started_at, order_id, created_at, updated_at)
       values ($1, $2, 'funnel', 'step_1', now() - $3::interval, $4, now() - $3::interval, now() - $3::interval)`,
      [tenantId, referenceId, ages.funnel, ages.orderId ?? null],
    );
  }
  if (ages.ledger !== null) {
    await db.query(
      `insert into convert.post_purchase_changeset_ledger
         (${identity}, reference_id, funnel_key, step_key, order_id, signed_at)
       values ($1, $2, 'funnel', 'step_1', $4, now() - $3::interval)`,
      [tenantId, referenceId, ages.ledger, ages.orderId ?? null],
    );
  }
}

/** One more ledger step for a purchase, signed `age` ago. */
async function seedStep(
  db: Queryable,
  tenantId: string,
  referenceId: string,
  stepKey: string,
  age: string,
): Promise<void> {
  await db.query(
    `insert into convert.post_purchase_changeset_ledger (workspace_id, reference_id, funnel_key, step_key, signed_at)
     values ($1, $2, 'funnel', $3, now() - $4::interval)`,
    [tenantId, referenceId, stepKey, age],
  );
}

/** Ledger rows per reference of a tenant, as "reference:step" pairs. */
async function ledgerSteps(db: Queryable, tenantId: string): Promise<string[]> {
  const res = await db.query<{ step: string }>(
    `select reference_id || ':' || step_key as step from convert.post_purchase_changeset_ledger
      where workspace_id = $1 order by reference_id, step_key`,
    [tenantId],
  );
  return res.rows.map((r) => r.step);
}

/**
 * Holds an open transaction that ran `work`, until the returned `release` commits it. Session 1 of a two-session test.
 */
async function holdTransaction(
  run: (work: (client: pg.PoolClient) => Promise<void>) => Promise<void>,
  work: (client: pg.PoolClient) => Promise<void>,
): Promise<{ release: () => Promise<void> }> {
  let entered!: () => void;
  let failed!: (error: unknown) => void;
  const inside = new Promise<void>((resolve, reject) => {
    entered = resolve;
    failed = reject;
  });
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const done = run(async (client) => {
    await work(client);
    entered();
    await gate;
  }).catch((error: unknown) => {
    failed(error);
    throw error;
  });
  await inside;
  return {
    release: async () => {
      open();
      await done;
    },
  };
}

async function references(
  db: Queryable,
  tenantId: string,
  identity: "workspace_id" | "tenant_id" = "workspace_id",
) {
  const res = await db.query<{ funnel: string[] | null; ledger: string[] | null }>(
    `select (select array_agg(reference_id order by reference_id)
               from convert.post_purchase_funnel_state where ${identity} = $1) as funnel,
            (select array_agg(reference_id order by reference_id)
               from convert.post_purchase_changeset_ledger where ${identity} = $1) as ledger`,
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
): Promise<{
  deleted_funnel_rows: number;
  deleted_ledger_rows: number;
  skipped: boolean;
  has_more: boolean;
}> {
  const client = await pool.connect();
  try {
    await client.query(`begin; set local role ${role}`);
    const res = await client.query(
      `select deleted_funnel_rows, deleted_ledger_rows, skipped, has_more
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

  // The purge sweeps every tenant, so each test starts from empty post-purchase tables.
  beforeEach(async () => {
    await db.pool.query("delete from convert.post_purchase_changeset_ledger");
    await db.pool.query("delete from convert.post_purchase_funnel_state");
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

  it("keeps global and workspace sweep indexes", async () => {
    const indexes = [
      "idx_convert_pp_funnel_updated",
      "idx_convert_pp_funnel_workspace_updated",
      "idx_convert_pp_ledger_signed",
      "idx_convert_pp_ledger_workspace_signed",
    ];
    const res = await db.pool.query<{ indexname: string }>(
      `select indexname from pg_indexes where schemaname = 'convert' and indexname = any($1) order by indexname`,
      [indexes],
    );
    expect(res.rows.map((r) => r.indexname)).toEqual(indexes);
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
      { relname: "hosted_survey_submissions", privileges: ["DELETE", "SELECT"] },
      { relname: "post_purchase_changeset_ledger", privileges: ["DELETE", "SELECT"] },
      { relname: "post_purchase_funnel_state", privileges: ["DELETE", "SELECT"] },
      { relname: "survey_impressions", privileges: ["DELETE", "SELECT"] },
      { relname: "survey_responses", privileges: ["DELETE", "SELECT"] },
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

  it("never lets convert_app or PUBLIC take purchase locks through convert.lock_post_purchase_references", async () => {
    const LOCK = "convert.lock_post_purchase_references(uuid,text[])";
    const res = await db.pool.query(
      `select has_function_privilege('convert_app', $1::regprocedure, 'EXECUTE') as app,
              exists (select 1 from pg_proc p, aclexplode(p.proacl) a
                       where p.oid = $1::regprocedure and a.grantee = 0) as public`,
      [LOCK],
    );
    expect(res.rows).toEqual([{ app: false, public: false }]);
    const tenant = await newTenant(db.pool);
    await expect(
      withTenantTransaction(db.pool, tenant, (client) =>
        client.query("select convert.lock_post_purchase_references($1, array['any'])", [tenant]),
      ),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("replaces order linking and customers/redact without changing their security attributes or grants", async () => {
    const res = await db.pool.query(
      `select p.proname, p.prosecdef as secdef, p.proconfig as config,
              p.proowner = t.relowner as table_owner,
              has_function_privilege('convert_app', p.oid, 'EXECUTE') as app,
              exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0) as public
         from pg_proc p, pg_class t
        where p.oid = any($1::regprocedure[]) and t.oid = 'convert.post_purchase_changeset_ledger'::regclass
        order by p.proname`,
      [
        [
          "convert.link_post_purchase_orders(uuid,text[],text[])",
          "convert.redact_customer_orders(uuid,text[])",
        ],
      ],
    );
    const attributes = {
      secdef: true,
      config: ["search_path=pg_catalog, convert, pg_temp"],
      table_owner: true,
      app: true,
      public: false,
    };
    expect(res.rows).toEqual([
      { proname: "link_post_purchase_orders", ...attributes },
      { proname: "redact_customer_orders", ...attributes },
    ]);
    const [tenant, other] = [await newTenant(db.pool), await newTenant(db.pool)];
    await expect(
      withTenantTransaction(db.pool, tenant, (client) =>
        client.query("select convert.link_post_purchase_orders($1, array['r'], array['1'])", [
          other,
        ]),
      ),
    ).rejects.toMatchObject({ code: "42501" });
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
    const worker = new TestPool({ connectionString: url.toString(), max: 1 });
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
    expect(result).toEqual({
      deleted_funnel_rows: 6,
      deleted_ledger_rows: 6,
      skipped: false,
      has_more: false,
    });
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
      has_more: false,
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
      has_more: true,
    });
    expect(await references(db.pool, tenant)).toEqual({
      funnel: ["batch-31", "batch-32", "batch-33"],
      ledger: ["batch-31", "batch-32", "batch-33"],
    });
    expect(await purgeAs(db.pool, "convert_workflow_worker", "30 days", 10)).toMatchObject({
      deleted_funnel_rows: 3,
      deleted_ledger_rows: 3,
      has_more: false,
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
        has_more: false,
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

  it("lets convert_workflow_worker execute only the two retention purges as SECURITY DEFINER functions in schema convert", async () => {
    const res = await db.pool.query<{ proname: string }>(
      `select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'convert' and p.prosecdef
          and has_function_privilege('convert_workflow_worker', p.oid, 'EXECUTE')
        order by p.proname`,
    );
    expect(res.rows.map((r) => r.proname)).toEqual([
      "purge_expired_post_purchase_rows",
      "purge_expired_survey_answers",
    ]);
  });

  it("keeps a purchase whole: a ledger step signed after the cutoff keeps its expired steps and funnel row", async () => {
    const tenant = await newTenant(db.pool);
    await seedReference(db.pool, tenant, "mixed-no-funnel", { funnel: null, ledger: "40 days" });
    await seedStep(db.pool, tenant, "mixed-no-funnel", "step_2", "2 hours");
    await seedReference(db.pool, tenant, "mixed-old-funnel", {
      funnel: "40 days",
      ledger: "40 days",
    });
    await seedStep(db.pool, tenant, "mixed-old-funnel", "step_2", "2 hours");
    expect(await purgeAs(db.pool, "convert_workflow_worker")).toEqual({
      deleted_funnel_rows: 0,
      deleted_ledger_rows: 0,
      skipped: false,
      has_more: false,
    });
    expect(await ledgerSteps(db.pool, tenant)).toEqual([
      "mixed-no-funnel:step_1",
      "mixed-no-funnel:step_2",
      "mixed-old-funnel:step_1",
      "mixed-old-funnel:step_2",
    ]);
    expect((await references(db.pool, tenant)).funnel).toEqual(["mixed-old-funnel"]);
  });

  it("never splits a purchase when its funnel row and ledger rows sort differently", async () => {
    const tenant = await newTenant(db.pool);
    // A has the oldest funnel row, B the oldest ledger row: a per-table batch of 1 took A's funnel and B's ledger.
    await seedReference(db.pool, tenant, "a", { funnel: "50 days", ledger: "31 days" });
    await seedReference(db.pool, tenant, "b", { funnel: "31 days", ledger: "45 days" });
    expect(await purgeAs(db.pool, "convert_workflow_worker", "30 days", 1)).toEqual({
      deleted_funnel_rows: 1,
      deleted_ledger_rows: 1,
      skipped: false,
      has_more: true,
    });
    expect(await references(db.pool, tenant)).toEqual({ funnel: ["b"], ledger: ["b"] });
    expect(await purgeAs(db.pool, "convert_workflow_worker", "30 days", 1)).toEqual({
      deleted_funnel_rows: 1,
      deleted_ledger_rows: 1,
      skipped: false,
      has_more: false,
    });
    expect(await references(db.pool, tenant)).toEqual({ funnel: [], ledger: [] });
  });

  it("stops a batch before a purchase that would overflow it, and always admits the first purchase", async () => {
    const tenant = await newTenant(db.pool);
    for (const [ref, days] of [
      ["a", 40],
      ["b", 35],
    ] as const) {
      await seedReference(db.pool, tenant, ref, { funnel: `${days} days`, ledger: `${days} days` });
      await seedStep(db.pool, tenant, ref, "step_2", `${days} days`);
    }
    expect(await purgeAs(db.pool, "convert_workflow_worker", "30 days", 3)).toEqual({
      deleted_funnel_rows: 1,
      deleted_ledger_rows: 2,
      skipped: false,
      has_more: true,
    });
    expect(await ledgerSteps(db.pool, tenant)).toEqual(["b:step_1", "b:step_2"]);
    expect((await references(db.pool, tenant)).funnel).toEqual(["b"]);
    // Two ledger rows exceed a batch of 1, yet the first purchase still goes whole, so the sweep never stalls.
    expect(await purgeAs(db.pool, "convert_workflow_worker", "30 days", 1)).toEqual({
      deleted_funnel_rows: 1,
      deleted_ledger_rows: 2,
      skipped: false,
      has_more: false,
    });
    expect(await references(db.pool, tenant)).toEqual({ funnel: [], ledger: [] });
  });

  it("reports has_more = false when a batch exactly empties the expired purchases", async () => {
    const tenant = await newTenant(db.pool);
    await seedReference(db.pool, tenant, "x", { funnel: "31 days", ledger: "31 days" });
    await seedReference(db.pool, tenant, "y", { funnel: "32 days", ledger: "32 days" });
    await seedReference(db.pool, tenant, "live", { funnel: "1 hour", ledger: "1 hour" });
    expect(await purgeAs(db.pool, "convert_workflow_worker", "30 days", 2)).toEqual({
      deleted_funnel_rows: 2,
      deleted_ledger_rows: 2,
      skipped: false,
      has_more: false,
    });
  });

  describe("two sessions", () => {
    /** Session 1: an open tenant transaction as convert_app that ran `work`. */
    const holdTenant = (tenant: string, work: (client: pg.PoolClient) => Promise<void>) =>
      holdTransaction(
        (fn) => withTenantTransaction(db.pool, tenant, fn, { lockTimeoutMs: 5_000 }),
        work,
      );

    /** Runs the purge as Session 2 and requires it to finish without waiting on Session 1. */
    async function purgePromptly() {
      const started = Date.now();
      const result = await purgeAs(db.pool, "convert_workflow_worker");
      expect(Date.now() - started).toBeLessThan(2_000);
      return result;
    }

    async function seedPair(tenant: string): Promise<void> {
      await seedReference(db.pool, tenant, "busy", { funnel: "40 days", ledger: "40 days" });
      await seedReference(db.pool, tenant, "free", { funnel: "40 days", ledger: "40 days" });
    }

    it("skips a purchase while orders/create links it, deletes the rest, and keeps it once linking refreshed it", async () => {
      const tenant = await newTenant(db.pool);
      await seedPair(tenant);
      const session = await holdTenant(tenant, async (client) => {
        await client.query(
          "select convert.link_post_purchase_orders($1, array['busy'], array['9001'])",
          [tenant],
        );
      });
      try {
        expect(await purgePromptly()).toEqual({
          deleted_funnel_rows: 1,
          deleted_ledger_rows: 1,
          skipped: false,
          has_more: true,
        });
        expect(await references(db.pool, tenant)).toEqual({ funnel: ["busy"], ledger: ["busy"] });
      } finally {
        await session.release();
      }
      // Linking refreshed the funnel row, so the purchase is live again and its old ledger row stays with it.
      expect(await purgeAs(db.pool, "convert_workflow_worker")).toMatchObject({
        deleted_funnel_rows: 0,
        deleted_ledger_rows: 0,
        has_more: false,
      });
      expect(await references(db.pool, tenant)).toEqual({ funnel: ["busy"], ledger: ["busy"] });
    });

    it("skips a purchase while customers/redact holds it, without a deadlock", async () => {
      const tenant = await newTenant(db.pool);
      await seedPair(tenant);
      await db.pool.query(
        `insert into convert.order_receipts
           (workspace_id, order_id, lines_json, subtotal_cents, currency_code, ordered_at, checkout_token)
         values ($1, '7001', '[]', 100, 'USD', now(), 'busy')`,
        [tenant],
      );
      const session = await holdTenant(tenant, async (client) => {
        await client.query("select convert.redact_customer_orders($1, array['7001'])", [tenant]);
      });
      try {
        expect(await purgePromptly()).toEqual({
          deleted_funnel_rows: 1,
          deleted_ledger_rows: 1,
          skipped: false,
          has_more: true,
        });
      } finally {
        await session.release();
      }
      // The redaction, not the purge, removed the busy purchase.
      expect(await references(db.pool, tenant)).toEqual({ funnel: [], ledger: [] });
    });

    it("never deletes the ledger of a purchase the API is advancing", async () => {
      const tenant = await newTenant(db.pool);
      await seedPair(tenant);
      // The API's lockPurchase key, then the row lock, a refreshed funnel row and a new step.
      const session = await holdTenant(tenant, async (client) => {
        await client.query(
          "select pg_advisory_xact_lock(hashtextextended($1::uuid::text || ':' || $2, 0))",
          [tenant, "busy"],
        );
        await client.query(
          `select 1 from convert.post_purchase_funnel_state where workspace_id = $1 and reference_id = 'busy' for update`,
          [tenant],
        );
        await client.query(
          `update convert.post_purchase_funnel_state set current_step_key = 'step_2', updated_at = now()
            where workspace_id = $1 and reference_id = 'busy'`,
          [tenant],
        );
        await client.query(
          `insert into convert.post_purchase_changeset_ledger (workspace_id, reference_id, funnel_key, step_key)
           values ($1, 'busy', 'funnel', 'step_2')`,
          [tenant],
        );
      });
      try {
        expect(await purgePromptly()).toMatchObject({
          deleted_funnel_rows: 1,
          deleted_ledger_rows: 1,
        });
      } finally {
        await session.release();
      }
      expect(await purgeAs(db.pool, "convert_workflow_worker")).toMatchObject({
        deleted_funnel_rows: 0,
        deleted_ledger_rows: 0,
      });
      expect(await ledgerSteps(db.pool, tenant)).toEqual(["busy:step_1", "busy:step_2"]);
      expect((await references(db.pool, tenant)).funnel).toEqual(["busy"]);
    });

    it("skips a whole tenant under shop/redact without waiting, purges the others, and returns to it later", async () => {
      const [redacting, other] = [await newTenant(db.pool), await newTenant(db.pool)];
      // The redacting tenant's purchases are the oldest, so the scan meets it first, and more than once.
      for (const ref of ["a1", "a2", "a3"])
        await seedReference(db.pool, redacting, ref, { funnel: "50 days", ledger: "50 days" });
      for (const ref of ["b1", "b2"])
        await seedReference(db.pool, other, ref, { funnel: "40 days", ledger: "40 days" });
      const session = await holdTenant(redacting, async (client) => {
        await client.query("select 1 from convert.tenants where workspace_id = $1 for update", [
          redacting,
        ]);
        await client.query(
          "select pg_advisory_xact_lock(hashtextextended('convert.post_purchase_tenant:' || $1::uuid::text, 0))",
          [redacting],
        );
      });
      try {
        expect(await purgePromptly()).toEqual({
          deleted_funnel_rows: 2,
          deleted_ledger_rows: 2,
          skipped: false,
          has_more: true,
        });
        expect((await references(db.pool, redacting)).funnel).toEqual(["a1", "a2", "a3"]);
        expect((await references(db.pool, redacting)).ledger).toEqual(["a1", "a2", "a3"]);
        expect(await references(db.pool, other)).toEqual({ funnel: [], ledger: [] });
      } finally {
        await session.release();
      }
      expect(await purgePromptly()).toEqual({
        deleted_funnel_rows: 3,
        deleted_ledger_rows: 3,
        skipped: false,
        has_more: false,
      });
    });

    it("deletes a purchase once its lock is released", async () => {
      const tenant = await newTenant(db.pool);
      await seedPair(tenant);
      const holder = await db.pool.connect();
      try {
        await holder.query("begin");
        await holder.query("select convert.lock_post_purchase_references($1, array['busy'])", [
          tenant,
        ]);
        expect(await purgePromptly()).toMatchObject({ deleted_funnel_rows: 1, has_more: true });
        await holder.query("commit");
      } finally {
        holder.release();
      }
      expect(await purgeAs(db.pool, "convert_workflow_worker")).toEqual({
        deleted_funnel_rows: 1,
        deleted_ledger_rows: 1,
        skipped: false,
        has_more: false,
      });
      expect(await references(db.pool, tenant)).toEqual({ funnel: [], ledger: [] });
    });

    it("skips a purchase customers/redact holds by its order id alone, with no receipt, without blocking", async () => {
      const tenant = await newTenant(db.pool);
      // Recorded under order 7001 with no receipt, and one whose reference is the listed order id itself.
      await seedReference(db.pool, tenant, "by-order", {
        funnel: "40 days",
        ledger: "40 days",
        orderId: "7001",
      });
      await seedReference(db.pool, tenant, "7001", { funnel: "40 days", ledger: "40 days" });
      await seedReference(db.pool, tenant, "free", { funnel: "40 days", ledger: "40 days" });
      const session = await holdTenant(tenant, async (client) => {
        await client.query("select convert.redact_customer_orders($1, array['7001'])", [tenant]);
      });
      try {
        expect(await purgePromptly()).toEqual({
          deleted_funnel_rows: 1,
          deleted_ledger_rows: 1,
          skipped: false,
          has_more: true,
        });
        expect(await references(db.pool, tenant)).toEqual({
          funnel: ["7001", "by-order"],
          ledger: ["7001", "by-order"],
        });
      } finally {
        await session.release();
      }
      expect(await references(db.pool, tenant)).toEqual({ funnel: [], ledger: [] });
      expect(await purgeAs(db.pool, "convert_workflow_worker")).toEqual({
        deleted_funnel_rows: 0,
        deleted_ledger_rows: 0,
        skipped: false,
        has_more: false,
      });
    });

    it("runs alongside overlapping customers/redact calls without a deadlock and erases each purchase once", async () => {
      const tenant = await newTenant(db.pool);
      await db.pool.query(
        `insert into convert.order_receipts
           (workspace_id, order_id, lines_json, subtotal_cents, currency_code, ordered_at, checkout_token, order_token)
         values ($1, '7001', '[]', 100, 'USD', now(), 'tok-1', 'otok-1'),
                ($1, '7002', '[]', 100, 'USD', now(), 'tok-2', null)`,
        [tenant],
      );
      await seedReference(db.pool, tenant, "tok-1", { funnel: "40 days", ledger: "40 days" });
      await seedReference(db.pool, tenant, "otok-1", { funnel: null, ledger: "40 days" });
      await seedReference(db.pool, tenant, "tok-2", {
        funnel: "40 days",
        ledger: "40 days",
        orderId: "7001",
      });
      await seedReference(db.pool, tenant, "7002", { funnel: "40 days", ledger: "40 days" });
      await seedReference(db.pool, tenant, "by-7003", {
        funnel: "40 days",
        ledger: "40 days",
        orderId: "7003",
      });
      await seedReference(db.pool, tenant, "free", { funnel: "40 days", ledger: "40 days" });
      await seedReference(db.pool, tenant, "live", { funnel: "1 hour", ledger: "1 hour" });

      const first = await holdTenant(tenant, async (client) => {
        await client.query("select convert.redact_customer_orders($1, array['7001', '7002'])", [
          tenant,
        ]);
      });
      // A second redaction overlapping the first (7002) waits on the shared purchase locks, never deadlocks.
      const second = withTenantTransaction(
        db.pool,
        tenant,
        (client) =>
          client.query("select convert.redact_customer_orders($1, array['7002', '7003'])", [
            tenant,
          ]),
        { lockTimeoutMs: 10_000 },
      );
      try {
        // The second redaction still waits behind the first, so only by-7003 and free are free to purge.
        expect(await purgePromptly()).toEqual({
          deleted_funnel_rows: 2,
          deleted_ledger_rows: 2,
          skipped: false,
          has_more: true,
        });
        expect(await references(db.pool, tenant)).toEqual({
          funnel: ["7002", "live", "tok-1", "tok-2"],
          ledger: ["7002", "live", "otok-1", "tok-1", "tok-2"],
        });
      } finally {
        await first.release();
      }
      await second;
      expect(await references(db.pool, tenant)).toEqual({ funnel: ["live"], ledger: ["live"] });
      expect(await purgeAs(db.pool, "convert_workflow_worker")).toMatchObject({
        deleted_funnel_rows: 0,
        deleted_ledger_rows: 0,
        has_more: false,
      });
    });
  });

  describe("a purchase refreshed after the scan", () => {
    const PAUSE_KEY = 7_918_450_320;
    const PAUSED = "convert.purge_paused_for_test(timestamptz,integer)";

    // The deployed purge, copied from its live definition with one statement added at the top of its loop: it waits
    // on a test-held advisory lock, after the scan's snapshot is taken and before any purchase is locked or checked.
    beforeAll(async () => {
      const def = await db.pool.query<{ def: string }>(
        "select pg_get_functiondef($1::regprocedure) as def",
        [PURGE],
      );
      const source = def.rows[0]!.def;
      const loopStart = /\n  LOOP\n/;
      expect(source.match(new RegExp(loopStart, "g"))).toHaveLength(1);
      const paused = source
        .replace("convert.purge_expired_post_purchase_rows(", "convert.purge_paused_for_test(")
        .replace(
          loopStart,
          `\n  LOOP\n    PERFORM pg_catalog.pg_advisory_xact_lock(${PAUSE_KEY});\n`,
        );
      await db.pool.query(paused);
    });

    afterAll(async () => {
      await db.pool.query(`drop function if exists ${PAUSED}`);
    });

    /** Runs the paused purge, commits `refresh` once it is waiting mid-scan, and returns its result. */
    async function purgeRefreshingMidScan(batchLimit: number, refresh: () => Promise<void>) {
      const holder = await db.pool.connect();
      try {
        await holder.query("select pg_advisory_lock($1)", [PAUSE_KEY]);
        const run = db.pool.query(
          `select deleted_funnel_rows, deleted_ledger_rows, skipped, has_more
             from convert.purge_paused_for_test(now() - interval '30 days', $1)`,
          [batchLimit],
        );
        for (let waited = 0; ; waited += 20) {
          const waiting = await db.pool.query(
            `select 1 from pg_locks
              where locktype = 'advisory' and not granted and database = (select oid from pg_database where datname = current_database())
                and ((classid::bigint << 32) | objid::bigint) = $1`,
            [PAUSE_KEY],
          );
          if (waiting.rowCount) break;
          if (waited > 5_000) throw new Error("the paused purge never reached its loop");
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        await refresh();
        await holder.query("select pg_advisory_unlock($1)", [PAUSE_KEY]);
        return (await run).rows[0];
      } finally {
        holder.release();
      }
    }

    const touch = (tenant: string, ref: string) => async () => {
      await db.pool.query(
        `update convert.post_purchase_funnel_state set updated_at = now()
          where workspace_id = $1 and reference_id = $2`,
        [tenant, ref],
      );
    };

    it("with a batch of 1 deletes A and reports has_more = false when B was refreshed after the scan", async () => {
      const tenant = await newTenant(db.pool);
      await seedReference(db.pool, tenant, "a", { funnel: "40 days", ledger: "40 days" });
      await seedReference(db.pool, tenant, "b", { funnel: "35 days", ledger: "35 days" });
      expect(await purgeRefreshingMidScan(1, touch(tenant, "b"))).toEqual({
        deleted_funnel_rows: 1,
        deleted_ledger_rows: 1,
        skipped: false,
        has_more: false,
      });
      expect(await references(db.pool, tenant)).toEqual({ funnel: ["b"], ledger: ["b"] });
    });

    it("with a batch of 2 deletes A and C together when B, which would overflow, was refreshed after the scan", async () => {
      const tenant = await newTenant(db.pool);
      await seedReference(db.pool, tenant, "a", { funnel: "40 days", ledger: "40 days" });
      // B's two ledger steps alone would end a batch of 2 after A, had its scanned rows decided the boundary.
      await seedReference(db.pool, tenant, "b", { funnel: "35 days", ledger: "35 days" });
      await seedStep(db.pool, tenant, "b", "step_2", "35 days");
      await seedReference(db.pool, tenant, "c", { funnel: "32 days", ledger: "32 days" });
      expect(await purgeRefreshingMidScan(2, touch(tenant, "b"))).toEqual({
        deleted_funnel_rows: 2,
        deleted_ledger_rows: 2,
        skipped: false,
        has_more: false,
      });
      expect(await references(db.pool, tenant)).toEqual({ funnel: ["b"], ledger: ["b", "b"] });
    });

    it("does not end a batch at a purchase deleted after the scan", async () => {
      const tenant = await newTenant(db.pool);
      await seedReference(db.pool, tenant, "a", { funnel: "40 days", ledger: "40 days" });
      await seedReference(db.pool, tenant, "b", { funnel: "35 days", ledger: "35 days" });
      await seedStep(db.pool, tenant, "b", "step_2", "35 days");
      await seedReference(db.pool, tenant, "c", { funnel: "32 days", ledger: "32 days" });
      const erase = async () => {
        await db.pool.query(
          "delete from convert.post_purchase_changeset_ledger where workspace_id = $1 and reference_id = 'b'",
          [tenant],
        );
        await db.pool.query(
          "delete from convert.post_purchase_funnel_state where workspace_id = $1 and reference_id = 'b'",
          [tenant],
        );
      };
      expect(await purgeRefreshingMidScan(2, erase)).toEqual({
        deleted_funnel_rows: 2,
        deleted_ledger_rows: 2,
        skipped: false,
        has_more: false,
      });
      expect(await references(db.pool, tenant)).toEqual({ funnel: [], ledger: [] });
    });
  });

  describe("24-hour floor across daylight saving time", () => {
    /**
     * A POSIX zone, one hour ahead in summer, whose spring-forward change was two to three hours ago. In it, one
     * calendar day before now is only 23 elapsed hours.
     */
    function springForwardJustNow(): string {
      const change = new Date(Date.now() - 2 * 3_600_000);
      const startOfYear = Date.UTC(change.getUTCFullYear(), 0, 1);
      const day = Math.floor((change.getTime() - startOfYear) / 86_400_000);
      return `XST0XDT,${day}/${change.getUTCHours()},${(day + 180) % 365}/${change.getUTCHours()}`;
    }

    async function inZone<T>(zone: string, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
      const client = await db.pool.connect();
      try {
        await client.query("begin");
        await client.query(`set local time zone '${zone}'`);
        await client.query("set local role convert_workflow_worker");
        return await fn(client);
      } finally {
        await client.query("rollback");
        client.release();
      }
    }

    it("counts a calendar day across America/Chicago spring-forward as 23 elapsed hours, and 24 hours as 24", async () => {
      const res = await inZone(
        "America/Chicago",
        async (client) =>
          (
            await client.query(
              `select (extract(epoch from t - (t - make_interval(days => 1))) / 3600)::int as calendar_day,
                    (extract(epoch from t - (t - make_interval(hours => 24))) / 3600)::int as elapsed_day,
                    (extract(epoch from t - (t - make_interval(hours => 30 * 24))) / 3600)::int as elapsed_30
               from (select timestamptz '2026-03-08 12:00:00' as t) s`,
            )
          ).rows[0],
      );
      expect(res).toEqual({ calendar_day: 23, elapsed_day: 24, elapsed_30: 720 });
    });

    it("refuses a one-calendar-day cutoff that spans a spring-forward change", async () => {
      const zone = springForwardJustNow();
      const span = await inZone(
        zone,
        async (client) =>
          (
            await client.query<{ hours: number }>(
              "select (extract(epoch from now() - (now() - make_interval(days => 1))) / 3600)::int as hours",
            )
          ).rows[0]!.hours,
      );
      expect(span).toBe(23);
      await expect(
        inZone(zone, (client) =>
          client.query(
            "select * from convert.purge_expired_post_purchase_rows(now() - make_interval(days => 1), 10)",
          ),
        ),
      ).rejects.toMatchObject({ code: "22023" });
      await expect(
        inZone(zone, (client) =>
          client.query(
            "select * from convert.purge_expired_post_purchase_rows(now() - make_interval(hours => 24), 10)",
          ),
        ),
      ).resolves.toMatchObject({ rows: [{ skipped: false }] });
    });
  });
});

describe("migration 0016 role contract", () => {
  let admin: pg.Client;
  const cleanups: (() => Promise<void>)[] = [];

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: inject("pgAdminUrl") });
    // A lost connection still rejects the next admin query; this only stops a close race from being unhandled.
    admin.on("error", () => {});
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
    const pool = new TestPool({ connectionString: urlFor(database), max: 2 });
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
    const asRole = new TestPool({ connectionString: urlFor(database, user), max: 1 });
    const asAdmin = new TestPool({ connectionString: urlFor(database), max: 2 });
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

  /** Every migration up to and including 0016, so these assertions stay about 0016 as later migrations land. */
  const through0016 = (): string => migrationsBefore("0017");

  async function owner(pool: pg.Pool): Promise<string> {
    const res = await pool.query<{ owner: string }>(
      "select proowner::regrole::text as owner from pg_proc where oid = $1::regprocedure",
      [PURGE],
    );
    return res.rows[0]!.owner;
  }

  /** The purge answers convert_workflow_worker through FORCE RLS and removes an expired reference. */
  async function exercisePurge(asAdmin: pg.Pool): Promise<void> {
    const tenant = await newTenant(asAdmin, seedLegacyTenant);
    await seedReference(
      asAdmin,
      tenant,
      "expired",
      { funnel: "31 days", ledger: "31 days" },
      "tenant_id",
    );
    await seedReference(
      asAdmin,
      tenant,
      "recent",
      { funnel: "2 hours", ledger: "2 hours" },
      "tenant_id",
    );
    expect(await purgeAs(asAdmin, "convert_workflow_worker")).toEqual({
      deleted_funnel_rows: 1,
      deleted_ledger_rows: 1,
      skipped: false,
      has_more: false,
    });
    expect(await references(asAdmin, tenant, "tenant_id")).toEqual({
      funnel: ["recent"],
      ledger: ["recent"],
    });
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
    expect((await migrate(pool, through0016())).applied.at(-1)).toBe(
      "0016_post_purchase_retention.sql",
    );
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
    const tenant = await newTenant(pool, seedLegacyTenant);
    await seedReference(
      pool,
      tenant,
      "pre-0015",
      { funnel: "90 days", ledger: "90 days" },
      "tenant_id",
    );
    await seedReference(
      pool,
      tenant,
      "post-0015",
      {
        funnel: "31 days",
        ledger: "31 days",
        orderId: "2002",
      },
      "tenant_id",
    );
    await seedReference(pool, tenant, "live", { funnel: "1 hour", ledger: "1 hour" }, "tenant_id");

    expect((await migrate(pool, through0016())).applied).toEqual([
      "0016_post_purchase_retention.sql",
    ]);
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
      has_more: false,
    });
    expect(await references(pool, tenant, "tenant_id")).toEqual({
      funnel: ["live"],
      ledger: ["live"],
    });
  });

  it("as a NOSUPERUSER BYPASSRLS managed role keeps the purge, and it answers through FORCE RLS", async () => {
    const { user, asRole, asAdmin } = await roleWithDatabase("bypassrls");
    expect((await migrate(asRole, through0016())).applied).toContain(
      "0016_post_purchase_retention.sql",
    );
    expect(await owner(asAdmin)).toBe(user.name);
    await exercisePurge(asAdmin);
  });

  it("refuses with 42501, before any change, a role with neither BYPASSRLS nor SET on convert_retention_owner", async () => {
    const { user, asRole, asAdmin } = await roleWithDatabase("bypassrls");
    await migrate(asRole, migrationsBefore("0016"));
    await admin.query(`alter role ${user.name} nobypassrls`);
    await expect(migrate(asRole, through0016())).rejects.toMatchObject({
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
    await expect(migrate(asRole, through0016())).rejects.toMatchObject({
      code: "42501",
      message: expect.stringContaining(
        "hold SET on a NOLOGIN NOSUPERUSER BYPASSRLS convert_retention_owner",
      ),
    });
    expect(await recorded0016(asAdmin)).toEqual({ recorded: 0, indexes: 0, purge: false });

    await admin.query(`grant convert_retention_owner to ${user.name} with set true`);
    expect((await migrate(asRole, through0016())).applied).toEqual([
      "0016_post_purchase_retention.sql",
    ]);
    expect(await owner(asAdmin)).toBe("convert_retention_owner");
    const schema = await asAdmin.query(
      "select has_schema_privilege('convert_retention_owner', 'convert', 'CREATE') as create",
    );
    expect(schema.rows).toEqual([{ create: false }]);
    await exercisePurge(asAdmin);
  });
  it("refuses with 42501, before any change, a pre-provisioned convert_retention_owner that can log in", async () => {
    const { user, asRole, asAdmin } = await roleWithDatabase("bypassrls");
    await migrate(asRole, migrationsBefore("0016"));
    await admin.query(`alter role ${user.name} nobypassrls`);
    await admin.query(`grant convert_retention_owner to ${user.name} with set true`);
    // convert_retention_owner is cluster-wide, so the LOGIN window stays as short as the refused migration.
    await admin.query("alter role convert_retention_owner login");
    try {
      await expect(migrate(asRole, through0016())).rejects.toMatchObject({
        code: "42501",
        message: expect.stringContaining(
          "the existing convert_retention_owner role must be NOLOGIN NOSUPERUSER BYPASSRLS",
        ),
      });
    } finally {
      await admin.query("alter role convert_retention_owner nologin");
    }
    expect(await recorded0016(asAdmin)).toEqual({ recorded: 0, indexes: 0, purge: false });
    expect((await migrate(asRole, through0016())).applied).toEqual([
      "0016_post_purchase_retention.sql",
    ]);
    expect(await owner(asAdmin)).toBe("convert_retention_owner");
  });

  it("never alters an existing role", () => {
    const sql = readFileSync(join(MIGRATIONS, "0016_post_purchase_retention.sql"), "utf8");
    expect(sql).not.toMatch(/\bALTER\s+ROLE\b/i);
  });

  describe.each([
    ["SUPERUSER", null],
    ["managed NOSUPERUSER BYPASSRLS", "bypassrls"],
  ] as const)("as a %s migration role", (_label, managedAttributes) => {
    it.each(["login", "superuser", "nobypassrls"])(
      "refuses with 42501, before any DDL, an existing convert_retention_owner altered to %s, and leaves it as it was",
      async (attribute) => {
        let pool: pg.Pool;
        let runAs: string | null = null;
        if (managedAttributes === null) {
          pool = await freshDatabase();
          await migrate(pool, migrationsBefore("0016"));
        } else {
          const managed = await roleWithDatabase(managedAttributes);
          await migrate(managed.asRole, migrationsBefore("0016"));
          pool = managed.asAdmin;
          runAs = managed.user.name;
        }
        const sql = readFileSync(join(MIGRATIONS, "0016_post_purchase_retention.sql"), "utf8");
        // convert_retention_owner is cluster-wide: the altered role lives only in this uncommitted transaction, so no
        // other test's migration ever sees it.
        const client = await pool.connect();
        try {
          await client.query("begin");
          await client.query(`do $$ begin
            if not exists (select 1 from pg_roles where rolname = 'convert_retention_owner') then
              create role convert_retention_owner nologin nosuperuser bypassrls noreplication;
            end if; end $$`);
          await client.query(`alter role convert_retention_owner ${attribute}`);
          const attributes = async () =>
            (
              await client.query(
                `select rolcanlogin, rolsuper, rolbypassrls from pg_roles
                  where rolname = 'convert_retention_owner'`,
              )
            ).rows[0];
          const before = await attributes();
          await client.query("savepoint migration");
          if (runAs) await client.query(`set local role ${runAs}`);
          const error: unknown = await client.query(sql).then(
            () => null,
            (failure: unknown) => failure,
          );
          await client.query("rollback to savepoint migration");
          expect(error).toMatchObject({
            code: "42501",
            message: expect.stringContaining(
              "0016_post_purchase_retention: the existing convert_retention_owner role must be NOLOGIN NOSUPERUSER BYPASSRLS",
            ),
          });
          expect(await attributes()).toEqual(before);
          const left = await client.query(
            `select (select count(*)::int from pg_indexes where schemaname = 'convert' and indexname = any($1)) as indexes,
                    to_regprocedure($2) is not null as purge`,
            [NEW_INDEXES, PURGE],
          );
          expect(left.rows).toEqual([{ indexes: 0, purge: false }]);
        } finally {
          await client.query("rollback");
          client.release();
        }
        expect(await recorded0016(pool)).toEqual({ recorded: 0, indexes: 0, purge: false });
        const restored = await pool.query(
          `select rolcanlogin, rolsuper, rolbypassrls from pg_roles where rolname = 'convert_retention_owner'`,
        );
        expect(restored.rows).toEqual([
          { rolcanlogin: false, rolsuper: false, rolbypassrls: true },
        ]);
      },
    );
  });
});
