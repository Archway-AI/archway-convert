import { randomBytes } from "node:crypto";
import { once } from "node:events";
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

/**
 * A pool for a scratch database that a test drops itself. pg-pool resolves `end()` once it has asked its clients to
 * close, while their sockets are still open, so a following `drop database ... with (force)` can terminate them and
 * raise 57P01 on a pool nobody listens to. Here `end()` resolves only after every connection has closed, and errors
 * raised while the pool is ending are ignored. Any earlier pool error still fails the run.
 */
export class TestPool extends pg.Pool {
  readonly #open = new Set<pg.PoolClient>();

  constructor(config: pg.PoolConfig) {
    super(config);
    this.on("connect", (client) => this.#open.add(client));
    // Emitted once the removed client's connection has closed.
    this.on("remove", (client) => this.#open.delete(client));
    this.on("error", (error) => {
      if (!this.ending) throw error;
    });
  }

  override async end(): Promise<void> {
    await super.end();
    while (this.#open.size > 0) await once(this, "remove");
  }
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
