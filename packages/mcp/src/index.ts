import {
  AttributeBindingSchema,
  EvaluationMetadataSchema,
  ProductSignalFields,
  CartTransformBundle,
  QuantityBreakTiers,
  ExperimentNotFoundError,
  ExperimentSchema,
  PromotionGuardrailError,
  promoteExperimentWinner,
  type ProfileExperiment,
  SampleSizeSchema,
  promotionPlan,
  applyProfile,
  canonicalCompactJson,
  ConfigConflictError,
  ConfigValidationError,
  ConvertProfileSchema,
  exportProfile,
  LineAttributeSchema,
  parseConvertProfile,
  planProfile,
  RulesetSchema,
  scanForSecretsOrPii,
  TenantNotFoundError,
  type ApplyProfileResult,
  type ExportProfileResult,
  type PlanProfileResult,
  type ConvertProfile,
  type ProfileRuleset,
} from "@archwayai/convert-config";
import { isValidUuid, withTenantTransaction } from "@archwayai/convert-db";
import {
  computeSampleSizeWasm,
  getSharedConvertKernelWasm,
  type SampleSizeResult,
  evaluateRuleset,
  type EvaluationContext,
  type EvaluationResult,
} from "@archwayai/convert-rules-engine";
import { createHash } from "node:crypto";
import type pg from "pg";
import { z } from "zod";

export interface ServerOptions {
  readonly pool: pg.Pool;
  readonly actor: string;
  readonly allowedTenantIds: readonly string[];
  readonly switchRole?: boolean | undefined;
}
interface Tenant {
  tenantId: string;
}
type VersionOrDigest =
  | { expectedVersion: number; expectedDigest?: string | undefined }
  | { expectedVersion?: number | undefined; expectedDigest: string };
/** Legacy `convert_config_apply` guard: a version and/or digest, never a config.v1 revision. */
type Precondition = VersionOrDigest & { expectedRevision?: undefined };
/** A live apply carries `confirm: true` and the `planHash` that `convert_config_plan` returned for the reviewed plan. */
type Confirmation =
  | { dryRun: true; confirm?: boolean | undefined; planHash?: string | undefined }
  | { dryRun?: false | undefined; confirm: true; planHash: string };
/** `convert_promote_winner` also accepts a config.v1 revision, checked under the tenant lock. */
type PromotionPrecondition =
  | (VersionOrDigest & { expectedRevision?: string | undefined })
  | {
      expectedRevision: string;
      expectedVersion?: number | undefined;
      expectedDigest?: string | undefined;
    };
type Preview =
  { rulesetKey: string; ruleset?: undefined } | { ruleset: ProfileRuleset; rulesetKey?: undefined };
export interface SurveySummary {
  total: number;
  options: { optionKey: string; count: number; percentage: number }[];
}
type DraftResult = PlanProfileResult & { draftProfile: ConvertProfile };
interface Tools {
  convert_draft_bundle: [
    z.input<typeof draftBundle>,
    DraftResult & { bundleManifest: Omit<z.output<typeof draftBundle>, "tenantId"> },
  ];
  convert_draft_experiment: [
    z.input<typeof draftExperiment>,
    DraftResult & { experiment: ProfileExperiment; sampleSize: SampleSizeResult },
  ];
  convert_promote_winner: [
    Tenant & { experimentKey: string; winnerVariantKey: string } & PromotionPrecondition,
    Awaited<ReturnType<typeof promoteExperimentWinner>>,
  ];
  convert_sample_size: [z.input<typeof SampleSizeSchema>, SampleSizeResult];
  convert_promote_winner_plan: [
    Tenant & { experimentKey: string; winnerVariantKey?: string },
    NonNullable<Awaited<ReturnType<typeof promotionPlan>>>,
  ];
  convert_config_export: [Tenant, ExportProfileResult];
  convert_config_plan: [
    Tenant & { profile: ConvertProfile },
    PlanProfileResult & { planHash: string },
  ];
  convert_config_apply: [
    Tenant & { profile: ConvertProfile } & Precondition & Confirmation,
    ApplyProfileResult,
  ];
  convert_rules_preview: [Tenant & EvaluationContext & Preview, EvaluationResult];
  convert_survey_summary: [Tenant & { surveyKey: string }, SurveySummary];
}
export type ToolName = keyof Tools;
export type ToolInput<N extends ToolName> = Tools[N][0];
export type ToolOutput<N extends ToolName> = Tools[N][1];

