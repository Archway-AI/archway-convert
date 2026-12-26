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
  readonly maxPerTenantConcurrency?: number | undefined;
  /** Days an expired post-purchase row is kept, 1 to 365. Default 30. */
  readonly postPurchaseRetentionDays?: number | undefined;
  /** Milliseconds between post-purchase retention sweeps: 0 disables them, else 1000 to 86400000. Default 3600000. */
  readonly postPurchaseSweepIntervalMs?: number | undefined;
}

export interface ConvertWorkerHandle {
  readonly runner: PostgresWorkflowRunner;
  start(): Promise<void>;
  /** Stop taking work and await all claims. The caller still owns the pool. */
  stop(): Promise<void>;
}

// Advisory lock key that serializes workflow claims, so each claim counts the claims committed before it.
const WORKFLOW_CLAIM_LOCK_KEY = 7_918_450_318;
/** How long a claim waits for the claim lock before giving up this poll (it claims nothing and retries later). */
const DEFAULT_CLAIM_LOCK_TIMEOUT_MS = 5_000;

const squash = (sql: string): string => sql.replace(/\s+/g, " ").trim();

/**
 * `PostgresWorkflowRunner.claimAndProcessOne`'s claim in @archwayai/workflow-kit@0.1.0, whitespace collapsed. Its
 * parameters: $1 now, $2 worker, $3 claim token, $4 lease expiry, $5 workflow names.
 */
export const KIT_CLAIM_SQL = squash(`WITH candidate AS (
         SELECT run_id FROM workflow_runs
         WHERE workflow_name = ANY($5::text[])
           AND (
             status = 'queued'
             OR (status = 'sleeping' AND wake_at IS NOT NULL AND wake_at <= $1)
             OR (status = 'waiting_signal' AND wake_at IS NOT NULL AND wake_at <= $1)
           )
         ORDER BY created_at ASC
         FOR UPDATE SKIP LOCKED
         LIMIT 1
       )
       UPDATE workflow_runs r
       SET status = 'running', lease_owner = $2, claim_token = $3, lease_expires_at = $4, updated_at = $1
       FROM candidate
       WHERE r.run_id = candidate.run_id
       RETURNING r.*`);

/** Any statement that could be a claim: it moves a run to `running`. */
const CLAIM_LIKE_RE = /\bUPDATE\s+(?:public\.)?workflow_runs\b[\s\S]*\bstatus\s*=\s*'running'/i;

/** Thrown when the installed workflow kit's claim is not the one the fair claim replaces. */
export class WorkflowKitClaimMismatchError extends Error {
  constructor() {
    super(
      "Unrecognized @archwayai/workflow-kit claim query; the per-workspace fair claim must be updated for this kit version",
    );
    this.name = "WorkflowKitClaimMismatchError";
  }
}

/**
 * Checks that the installed kit's `claimAndProcessOne` still issues `KIT_CLAIM_SQL`, so a kit upgrade that changes its
 * claim fails the worker at start instead of silently claiming oldest-first.
 */
export function assertWorkflowKitClaimCompatible(
  runner: { claimAndProcessOne: unknown } = PostgresWorkflowRunner.prototype,
): void {
  const source =
    typeof runner.claimAndProcessOne === "function" ? runner.claimAndProcessOne.toString() : "";
  if (!squash(source).includes(KIT_CLAIM_SQL)) throw new WorkflowKitClaimMismatchError();
}

/**
 * The kit's claim with the same parameters, plus $6, the per-workspace share. A workspace holding fewer live claims
 * than its share competes oldest-first with every other such workspace; a workspace at or over its share takes a run
 * only when no workspace under its share has one due. The lease runs from when the claim lock was granted: the kit's
 * expiry ($4) is computed before the wait, so the same lease length ($4 - $1) is added to the post-wait clock.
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
    ORDER BY (coalesce(l.n, 0) >= $6::int) ASC, r.created_at ASC, r.run_id ASC
    FOR UPDATE OF r SKIP LOCKED
    LIMIT 1
 )
 UPDATE workflow_runs r
    SET status = 'running', lease_owner = $2, claim_token = $3,
        lease_expires_at = GREATEST($4::timestamptz,
                                    clock_timestamp() + ($4::timestamptz - $1::timestamptz)),
        updated_at = $1::timestamptz
   FROM candidate
  WHERE r.run_id = candidate.run_id
 RETURNING r.*`;

export interface FairClaimOptions {
  /** Live claims one workspace may hold before other workspaces' due runs go first. */
  readonly maxPerTenantConcurrency: number;
  /** Longest wait for the claim lock; past it the poll claims nothing. Default 5000. */
  readonly claimLockTimeoutMs?: number | undefined;
}

const NO_CLAIM = { rows: [], rowCount: 0, command: "UPDATE", fields: [], oid: 0 };

