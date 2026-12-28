import type { TenantSnapshotCache, WorkspaceSnapshot } from "../cache.ts";
import {
  scanForSecretsOrPii,
  applyConfigV1,
  applyProfile,
  collectBrandKitContrastIssues,
  configRevision,
  ConfigV1Error,
  convertConfigMcpManifest,
  diffConfigV1,
  exportConfigV1,
  generateConvertConfigV1JsonSchema,
  inspectConfigPlanBrandKitContrast,
  inspectConfigPlanPageAstTransitions,
  jsonShapeErrors,
  PAGE_AST_LOCK_VIOLATION_MESSAGE,
  parseConvertProfile,
  parseExpectedRevisionValue,
  toConvertConfigV1,
  validateConvertConfigV1,
  ConfigConflictError,
  ConfigValidationError,
  ExperimentConcludedError,
  ExperimentNotFoundError,
  InactiveExperimentError,
  InvalidWinnerError,
  PromotionGuardrailError,
  exportProfile,
  planProfile,
  promoteExperimentWinner,
  TenantNotFoundError,
  type ApplyProfileOptions,
  type ApplyProfileResult,
  type ConvertConfigDiffPlan,
  type ConvertProfile,
  type PageAstLintIssue,
  type ProfileDiffPlan,
} from "@archwayai/convert-config";
import { withTenantTransaction } from "@archwayai/convert-db";
import { Hono, type Context } from "hono";
import type pg from "pg";
import { z } from "zod";
import {
  canAdminTenant,
  resolveAdminTenant,
  withDefaultAdminTenant,
  type AdminEnv,
} from "../admin-auth.ts";
import {
  APPROVAL_TOKEN_HEADER,
  authorizeLiveMutation,
  authorizeScopeAndForce,
  type HumanApprovalVerifier,
  type LiveMutationRequest,
  type MutationDenial,
  type ScopeRequest,
} from "../approval.ts";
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