export interface ProfileIssue {
  path: string;
  code: "unrecognized_keys" | "secret_detected" | "pii_detected" | "invalid";
  message: string;
}
export type ToolErrorDetails =
  | ({ error: "guardrails_not_met" } & Pick<
      PromotionGuardrailError,
      "guardrailReasons" | "srmWarning" | "srmPValue" | "bayesianWinProbability"
    >)
  | { error: "config_conflict"; actualVersion: number; actualDigest: string }
  | { error: "plan_hash_mismatch" }
  | { error: "invalid_profile"; issues: ProfileIssue[] };

export class ToolError extends Error {
  readonly status: number;
  readonly data: { status: number } & Partial<ToolErrorDetails>;
  constructor(status: number, message: string, details?: ToolErrorDetails) {
    super(message);
    this.status = status;
    this.data = { status, ...details };
  }
}
function invalid() {
  return new ToolError(400, "Invalid tool arguments");
}
function parse<S extends z.ZodType>(schema: S, raw: unknown): z.output<S> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw invalid();
  return parsed.data;
}
const redacted = (value: string) => (scanForSecretsOrPii(value).length ? "[redacted]" : value);
function issue(entry: string): ProfileIssue {
  const split = entry.indexOf(": ");
  if (split < 0) return { path: "$", code: "invalid", message: redacted(entry) };
  const message = entry.slice(split + 2);
  const code = message.startsWith("Unrecognized key")
    ? "unrecognized_keys"
    : message.includes("secret")
      ? "secret_detected"
      : message.includes("PII detected")
        ? "pii_detected"
        : "invalid";
  return { path: redacted(entry.slice(0, split)), code, message: redacted(message) };
}
function sanitize(error: unknown) {
  if (error instanceof ToolError) return error;
  if (error instanceof ExperimentNotFoundError) return new ToolError(404, "Experiment not found");
  if (error instanceof PromotionGuardrailError) {
    const { guardrailReasons, srmWarning, srmPValue, bayesianWinProbability } = error;
    return new ToolError(409, "Promotion guardrails not met", {
      error: "guardrails_not_met",
      guardrailReasons,
      srmWarning,
      srmPValue,
      bayesianWinProbability,
    });
  }
  if (error instanceof ConfigConflictError)
    return new ToolError(409, "Config conflict", {
      error: "config_conflict",
      actualVersion: error.actualVersion,
      actualDigest: error.actualDigest,
    });
  if (error instanceof ConfigValidationError)
    return new ToolError(400, "Invalid profile", {
      error: "invalid_profile",
      issues: error.errors.map(issue),
    });
  if (error instanceof TenantNotFoundError) return new ToolError(404, "Tenant not found");
  return new ToolError(500, "Tool execution failed");
}

const uuid = z.string().refine(isValidUuid).toLowerCase();
const tenant = z.looseObject({ tenantId: uuid });
const key = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,127}$/);
const cartValue = z.string().min(1).max(256);
const ids = (max: number) => z.array(cartValue).max(max);
const ratio = z.number().min(0).max(1);
const MAX_MCP_PAYLOAD_BYTES = 512 * 1024;
const UNSAFE_PLAIN_TEXT_RE = /[<>\p{Cc}\p{Cf}\u2028\u2029]/u;
const safePlainText = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((v) => v.trim().length > 0 && !UNSAFE_PLAIN_TEXT_RE.test(v));

