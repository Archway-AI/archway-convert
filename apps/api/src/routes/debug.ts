// Admin-only, read-only explanations of what a storefront would be served. Nothing here records exposures or
// writes: tenant reads run in read-only transactions and bucket assignments are computed, never persisted.
import {
  parseRuleset,
  PromoPlacementSchema,
  scanForSecretsOrPii,
  type ProfileBlock,
} from "@archwayai/convert-config";
import { withTenantTransaction, type DbClient } from "@archwayai/convert-db";
import {
  sanitizeCatalogImageUrl,
  type ConvertHostPort,
  type Secret,
} from "@archwayai/convert-host";
import {
  assignExperimentBucket,
  traceRuleset,
  type BucketAssignment,
  type CopurchaseEdge,
  type Ruleset,
} from "@archwayai/convert-rules-engine";
import { Hono, type Context } from "hono";
import type pg from "pg";
import { z } from "zod";
import { canAdminTenant, withDefaultAdminTenant, type AdminEnv } from "../admin-auth.ts";
import { activeWorkspace, liveEdges } from "../cache.ts";
import { EvaluationContextSchema, KeySchema, TenantIdSchema, zodIssues } from "../contract.ts";
import { parseJsonBody } from "../json.ts";
import { bindingDropReason, resolveOfferBinding } from "../offer-binding.ts";
import {
  canonicalShopifyId,
  catalogNeeds,
  hydrateCatalogDetailed,
  withHostInventory,
} from "../offer-catalog.ts";
import { experimentKeyOf, visibility } from "./checkout-blocks.ts";
import { projectPromoPlacement, PromosRequestSchema, type PromoExperimentRow } from "./promos.ts";

export interface DebugDeps {
  readonly pool: pg.Pool;
  readonly hostPort: ConvertHostPort;
  readonly subjectHashKey: Secret;
  readonly now?: (() => Date) | undefined;
}

export interface TraceOutcome {
  readonly status: 200 | 400 | 404 | 422;
  readonly body: Record<string, unknown>;
}

const READ_ONLY_TX = {
  readOnly: true,
  isolationLevel: "repeatable read",
  statementTimeoutMs: 1000,
} as const;

const SubjectToken = PromosRequestSchema.shape.subjectToken;

export const TraceOfferBodySchema = z
  .strictObject({
    tenantId: TenantIdSchema,
    rulesetId: KeySchema.optional(),
    ruleset: z.unknown().optional(),
    context: EvaluationContextSchema,
    blockKey: KeySchema.optional(),
    subjectToken: SubjectToken,
  })
  .refine((body) => (body.rulesetId === undefined) !== (body.ruleset === undefined), {
    message: "exactly one of rulesetId or ruleset is required",
  });
export type TraceOfferBody = z.output<typeof TraceOfferBodySchema>;

export const TracePromoBodySchema = z.strictObject({
  tenantId: TenantIdSchema,
  promoKey: KeySchema.optional(),
  kind: PromosRequestSchema.shape.kind,
  subjectToken: SubjectToken,
});
export type TracePromoBody = z.output<typeof TracePromoBodySchema>;

const MAX_TRACE_STRING = 256;

function truncateTraceOutput<T>(value: T): T {
  if (typeof value === "string") {
    return (
      value.length > MAX_TRACE_STRING ? `[redacted: ${value.length} characters]` : value
    ) as T;
  }
  if (Array.isArray(value)) return value.map(truncateTraceOutput) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, truncateTraceOutput(entry)]),
    ) as T;
  }
  return value;
}

/** Fails closed: a trace that would carry a secret or PII is withheld entirely, and the findings are not echoed. */
function safe(body: Record<string, unknown>): TraceOutcome {
  const findings = scanForSecretsOrPii(body).length;
  return findings > 0
    ? { status: 422, body: { error: "unsafe_trace_output", findings } }
    : { status: 200, body };
}

async function tenantStatus(
  client: DbClient,
  tenantId: string,
): Promise<{ readonly status: string; readonly configDigest: string | null } | null> {
  const { rows } = await client.query<{ status: string; config_digest: string | null }>(
    "select status, config_digest from convert.tenants where workspace_id = $1",
    [tenantId],
  );
  return rows[0] ? { status: rows[0].status, configDigest: rows[0].config_digest } : null;
}

interface BlockRow {
  readonly key: string;
  readonly surface: string;
  readonly slot: string;
  readonly enabled: boolean;
  readonly config_json: ProfileBlock;
}

