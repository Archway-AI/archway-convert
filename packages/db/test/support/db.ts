import { randomBytes } from "node:crypto";
import pg from "pg";
import { inject } from "vitest";

declare module "vitest" {
  export interface ProvidedContext {
    pgAdminUrl: string;
    pgTemplate: string;
  }
}

export interface TestDb {
  pool: pg.Pool;
  connectionString: string;
  drop(): Promise<void>;
}

/** Creates an isolated database cloned from the migrated template. Call `drop()` in `afterAll`. */
export async function createTestDb(maxConnections = 4): Promise<TestDb> {
  const adminUrl = inject("pgAdminUrl");
  const template = inject("pgTemplate");
  const name = `t_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`create database ${name} template ${template}`);
  await admin.end();

  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const connectionString = url.toString();
  const pool = new pg.Pool({ connectionString, max: maxConnections });
  // `drop database ... with (force)` terminates sockets the pool is still closing, which surfaces as
  // 57P01 on idle clients. Swallow only that, only during drop(); any other pool error fails the run.
  let dropping = false;
  pool.on("error", (error) => {
    if (dropping && (error as { code?: string }).code === "57P01") return;
    throw error;
  });

  return {
    pool,
    connectionString,
    async drop() {
      dropping = true;
      await pool.end();
      const cleanup = new pg.Client({ connectionString: adminUrl });
      await cleanup.connect();
      await cleanup.query(`drop database if exists ${name} with (force)`);
      await cleanup.end();
    },
  };
}
