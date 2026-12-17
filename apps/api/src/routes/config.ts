import type { TenantSnapshotCache, WorkspaceSnapshot } from "../cache.ts";
import { withTenantTransaction } from "@archwayai/convert-db";
import { loadConvertKernelWasm } from "@archwayai/convert-rules-engine";
import {
  promotionPlan,
  readCurrentStateInTx,
  scanForSecretsOrPii,
  applyProfile,
  ConfigConflictError,
  ConfigValidationError,
  exportProfile,
  planProfile,
  TenantNotFoundError,
  type ConvertProfile,
} from "@archwayai/convert-config";
import { Hono, type Context } from "hono";
import type pg from "pg";
import { z } from "zod";
import { canAdminTenant, type AdminEnv } from "../admin-auth.ts";
import { KeySchema, TenantIdSchema, zodIssues } from "../contract.ts";
import { parseJsonBody } from "../json.ts";

const PlanBodySchema = z.object({ tenantId: TenantIdSchema, profile: z.unknown() }).strict();

// The audit actor is the authenticated principal, so the body carries no `actor`.
const ApplyBodySchema = z
  .object({
    tenantId: TenantIdSchema,
    profile: z.unknown(),
    expectedVersion: z.number().int().min(0).optional(),
    expectedDigest: z.string().min(1).optional(),
    force: z.boolean().optional(),
    dryRun: z.boolean().optional(),
  })
  .strict();

type AdminContext = Context<AdminEnv>;

/** The service's typed errors become HTTP statuses; anything else is a 500 with no detail. */
function configError(c: AdminContext, error: unknown): Response {
  if (error instanceof ConfigValidationError) {
    return c.json({ error: "invalid_profile", errors: error.errors }, 400);
  }
  if (error instanceof ConfigConflictError) {
    return c.json(
      { error: "conflict", actualVersion: error.actualVersion, actualDigest: error.actualDigest },
      409,
    );
  }
  if (error instanceof TenantNotFoundError) {
    return c.json({ error: "tenant_not_found" }, 404);
  }
  throw error;
}

const forbidden = (c: AdminContext): Response => c.json({ error: "forbidden_tenant" }, 403);

async function readBody<T extends { readonly tenantId: string }>(
  c: AdminContext,
  schema: z.ZodType<T, unknown>,
): Promise<{ ok: true; value: T } | { ok: false; response: Response }> {
  const body = parseJsonBody(await c.req.text());
  const parsed = schema.safeParse(body.ok ? body.value : undefined);
  if (!body.ok || !parsed.success) {
    return {
      ok: false,
      response: c.json(
        {
          error: "invalid_request",
          issues: body.ok && !parsed.success ? zodIssues(parsed.error) : [],
        },
        400,
      ),
    };
  }
  if (!canAdminTenant(c.var.admin, parsed.data.tenantId)) {
    return { ok: false, response: forbidden(c) };
  }
  return { ok: true, value: parsed.data };
}

export interface ReconcileFunctionsInput {
  readonly tenantId: string;
  /** The canonical profile that was applied (or, on a dry run, would be applied). */
  readonly profile: ConvertProfile;
  readonly version: number;
  readonly digest: string;
  readonly dryRun: boolean;
  readonly noOp: boolean;
}

export interface ConfigRouteOptions {
  /** Invalidated for the tenant after a committed live apply or experiment promotion. */
  readonly snapshotCache?: TenantSnapshotCache<WorkspaceSnapshot> | false | undefined;
  /** Honor dry runs and reconcile idempotently. A retry may see partial host changes. */
  readonly reconcileFunctions?: ((input: ReconcileFunctionsInput) => Promise<unknown>) | undefined;
}

class FunctionSyncError extends Error {}

function invalidateTenant(
  cache: TenantSnapshotCache<WorkspaceSnapshot> | false | undefined,
  tenantId: string,
): void {
  if (cache !== undefined && cache !== false) cache.invalidateTenant(tenantId);
}

/** Thin HTTP adapter over convert-config's single governed export/plan/apply path. */
export function configRoutes(pool: pg.Pool, options?: ConfigRouteOptions): Hono<AdminEnv> {
  const app = new Hono<AdminEnv>();

  app.get("/export", async (c) => {
    const tenantId = TenantIdSchema.safeParse(c.req.query("tenantId"));
    if (!tenantId.success) {
      return c.json({ error: "invalid_request", issues: zodIssues(tenantId.error) }, 400);
    }
    if (!canAdminTenant(c.var.admin, tenantId.data)) {
      return forbidden(c);
    }
    try {
      return c.json(await exportProfile(pool, tenantId.data), 200);
    } catch (error) {
      return configError(c, error);
    }
  });

  app.post("/plan", async (c) => {
    const body = await readBody(c, PlanBodySchema);
    if (!body.ok) return body.response;
    try {
      return c.json(await planProfile(pool, body.value.tenantId, body.value.profile), 200);
    } catch (error) {
      return configError(c, error);
    }
  });

  app.put("/apply", async (c) => {
    const body = await readBody(c, ApplyBodySchema);
    if (!body.ok) return body.response;
    const { tenantId, profile, expectedVersion, expectedDigest, force, dryRun } = body.value;
    try {
      const reconcile = options?.reconcileFunctions;
      let functionSync: unknown;
      const result = await applyProfile(pool, tenantId, profile, {
        beforeCommit:
          reconcile &&
          (async (pending, canonical) => {
            try {
              functionSync = await reconcile({
                tenantId: pending.tenantId,
                profile: canonical,
                version: pending.version,
                digest: pending.digest,
                dryRun: pending.dryRun,
                noOp: pending.noOp,
              });
            } catch {
              throw new FunctionSyncError();
            }
          }),
        actor: c.var.admin.actor,
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        ...(expectedDigest !== undefined ? { expectedDigest } : {}),
        ...(force !== undefined ? { force } : {}),
        ...(dryRun !== undefined ? { dryRun } : {}),
      });
      if (!result.dryRun && !result.noOp && result.applied) {
        invalidateTenant(options?.snapshotCache, tenantId);
      }
      return c.json(reconcile ? { ...result, functionSync } : result, 200);
    } catch (error) {
      if (error instanceof FunctionSyncError) {
        return c.json({ error: "function_sync_failed", applied: false }, 502);
      }
      return configError(c, error);
    }
  });

  return app;
}