function traceBlock(
  row: BlockRow | undefined,
  blockKey: string,
  experiments: readonly PromoExperimentRow[],
  tenantId: string,
  subjectToken: string | undefined,
  tenantSecret: string,
) {
  if (!row) return { blockKey, found: false, wouldShow: false, reasons: ["block_not_found"] };
  const block = row.config_json;
  const experimentKey = experimentKeyOf(block);
  const base = {
    blockKey,
    found: true,
    enabled: row.enabled,
    surface: row.surface,
    slot: row.slot,
    blockType: block.blockType,
    ...(block.rulesetKey === undefined ? {} : { rulesetKey: block.rulesetKey }),
  };
  const reasons: string[] = row.enabled ? [] : ["block_disabled"];
  if (experimentKey === undefined) {
    return { ...base, wouldShow: row.enabled, reasons };
  }
  const experiment = experiments.find((e) => e.key === experimentKey);
  if (!experiment) {
    return {
      ...base,
      experimentKey,
      experimentFound: false,
      wouldShow: row.enabled && visibility(block, undefined).show,
      reasons: [...reasons, "experiment_not_found"],
    };
  }
  // A concluded experiment serves its stored winner to everyone, so it never depends on a subject token.
  const winner =
    experiment.status === "concluded"
      ? experiment.variants_json.find((v) => v.variantKey === experiment.winner_variant_key)
      : undefined;
  if (experiment.status === "concluded" && winner === undefined) {
    return {
      ...base,
      experimentKey,
      experimentFound: true,
      experimentStatus: experiment.status,
      assignment: { assigned: false, reason: "winner_not_found" },
      recordsExposure: false,
      wouldShow: false,
      reasons: [...reasons, "concluded_winner_not_found"],
    };
  }
  const assignment: BucketAssignment | undefined =
    winner !== undefined
      ? {
          assigned: true,
          experimentId: experiment.key,
          variantKey: winner.variantKey,
          isHoldout: winner.isHoldout,
          bucket: 0,
          // A trace never records exposures, so no exposure hash is derived.
          exposureHash: "",
          ...(winner.blockKey === undefined ? {} : { blockKey: winner.blockKey }),
        }
      : subjectToken === undefined
        ? undefined
        : assignExperimentBucket({
            tenantSecret,
            tenantId,
            subjectToken,
            experiment: {
              experimentId: experiment.key,
              status: experiment.status,
              variants: experiment.variants_json,
              ...(experiment.winner_variant_key === null
                ? {}
                : { winnerVariantKey: experiment.winner_variant_key }),
            },
          });
  const row2 = { ...experiment, experiment_id: experiment.key, surface: row.surface };
  const shown = visibility(block, assignment && { row: row2, assignment }).show;
  return {
    ...base,
    experimentKey,
    experimentFound: true,
    experimentStatus: experiment.status,
    assignment:
      assignment === undefined
        ? { assigned: false, reason: "missing_subject_token" }
        : assignment.assigned
          ? {
              assigned: true,
              variantKey: assignment.variantKey,
              isHoldout: assignment.isHoldout,
              bucket: assignment.bucket,
            }
          : { assigned: false, reason: assignment.reason },
    recordsExposure: false,
    wouldShow: row.enabled && shown,
    reasons: shown ? reasons : [...reasons, "experiment_variant_hides_block"],
  };
}

