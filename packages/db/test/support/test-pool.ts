import pg from "pg";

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
    // Not events.once(): it would reject if a closing connection raised an error meanwhile.
    while (this.#open.size > 0) {
      await new Promise<void>((resolve) => this.once("remove", () => resolve()));
    }
  }
}
