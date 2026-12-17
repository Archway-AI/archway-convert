import { withTenantTransaction } from "@archwayai/convert-db";
import { loadConvertKernelWasm } from "@archwayai/convert-rules-engine";
import {
  promotionPlan,
  readCurrentStateInTx,
  scanForSecretsOrPii,
  applyProfile,
  canonicalizeProfile,
  ConfigConflictError,
  ConfigValidationError,
  exportProfile,
  parseConvertProfile,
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
  /**
   * Plans and executes live host function (discount / cart transform) changes for the applied profile. Its result is
   * returned as `functionSync`. A throw answers 500 after the profile is already applied; apply is idempotent, so the
   * caller re-applies to retry the reconcile.
   */
  readonly reconcileFunctions?: ((input: ReconcileFunctionsInput) => Promise<unknown>) | undefined;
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
      const result = await applyProfile(pool, tenantId, profile, {
        actor: c.var.admin.actor,
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        ...(expectedDigest !== undefined ? { expectedDigest } : {}),
        ...(force !== undefined ? { force } : {}),
        ...(dryRun !== undefined ? { dryRun } : {}),
      });
      const reconcile = options?.reconcileFunctions;
      if (reconcile === undefined) {
        return c.json(result, 200);
      }
      // applyProfile already validated the profile, so this parse cannot fail.
      const parsed = parseConvertProfile(profile);
      if (!parsed.ok) {
        throw new ConfigValidationError(parsed.errors);
      }
      const functionSync = await reconcile({
        tenantId,
        profile: canonicalizeProfile(parsed.value),
        version: result.version,
        digest: result.digest,
        dryRun: Boolean(dryRun),
        noOp: result.noOp,
      });
      return c.json({ ...result, functionSync }, 200);
    } catch (error) {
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

export function experimentRoutes(pool: pg.Pool) {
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
      return await withTenantTransaction(pool, tenantId, async (client) => {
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
        return c.json({ experimentKey, winnerVariantKey, status: "concluded", version, digest });
      });
    } catch (error) {
      return configError(c, error);
    }
  });
  return app;
}