/** Traces one offer decision exactly as `POST /v1/offers` makes it, then explains attribute-binding drops. */
export async function traceOffer(deps: DebugDeps, input: TraceOfferBody): Promise<TraceOutcome> {
  const { tenantId, context, rulesetId, blockKey, subjectToken } = input;
  let inline: Ruleset | undefined;
  if (input.ruleset !== undefined) {
    const parsed = parseRuleset(input.ruleset);
    if (!parsed.ok)
      return { status: 400, body: { error: "invalid_ruleset", issues: parsed.issues } };
    inline = parsed.value as Ruleset;
  }
  const { catalog: suppliedCatalog, copurchaseEdges: suppliedEdges, triggerLineId } = context;
  const productIds = [...new Set(context.cart.lines.map((line) => line.productId))];
  const loaded = await withTenantTransaction(
    deps.pool,
    tenantId,
    async (client) => {
      const tenant = await tenantStatus(client, tenantId);
      if (tenant === null) return { kind: "tenant_not_found" as const };
      const { status, configDigest } = tenant;
      if (status !== "active") return { kind: "tenant_inactive" as const, status };
      const workspace = await activeWorkspace(client, tenantId, false);
      const ruleset = inline ?? workspace?.rulesetsByKey[rulesetId!];
      if (!ruleset) {
        const stored = await client.query(
          "select 1 from convert.rulesets where workspace_id = $1 and key = $2",
          [tenantId, rulesetId],
        );
        return { kind: "ruleset_not_found" as const, storedButDisabled: stored.rowCount === 1 };
      }
      const edges: CopurchaseEdge[] =
        suppliedEdges ?? (await liveEdges(client, tenantId, productIds, [ruleset]));
      const block =
        blockKey === undefined
          ? undefined
          : (
              await client.query<BlockRow>(
                "select key, surface, slot, enabled, config_json from convert.blocks where workspace_id = $1 and key = $2",
                [tenantId, blockKey],
              )
            ).rows[0];
      return {
        kind: "ok" as const,
        // An inline draft is not part of the stored configuration, so its digest would not describe it.
        configDigest: inline ? null : configDigest,
        ruleset,
        edges,
        block,
        experiments: workspace?.experiments ?? [],
      };
    },
    READ_ONLY_TX,
  );
  if (loaded.kind === "tenant_not_found")
    return { status: 404, body: { error: "tenant_not_found" } };
  if (loaded.kind === "tenant_inactive")
    return safe({
      tenantId,
      tenantActive: false,
      tenantStatus: loaded.status,
      wouldServe: false,
      reasons: ["tenant_not_active"],
    });
  if (loaded.kind === "ruleset_not_found")
    return {
      status: 404,
      body: { error: "ruleset_not_found", storedButDisabled: loaded.storedButDisabled },
    };

  const { ruleset } = loaded;
  const hydrated =
    suppliedCatalog === undefined
      ? await hydrateCatalogDetailed(
          deps.hostPort,
          tenantId,
          catalogNeeds(ruleset, context.cart.lines),
        )
      : undefined;
  const catalog = suppliedCatalog ?? hydrated?.catalog ?? [];
  const lines =
    suppliedCatalog === undefined
      ? withHostInventory(context.cart.lines, catalog)
      : context.cart.lines;
  let trace;
  try {
    trace = traceRuleset(ruleset, {
      ...context,
      cart: { ...context.cart, lines },
      ...(catalog.length > 0 ? { catalog } : {}),
      nowIso: (deps.now?.() ?? new Date()).toISOString(),
      copurchaseEdges: loaded.edges,
    });
  } catch (error) {
    return {
      status: 400,
      body: {
        error: "invalid_ruleset",
        message: error instanceof Error ? error.message : "evaluation failed",
      },
    };
  }

  // Static picks need no inventory to evaluate. Resolve their display data only
  // after evaluation so a catalog miss cannot change the trace or its priorities.
  const missing = trace.candidates.filter(
    ({ variantId, actionType }) =>
      actionType === "static_variants" &&
      !hydrated?.variantsById.has(canonicalShopifyId("ProductVariant", variantId)),
  );
  const details =
    hydrated && missing.length
      ? await hydrateCatalogDetailed(deps.hostPort, tenantId, {
          inventoryVariantIds: [],
          referencedVariantIds: [],
          collectionIds: [],
          productIds: [],
          actionNeeds: missing.map(({ variantId }) => ({ kind: "variant", id: variantId })),
        })
      : undefined;
  const offers: Record<string, unknown>[] = [];
  const bindingDrops: Record<string, unknown>[] = [];
  for (const candidate of trace.candidates) {
    const resolved = resolveOfferBinding(lines, candidate, undefined, ruleset, triggerLineId);
    if (resolved === null) {
      bindingDrops.push({
        variantId: candidate.variantId,
        sourceRuleId: candidate.sourceRuleId,
        reason: bindingDropReason(lines, candidate, undefined, ruleset, triggerLineId),
      });
      continue;
    }
    const id = canonicalShopifyId("ProductVariant", candidate.variantId);
    const variant = hydrated?.variantsById.get(id) ?? details?.variantsById.get(id);
    const imageUrl = sanitizeCatalogImageUrl(variant?.imageUrl);
    const product =
      variant &&
      variant.title &&
      /^[A-Z]{3}$/.test(variant.currencyCode) &&
      Number.isSafeInteger(variant.priceCents) &&
      variant.priceCents >= 0
        ? {
            title: variant.title.slice(0, 512),
            ...(variant.variantTitle ? { variantTitle: variant.variantTitle.slice(0, 512) } : {}),
            priceCents: variant.priceCents,
            currencyCode: variant.currencyCode,
            ...(imageUrl ? { imageUrl } : {}),
          }
        : undefined;
    // Bound values can be copied from cart lines, so only their keys are reported.
    offers.push({
      variantId: candidate.variantId,
      sourceRuleId: candidate.sourceRuleId,
      actionType: candidate.actionType,
      score: candidate.score,
      ...(product ? { product } : {}),
      customAttributeKeys: resolved.customAttributes.map((attr) => attr.key),
      ...(resolved.configuratorFlowKey
        ? { configuratorFlowKey: resolved.configuratorFlowKey }
        : {}),
    });
  }
  const { candidates: _candidates, ...explained } = trace;
  return safe({
    tenantId,
    tenantActive: true,
    rulesetId: ruleset.id,
    rulesetSource: inline ? "inline" : "stored",
    ...(loaded.configDigest ? { configDigest: loaded.configDigest } : {}),
    catalogSource: suppliedCatalog === undefined ? "host" : "synthetic",
    catalogSize: catalog.length,
    edgeSource: suppliedEdges === undefined ? "live" : "synthetic",
    trace: truncateTraceOutput({
      ...explained,
      candidates: trace.candidates.map(({ variantId, sourceRuleId, actionType, score }) => ({
        variantId,
        sourceRuleId,
        actionType,
        score,
      })),
    }),
    bindingDrops: truncateTraceOutput(bindingDrops),
    offers: truncateTraceOutput(offers),
    wouldServe: offers.length > 0,
    ...(blockKey === undefined
      ? {}
      : {
          block: traceBlock(
            loaded.block,
            blockKey,
            loaded.experiments,
            tenantId,
            subjectToken,
            deps.subjectHashKey.reveal(),
          ),
        }),
  });
}

