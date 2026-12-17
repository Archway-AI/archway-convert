import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { PostgresWorkflowRunner } from "@archwayai/workflow-kit";
import { z } from "zod";
import {
  ensureWorkflowSchema,
  registerConvertWorkflows,
  type ConvertWorkflowDeps,
} from "./workflows.ts";

export interface ConvertWorkerDeps extends ConvertWorkflowDeps {
  readonly concurrency?: number;
  readonly pollMs?: number;
}

export interface ConvertWorkerHandle {
  readonly runner: PostgresWorkflowRunner;
  start(): Promise<void>;
  /** Stop taking work and await all claims. The caller still owns the pool. */
  stop(): Promise<void>;
}

/** A single-use worker. Each polling slot owns at most one active claim. */
export function createConvertWorker(deps: ConvertWorkerDeps): ConvertWorkerHandle {
  const concurrency = z.int().min(1).max(32).default(4).parse(deps.concurrency);
  const pollMs = z.int().min(100).max(60_000).default(1000).parse(deps.pollMs);
  const runner = new PostgresWorkflowRunner({ sql: deps.pool });
  registerConvertWorkflows(runner, {
    pool: deps.pool,
    hostPort: deps.hostPort,
    async surveyExportSink(input) {
      try {
        return await deps.surveyExportSink(input);
      } catch {
        throw new Error("Survey export failed");
      }
    },
  });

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
