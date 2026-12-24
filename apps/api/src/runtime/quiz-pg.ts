import { isValidUuid } from "@archwayai/convert-db";
import type pg from "pg";
import type { ApiDeps } from "../app.ts";
import { loadActiveWorkspace, withSnapshotCache, type SnapshotDeps } from "../cache.ts";

export type PgQuizDeps = NonNullable<ApiDeps["quizDeps"]>;

export interface PgQuizDepsOptions extends SnapshotDeps {
  readonly pool: pg.Pool;
  readonly onQuizCompleted?: PgQuizDeps["onQuizCompleted"];
}

/**
 * `ApiDeps["quizDeps"]` on PostgreSQL 18: serves the tenant's enabled `convert.quizzes` definition and its
 * published ruleset from the tenant's active `WorkspaceSnapshot` via `loadActiveWorkspace` (one linearizable
 * single-RTT probe on warm cache), instead of opening two separate `repeatable read` transactions per quiz
 * evaluation. Without an explicit `snapshotCache`, this shares the pool's default snapshot cache with `createApp`,
 * so profile applies invalidate both.
 */
export function createPgQuizDeps(options: PgQuizDepsOptions): PgQuizDeps {
  const { pool } = options;
  const { snapshotCache } = withSnapshotCache(options);
  return {
    ...(options.onQuizCompleted ? { onQuizCompleted: options.onQuizCompleted } : {}),
    async resolveQuiz(tenantId, quizKey) {
      if (!isValidUuid(tenantId)) return null;
      const workspace = await loadActiveWorkspace(pool, tenantId, snapshotCache, options.telemetry);
      if (!workspace) return null;
      const definition = workspace.quizzesByKey[quizKey];
      if (definition === undefined || definition === null) return null;
      // Serve the quiz only when its ruleset is in the tenant's active published snapshot, read in the same
      // snapshot, so GET never offers a quiz that evaluate would reject as ruleset_not_found.
      const rulesetKey = (definition as { rulesetKey?: unknown }).rulesetKey;
      if (typeof rulesetKey !== "string") return definition;
      return Object.hasOwn(workspace.rulesetsByKey, rulesetKey) ? definition : null;
    },
    async resolveRuleset(tenantId, rulesetKey) {
      if (!isValidUuid(tenantId)) return null;
      const workspace = await loadActiveWorkspace(pool, tenantId, snapshotCache, options.telemetry);
      return workspace?.rulesetsByKey[rulesetKey] ?? null;
    },
    async resolveQuizWithRuleset(tenantId, quizKey) {
      if (!isValidUuid(tenantId)) return null;
      const workspace = await loadActiveWorkspace(pool, tenantId, snapshotCache, options.telemetry);
      if (!workspace) return null;
      const definition = workspace.quizzesByKey[quizKey];
      if (definition === undefined || definition === null) return null;
      const rulesetKey = (definition as { rulesetKey?: unknown }).rulesetKey;
      if (typeof rulesetKey !== "string") return { quiz: definition, ruleset: null };
      const ruleset = Object.hasOwn(workspace.rulesetsByKey, rulesetKey)
        ? (workspace.rulesetsByKey[rulesetKey] ?? null)
        : null;
      if (!ruleset) return null;
      return { quiz: definition, ruleset };
    },
  };
}