type ExperimentDecision =
  | "no_experiment"
  | "experiment_not_found"
  | "missing_subject_token"
  | "assigned_treatment"
  | "assigned_holdout"
  | "concluded_winner_shown"
  | "concluded_holdout_winner"
  | "draft_or_paused_shown";

/** Mirrors `resolvePromoExperiment`; the verdict itself always comes from `projectPromoPlacement`. */
function promoExperimentDecision(
  experimentKey: string | undefined,
  row: PromoExperimentRow | undefined,
  tenantId: string,
  subjectToken: string | undefined,
  tenantSecret: string,
): { decision: ExperimentDecision; variantKey?: string } {
  if (experimentKey === undefined) return { decision: "no_experiment" };
  if (!row) return { decision: "experiment_not_found" };
  if (row.status === "running") {
    if (subjectToken === undefined) return { decision: "missing_subject_token" };
    const assignment = assignExperimentBucket({
      tenantSecret,
      tenantId,
      subjectToken,
      experiment: { experimentId: row.key, status: row.status, variants: row.variants_json },
    });
    if (!assignment.assigned) return { decision: "assigned_holdout" };
    return {
      decision: assignment.isHoldout ? "assigned_holdout" : "assigned_treatment",
      variantKey: assignment.variantKey,
    };
  }
  if (row.status === "concluded") {
    const winner = row.variants_json.find((v) => v.variantKey === row.winner_variant_key);
    return {
      decision:
        winner !== undefined && !winner.isHoldout
          ? "concluded_winner_shown"
          : "concluded_holdout_winner",
    };
  }
  return { decision: "draft_or_paused_shown" };
}

const HIDING_DECISIONS = new Set<ExperimentDecision>([
  "experiment_not_found",
  "missing_subject_token",
  "assigned_holdout",
  "concluded_holdout_winner",
]);