class PageAstPolicyError extends Error {
  readonly status: 403 | 422;
  readonly code: "page_ast_lock_violation" | "page_ast_lint_failed" | "insufficient_contrast";
  readonly details: Record<string, unknown>;
  constructor(
    status: 403 | 422,
    code: "page_ast_lock_violation" | "page_ast_lint_failed" | "insufficient_contrast",
    message: string,
    details: Record<string, unknown>,
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function assertAgentPageAstPlanAllowed(plan: ConvertConfigDiffPlan, tenantId: string): void {
  const astCheck = inspectConfigPlanPageAstTransitions(plan, tenantId);
  if (astCheck.lockViolations.length > 0) {
    throw new PageAstPolicyError(403, "page_ast_lock_violation", PAGE_AST_LOCK_VIOLATION_MESSAGE, {
      violations: astCheck.lockViolations,
      ...(astCheck.lintIssues.length > 0 ? { lintIssues: astCheck.lintIssues } : {}),
    });
  }
  if (!astCheck.valid) {
    throw new PageAstPolicyError(
      422,
      "page_ast_lint_failed",
      "pageAst failed preflight lint checks",
      { issues: astCheck.lintIssues },
    );
  }
}

function assertBrandKitContrastAllowed(plan: ConvertConfigDiffPlan): void {
  const contrastIssues = inspectConfigPlanBrandKitContrast(plan);
  if (contrastIssues.length > 0) {
    throw new PageAstPolicyError(
      422,
      "insufficient_contrast",
      "Brand Kit fails WCAG 2.1 AA contrast (>= 4.5:1)",
      { issues: contrastIssues },
    );
  }
}

function assertProfilePlanBrandKitContrastAllowed(
  plan: ProfileDiffPlan,
  canonical: ConvertProfile,
): void {
  const issues: Array<PageAstLintIssue & { readonly pageKey: string }> = [];
  for (const change of plan.changes) {
    if (change.domain !== "landingPages") continue;
    const brandKitTouched =
      change.action === "add" ||
      (change.action === "update" &&
        (change.changedFields === undefined || change.changedFields.includes("brandKit")));
    if (!brandKitTouched) continue;
    const page = canonical.landingPages.find((item) => item.key === change.key);
    if (!page?.brandKit) continue;
    issues.push(...collectBrandKitContrastIssues(page.key, page.brandKit));
  }
  if (issues.length > 0) {
    throw new PageAstPolicyError(
      422,
      "insufficient_contrast",
      "Brand Kit fails WCAG 2.1 AA contrast (>= 4.5:1)",
      { issues },
    );
  }
}

/** The service's typed errors become HTTP statuses; anything else is a 500 with no detail. */
function configError(c: AdminContext, error: unknown): Response {
  if (error instanceof PageAstPolicyError) {
    return c.json({ error: error.code, message: error.message, ...error.details }, error.status);
  }
  if (error instanceof ConfigV1Error) {
    return c.json(
      { error: error.code.toLowerCase(), message: error.message, ...error.details },
      error.status,
    );
  }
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

function promotionError(c: AdminContext, error: unknown): Response {
  if (error instanceof ExperimentNotFoundError)
    return c.json({ error: "experiment_not_found" }, 404);
  if (error instanceof InactiveExperimentError || error instanceof ExperimentConcludedError)
    return c.json({ error: "inactive_experiment" }, 409);
  if (error instanceof InvalidWinnerError) {
    return error.reason === "unknown"
      ? c.json({ error: "invalid_winner" }, 400)
      : c.json(
          {
            error: "guardrails_pending",
            controlVariantKey: error.winnerVariantKey,
            guardrailsPassed: false,
          },
          409,
        );
  }
  if (error instanceof PromotionGuardrailError)
    return c.json({ error: "guardrails_pending", ...error.treatment }, 409);
  return configError(c, error);
}

const forbidden = (c: AdminContext): Response => c.json({ error: "forbidden_tenant" }, 403);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const denialResponse = (c: AdminContext, denial: MutationDenial | null): Response | null =>
  denial === null ? null : c.json(denial, 403);

const denyScope = (c: AdminContext, request: ScopeRequest): Response | null =>
  denialResponse(c, authorizeScopeAndForce(c.var.admin, request));

const denyLiveMutation = (
  c: AdminContext,
  approvals: HumanApprovalVerifier | undefined,
  request: Omit<LiveMutationRequest, "token">,
): Response | null =>
  denialResponse(
    c,
    authorizeLiveMutation(c.var.admin, approvals, {
      ...request,
      token: c.req.header(APPROVAL_TOKEN_HEADER),
    }),
  );

async function verifyAgentWholeProfileWarrant(
  c: AdminContext,
  pool: pg.Pool,
  approvals: HumanApprovalVerifier | undefined,
  request: {
    readonly tenantId: string;
    readonly profile: unknown;
    readonly expectedVersion: number | undefined;
    readonly expectedDigest: string | undefined;
  },
): Promise<
  | { readonly ok: true; readonly expectedVersion: number; readonly expectedDigest: string }
  | { readonly ok: false; readonly response: Response }
> {
  const { tenantId, expectedVersion, expectedDigest } = request;
  const parsed = parseConvertProfile(request.profile);
  if (!parsed.ok) {
    return {
      ok: false,
      response: c.json({ error: "invalid_profile", errors: parsed.errors }, 400),
    };
  }
  const current = await exportProfile(pool, tenantId);
  const plan = await diffConfigV1(pool, tenantId, toConvertConfigV1(parsed.value), {
    overlay: null,
    prune: true,
  });
  if (
    plan.base_revision !== configRevision(toConvertConfigV1(current.profile)) ||
    (expectedVersion !== undefined && expectedVersion !== current.version) ||
    (expectedDigest !== undefined && expectedDigest !== current.digest)
  ) {
    return {
      ok: false,
      response: c.json(
        { error: "conflict", actualVersion: current.version, actualDigest: current.digest },
        409,
      ),
    };
  }
  const denied = denyLiveMutation(c, approvals, {
    scope: "config:write",
    tenantId,
    subject: {
      action: "config_apply",
      binding: { expectedRevision: plan.base_revision, planHash: plan.plan_hash, prune: true },
    },
  });
  if (denied) return { ok: false, response: denied };
  const astCheck = inspectConfigPlanPageAstTransitions(plan, tenantId);
  if (astCheck.lockViolations.length > 0) {
    return {
      ok: false,
      response: c.json(
        {
          error: "page_ast_lock_violation",
          message: PAGE_AST_LOCK_VIOLATION_MESSAGE,
          violations: astCheck.lockViolations,
          ...(astCheck.lintIssues.length > 0 ? { lintIssues: astCheck.lintIssues } : {}),
        },
        403,
      ),
    };
  }
  if (!astCheck.valid) {
    return {
      ok: false,
      response: c.json(
        {
          error: "page_ast_lint_failed",
          message: "pageAst failed preflight lint checks",
          issues: astCheck.lintIssues,
        },
        422,
      ),
    };
  }
  return { ok: true, expectedVersion: current.version, expectedDigest: current.digest };
}

async function readBody<T extends { readonly tenantId: string }>(
  c: AdminContext,
  schema: z.ZodType<T, unknown>,
): Promise<{ ok: true; value: T } | { ok: false; response: Response }> {
  const body = parseJsonBody(await c.req.text());
  const parsed = schema.safeParse(
    body.ok ? withDefaultAdminTenant(c.var.admin, body.value) : undefined,
  );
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

/**
 * A JSON object overlay checked as parsed, never re-built: `z.record` would silently drop an own `__proto__` key,
 * so forbidden keys, depth and node limits are refused here instead of stripped.
 */
export const OverlayObjectSchema = z
  .unknown()
  .refine(
    (value) =>
      isRecord(value) &&
      Object.getPrototypeOf(value) === Object.prototype &&
      jsonShapeErrors(value, "$overlay").length === 0,
    "overlay must be a plain JSON object without __proto__, constructor or prototype keys",
  )
  .transform((value) => value as Record<string, unknown>);
const JsonObjectSchema = OverlayObjectSchema;
const RequiredConfig = z.unknown().refine((v) => v !== undefined, "config is required");
const ValidateBodySchema = z.strictObject({
  config: RequiredConfig,
  overlay: JsonObjectSchema.nullable().optional(),
  partial: z.boolean().optional(),
});
const V1DiffFields = {
  tenantId: TenantIdSchema.optional(),
  config: RequiredConfig,
  overlay: JsonObjectSchema.nullable().optional(),
  prune: z.boolean().optional(),
};
const V1DiffBodySchema = z.strictObject(V1DiffFields);
const V1ApplyBodySchema = z.strictObject({
  ...V1DiffFields,
  dry_run: z.boolean().optional(),
  expected_revision: z.string().max(256).optional(),
  plan_hash: z.string().max(256).optional(),
  idempotency_key: z.string().max(256).optional(),
});

function revisionHeaders(revision: string, contentSha256: string): Record<string, string> {
  return { etag: `"${revision}"`, "x-archway-config-sha256": contentSha256 };
}

type TenantResolution = { ok: true; tenantId: string } | { ok: false; response: Response };

function resolveTenant(c: AdminContext, requested: string | undefined): TenantResolution {
  const tenant = resolveAdminTenant(c.var.admin, requested);
  if (tenant.ok) return tenant;
  return {
    ok: false,
    response:
      tenant.status === 403
        ? forbidden(c)
        : c.json({ error: "tenant_required", message: "tenantId is required" }, 400),
  };
}

function optionalTenantId(
  c: AdminContext,
  raw: string | undefined,
): { ok: true; value: string | undefined } | { ok: false; response: Response } {
  if (raw === undefined) return { ok: true, value: undefined };
  const parsed = TenantIdSchema.safeParse(raw);
  return parsed.success
    ? { ok: true, value: parsed.data }
    : {
        ok: false,
        response: c.json({ error: "invalid_request", issues: zodIssues(parsed.error) }, 400),
      };
}

async function readV1Body<T extends { readonly tenantId?: string | undefined }>(
  c: AdminContext,
  schema: z.ZodType<T, unknown>,
): Promise<{ ok: true; tenantId: string; value: T } | { ok: false; response: Response }> {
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
  const tenant = resolveTenant(c, parsed.data.tenantId);
  if (!tenant.ok) return tenant;
  return { ok: true, tenantId: tenant.tenantId, value: parsed.data };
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
  /** Verifies human approval warrants for agent principals; without it every agent write is refused. */
  readonly approvals?: HumanApprovalVerifier | undefined;
  /** When enabled, forces `reconcileFunctions` into `dryRun: true` so 0 live Shopify function mutations run. */
  readonly shadowMode?: boolean | undefined;
  readonly shadowSinkUrl?: string | undefined;
}

export class FunctionSyncError extends Error {}

/** Runs `reconcileFunctions` inside the apply transaction and keeps its result for the response. */
export function reconcileHook(
  reconcile: ConfigRouteOptions["reconcileFunctions"],
  options?: { readonly shadowMode?: boolean | undefined },
): {
  beforeCommit: ApplyProfileOptions["beforeCommit"];
  readonly functionSync: () => unknown;
} {
  let functionSync: unknown;
  const forceDryRun = options?.shadowMode === true;
  return {
    beforeCommit:
      reconcile &&
      (async (pending, canonical) => {
        try {
          functionSync = await reconcile({
            tenantId: pending.tenantId,
            profile: canonical,
            version: pending.version,
            digest: pending.digest,
            dryRun: forceDryRun ? true : pending.dryRun,
            noOp: pending.noOp,
          });
        } catch {
          throw new FunctionSyncError();
        }
      }),
    functionSync: () => functionSync,
  };
}

export function invalidateTenant(
  cache: TenantSnapshotCache<WorkspaceSnapshot> | false | undefined,
  tenantId: string,
): void {
  if (cache !== undefined && cache !== false) cache.invalidateTenant(tenantId);
}

/**
 * Drops the before and after values from an apply receipt. They can double the profile's size and push a committed
 * apply past the Admin's 1 MiB response limit. `POST /plan` still returns them for review.
 */
function compactApplyResult(result: ApplyProfileResult) {
  const changes = result.plan.changes.map(({ fieldChanges: _values, ...change }) => change);
  return { ...result, plan: { ...result.plan, changes } };
}

const AUDIT_LIMIT_RE = /^(?:[1-9]|[1-4]\d|50)$/;
const DEFAULT_AUDIT_LIMIT = 20;

const ChangeCountSchema = z.int().nonnegative();
/** The shapes `packages/config` and migration 0015 write to `summary_json`. Fields not listed here are dropped. */
const AuditSummarySchema = z.union([
  z.object({ redacted: z.literal(true) }).transform(() => ({ kind: "redacted" as const })),
  z
    .object({
      action: z.literal("promote_winner"),
      experimentKey: KeySchema,
      winnerVariantKey: KeySchema,
      force: z.boolean(),
      days: ChangeCountSchema,
    })
    .transform(({ action, ...promotion }) => ({ kind: action, ...promotion })),
  z
    .object({
      action: z.undefined().optional(),
      added: ChangeCountSchema,
      updated: ChangeCountSchema,
      removed: ChangeCountSchema,
    })
    .transform(({ added, updated, removed }) => ({
      kind: "config_apply" as const,
      added,
      updated,
      removed,
    })),
]);

interface AuditRow {
  readonly audit_id: string;
  readonly from_version: number;
  readonly to_version: number;
  readonly profile_digest: string;
  readonly actor: string;
  readonly summary_json: unknown;
  readonly applied_at: Date | string;
}

/** One audit row for the wire. A secret or PII in the actor or summary replaces that field and is never echoed. */
function auditEntry(row: AuditRow) {
  const parsed = AuditSummarySchema.safeParse(row.summary_json);
  const summary =
    parsed.success && scanForSecretsOrPii(parsed.data).length === 0
      ? parsed.data
      : { kind: "unknown" as const };
  return {
    auditId: row.audit_id,
    fromVersion: row.from_version,
    toVersion: row.to_version,
    profileDigest: row.profile_digest,
    actor: scanForSecretsOrPii({ actor: row.actor }).length > 0 ? "redacted" : row.actor,
    appliedAt: new Date(row.applied_at).toISOString(),
    summary,
  };
}

/** Thin HTTP adapter over convert-config's single governed export/plan/apply path. */
export function configRoutes(pool: pg.Pool, options?: ConfigRouteOptions): Hono<AdminEnv> {
  const app = new Hono<AdminEnv>();

  app.get("/export", async (c) => {
    if (c.req.query("format") === "v1") {
      const requested = optionalTenantId(c, c.req.query("tenantId"));
      if (!requested.ok) return requested.response;
      const tenant = resolveTenant(c, requested.value);
      if (!tenant.ok) return tenant.response;
      try {
        const result = await exportConfigV1(pool, tenant.tenantId);
        return c.json(result, 200, revisionHeaders(result.revision, result.content_sha256));
      } catch (error) {
        return configError(c, error);
      }
    }
    const requested = c.req.query("tenantId");
    const fallback = requested === undefined ? resolveAdminTenant(c.var.admin) : undefined;
    const tenantId = TenantIdSchema.safeParse(fallback?.ok ? fallback.tenantId : requested);
    if (!tenantId.success) {
      return c.json({ error: "invalid_request", issues: zodIssues(tenantId.error) }, 400);
    }
    if (!canAdminTenant(c.var.admin, tenantId.data)) {
      return forbidden(c);
    }
    try {
      const result = await exportProfile(pool, tenantId.data);
      const v1 = toConvertConfigV1(result.profile);
      return c.json(result, 200, revisionHeaders(configRevision(v1), v1.content_sha256));
    } catch (error) {
      return configError(c, error);
    }
  });

  app.get("/audit", async (c) => {
    const requested = optionalTenantId(c, c.req.query("tenantId"));
    if (!requested.ok) return requested.response;
    const rawLimit = c.req.query("limit") ?? String(DEFAULT_AUDIT_LIMIT);
    if (!AUDIT_LIMIT_RE.test(rawLimit)) {
      return c.json(
        { error: "invalid_request", issues: ["limit: must be an integer from 1 to 50"] },
        400,
      );
    }
    const tenant = resolveTenant(c, requested.value);
    if (!tenant.ok) return tenant.response;
    const { tenantId } = tenant;
    const rows = await withTenantTransaction(
      pool,
      tenantId,
      async (client) =>
        (
          await client.query<AuditRow>(
            `select audit_id, from_version, to_version, profile_digest, actor, summary_json, applied_at
               from convert.config_audit_log
              where workspace_id = $1
              order by applied_at desc, audit_id desc
              limit $2`,
            [tenantId, Number(rawLimit)],
          )
        ).rows,
      { readOnly: true, statementTimeoutMs: 1000 },
    );
    const payload = { tenantId, entries: rows.map(auditEntry) };
    const findings = scanForSecretsOrPii(payload).length;
    return findings > 0
      ? c.json({ error: "unsafe_audit_output", findings }, 422)
      : c.json(payload, 200);
  });

  app.post("/validate", async (c) => {
    const body = parseJsonBody(await c.req.text());
    if (!body.ok) return c.json({ error: "invalid_request", issues: [] }, 400);
    const wrapped = ValidateBodySchema.safeParse(body.value);
    const isWrapper =
      isRecord(body.value) &&
      "config" in body.value &&
      !("schema" in body.value) &&
      !("schemaVersion" in body.value);
    if (isWrapper && !wrapped.success) {
      return c.json({ error: "invalid_request", issues: zodIssues(wrapped.error) }, 400);
    }
    const result =
      isWrapper && wrapped.success
        ? validateConvertConfigV1(wrapped.data.config, {
            overlay: wrapped.data.overlay ?? null,
            partial: wrapped.data.partial === true,
          })
        : validateConvertConfigV1(body.value);
    return c.json(result, 200);
  });

  app.post("/diff", async (c) => {
    const body = await readV1Body(c, V1DiffBodySchema);
    if (!body.ok) return body.response;
    const { tenantId, value } = body;
    try {
      const plan = await diffConfigV1(pool, tenantId, value.config, {
        overlay: value.overlay ?? null,
        prune: value.prune === true,
      });
      return c.json(plan, 200, { etag: `"${plan.base_revision}"` });
    } catch (error) {
      return configError(c, error);
    }
  });

  app.post("/apply", async (c) => {
    const body = await readV1Body(c, V1ApplyBodySchema);
    if (!body.ok) return body.response;
    const { tenantId, value } = body;

    const ifMatch = c.req.header("if-match");
    let expectedRevision = value.expected_revision;
    if (ifMatch !== undefined) {
      const fromHeader = parseExpectedRevisionValue(ifMatch);
      if (fromHeader === null) {
        return c.json(
          { error: "invalid_precondition", message: 'If-Match must be "cfg_<16 hex>"' },
          400,
        );
      }
      if (
        expectedRevision !== undefined &&
        parseExpectedRevisionValue(expectedRevision) !== fromHeader
      ) {
        return c.json(
          { error: "precondition_conflict", message: "If-Match and expected_revision differ" },
          400,
        );
      }
      expectedRevision = fromHeader;
    }
    const keyHeader = c.req.header("idempotency-key");
    if (
      keyHeader !== undefined &&
      value.idempotency_key !== undefined &&
      keyHeader !== value.idempotency_key
    ) {
      return c.json(
        {
          error: "idempotency_key_conflict",
          message: "Idempotency-Key and idempotency_key differ",
        },
        400,
      );
    }
    const idempotencyKey = keyHeader ?? value.idempotency_key;
    const dryRun = value.dry_run ?? true;
    const prune = value.prune === true;
    const denied = dryRun
      ? denyScope(c, { scope: "config:read" })
      : denyLiveMutation(c, options?.approvals, {
          scope: "config:write",
          tenantId,
          subject: {
            action: "config_apply",
            binding: {
              expectedRevision:
                (expectedRevision && parseExpectedRevisionValue(expectedRevision)) ??
                expectedRevision ??
                "",
              planHash: value.plan_hash ?? "",
              prune,
            },
          },
        });
    if (denied) return denied;

    try {
      const reconcile = options?.reconcileFunctions;
      const hook = reconcileHook(reconcile, { shadowMode: options?.shadowMode });
      const receipt = await applyConfigV1(pool, tenantId, value.config, {
        actor: c.var.admin.actor,
        dryRun,
        prune,
        overlay: value.overlay ?? null,
        expectedRevision,
        planHash: value.plan_hash,
        idempotencyKey,
        validatePlan:
          c.var.admin.actorKind !== "person"
            ? (plan) => assertAgentPageAstPlanAllowed(plan, tenantId)
            : (plan) => assertBrandKitContrastAllowed(plan),
        beforeCommit: hook.beforeCommit,
      });
      if (!receipt.dry_run && receipt.applied && !receipt.idempotent_replay) {
        invalidateTenant(options?.snapshotCache, tenantId);
      }
      return c.json(
        reconcile && !receipt.idempotent_replay
          ? { ...receipt, functionSync: hook.functionSync() }
          : receipt,
        200,
        revisionHeaders(receipt.after_revision, receipt.content_sha256),
      );
    } catch (error) {
      if (error instanceof FunctionSyncError) {
        return c.json({ error: "function_sync_failed", applied: false }, 502);
      }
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
    const { tenantId, profile, force, dryRun } = body.value;
    let { expectedVersion, expectedDigest } = body.value;
    const live = dryRun !== true;
    const denied = denyScope(c, { scope: live ? "config:write" : "config:read", force });
    if (denied) return denied;
    try {
      if (live && c.var.admin.actorKind === "agent") {
        const warrant = await verifyAgentWholeProfileWarrant(c, pool, options?.approvals, {
          tenantId,
          profile,
          expectedVersion,
          expectedDigest,
        });
        if (!warrant.ok) return warrant.response;
        ({ expectedVersion, expectedDigest } = warrant);
      }
      const reconcile = options?.reconcileFunctions;
      const hook = reconcileHook(reconcile);
      const result = await applyProfile(pool, tenantId, profile, {
        beforeCommit: async (pending, canonical) => {
          assertProfilePlanBrandKitContrastAllowed(pending.plan, canonical);
          await hook.beforeCommit?.(pending, canonical);
        },
        actor: c.var.admin.actor,
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        ...(expectedDigest !== undefined ? { expectedDigest } : {}),
        ...(force !== undefined ? { force } : {}),
        ...(dryRun !== undefined ? { dryRun } : {}),
      });
      if (!result.dryRun && !result.noOp && result.applied) {
        invalidateTenant(options?.snapshotCache, tenantId);
      }
      const receipt = compactApplyResult(result);
      return c.json(reconcile ? { ...receipt, functionSync: hook.functionSync() } : receipt, 200);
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
  options?: Pick<ConfigRouteOptions, "snapshotCache" | "approvals">,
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
    const denied = denyLiveMutation(c, options?.approvals, {
      scope: "experiments:promote",
      tenantId,
      force,
      subject: {
        action: "promote_winner",
        binding: {
          experimentKey,
          winnerVariantKey,
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
          ...(expectedDigest !== undefined ? { expectedDigest } : {}),
        },
      },
    });
    if (denied) return denied;
    try {
      const result = await promoteExperimentWinner(pool, tenantId, {
        actor,
        experimentKey,
        winnerVariantKey,
        force,
        allowUncheckedPrecondition: true,
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        ...(expectedDigest !== undefined ? { expectedDigest } : {}),
      });
      if (result.noOp) return c.json({ error: "inactive_experiment" }, 409);
      invalidateTenant(options?.snapshotCache, tenantId);
      return c.json({
        experimentKey,
        winnerVariantKey,
        status: "concluded",
        version: result.version,
        digest: result.digest,
      });
    } catch (error) {
      return promotionError(c, error);
    }
  });
  return app;
}

const PUBLIC_CACHE_CONTROL = "public, max-age=300";

/** Unauthenticated discovery: the config JSON Schema and the MCP manifest. Mount before the admin middleware. */
export function publicConfigRoutes(): Hono {
  const app = new Hono();
  const schema = JSON.stringify(generateConvertConfigV1JsonSchema());
  const manifest = JSON.stringify(convertConfigMcpManifest());
  app.get("/v1/config/schema.json", (c) =>
    c.body(schema, 200, {
      "content-type": "application/schema+json; charset=utf-8",
      "cache-control": PUBLIC_CACHE_CONTROL,
    }),
  );
  app.get("/mcp/manifest", (c) =>
    c.body(manifest, 200, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": PUBLIC_CACHE_CONTROL,
    }),
  );
  return app;
}
