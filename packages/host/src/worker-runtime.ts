import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { PostgresWorkflowRunner, type SqlClient } from "@archwayai/workflow-kit";
import type pg from "pg";
import { z } from "zod";
import {
  ensureWorkflowSchema,
  registerConvertWorkflows,
  type ConvertWorkflowDeps,
} from "./workflows.ts";

export interface ConvertWorkerDeps extends ConvertWorkflowDeps {
  readonly concurrency?: number;
  readonly pollMs?: number;
  /**
   * Live claims one workspace may hold before every other workspace's due run is claimed first. Default: half of
   * `concurrency`, at least 1. A workspace over its share still gets idle slots when no other workspace has work.
   */
  readonly maxPerTenantConcurrency?: number;
}

export interface ConvertWorkerHandle {
  readonly runner: PostgresWorkflowRunner;
  start(): Promise<void>;
  /** Stop taking work and await all claims. The caller still owns the pool. */
  stop(): Promise<void>;
}

// Advisory lock key that serializes workflow claims, so each claim counts the claims committed before it.
const WORKFLOW_CLAIM_LOCK_KEY = 7_918_450_318;

/** The start of `PostgresWorkflowRunner.claimAndProcessOne`'s claim in @archwayai/workflow-kit@0.1.0. */
const KIT_CLAIM_PREFIX =
  "WITH candidate AS ( SELECT run_id FROM workflow_runs WHERE workflow_name = ANY($5::text[])";

/**
 * The kit's claim with the same parameters ($1 now, $2 worker, $3 claim token, $4 lease expiry, $5 workflow names),
 * plus $6, the per-workspace share. Runs under one workspace's share come first, oldest first; then the rest.
 */
const FAIR_CLAIM_SQL = `WITH live AS MATERIALIZED (
   SELECT workspace_id, count(*)::int AS n
     FROM workflow_runs
    WHERE status = 'running'
      AND (lease_expires_at IS NULL OR lease_expires_at > $1::timestamptz)
    GROUP BY workspace_id
 ),
 candidate AS (
   SELECT r.run_id
     FROM workflow_runs r
     LEFT JOIN live l ON l.workspace_id = r.workspace_id
    WHERE r.workflow_name = ANY($5::text[])
      AND (
        r.status = 'queued'
        OR (r.status = 'sleeping' AND r.wake_at IS NOT NULL AND r.wake_at <= $1::timestamptz)
        OR (r.status = 'waiting_signal' AND r.wake_at IS NOT NULL AND r.wake_at <= $1::timestamptz)
      )
    ORDER BY (coalesce(l.n, 0) >= $6::int) ASC, coalesce(l.n, 0) ASC, r.created_at ASC
    FOR UPDATE OF r SKIP LOCKED
    LIMIT 1
 )
 UPDATE workflow_runs r
    SET status = 'running', lease_owner = $2, claim_token = $3,
        lease_expires_at = $4::timestamptz, updated_at = $1::timestamptz
   FROM candidate
  WHERE r.run_id = candidate.run_id
 RETURNING r.*`;

/**
 * A `SqlClient` for the queue poller that replaces the kit's oldest-first claim with a per-workspace fair claim, so
 * one flooding tenant cannot hold every worker slot. Every other runner query passes through unchanged.
 */
export function createFairClaimSqlClient(
  pool: pg.Pool,
  maxPerTenantConcurrency: number,
): SqlClient {
  return {
    async query(sql, params) {
      if (!sql.replace(/\s+/g, " ").trim().startsWith(KIT_CLAIM_PREFIX)) {
        return pool.query(sql, params ? [...params] : undefined);
      }
      if (params?.length !== 5) throw new Error("Unrecognized workflow-kit claim query");
      const client = await pool.connect();
      let destroyClient = false;
      try {
        await client.query("begin");
        await client.query("select pg_advisory_xact_lock($1)", [WORKFLOW_CLAIM_LOCK_KEY]);
        const claimed = await client.query(FAIR_CLAIM_SQL, [...params, maxPerTenantConcurrency]);
        await client.query("commit");
        return claimed;
      } catch (error) {
        await client.query("rollback").catch(() => {
          destroyClient = true;
        });
        throw error;
      } finally {
        client.release(destroyClient);
      }
    },
  } as SqlClient;
}

/** A single-use worker. Each polling slot owns at most one active claim. */
export function createConvertWorker(deps: ConvertWorkerDeps): ConvertWorkerHandle {
  const concurrency = z.int().min(1).max(32).default(4).parse(deps.concurrency);
  const pollMs = z.int().min(100).max(60_000).default(1000).parse(deps.pollMs);
  const maxPerTenantConcurrency = z
    .int()
    .min(1)
    .max(32)
    .default(Math.max(1, Math.floor(concurrency / 2)))
    .parse(deps.maxPerTenantConcurrency);
  const runner = new PostgresWorkflowRunner({
    sql: createFairClaimSqlClient(deps.pool, maxPerTenantConcurrency),
  });
  registerConvertWorkflows(runner, deps);

  const shutdown = new AbortController();
  const { signal } = shutdown;
  let startup: Promise<void> | undefined;
  const tasks: Promise<void>[] = [];

  async function poll(tick: () => Promise<boolean>): Promise<void> {
    while (!signal.aborted) {
      try {
        if (await tick()) continue;
      } catch {
        console.error(JSON.stringify({ service: "convert-worker", error: "poll_failed" }));
      }
      await sleep(pollMs, undefined, { signal }).catch(() => {});
    }
  }

  async function launch(): Promise<void> {
    await ensureWorkflowSchema(deps.pool);
    tasks.push(
      poll(async () => {
        await runner.reclaimExpiredLeases();
        return false;
      }),
    );
    for (let slot = 0; slot < concurrency; slot++) {
      const workerId = randomUUID();
      tasks.push(poll(async () => (await runner.claimAndProcessOne(workerId)) !== null));
    }
  }

  return {
    runner,
    async start() {
      if (signal.aborted) throw new Error("Convert worker already stopped");
      await (startup ??= launch());
    },
    async stop() {
      shutdown.abort();
      await startup;
      await Promise.all(tasks);
    },
  };
}

export async function startConvertWorker(deps: ConvertWorkerDeps): Promise<ConvertWorkerHandle> {
  const worker = createConvertWorker(deps);
  await worker.start();
  return worker;
}