/** Traces each matching promo placement exactly as `POST /v1/promos` would project it. */
export async function tracePromo(deps: DebugDeps, input: TracePromoBody): Promise<TraceOutcome> {
  const { tenantId, promoKey, kind, subjectToken } = input;
  const loaded = await withTenantTransaction(
    deps.pool,
    tenantId,
    async (client) => {
      const tenant = await tenantStatus(client, tenantId);
      if (tenant === null) return null;
      const promos = await client.query<{
        key: string;
        kind: "promo_bar" | "promo_overlay";
        enabled: boolean;
        config_json: Record<string, unknown>;
      }>(
        "select key, kind, enabled, config_json from convert.promo_placements where workspace_id = $1 order by key",
        [tenantId],
      );
      const experiments = await client.query<PromoExperimentRow>(
        "select key, status, variants_json, winner_variant_key from convert.experiments where workspace_id = $1",
        [tenantId],
      );
      return { status: tenant.status, promos: promos.rows, experiments: experiments.rows };
    },
    READ_ONLY_TX,
  );
  if (loaded === null) return { status: 404, body: { error: "tenant_not_found" } };
  const tenantActive = loaded.status === "active";
  const experiments = new Map(loaded.experiments.map((row) => [row.key, row]));
  const tenantSecret = deps.subjectHashKey.reveal();
  const rows = loaded.promos.filter(
    (row) =>
      (kind === undefined || row.kind === kind) && (promoKey === undefined || row.key === promoKey),
  );
  const promos = rows.map((row) => {
    const merged = { ...row.config_json, key: row.key, kind: row.kind, enabled: row.enabled };
    const parsed = PromoPlacementSchema.safeParse(merged);
    const experimentKey = parsed.success ? parsed.data.experimentKey : undefined;
    const experiment = experimentKey === undefined ? undefined : experiments.get(experimentKey);
    const { decision, variantKey } = promoExperimentDecision(
      experimentKey,
      experiment,
      tenantId,
      subjectToken,
      tenantSecret,
    );
    const projected = projectPromoPlacement(merged, {
      tenantId,
      subjectToken,
      tenantSecret,
      experiments,
    });
    const reasons: string[] = [];
    if (!tenantActive) reasons.push("tenant_not_active");
    if (!parsed.success) reasons.push("invalid_placement");
    if (!row.enabled) reasons.push("disabled");
    if (HIDING_DECISIONS.has(decision)) reasons.push(decision);
    const piiScanBlocked =
      parsed.success && row.enabled && !HIDING_DECISIONS.has(decision) && projected === null;
    if (piiScanBlocked) reasons.push("pii_scan_blocked");
    const wouldShow = tenantActive && projected !== null;
    return {
      promoKey: row.key,
      kind: row.kind,
      found: true,
      tenantActive,
      enabled: row.enabled,
      ...(experimentKey === undefined ? {} : { experimentKey }),
      ...(experiment === undefined ? {} : { experimentStatus: experiment.status }),
      experimentDecision: decision,
      ...(variantKey === undefined ? {} : { assignedVariantKey: variantKey }),
      piiScanBlocked,
      wouldShow,
      reasons,
      ...(wouldShow ? { projectedPromo: projected } : {}),
    };
  });
  if (promoKey !== undefined && promos.length === 0) {
    promos.push({
      promoKey,
      kind: kind ?? "promo_bar",
      found: false,
      tenantActive,
      enabled: false,
      experimentDecision: "no_experiment",
      piiScanBlocked: false,
      wouldShow: false,
      reasons: ["promo_not_found"],
    });
  }
  return safe({ tenantId, tenantActive, recordsExposure: false, promos });
}

type AdminContext = Context<AdminEnv>;

async function readBody<S extends z.ZodType<{ tenantId: string }>>(
  c: AdminContext,
  schema: S,
): Promise<{ ok: true; value: z.output<S> } | { ok: false; response: Response }> {
  const raw = parseJsonBody(await c.req.text());
  const parsed = schema.safeParse(
    raw.ok ? withDefaultAdminTenant(c.var.admin, raw.value) : undefined,
  );
  if (!raw.ok || !parsed.success) {
    return {
      ok: false,
      response: c.json(
        {
          error: "invalid_request",
          issues: raw.ok && !parsed.success ? zodIssues(parsed.error) : [],
        },
        400,
      ),
    };
  }
  if (!canAdminTenant(c.var.admin, parsed.data.tenantId))
    return { ok: false, response: c.json({ error: "forbidden_tenant" }, 403) };
  return { ok: true, value: parsed.data };
}

export function debugRoutes(deps: DebugDeps): Hono<AdminEnv> {
  const app = new Hono<AdminEnv>();
  app.post("/trace-offer", async (c) => {
    const body = await readBody(c, TraceOfferBodySchema);
    if (!body.ok) return body.response;
    const { status, body: result } = await traceOffer(deps, body.value);
    return c.json(result, status);
  });
  app.post("/trace-promo", async (c) => {
    const body = await readBody(c, TracePromoBodySchema);
    if (!body.ok) return body.response;
    const { status, body: result } = await tracePromo(deps, body.value);
    return c.json(result, status);
  });
  return app;
}