const mcpProductSignalFields = {
  ...ProductSignalFields,
  metafields: ProductSignalFields.metafields.unwrap().max(20).optional(),
};
const context = {
  metadata: EvaluationMetadataSchema.optional(),
  cart: z.strictObject({
    currencyCode: z.string().regex(/^[A-Z]{3}$/),
    subtotalCents: z.int().nonnegative(),
    lines: z
      .array(
        z.strictObject({
          ...mcpProductSignalFields,
          lineId: cartValue,
          productId: cartValue,
          variantId: cartValue,
          sku: cartValue.optional(),
          quantity: z.int().positive().max(10_000),
          unitPriceCents: z.int().nonnegative(),
          collectionIds: ids(100).optional(),
          tags: ids(250).optional(),
          attributes: z.array(LineAttributeSchema).max(50).optional(),
        }),
      )
      .max(250),
  }),
  customer: z
    .strictObject({
      tags: ids(250).optional(),
      isSubscriber: z.boolean().optional(),
      orderCount: z.int().nonnegative().optional(),
    })
    .optional(),
  countryCode: z
    .string()
    .regex(/^[A-Z]{2}$/)
    .optional(),
  utm: z
    .strictObject({
      utm_source: cartValue.optional(),
      utm_medium: cartValue.optional(),
      utm_campaign: cartValue.optional(),
      utm_term: cartValue.optional(),
      utm_content: cartValue.optional(),
      ref: cartValue.optional(),
      path: z.string().max(2048).optional(),
    })
    .optional(),
  catalog: z
    .array(
      z.strictObject({
        productId: cartValue,
        variantId: cartValue,
        ...mcpProductSignalFields,
        priceCents: z.int().nonnegative(),
        collectionIds: ids(100),
        available: z.boolean(),
        bestsellerRank: z.int().nonnegative().optional(),
        manualOrder: z.int().optional(),
      }),
    )
    .max(500)
    .optional(),
  copurchaseEdges: z
    .array(
      z.strictObject({
        sourceProductId: cartValue,
        targetProductId: cartValue,
        targetVariantId: cartValue,
        cooccurrenceCount: z.int().nonnegative(),
        support: ratio,
        confidence: ratio,
        lift: z.number().nonnegative(),
      }),
    )
    .max(1000)
    .optional(),
};
const request = z.strictObject({
  jsonrpc: z.literal("2.0"),
  id: z
    .union([z.string().refine((value) => scanForSecretsOrPii(value).length === 0), z.int()])
    .optional(),
  method: z.string(),
  params: z.unknown().optional(),
});
const call = z.strictObject({ name: z.string(), arguments: z.unknown() });
const list = z.strictObject({ cursor: z.string().optional() });

function tool<S extends z.ZodType, R>(
  description: string,
  schema: S,
  run: (args: z.output<S>) => Promise<R>,
  advertised: z.ZodType = schema,
) {
  return {
    description,
    inputSchema: z.toJSONSchema(advertised, { io: "input" }) as Record<string, unknown>,
    execute: (raw: unknown) => run(parse(schema, raw)),
  };
}
const guard = {
  expectedVersion: z.int().nonnegative().optional(),
  expectedDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
};
const guarded = (a: {
  expectedVersion?: number | undefined;
  expectedDigest?: string | undefined;
}) => a.expectedVersion !== undefined || a.expectedDigest !== undefined;
/** Promotion also accepts a config.v1 revision, which `promoteExperimentWinner` verifies under the tenant lock. */
const promoteGuard = {
  ...guard,
  expectedRevision: z
    .string()
    .regex(/^cfg_[0-9a-f]{16}$/)
    .optional(),
};
const promoteGuarded = (
  a: { expectedRevision?: string | undefined } & Parameters<typeof guarded>[0],
) => a.expectedRevision !== undefined || guarded(a);
const PlanHash = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const confirmation = {
  dryRun: z.boolean().optional(),
  confirm: z.boolean().optional(),
  planHash: PlanHash.optional(),
};
const confirmed = (a: {
  dryRun?: boolean | undefined;
  confirm?: boolean | undefined;
  planHash?: string | undefined;
}) => a.dryRun === true || (a.confirm === true && a.planHash !== undefined);
/** Binds the reviewed plan to the exact base it was computed against, so a changed config never matches. */
function planHashOf(plan: PlanProfileResult): string {
  const { tenantId, currentVersion, currentDigest, plan: changes } = plan;
  const canonical = canonicalCompactJson({
    tenantId,
    currentVersion,
    currentDigest,
    plan: changes,
  });
  return `sha256:${createHash("sha256").update(canonical, "utf8").digest("hex")}`;
}

function validProfile(profile: unknown) {
  const parsed = parseConvertProfile(profile);
  if (!parsed.ok) throw new ConfigValidationError(parsed.errors);
  return parsed.value;
}

async function sampleSize({ input }: z.output<typeof SampleSizeSchema>) {
  try {
    return computeSampleSizeWasm(await getSharedConvertKernelWasm(), input);
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message.includes("Sample size exceeds safe integer range") ||
        error.message.includes("Invalid sample size parameters"))
    )
      throw invalid();
    throw error;
  }
}

