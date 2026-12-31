import { randomBytes } from "node:crypto";
import pg from "pg";
import { inject } from "vitest";
import { TestPool } from "./test-pool.ts";

export { TestPool };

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
export async function createTestDb(
  maxConnections = 4,
  source: "latest" | "empty" = "latest",
): Promise<TestDb> {
  const adminUrl = inject("pgAdminUrl");
  const template = source === "empty" ? "template0" : inject("pgTemplate");
  const name = `t_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  // A lost connection still rejects the next admin query; this only stops a close race from being unhandled.
  admin.on("error", () => {});
  await admin.connect();
  await admin.query(`create database ${name} template ${template}`);
  await admin.end();

  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const connectionString = url.toString();
  const pool = new TestPool({ connectionString, max: maxConnections });

  return {
    pool,
    connectionString,
    async drop() {
      await pool.end();
      const cleanup = new pg.Client({ connectionString: adminUrl });
      // A lost connection still rejects the next admin query; this only stops a close race from being unhandled.
      cleanup.on("error", () => {});
      await cleanup.connect();
      await cleanup.query(`drop database if exists ${name} with (force)`);
      await cleanup.end();
    },
  };
}
