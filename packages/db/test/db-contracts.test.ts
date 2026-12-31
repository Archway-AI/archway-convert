import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const SCRIPT = join(REPO_ROOT, "scripts/check-db-contracts.mjs");
const REAL_MIGRATIONS = join(REPO_ROOT, "packages/db/migrations");

function copyRealMigrations(): { dir: string; maxNum: number } {
  const dir = mkdtempSync(join(tmpdir(), "convert-db-contracts-mig-"));
  let maxNum = 0;
  for (const name of readdirSync(REAL_MIGRATIONS)) {
    copyFileSync(join(REAL_MIGRATIONS, name), join(dir, name));
    const match = /^(\d{4})_.*\.sql$/.exec(name);
    if (match) {
      maxNum = Math.max(maxNum, Number(match[1]));
    }
  }
  return { dir, maxNum };
}

function padMigration(num: number): string {
  return String(num).padStart(4, "0");
}

describe("scripts/check-db-contracts.mjs static PG18 & Wave 3B contract gate", () => {
  it("passes on the current repository", () => {
    const run = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8" });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("db contracts ok");
  });

  it("rejects non-contiguous migration numbers and dirty schema.sql headers", () => {
    const { dir, maxNum } = copyRealMigrations();
    const skipped = padMigration(maxNum + 2);
    try {
      writeFileSync(
        join(dir, `${skipped}_skipped_number.sql`),
        "SET LOCAL lock_timeout = '5s';\nSELECT 1;\n",
        "utf8",
      );
      writeFileSync(join(dir, "schema.sql"), "-- volatile pg_dump header\nSELECT 1;\n", "utf8");
      const run = spawnSync(process.execPath, [SCRIPT, "--migrations-dir", dir, "--skip-runtime"], {
        encoding: "utf8",
      });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain(`non-contiguous migration number ${skipped}`);
      expect(run.stderr).toContain("volatile pg_dump line");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects SECURITY DEFINER missing pg_temp last, missing lock_timeout, and legacy tenant_id RLS in new migrations", () => {
    const { dir, maxNum } = copyRealMigrations();
    const next = padMigration(maxNum + 1);
    try {
      writeFileSync(
        join(dir, `${next}_bad_migration.sql`),
        `CREATE TABLE convert.example_leak (
           id uuid primary key,
           tenant_id uuid not null
         );
         CREATE POLICY bad_pol ON convert.example_leak
           USING (tenant_id = (SELECT public.archway_tenant_id()));
         CREATE OR REPLACE FUNCTION convert.bad_definer() RETURNS void
         LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, convert AS $$
         BEGIN NULL; END $$;`,
        "utf8",
      );
      const run = spawnSync(process.execPath, [SCRIPT, "--migrations-dir", dir, "--skip-runtime"], {
        encoding: "utf8",
      });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("must declare SET LOCAL lock_timeout");
      expect(run.stderr).toContain("unsafe search_path");
      expect(run.stderr).toContain("ENABLE ROW LEVEL SECURITY");
      expect(run.stderr).toContain("COMMENT ON TABLE");
      expect(run.stderr).toContain("must scope rows by workspace_id");
      expect(run.stderr).toContain("RLS policy references legacy tenant_id");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects legacy tenant_id SQL columns and single-statement lock+redaction reads in runtime code", () => {
    const dir = mkdtempSync(join(tmpdir(), "convert-db-contracts-rt-"));
    try {
      writeFileSync(
        join(dir, "bad-query.ts"),
        `export async function bad(client: any, id: string, hashes: string[]) {
           await client.query(\`
             with locked as (
               select pg_advisory_xact_lock(hashtextextended('convert.copurchase:' || $1, 0))
             )
             select r.order_id_hash
               from locked
               cross join convert.redacted_orders r
              where r.tenant_id = $1::uuid
                and r.order_id_hash = any($2::text[])
           \`, [id, hashes]);
         }`,
        "utf8",
      );
      const run = spawnSync(
        process.execPath,
        [SCRIPT, "--skip-migrations", "--runtime-dirs", dir],
        { encoding: "utf8" },
      );
      expect(run.status).toBe(1);
      expect(run.stderr).toContain(
        "pg_advisory_xact_lock and convert.redacted_orders must NOT share one SQL statement",
      );
      expect(run.stderr).toContain('legacy SQL column "tenant_id" detected');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