/**
 * A `SqlClient` for the queue poller that replaces the kit's oldest-first claim with a per-workspace fair claim, so
 * one flooding tenant cannot hold every worker slot. Every other runner query passes through unchanged; a statement
 * that looks like a claim but is not the pinned kit claim is refused rather than run unfairly.
 */
export function createFairClaimSqlClient(
  pool: pg.Pool,
  options: FairClaimOptions | number,
): SqlClient {
  const { maxPerTenantConcurrency, claimLockTimeoutMs = DEFAULT_CLAIM_LOCK_TIMEOUT_MS } =
    typeof options === "number" ? { maxPerTenantConcurrency: options } : options;
  const lockTimeout = `${z.int().min(1).max(60_000).parse(claimLockTimeoutMs)}ms`;
  return {
    async query(sql, params) {
      const shape = squash(sql);
      if (shape !== KIT_CLAIM_SQL) {
        if (CLAIM_LIKE_RE.test(shape) && /\bSKIP\s+LOCKED\b/i.test(shape)) {
          throw new WorkflowKitClaimMismatchError();
        }
        return pool.query(sql, params ? [...params] : undefined);
      }
      if (params?.length !== 5) throw new WorkflowKitClaimMismatchError();
      const client = await pool.connect();
      let destroyClient = false;
      try {
        await client.query("begin");
        await client.query(`set local lock_timeout = '${lockTimeout}'`);
        try {
          await client.query("select pg_advisory_xact_lock($1)", [WORKFLOW_CLAIM_LOCK_KEY]);
        } catch (error) {
          if ((error as { code?: unknown }).code !== "55P03") throw error;
          await client.query("rollback");
          return NO_CLAIM;
        }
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

// Bounds for each retention sweep batch. A purchase whose lock is held is skipped, never waited on; these cap the rest.
const RETENTION_SWEEP_LOCK_TIMEOUT = "5000ms";
const RETENTION_SWEEP_STATEMENT_TIMEOUT = "15000ms";

const RetentionDaysSchema = z.int().min(1).max(365).default(30);
const SweepIntervalSchema = z
  .union([z.literal(0), z.int().min(1_000).max(86_400_000)])
  .default(3_600_000);

export interface PostPurchaseRetentionSweepOptions {
  /** 1 to 365. Default 30. The database refuses any cutoff under 24 hours old. */
  readonly retentionDays?: number | undefined;
  /**
   * Rows deleted per table per batch, 1 to 10000. Default 1000. A batch takes whole purchases only, so its first
   * purchase is deleted even when it alone has more ledger rows than this.
   */
  readonly batchLimit?: number | undefined;
  /** 1 to 50. Default 10. */
  readonly maxBatches?: number | undefined;
  /** Stops before the next batch once aborted. */
  readonly signal?: AbortSignal | undefined;
}

export interface PostPurchaseRetentionSweepResult {
  readonly deletedFunnelRows: number;
  readonly deletedLedgerRows: number;
  readonly batches: number;
  /** Another sweep held the sweep lock, so this one deleted nothing more. */
  readonly skipped: boolean;
}

/**
 * Deletes expired post-purchase purchases, funnel state and changeset ledger rows together, across every tenant through
 * `convert.purge_expired_post_purchase_rows`, one bounded transaction per batch, until no expired purchase is left
 * behind, a batch frees nothing, another replica holds the sweep, or `maxBatches` run. The pool's role needs
 * `convert_workflow_worker`.
 */
export async function runPostPurchaseRetentionSweep(
  pool: pg.Pool,
  options: PostPurchaseRetentionSweepOptions = {},
): Promise<PostPurchaseRetentionSweepResult> {
  const retentionDays = RetentionDaysSchema.parse(options.retentionDays);
  const batchLimit = z.int().min(1).max(10_000).default(1_000).parse(options.batchLimit);
  const maxBatches = z.int().min(1).max(50).default(10).parse(options.maxBatches);
  let deletedFunnelRows = 0;
  let deletedLedgerRows = 0;
  let batches = 0;
  let skipped = false;
  while (batches < maxBatches && !options.signal?.aborted) {
    const client = await pool.connect();
    let destroyClient = false;
    let row: {
      deleted_funnel_rows: number;
      deleted_ledger_rows: number;
      skipped: boolean;
      has_more: boolean;
    };
    try {
      await client.query("begin");
      await client.query(`set local lock_timeout = '${RETENTION_SWEEP_LOCK_TIMEOUT}'`);
      await client.query(`set local statement_timeout = '${RETENTION_SWEEP_STATEMENT_TIMEOUT}'`);
      const res = await client.query<typeof row>(
        // Elapsed hours, as the database's 24-hour floor counts them, never calendar days.
        `select deleted_funnel_rows, deleted_ledger_rows, skipped, has_more
           from convert.purge_expired_post_purchase_rows(now() - make_interval(hours => $1 * 24), $2)`,
        [retentionDays, batchLimit],
      );
      await client.query("commit");
      row = res.rows[0]!;
    } catch (error) {
      await client.query("rollback").catch(() => {
        destroyClient = true;
      });
      throw error;
    } finally {
      client.release(destroyClient);
    }
    batches++;
    deletedFunnelRows += row.deleted_funnel_rows;
    deletedLedgerRows += row.deleted_ledger_rows;
    if (row.skipped) {
      skipped = true;
      break;
    }
    // Stop once nothing expired is left behind, or a batch freed nothing (only busy purchases remain).
    if (!row.has_more || row.deleted_funnel_rows + row.deleted_ledger_rows === 0) break;
  }
  return { deletedFunnelRows, deletedLedgerRows, batches, skipped };
}

/**
 * Deletes survey answers, survey views and hosted survey submissions older than 13 months through
 * `convert.purge_expired_survey_answers`, one bounded transaction per batch, and returns how many rows it deleted. The
 * pool's role needs `convert_workflow_worker`.
 */
export async function runSurveyAnswerRetentionSweep(
  pool: pg.Pool,
  options: { readonly batchLimit?: number; readonly signal?: AbortSignal } = {},
): Promise<number> {
  return runRetentionBatches(pool, "survey", options);
}

/** Expires up to 1,000 tenant batches. Returns the receipt count, excluding dependent rows. */
export async function runOrderReceiptRetentionSweep(
  pool: pg.Pool,
  options: { readonly batchLimit?: number; readonly signal?: AbortSignal } = {},
): Promise<number> {
  return runRetentionBatches(pool, "order", options);
}

async function runRetentionBatches(
  pool: pg.Pool,
  kind: "survey" | "order",
  options: { readonly batchLimit?: number; readonly signal?: AbortSignal },
): Promise<number> {
  let deleted = 0;
  const maxBatches = kind === "order" ? 1000 : 10;
  for (let batch = 0; batch < maxBatches && !options.signal?.aborted; batch++) {
    const client = await pool.connect();
    let destroyClient = false;
    let count: number;
    try {
      await client.query("begin");
      await client.query(`set local lock_timeout = '${RETENTION_SWEEP_LOCK_TIMEOUT}'`);
      await client.query(`set local statement_timeout = '${RETENTION_SWEEP_STATEMENT_TIMEOUT}'`);
      const res = await client.query<{ deleted: number }>(
        kind === "order"
          ? "select convert.purge_expired_order_receipts($1) as deleted"
          : "select convert.purge_expired_survey_answers($1) as deleted",
        [options.batchLimit ?? 1_000],
      );
      await client.query("commit");
      count = res.rows[0]!.deleted;
    } catch (error) {
      await client.query("rollback").catch(() => {
        destroyClient = true;
      });
      throw error;
    } finally {
      client.release(destroyClient);
    }
    if (count === 0) break;
    deleted += count;
  }
  return deleted;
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
  const retentionDays = RetentionDaysSchema.parse(deps.postPurchaseRetentionDays);
  const sweepIntervalMs = SweepIntervalSchema.parse(deps.postPurchaseSweepIntervalMs);
  assertWorkflowKitClaimCompatible();
  const runner = new PostgresWorkflowRunner({
    sql: createFairClaimSqlClient(deps.pool, { maxPerTenantConcurrency }),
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

  /** Sweeps once at start, then every `sweepIntervalMs`, until stop. */
  async function sweepRetention(): Promise<void> {
    while (!signal.aborted) {
      const results = await Promise.allSettled([
        runPostPurchaseRetentionSweep(deps.pool, { retentionDays, signal }),
        runSurveyAnswerRetentionSweep(deps.pool, { signal }),
      ]);
      ["retention_sweep_failed", "survey_retention_sweep_failed"].forEach((error, i) => {
        if (results[i]!.status === "rejected") {
          console.error(JSON.stringify({ service: "convert-worker", error }));
        }
      });
      await sleep(sweepIntervalMs, undefined, { signal }).catch(() => {});
    }
  }

  // Order retention is independent of the switch for post-purchase jobs.
  async function sweepOrders(): Promise<void> {
    while (!signal.aborted) {
      try {
        await runOrderReceiptRetentionSweep(deps.pool, { signal });
      } catch {
        console.error(
          JSON.stringify({ service: "convert-worker", error: "order_retention_sweep_failed" }),
        );
      }
      await sleep(sweepIntervalMs || 3_600_000, undefined, { signal }).catch(() => {});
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
    tasks.push(sweepOrders());
    if (sweepIntervalMs > 0) tasks.push(sweepRetention());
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