const PromoteSchema = z.strictObject({
  tenantId: TenantIdSchema,
  experimentKey: KeySchema,
  winnerVariantKey: KeySchema,
  expectedVersion: z.number().int().min(0).optional(),
  expectedDigest: z.string().min(1).optional(),
  force: z.boolean().default(false),
});

export function experimentRoutes(
  pool: pg.Pool,
  options?: Pick<ConfigRouteOptions, "snapshotCache">,
) {
  const app = new Hono<AdminEnv>();
  app.post("/promote-winner", async (c) => {
    const body = await readBody(c, PromoteSchema);
    if (!body.ok) return body.response;
    const { tenantId, experimentKey, winnerVariantKey, expectedVersion, expectedDigest, force } =
      body.value;
    const actor = c.var.admin.actor.trim();
    if (
      !actor ||
      actor.length > 128 ||
      scanForSecretsOrPii({ actor, experimentKey, winnerVariantKey }).length
    )
      return forbidden(c);
    const kernel = await loadConvertKernelWasm(undefined, "wasm");
    try {
      let promoted = false;
      const response = await withTenantTransaction(pool, tenantId, async (client) => {
        // Serialize with profile apply before rechecking the treatment against live data.
        const locked = await client.query(
          "select tenant_id from convert.tenants where tenant_id=$1 for update",
          [tenantId],
        );
        if (!locked.rowCount) throw new TenantNotFoundError(tenantId);
        if (expectedVersion !== undefined || expectedDigest !== undefined) {
          const before = await readCurrentStateInTx(client, tenantId, false);
          if (
            (expectedVersion !== undefined && before.tenant.config_version !== expectedVersion) ||
            (expectedDigest !== undefined && before.digest !== expectedDigest)
          ) {
            throw new ConfigConflictError({
              message: "Experiment promotion conflicted with a concurrent profile update",
              ...(expectedVersion !== undefined ? { expectedVersion } : {}),
              actualVersion: before.tenant.config_version,
              ...(expectedDigest !== undefined ? { expectedDigest } : {}),
              actualDigest: before.digest,
            });
          }
        }
        const plan = await promotionPlan(client, kernel, tenantId, experimentKey);
        if (!plan) return c.json({ error: "experiment_not_found" }, 404);
        if (plan.status !== "running" && plan.status !== "paused")
          return c.json({ error: "inactive_experiment" }, 409);
        const decision = plan.treatments.find((t) => t.treatmentVariantKey === winnerVariantKey);
        const isControl =
          !decision && plan.treatments.some((t) => t.controlVariantKey === winnerVariantKey);
        if (!decision && !isControl) return c.json({ error: "invalid_winner" }, 400);
        if (!force && (!decision || decision.guardrailsPassed !== true))
          return c.json(
            {
              error: "guardrails_pending",
              ...(decision ?? { controlVariantKey: winnerVariantKey, guardrailsPassed: false }),
            },
            409,
          );
        await client.query(
          `update convert.experiments set status='concluded',winner_variant_key=$3,ended_at=now(),updated_at=now()
          where tenant_id=$1 and key=$2`,
          [tenantId, experimentKey, winnerVariantKey],
        );
        const { tenant, digest } = await readCurrentStateInTx(client, tenantId, false);
        const version = tenant.config_version + 1;
        await client.query(
          "update convert.tenants set config_version=$2,config_digest=$3,updated_at=now() where tenant_id=$1",
          [tenantId, version, digest],
        );
        await client.query(
          `insert into convert.config_audit_log(tenant_id,from_version,to_version,profile_digest,actor,summary_json)
          values ($1,$2,$3,$4,$5,$6::jsonb)`,
          [
            tenantId,
            tenant.config_version,
            version,
            digest,
            actor,
            JSON.stringify({
              action: "promote_winner",
              experimentKey,
              winnerVariantKey,
              force,
              days: plan.days,
              ...(decision ?? { controlVariantKey: winnerVariantKey }),
            }),
          ],
        );
        promoted = true;
        return c.json({ experimentKey, winnerVariantKey, status: "concluded", version, digest });
      });
      if (promoted) invalidateTenant(options?.snapshotCache, tenantId);
      return response;
    } catch (error) {
      return configError(c, error);
    }
  });
  return app;
}
