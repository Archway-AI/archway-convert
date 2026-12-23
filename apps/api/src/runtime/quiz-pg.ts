import { isValidUuid, withTenantTransaction } from "@archwayai/convert-db";
import type pg from "pg";
import type { ApiDeps } from "../app.ts";
import { activeWorkspace, withSnapshotCache, type SnapshotDeps } from "../cache.ts";

export type PgQuizDeps = NonNullable<ApiDeps["quizDeps"]>;

export interface PgQuizDepsOptions extends SnapshotDeps {
  readonly pool: pg.Pool;
  readonly onQuizCompleted?: PgQuizDeps["onQuizCompleted"];
}

/**
 * `ApiDeps["quizDeps"]` on PostgreSQL 18: a quiz is the tenant's enabled `convert.quizzes` row and its ruleset comes
 * from the tenant's active published workspace snapshot, each read inside the tenant's own FORCE RLS transaction, so a
 * quiz or ruleset is never served across tenants. An inactive tenant has none. Without an explicit `snapshotCache`,
 * this shares the pool's default snapshot cache with `createApp`, so profile applies invalidate both.
 */
export function createPgQuizDeps(options: PgQuizDepsOptions): PgQuizDeps {
  const { pool } = options;
  const { snapshotCache } = withSnapshotCache(options);
  return {
    ...(options.onQuizCompleted ? { onQuizCompleted: options.onQuizCompleted } : {}),
    async resolveQuiz(tenantId, quizKey) {
      if (!isValidUuid(tenantId)) return null;
      return withTenantTransaction(
        pool,
        tenantId,
        async (client) => {
          const res = await client.query<{ definition_json: unknown }>(
            `select q.definition_json
               from convert.quizzes q
               join convert.tenants t on t.tenant_id = q.tenant_id and t.status = 'active'
              where q.tenant_id = $1 and q.key = $2 and q.enabled`,
            [tenantId, quizKey],
          );
          return res.rows[0]?.definition_json ?? null;
        },
        { readOnly: true },
      );
    },
    async resolveRuleset(tenantId, rulesetKey) {
      if (!isValidUuid(tenantId)) return null;
      return withTenantTransaction(
        pool,
        tenantId,
        async (client) => {
          const workspace = await activeWorkspace(
            client,
            tenantId,
            snapshotCache,
            options.telemetry,
          );
          return workspace?.rulesetsByKey[rulesetKey] ?? null;
        },
        { readOnly: true, isolationLevel: "repeatable read" },
      );
    },
  };
}