const draftBundle = z
  .strictObject({
    tenantId: uuid,
    blockKey: key,
    surface: z.enum(["cart", "checkout", "post_purchase"]),
    slot: key,
    heading: safePlainText(120),
    ctaLabel: safePlainText(40).optional(),
    bundleType: z.enum(["quantity_break", "lines_merge", "line_expand"]),
    quantityBreakTiers: QuantityBreakTiers.min(1).optional(),
    cartTransformBundle: CartTransformBundle.optional(),
    currencyCode: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .optional(),
    rulesetKey: key.optional(),
    variantIds: ids(24).min(1).optional(),
    attributeBinding: AttributeBindingSchema.optional(),
  })
  .refine(({ bundleType, quantityBreakTiers, cartTransformBundle }) =>
    bundleType === "quantity_break"
      ? quantityBreakTiers !== undefined && cartTransformBundle === undefined
      : !quantityBreakTiers && cartTransformBundle?.type === bundleType,
  )
  // Cart Transform never runs on a post-purchase changeset, so post-purchase drafts take quantity breaks only.
  .refine(
    ({ surface, bundleType, currencyCode }) =>
      surface !== "post_purchase" ||
      (bundleType === "quantity_break" && currencyCode === undefined),
  )
  .refine(({ surface, variantIds, rulesetKey }) => {
    if (surface === "checkout" && variantIds && variantIds.length > 3) return false;
    if ((surface === "cart" || surface === "checkout") && !rulesetKey && !variantIds?.length)
      return false;
    return true;
  });

function bundleProfile(
  profile: ConvertProfile,
  input: Omit<z.output<typeof draftBundle>, "tenantId">,
) {
  const {
    blockKey,
    surface,
    slot,
    heading,
    ctaLabel = "Add to cart",
    variantIds,
    rulesetKey,
    quantityBreakTiers,
    cartTransformBundle,
    currencyCode,
    attributeBinding,
  } = input;
  const targetBlockType =
    surface === "cart"
      ? "smart_cart_cross_sell"
      : surface === "checkout"
        ? "upsell_offer"
        : "post_purchase_funnel";
  const existing = profile.blocks.find((b) => b.key === blockKey);
  if (existing && (existing.surface !== surface || existing.blockType !== targetBlockType)) {
    throw new ToolError(
      409,
      "Cannot overwrite existing block with a different surface or blockType",
    );
  }
  const base = {
    key: blockKey,
    surface,
    slot,
    ...(existing ? { displayOrder: existing.displayOrder, enabled: existing.enabled } : {}),
  };
  const existingBindings =
    existing &&
    (existing.blockType === "upsell_offer" || existing.blockType === "smart_cart_cross_sell")
      ? {
          ...(existing.flowBindings ? { flowBindings: existing.flowBindings } : {}),
          ...(existing.blockType === "upsell_offer" && existing.customAttributes
            ? { customAttributes: existing.customAttributes }
            : {}),
          ...(existing.blockType === "upsell_offer" && existing.experimentKey
            ? { experimentKey: existing.experimentKey }
            : {}),
        }
      : {};
  const offer = {
    heading,
    ...(attributeBinding && { attributeBinding }),
    ...(quantityBreakTiers && { quantityBreakTiers }),
    ...(cartTransformBundle && { cartTransformBundles: [cartTransformBundle] }),
    ...(currencyCode && { currencyCode }),
  };
  let rulesets = profile.rulesets;
  let block;
  switch (surface) {
    case "cart": {
      // Cart cross-sells source variants from rulesets, never inline IDs.
      let source = rulesetKey;
      if (variantIds) {
        const generatedId = `bundle_${blockKey}`;
        if (generatedId.length > 128 || rulesetKey || rulesets.some((r) => r.id === generatedId))
          throw invalid();
        source = generatedId;
        rulesets = [
          ...rulesets,
          parse(RulesetSchema, {
            id: source,
            name: heading,
            rules: [],
            fallbackAction: { type: "static_variants", variantIds },
          }),
        ];
      }
      block = {
        ...base,
        ...existingBindings,
        blockType: "smart_cart_cross_sell",
        ...offer,
        ctaLabel,
        rulesetKey: source,
      };
      break;
    }
    case "checkout":
      block = {
        ...base,
        ...existingBindings,
        blockType: "upsell_offer",
        ...offer,
        ctaLabel,
        rulesetKey,
        variantIds,
      };
      break;
    case "post_purchase": {
      if (variantIds && variantIds.length > 1) throw invalid();
      const variantId =
        variantIds?.[0] ?? (rulesetKey ? undefined : cartTransformBundle?.parentVariantId);
      block = {
        ...base,
        blockType: "post_purchase_funnel",
        steps: [{ stepKey: blockKey, ...offer, rulesetKey, variantId }],
      };
      break;
    }
  }
  return validProfile({
    ...profile,
    rulesets,
    blocks: [...profile.blocks.filter((b) => b.key !== blockKey), block],
  });
}

const { tenantId: _sampleTenant, ...sampleFields } = SampleSizeSchema.in.shape;
const experimentFields = ExperimentSchema.shape;
const draftExperiment = z.strictObject({
  tenantId: uuid,
  experimentKey: key,
  name: experimentFields.name,
  surface: experimentFields.surface,
  slot: experimentFields.slot,
  variants: experimentFields.variants.optional(),
  guardrails: experimentFields.guardrails,
  sampleSize: z.strictObject(sampleFields),
});

export function createConvertMcpServer({
  pool,
  actor,
  allowedTenantIds,
  switchRole,
}: ServerOptions) {
  const trimmed = actor.trim();
  if (!trimmed || trimmed.length > 128 || scanForSecretsOrPii(trimmed).length)
    throw new Error("actor must be an opaque non-empty identifier of at most 128 characters");
  if (!allowedTenantIds.length || !allowedTenantIds.every(isValidUuid))
    throw new Error("allowedTenantIds must be a non-empty list of canonical UUIDs");
  const allowed = new Set(allowedTenantIds.map((value) => value.toLowerCase()));
  const tx = { switchRole };
  const base = tenant.strict();
  const desired = base.extend({ profile: z.unknown() });
  const advertised = base.extend({ profile: ConvertProfileSchema });
  async function planDraft(current: ExportProfileResult, draftProfile: ConvertProfile) {
    const plan = await planProfile(pool, current.tenantId, draftProfile, tx);
    if (plan.currentVersion !== current.version || plan.currentDigest !== current.digest)
      throw new ConfigConflictError({
        message: "Configuration changed while drafting",
        actualVersion: plan.currentVersion,
        actualDigest: plan.currentDigest,
      });
    return { ...plan, draftProfile };
  }
  const registry = {
    convert_config_export: tool(
      "Export the tenant's current profile and revision.",
      base,
      ({ tenantId }) => exportProfile(pool, tenantId, tx),
    ),
    convert_config_plan: tool(
      "Preview profile changes without writing.",
      desired,
      async ({ tenantId, profile }) => {
        const plan = await planProfile(pool, tenantId, validProfile(profile), tx);
        return { ...plan, planHash: planHashOf(plan) };
      },
      advertised,
    ),
    convert_config_apply: tool(
      "Apply a profile with an expected version or digest. A live apply needs confirm: true and the planHash from convert_config_plan; dryRun: true only previews.",
      desired
        .extend({ ...guard, ...confirmation })
        .refine(guarded)
        .refine(confirmed),
      async ({ tenantId, profile, expectedVersion, expectedDigest, dryRun, planHash }) => {
        const valid = validProfile(profile);
        const options = { ...tx, actor: trimmed };
        if (dryRun === true) {
          return applyProfile(pool, tenantId, valid, {
            ...options,
            expectedVersion,
            expectedDigest,
            dryRun: true,
          });
        }
        const plan = await planProfile(pool, tenantId, valid, tx);
        if (
          (expectedVersion !== undefined && expectedVersion !== plan.currentVersion) ||
          (expectedDigest !== undefined && expectedDigest !== plan.currentDigest)
        ) {
          throw new ConfigConflictError({
            message: "Configuration changed",
            actualVersion: plan.currentVersion,
            actualDigest: plan.currentDigest,
          });
        }
        if (planHashOf(plan) !== planHash) {
          throw new ToolError(409, "Plan hash mismatch", { error: "plan_hash_mismatch" });
        }
        // Pinned to the reviewed base: a concurrent change between plan and write is a conflict, never applied.
        return applyProfile(pool, tenantId, valid, {
          ...options,
          expectedVersion: plan.currentVersion,
          expectedDigest: plan.currentDigest,
        });
      },
      advertised
        .extend({ ...guard, ...confirmation })
        .refine(guarded)
        .refine(confirmed),
    ),
    convert_rules_preview: tool(
      "Evaluate a stored rulesetKey or draft ruleset against a synthetic cart and optional context.",
      base
        .extend({
          ...context,
          rulesetKey: key.optional(),
          ruleset: RulesetSchema.optional(),
        })
        .refine((a) => (a.rulesetKey === undefined) !== (a.ruleset === undefined)),
      async ({ tenantId, rulesetKey, ruleset: draft, ...evaluation }) => {
        const ruleset =
          draft ??
          (await exportProfile(pool, tenantId, tx)).profile.rulesets.find(
            (r) => r.id === rulesetKey,
          );
        if (!ruleset) throw new ToolError(404, "Ruleset not found");
        return evaluateRuleset(ruleset, evaluation);
      },
    ),
    convert_sample_size: tool(
      "Plan exposure counts using exactly one relative or absolute minimum detectable effect.",
      SampleSizeSchema,
      sampleSize,
    ),
    convert_draft_bundle: tool(
      "Draft a bundle block and preview configuration changes without writing.",
      draftBundle,
      async ({ tenantId, ...bundleManifest }) => {
        const current = await exportProfile(pool, tenantId, tx);
        const draft = bundleProfile(current.profile, bundleManifest);
        return { ...(await planDraft(current, draft)), bundleManifest };
      },
    ),
    convert_draft_experiment: tool(
      "Draft an experiment and estimate sample size without writing. Multi-arm estimates compare control with the smallest active treatment.",
      draftExperiment,
      async ({ tenantId, experimentKey, sampleSize: options, ...definition }) => {
        const experiment = parse(ExperimentSchema, {
          ...definition,
          key: experimentKey,
          variants: definition.variants ?? [
            { variantKey: "control", weight: 50, isHoldout: true },
            { variantKey: "treatment", weight: 50 },
          ],
        });
        const active = experiment.variants.filter((v) => v.weight > 0);
        const control = active.find((v) => v.isHoldout) ?? active[0];
        if (!control || active.length < 2) throw invalid();
        if ((options.controlWeight === undefined) !== (options.treatmentWeight === undefined))
          throw invalid();
        const minTreatmentWeight = Math.min(
          ...active.filter((v) => v !== control).map((v) => v.weight),
        );
        const controlWeight = options.controlWeight ?? control.weight;
        const treatmentWeight = options.treatmentWeight ?? minTreatmentWeight;
        const rawSample = await sampleSize(
          parse(SampleSizeSchema, {
            tenantId,
            ...options,
            controlWeight,
            treatmentWeight,
          }),
        );
        let sample = rawSample;
        if (active.length > 2 && options.controlWeight === undefined) {
          const totalWeight = active.reduce((sum, v) => sum + v.weight, 0);
          const totalExposures = Math.ceil(
            Math.max(
              (rawSample.controlExposures * totalWeight) / control.weight,
              (rawSample.treatmentExposures * totalWeight) / minTreatmentWeight,
            ),
          );
          sample = {
            ...rawSample,
            totalExposures,
            ...(options.dailyTraffic !== undefined
              ? { estimatedDays: Math.ceil(totalExposures / options.dailyTraffic) }
              : {}),
          };
        }
        const current = await exportProfile(pool, tenantId, tx);
        const { experiments } = current.profile;
        if (experiments.some((e) => e.key === experimentKey && e.status !== "draft"))
          throw new ToolError(409, "Cannot overwrite a non-draft experiment");
        const draft = validProfile({
          ...current.profile,
          experiments: [...experiments.filter((e) => e.key !== experimentKey), experiment],
        });
        return { ...(await planDraft(current, draft)), experiment, sampleSize: sample };
      },
    ),
    convert_promote_winner: tool(
      "Conclude an experiment after live guardrail checks, with an expected version or digest.",
      base
        .extend({ experimentKey: key, winnerVariantKey: key, ...promoteGuard })
        .refine(promoteGuarded),
      ({ tenantId, ...options }) =>
        promoteExperimentWinner(pool, tenantId, { ...tx, ...options, actor: trimmed }),
    ),
    convert_promote_winner_plan: tool(
      "Check 30-day promotion guardrails, Bayesian win probability and sample ratio mismatch without writing.",
      base.extend({ experimentKey: key, winnerVariantKey: key.optional() }),
      async ({ tenantId, experimentKey, winnerVariantKey }) => {
        const kernel = await getSharedConvertKernelWasm();
        const plan = await withTenantTransaction(
          pool,
          tenantId,
          (client) => promotionPlan(client, kernel, tenantId, experimentKey),
          { ...tx, readOnly: true, isolationLevel: "repeatable read" },
        );
        if (!plan) throw new ToolError(404, "Experiment not found");
        if (!winnerVariantKey) return plan;
        const treatments = plan.treatments.filter(
          (t) => t.treatmentVariantKey === winnerVariantKey,
        );
        if (!treatments.length) throw invalid();
        return { ...plan, treatments };
      },
    ),
    convert_survey_summary: tool(
      "Count responses by option for a survey.",
      base.extend({ surveyKey: key }),
      ({ tenantId, surveyKey }) =>
        withTenantTransaction(
          pool,
          tenantId,
          async (client) => {
            const found = await client.query("select 1 from convert.tenants where tenant_id = $1", [
              tenantId,
            ]);
            if (!found.rowCount) throw new TenantNotFoundError(tenantId);
            const {
              rows: [totals],
            } = await client.query<{ total: number }>(
              `select count(*)::int as total
                 from convert.survey_responses
                where tenant_id = $1 and survey_key = $2`,
              [tenantId, surveyKey],
            );
            const { rows } = await client.query<{ optionKey: string; count: string }>(
              `select option_key as "optionKey", count(*) as count
                 from convert.survey_responses
                 cross join lateral unnest(
                   case when cardinality(selected_option_keys) > 0 then selected_option_keys
                        else array[selected_option_key] end
                 ) as selected(option_key)
                where tenant_id = $1 and survey_key = $2
                group by option_key
                order by option_key`,
              [tenantId, surveyKey],
            );
            const total = totals?.total ?? 0;
            return {
              total,
              options: rows.map((row) => ({
                optionKey: key.parse(row.optionKey),
                count: Number(row.count),
                percentage: total > 0 ? Math.round((Number(row.count) / total) * 1000) / 10 : 0,
              })),
            };
          },
          { ...tx, isolationLevel: "repeatable read", readOnly: true },
        ),
    ),
  } satisfies {
    [N in ToolName]: {
      execute: (raw: unknown) => Promise<ToolOutput<N>>;
      description: string;
      inputSchema: unknown;
    };
  };

  async function execute(name: string, raw: unknown) {
    try {
      if (!Object.hasOwn(registry, name)) throw invalid();
      if (
        raw !== undefined &&
        Buffer.byteLength(JSON.stringify(raw) ?? "", "utf8") > MAX_MCP_PAYLOAD_BYTES
      )
        throw invalid();
      const args = parse(tenant, raw);
      if (!allowed.has(args.tenantId)) throw new ToolError(403, "Tenant access denied");
      if (scanForSecretsOrPii(args).length) throw invalid();
      const result = await registry[name as ToolName].execute(args);
      if (scanForSecretsOrPii(result).length) throw new ToolError(500, "Unsafe tool output");
      return result;
    } catch (error) {
      throw sanitize(error);
    }
  }
  function callTool<N extends ToolName>(name: N, args: ToolInput<N>): Promise<ToolOutput<N>> {
    return execute(name, args) as Promise<ToolOutput<N>>;
  }

  async function dispatch(raw: unknown) {
    const parsed = request.safeParse(raw);
    const jsonrpc = "2.0" as const;
    if (!parsed.success)
      return { jsonrpc, id: null, error: { code: -32600, message: "Invalid request" } };
    const { id, method, params } = parsed.data;
    if (id === undefined) return;
    try {
      if (method === "tools/list") {
        parse(list, params === undefined ? {} : params);
        const tools = Object.entries(registry).map(([name, { description, inputSchema }]) => ({
          name,
          description,
          inputSchema,
        }));
        return { jsonrpc, id, result: { tools } };
      }
      if (method !== "tools/call")
        return { jsonrpc, id, error: { code: -32601, message: "Method not found" } };
      const input = parse(call, params);
      const structuredContent = await execute(input.name, input.arguments);
      return {
        jsonrpc,
        id,
        result: {
          structuredContent,
          content: [{ type: "text", text: JSON.stringify(structuredContent) }],
        },
      };
    } catch (error) {
      const { status, message, data } = sanitize(error);
      const code =
        ({ 400: -32602, 403: -32003, 404: -32004, 409: -32009 } as Record<number, number>)[
          status
        ] ?? -32603;
      return { jsonrpc, id, error: { code, message, data } };
    }
  }
  return { dispatch, callTool };
}
