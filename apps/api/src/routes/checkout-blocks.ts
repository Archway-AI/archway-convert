import {
  COALESCE_MIN_BUDGET_MS,
  createActiveTenantCache,
  liveEdges,
  loadActiveWorkspace,
  needsCopurchaseEdges,
  readConsistently,
  readLiveEdgesCoalesced,
  sameRevision,
  type ActiveTenantCache,
  type LiveEdgesRead,
  withSnapshotCache,
  type ExperimentRow,
  type SurveyDefinition,
  type SnapshotDeps,
  type TenantSnapshotCache,
  type WorkspaceSnapshot,
} from "../cache.ts";
import { createHash } from "node:crypto";
import type { ProfileBlock } from "@archwayai/convert-config";
import {
  withTenantTransaction,
  type DbClient,
  type TenantRevisionRow,
} from "@archwayai/convert-db";
import {
  createConvertEvent,
  hashCartToken,
  recordExposuresBatchDetailed,
  type CatalogVariant,
  type ExposureRecord,
  type ConvertHostPort,
  type Secret,
} from "@archwayai/convert-host";
import {
  assignExperimentBucket,
  evaluateRuleset,
  type BucketAssignment,
  type CopurchaseEdge,
  type EvaluationContext,
  type RankedCandidate,
  type Ruleset,
} from "@archwayai/convert-rules-engine";
import { Hono, type Context } from "hono";
import type pg from "pg";
import {
  CHECKOUT_BLOCKS_CONTRACT,
  CheckoutBlockEventSchema,
  COMMERCE_IDENTIFIER_RE,
  COMMERCE_MAX_CUSTOM_ATTRIBUTES,
  COMMERCE_VARIANT_ID_RE,
  CommerceRenderRequestSchema,
  KeySchema,
  MAX_RENDER_BUDGET_MS,
  MAX_OFFER_TITLE,
  MAX_UPSELL_OFFERS,
  parseDecimalMoneyToMinorUnits,
  RenderRequestSchema,
  zodIssues,
  type CheckoutBlock,
  type CheckoutBlocksResponse,
  type CommerceBlockType,
  type CommerceContentBlock,
  type CommerceExperimentMetadata,
  type ExperimentTag,
  type RenderRequest,
  type UpsellOffer,
} from "../contract.ts";
import { resolveOfferBinding } from "../offer-binding.ts";
import { parseJsonBody } from "../json.ts";
import {
  OTHER_OPTION_KEY,
  recordImpressionsMultiOrderBatch,
  type OrderImpressionItem,
} from "./surveys.ts";
import type { CommerceSignedEnv, SignedEnv } from "../signature.ts";
import { verifySessionOrder } from "../order-verification.ts";

export interface RenderDeps extends SnapshotDeps {
  readonly now?: (() => Date) | undefined;
  readonly pool: pg.Pool;
  readonly hostPort: ConvertHostPort;
  readonly subjectHashKey: Secret;
  /** Clamped to [1, 800] ms. */
  readonly renderTimeoutMs?: number | undefined;
  /** Shared with the app so snapshot invalidation and tenant lifecycle events clear it; defaults to a private one. */
  readonly activeTenants?: ActiveTenantCache | undefined;
}

type UpsellBlock = Extract<ProfileBlock, { blockType: "upsell_offer" }>;
type SurveyCardBlock = Extract<ProfileBlock, { blockType: "survey_card" }>;
type Assigned = Extract<BucketAssignment, { assigned: true }>;

/** Candidates per upsell block whose availability is checked before the block is cut to its offer limit. */
const CANDIDATE_POOL_SIZE = 12;

export class RenderDeadlineError extends Error {
  constructor() {
    super("render deadline exceeded");
    this.name = "RenderDeadlineError";
  }
}

/**
 * Decides, synchronously, whether a render fails open or commits its exposures. The deadline may abort only a
 * `pending` render; the commit path flips `pending` to `committing` immediately before COMMIT. So a committed
 * exposure always returns its rendered blocks, and a fail-open response never leaves a committed exposure.
 */
export class RenderLatch {
  private state: "pending" | "aborted" | "committing" = "pending";

  get aborted(): boolean {
    return this.state === "aborted";
  }

  /** The deadline side. True when it won: the caller must fail open. */
  abort(): boolean {
    if (this.state !== "pending") {
      return false;
    }
    this.state = "aborted";
    return true;
  }

  /** The commit side. Throws (rolling the transaction back) when the deadline already won. */
  beginCommit(): void {
    if (this.state === "aborted") {
      throw new RenderDeadlineError();
    }
    this.state = "committing";
  }
}

interface SurveyRow extends SurveyDefinition {
  readonly answered: boolean;
}

/** Everything a render reads from Postgres. */
interface Snapshot {
  /** The workspace's `snapshot_revision`: request data read later must have been read at this same revision. */
  readonly revision: string;
  readonly blocks: readonly ProfileBlock[];
  readonly knownBlockKeys: Readonly<Record<string, true>>;
  readonly experiments: readonly ExperimentRow[];
  readonly rulesets: ReadonlyMap<string, Ruleset>;
  readonly productIds: readonly string[];
  readonly edges: readonly CopurchaseEdge[];
  /** False until a shown upsell block's edgeless evaluation proves it needs edges (see `needsCopurchaseEdges`). */
  readonly edgesLoaded: boolean;
  readonly surveys: ReadonlyMap<string, SurveyRow>;
  /**
   * The order's `survey_responses` were read. Neither a survey submission nor a co-purchase edge update bumps
   * `snapshot_revision`, so edges read later could be newer than the answers: such a render reads both again, together.
   */
  readonly queriedSurveyAnswers: boolean;
}

export interface ExperimentState {
  readonly row: ExperimentRow;
  readonly assignment: BucketAssignment;
}

interface UpsellPlan {
  readonly kind: "upsell";
  readonly block: UpsellBlock;
  readonly tag: ExperimentTag | undefined;
  readonly pool: readonly BoundCandidate[];
  /** Its edgeless evaluation matched a co-purchase rule or fallback, so the plan must be redone with live edges. */
  readonly needsEdges: boolean;
}

type Planned = { readonly kind: "ready"; readonly block: CheckoutBlock } | UpsellPlan;

export function experimentKeyOf(block: ProfileBlock): string | undefined {
  return block.blockType === "upsell_offer" || block.blockType === "control_holdout"
    ? block.experimentKey
    : undefined;
}

/** Only a running experiment records exposures or tags what it renders; a concluded one just shows its winner. */
const isRunning = (state: ExperimentState): state is ExperimentState & { assignment: Assigned } =>
  state.row.status === "running" && state.assignment.assigned;

function tagOf(assignment: Assigned): ExperimentTag {
  return {
    experimentId: assignment.experimentId,
    variantKey: assignment.variantKey,
    sourceApp: "archway-convert",
  };
}

/**
 * Which experiment-bound block a subject sees: the block the assigned variant names, otherwise the holdout block for a
 * holdout variant and the treatment blocks for any other variant. An unassigned experiment shows its treatment blocks
 * untagged and never a holdout.
 */
export function visibility(
  block: ProfileBlock,
  state: ExperimentState | undefined,
): { readonly show: boolean; readonly tag?: ExperimentTag } {
  if (experimentKeyOf(block) === undefined) {
    return { show: true };
  }
  if (!state || !state.assignment.assigned) {
    return { show: block.blockType !== "control_holdout" };
  }
  const assignment = state.assignment;
  const variant = state.row.variants_json.find((v) => v.variantKey === assignment.variantKey);
  const show =
    variant?.blockKey !== undefined
      ? variant.blockKey === block.key
      : (block.blockType === "control_holdout") === assignment.isHoldout;
  return show && isRunning(state) ? { show, tag: tagOf(assignment) } : { show };
}

function remainingBudgetMs(deadlineAt: number): number {
  const remaining = Math.ceil(deadlineAt - Date.now());
  if (remaining <= 0) {
    throw new RenderDeadlineError();
  }
  return remaining;
}

type InternalRenderRequest = Omit<RenderRequest, "countryCode"> & {
  readonly countryCode?: string | undefined;
  /** Renders without recording exposures or survey impressions. */
  readonly readOnly?: boolean | undefined;
};

function readEdges(
  deps: RenderDeps,
  req: InternalRenderRequest,
  productIds: readonly string[],
  deadlineAt: number,
): Promise<LiveEdgesRead> {
  return readLiveEdgesCoalesced(
    deps.pool,
    req.tenantId,
    productIds,
    deps.snapshotCache,
    remainingBudgetMs(deadlineAt),
  );
}

/** The slot's blocks, their experiments, rulesets and targeted survey definitions, all from one workspace. */
function slotView(
  workspace: WorkspaceSnapshot,
  req: InternalRenderRequest,
  productIds: readonly string[],
) {
  const blocks = workspace.blocksBySlot[req.slot] ?? [];
  const experimentKeys = new Set(blocks.map(experimentKeyOf));
  const rulesets = new Map<string, Ruleset>();
  const surveyKeys = new Set<string>();
  for (const block of blocks) {
    if (block.blockType === "survey_card") surveyKeys.add(block.surveyKey);
    if (block.blockType === "upsell_offer" && block.rulesetKey) {
      const definition = workspace.rulesetsByKey[block.rulesetKey];
      if (definition) rulesets.set(block.rulesetKey, definition);
    }
  }
  const definitions = workspace.surveys.filter(
    (q) =>
      surveyKeys.has(q.key) &&
      (!q.target_product_ids.length ||
        q.target_product_ids.some((id) => productIds.includes(id))) &&
      (!q.target_countries.length ||
        (req.countryCode && q.target_countries.includes(req.countryCode))),
  );
  return { blocks, experimentKeys, rulesets, definitions };
}

function toSnapshot(
  workspace: WorkspaceSnapshot,
  view: ReturnType<typeof slotView>,
  productIds: readonly string[],
  answered: ReadonlySet<string> | undefined,
  edges: readonly CopurchaseEdge[] | undefined,
): Snapshot {
  return {
    revision: workspace.revision,
    blocks: view.blocks,
    knownBlockKeys: workspace.knownBlockKeys,
    experiments: workspace.experiments.filter((e) => view.experimentKeys.has(e.key)),
    rulesets: view.rulesets,
    productIds,
    edges: edges ?? [],
    edgesLoaded: edges !== undefined,
    surveys: new Map(
      view.definitions.map((q) => [q.key, { ...q, answered: answered?.has(q.key) ?? false }]),
    ),
    queriedSurveyAnswers: answered !== undefined,
  };
}

/**
 * The order's answered survey keys and the tenant row, read by one statement: the tenant is left-joined to the answers
 * so the caller can tell whether they belong with the workspace it loaded, at no extra round-trip.
 */
async function queryAnswered(
  client: DbClient,
  tenantId: string,
  orderId: string,
  surveyKeys: readonly string[],
): Promise<{ readonly answered: ReadonlySet<string>; readonly tenant: TenantRevisionRow | null }> {
  const { rows } = await client.query<TenantRevisionRow & { survey_key: string | null }>(
    `select t.status, t.config_version, t.snapshot_revision, r.survey_key
     from convert.tenants t
     left join convert.survey_responses r
       on r.tenant_id = t.tenant_id and r.order_id = $2 and r.survey_key = any($3::text[])
     where t.tenant_id = $1`,
    [tenantId, orderId, surveyKeys],
  );
  return {
    answered: new Set(rows.flatMap((row) => (row.survey_key === null ? [] : [row.survey_key]))),
    tenant: rows[0] ?? null,
  };
}

/**
 * The fallback when a later read showed the configuration changed after the workspace was loaded: the workspace, the
 * order's survey answers and (when a slot ruleset can use them) the cart's co-purchase edges, in one repeatable-read
 * snapshot. The render then evaluates a state that existed. Null when the tenant is no longer active.
 */
async function loadConsistentSnapshot(
  deps: RenderDeps,
  req: InternalRenderRequest,
  productIds: readonly string[],
  deadlineAt: number,
): Promise<Snapshot | null> {
  const read = await readConsistently(
    deps.pool,
    req.tenantId,
    deps.snapshotCache,
    deps.telemetry,
    remainingBudgetMs(deadlineAt),
    async (client, workspace) => {
      const view = slotView(workspace, req, productIds);
      const answered =
        req.orderId !== undefined && view.definitions.length > 0
          ? (
              await queryAnswered(
                client,
                req.tenantId,
                req.orderId,
                view.definitions.map((q) => q.key),
              )
            ).answered
          : undefined;
      const edges = await liveEdges(
        client,
        req.tenantId,
        [...productIds],
        [...view.rulesets.values()],
      );
      return toSnapshot(workspace, view, productIds, answered, edges);
    },
  );
  return read?.data ?? null;
}

async function loadSnapshot(
  deps: RenderDeps,
  req: InternalRenderRequest,
  deadlineAt: number,
): Promise<Snapshot | null> {
  const productIds = [...new Set(req.cartLines.map((line) => line.productId))];
  const workspace = await loadActiveWorkspace(
    deps.pool,
    req.tenantId,
    deps.snapshotCache,
    deps.telemetry,
    { statementTimeoutMs: remainingBudgetMs(deadlineAt) },
  );
  if (!workspace) return null;
  const view = slotView(workspace, req, productIds);
  const orderId = req.orderId;
  // Edges are never read here: plan() evaluates edgeless first and asks for them only when a shown block needs them.
  if (orderId === undefined || view.definitions.length === 0) {
    return toSnapshot(workspace, view, productIds, undefined, undefined);
  }
  const { answered, tenant } = await withTenantTransaction(
    deps.pool,
    req.tenantId,
    (client) =>
      queryAnswered(
        client,
        req.tenantId,
        orderId,
        view.definitions.map((q) => q.key),
      ),
    { readOnly: true, statementTimeoutMs: remainingBudgetMs(deadlineAt) },
  );
  if (tenant?.status !== "active") return null;
  if (!sameRevision(workspace, tenant))
    return loadConsistentSnapshot(deps, req, productIds, deadlineAt);
  return toSnapshot(workspace, view, productIds, answered, undefined);
}

function assignExperiments(
  deps: RenderDeps,
  req: InternalRenderRequest,
  rows: readonly ExperimentRow[],
): Map<string, ExperimentState> {
  const states = new Map<string, ExperimentState>();
  for (const row of rows) {
    // Bucketing keys on the experiment key, which survives config re-applies that recreate the row.
    const assignment = assignExperimentBucket({
      tenantSecret: deps.subjectHashKey.reveal(),
      tenantId: req.tenantId,
      subjectToken: req.cartToken,
      experiment: {
        experimentId: row.key,
        status: row.status,
        variants: row.variants_json,
        ...(row.winner_variant_key !== null ? { winnerVariantKey: row.winner_variant_key } : {}),
      },
    });
    states.set(row.key, { row, assignment });
  }
  return states;
}

type BoundCandidate = Omit<RankedCandidate, "attributeBinding" | "customAttributes"> &
  Pick<UpsellOffer, "attributeBinding" | "configuratorFlowKey" | "customAttributes">;

/** The deduplicated, not-in-cart candidates of an upsell block, bounded to the availability pool. */
function candidatePool(
  block: UpsellBlock,
  snapshot: Snapshot,
  context: EvaluationContext,
  inCart: ReadonlySet<string>,
  triggerLineId: string | undefined,
): { readonly pool: BoundCandidate[]; readonly needsEdges: boolean } {
  let ranked: readonly RankedCandidate[];
  let needsEdges = false;
  const ruleset =
    block.rulesetKey === undefined ? undefined : snapshot.rulesets.get(block.rulesetKey);
  if (block.rulesetKey !== undefined) {
    const result = ruleset ? evaluateRuleset(ruleset, context) : undefined;
    ranked = result?.candidates ?? [];
    needsEdges =
      !snapshot.edgesLoaded &&
      ruleset !== undefined &&
      result !== undefined &&
      snapshot.productIds.length > 0 &&
      needsCopurchaseEdges(ruleset, result);
  } else {
    ranked = (block.variantIds ?? []).map((variantId, i) => ({
      variantId,
      sourceRuleId: "__block__",
      actionType: "static_variants" as const,
      score: 1 / (i + 1),
      customAttributes: [],
    }));
  }
  const seen = new Set<string>();
  const pool: BoundCandidate[] = [];
  for (const candidate of ranked) {
    if (inCart.has(candidate.variantId) || seen.has(candidate.variantId)) continue;
    const resolved = resolveOfferBinding(
      context.cart.lines,
      candidate,
      block,
      ruleset,
      triggerLineId,
    );
    if (!resolved) continue;
    seen.add(candidate.variantId);
    pool.push({ ...candidate, ...resolved, attributeBinding: resolved.attributeBinding });
    if (pool.length === CANDIDATE_POOL_SIZE) break;
  }
  return { pool, needsEdges };
}

const ascii = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function surveyCard(
  block: SurveyCardBlock,
  survey: SurveyRow | undefined,
  req: InternalRenderRequest,
): CheckoutBlock | null {
  if (
    !survey ||
    survey.answered ||
    req.orderTags?.some((tag) => survey.exclude_order_tags.includes(tag)) ||
    (survey.skip_returning_customers && (req.customer?.orderCount ?? 0) > 1)
  ) {
    return null;
  }
  let options = survey.options_json;
  if (survey.randomize_options) {
    const seed = `${block.surveyKey}\0${req.cartToken}`;
    options = survey.options_json
      .map((option) => ({
        option,
        rank: createHash("sha256").update(`${seed}\0${option.key}`).digest("hex"),
      }))
      .toSorted((a, b) => ascii(a.rank, b.rank))
      .map((ranked) => ranked.option);
  }
  return {
    type: "survey_card",
    blockKey: block.key,
    surveyKey: block.surveyKey,
    prompt: survey.prompt,
    questionType: survey.question_type,
    ...(survey.question_type === "multi_response" && survey.max_selections !== null
      ? { maxSelections: survey.max_selections }
      : {}),
    options: options.map((o) => ({ key: o.key, label: o.label })),
    allowOther: survey.allow_other,
    ...(survey.other_label !== null ? { otherLabel: survey.other_label } : {}),
  };
}

/** Phase 2a (pure): which blocks show, and each upsell block's candidate pool. */
function plan(
  req: InternalRenderRequest,
  snapshot: Snapshot,
  experiments: ReadonlyMap<string, ExperimentState>,
  nowIso: string,
): Planned[] {
  const context: EvaluationContext = {
    nowIso,
    metadata: req.metadata,
    cartAttributes: req.cartAttributes,
    appliedDiscountCodes: req.appliedDiscountCodes,
    cart: {
      currencyCode: req.currencyCode,
      subtotalCents: req.subtotalCents,
      lines: req.cartLines,
    },
    ...(req.countryCode !== undefined ? { countryCode: req.countryCode } : {}),
    copurchaseEdges: snapshot.edges,
    ...(req.customer !== undefined ? { customer: req.customer } : {}),
    ...(req.utm !== undefined ? { utm: req.utm } : {}),
  };
  const inCart = new Set(req.cartLines.map((line) => line.variantId));
  const planned: Planned[] = [];
  for (const block of snapshot.blocks) {
    const experimentKey = experimentKeyOf(block);
    const view = visibility(
      block,
      experimentKey === undefined ? undefined : experiments.get(experimentKey),
    );
    if (!view.show) continue;
    switch (block.blockType) {
      case "upsell_offer":
        planned.push({
          kind: "upsell",
          block,
          tag: view.tag,
          ...candidatePool(block, snapshot, context, inCart, req.triggerLineId),
        });
        break;
      case "survey_card": {
        const card = surveyCard(block, snapshot.surveys.get(block.surveyKey), req);
        if (card) planned.push({ kind: "ready", block: card });
        break;
      }
      case "callout_banner":
        planned.push({
          kind: "ready",
          block: {
            type: "callout_banner",
            blockKey: block.key,
            tone: block.tone,
            title: block.title,
            body: block.body,
          },
        });
        break;
      case "control_holdout":
        if (view.tag) {
          planned.push({
            kind: "ready",
            block: { type: "control_holdout", blockKey: block.key, experiment: view.tag },
          });
        }
        break;
      default:
        break;
    }
  }
  return planned;
}

/**
 * Phase 2b: one catalog lookup for every upsell candidate in the slot, bounded by the render's abort signal.
 * Undefined when the host could not answer: offers then render bare rather than not at all.
 */
async function resolveCatalog(
  deps: RenderDeps,
  req: InternalRenderRequest,
  planned: readonly Planned[],
  signal: AbortSignal,
): Promise<ReadonlyMap<string, CatalogVariant> | undefined> {
  const variantIds = [
    ...new Set(planned.flatMap((p) => (p.kind === "upsell" ? p.pool.map((c) => c.variantId) : []))),
  ];
  if (variantIds.length === 0) {
    return new Map();
  }
  try {
    const resolved = await deps.hostPort.resolveCatalogVariants({
      tenantId: req.tenantId,
      variantIds,
      signal,
    });
    return new Map(resolved.map((v) => [v.variantId, v]));
  } catch (error) {
    if (signal.aborted) {
      throw error;
    }
    deps.telemetry?.recordFailOpen({ component: "host_port", reason: "catalog_error" });
    return undefined;
  }
}

/** Long catalog titles are cut, not rejected, so one title never costs the shopper the whole block. */
function boundedTitle(title: string): string {
  return title.length <= MAX_OFFER_TITLE ? title : [...title].slice(0, MAX_OFFER_TITLE).join("");
}

function upsellBlock(
  upsell: UpsellPlan,
  catalog: ReadonlyMap<string, CatalogVariant> | undefined,
): CheckoutBlock | null {
  const { block } = upsell;
  // Availability first, then the cut: an unavailable top pick never costs the shopper an offer slot.
  const available =
    catalog === undefined
      ? upsell.pool
      : upsell.pool.filter((c) => catalog.get(c.variantId)?.available === true);
  const offers = available
    .slice(0, Math.min(block.maxItems, MAX_UPSELL_OFFERS))
    .map((candidate): UpsellOffer => {
      const variant = catalog?.get(candidate.variantId);
      return {
        variantId: candidate.variantId,
        ...(variant
          ? {
              productId: variant.productId,
              title: boundedTitle(variant.title),
              priceCents: variant.priceCents,
              currencyCode: variant.currencyCode,
            }
          : {}),
        ...(candidate.copyOverride ? { copyOverride: candidate.copyOverride } : {}),
        ...(candidate.badge !== undefined ? { badge: candidate.badge } : {}),
        ...(candidate.discountPercent !== undefined
          ? { discountPercent: candidate.discountPercent }
          : {}),
        ...(candidate.upgradeFromVariantId !== undefined
          ? { upgradeFromVariantId: candidate.upgradeFromVariantId }
          : {}),
        ...(candidate.priceDeltaCents !== undefined
          ? { priceDeltaCents: candidate.priceDeltaCents }
          : {}),
        customAttributes: candidate.customAttributes,
        ...(candidate.attributeBinding && { attributeBinding: candidate.attributeBinding }),
        ...(candidate.configuratorFlowKey && {
          configuratorFlowKey: candidate.configuratorFlowKey,
        }),
      };
    });
  if (offers.length === 0) {
    return null;
  }
  const effectiveCopy = offers.find((offer) => offer.copyOverride)?.copyOverride;
  return {
    type: "upsell_offer",
    blockKey: block.key,
    heading: effectiveCopy?.heading ?? block.heading,
    ctaLabel: effectiveCopy?.ctaLabel ?? block.ctaLabel,
    ...(effectiveCopy ? { copyOverride: effectiveCopy } : {}),
    ...(effectiveCopy?.subheading ? { subheading: effectiveCopy.subheading } : {}),
    ...(effectiveCopy?.badge ? { badge: effectiveCopy.badge } : {}),
    offers,
    ...(block.flowBindings && { flowBindings: block.flowBindings }),
    ...(upsell.tag ? { experiment: upsell.tag } : {}),
  };
}

/** Which committed exposure a dedup entry stands for. */
export interface ExposureDedupKey {
  readonly tenantId: string;
  /** The workspace `snapshot_revision` the exposure was rendered under. */
  readonly revision: string;
  /** The experiment row's id: a recreated experiment (re-apply, redact and reinstall) gets a new one. */
  readonly experimentId: string | null;
  readonly experimentKey: string;
  readonly exposureHash: string;
}

/** Default lifetime of a dedup entry: a bound on staleness when an invalidation never reaches this process. */
export const EXPOSURE_DEDUP_TTL_MS = 60_000;

/**
 * Exposures recorded (and committed) recently, so a repeat render of one cart skips its no-op write. Entries are keyed
 * by workspace revision and experiment id as well as (tenant, experiment, subject), so an exposure deleted by a redact
 * and recreated under a new revision or experiment row can never match an old entry, even in a process that missed
 * the lifecycle webhook. Entries also expire after `ttlMs`.
 */
export class ExposureDedupCache {
  private readonly entries = new Map<
    string,
    { readonly tenantId: string; readonly hasOrderId: boolean; readonly expiresAt: number }
  >();

  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly nowMs: () => number;

  constructor(
    maxEntries = 50_000,
    {
      ttlMs = EXPOSURE_DEDUP_TTL_MS,
      nowMs = Date.now,
    }: { ttlMs?: number; nowMs?: () => number } = {},
  ) {
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
    this.nowMs = nowMs;
  }

  private static keyOf(key: ExposureDedupKey): string {
    return [
      key.tenantId,
      key.revision,
      key.experimentId ?? "",
      key.experimentKey,
      key.exposureHash,
    ].join("\0");
  }

  /** Undefined unless this exposure committed within the TTL under the same revision and experiment row. */
  get(key: ExposureDedupKey) {
    const id = ExposureDedupCache.keyOf(key);
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    this.entries.delete(id);
    if (entry.expiresAt <= this.nowMs()) return undefined;
    this.entries.set(id, entry);
    return entry;
  }

  /** Call only after the exposure's transaction committed. */
  remember(key: ExposureDedupKey, hasOrderId: boolean) {
    const id = ExposureDedupCache.keyOf(key);
    const prior = this.entries.get(id);
    const now = this.nowMs();
    this.entries.delete(id);
    if (this.entries.size >= this.maxEntries) {
      this.entries.delete(this.entries.keys().next().value!);
    }
    this.entries.set(id, {
      tenantId: key.tenantId,
      hasOrderId: hasOrderId || (prior !== undefined && prior.expiresAt > now && prior.hasOrderId),
      expiresAt: now + this.ttlMs,
    });
  }

  invalidateTenant(tenantId: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.tenantId === tenantId) this.entries.delete(key);
    }
  }

  clear(): void {
    this.entries.clear();
  }
}

const dedupCaches = new WeakMap<TenantSnapshotCache<WorkspaceSnapshot>, ExposureDedupCache>();

/** One dedup cache per snapshot cache, emptied whenever that cache invalidates a tenant or clears. */
export function exposureDedupFor(
  cache: RenderDeps["snapshotCache"],
): ExposureDedupCache | undefined {
  if (!cache) return undefined;
  let dedup = dedupCaches.get(cache);
  if (!dedup) {
    const created = new ExposureDedupCache();
    cache.onInvalidate((tenantId) =>
      tenantId === null ? created.clear() : created.invalidateTenant(tenantId),
    );
    dedupCaches.set(cache, created);
    dedup = created;
  }
  return dedup;
}

/** One render's Phase 3 writes, waiting for its turn in the tenant's group commit. */
interface ViewWrite {
  readonly exposures: readonly ExposureRecord[];
  readonly impressions: readonly OrderImpressionItem[];
  readonly deadlineAt: number;
  readonly latch: RenderLatch;
  readonly resolve: (newExposures: ReadonlySet<string>) => void;
  readonly reject: (error: unknown) => void;
}

export const MAX_EXPOSURE_BATCH_SIZE = 128;

/** Thrown from `beforeCommit` when a batched render timed out: the batch rolls back and its survivors retry. */
class BatchRetrySurvivorsError extends Error {}

interface TenantWriteQueue {
  readonly queued: ViewWrite[];
  flushing: boolean;
}

const writeQueues = new WeakMap<pg.Pool, Map<string, TenantWriteQueue>>();

/**
 * Commits a batch of renders' writes in one transaction. Timed-out renders are dropped before it starts, and one
 * that times out while it runs rolls the whole batch back before any latch commits, so the survivors retry without
 * it. Every latch flips to committing in the same synchronous step that decides to COMMIT. A batch that fails for any
 * other reason retries each render alone, so one bad render never fails its peers. Never rejects.
 */
async function flushViews(pool: pg.Pool, tenantId: string, batch: readonly ViewWrite[]) {
  let pending = batch;
  for (;;) {
    const now = Date.now();
    pending = pending.filter((item) => {
      if (!item.latch.aborted && now < item.deadlineAt) return true;
      item.latch.abort();
      item.reject(new RenderDeadlineError());
      return false;
    });
    if (pending.length === 0) return;
    const statementTimeoutMs = Math.min(...pending.map((item) => Math.ceil(item.deadlineAt - now)));
    const live = pending;
    try {
      const inserted = await withTenantTransaction(
        pool,
        tenantId,
        async (client) => {
          const rows = await recordExposuresBatchDetailed(
            client,
            tenantId,
            live.flatMap((item) => item.exposures),
          );
          const impressions = live.flatMap((item) => item.impressions);
          // Only count cards returned to the buyer. A failed insert must not roll back experiment exposures.
          if (impressions.length > 0) {
            await client.query("savepoint impressions; set local lock_timeout = '20ms'");
            try {
              await recordImpressionsMultiOrderBatch(client, tenantId, impressions);
            } catch {
              await client.query("rollback to savepoint impressions");
            }
          }
          return rows;
        },
        {
          statementTimeoutMs,
          beforeCommit: () => {
            // The deadline itself decides, not its timer: a stalled event loop can run this continuation before the
            // timer callback fires. An overdue render is aborted here, synchronously, so it fails open and the
            // transaction rolls back; the loop above then rejects it and retries only its survivors.
            const committingAt = Date.now();
            let expired = false;
            for (const item of live) {
              if (item.latch.aborted || committingAt >= item.deadlineAt) {
                item.latch.abort();
                expired = true;
              }
            }
            if (expired) throw new BatchRetrySurvivorsError();
            for (const item of live) item.latch.beginCommit();
          },
        },
      );
      // A pair rendered twice in one batch is new only for the render that listed it first.
      const owners = new Map<string, number>();
      live.forEach((item, index) => {
        for (const e of item.exposures) {
          const key = `${e.experimentKey}\0${e.exposureHash}`;
          if (!owners.has(key)) owners.set(key, index);
        }
      });
      const perItem = live.map(() => new Set<string>());
      for (const row of inserted) {
        const owner = owners.get(`${row.experimentKey}\0${row.exposureHash}`);
        if (owner !== undefined) perItem[owner]!.add(row.experimentKey);
      }
      live.forEach((item, index) => item.resolve(perItem[index]!));
      return;
    } catch (error) {
      if (error instanceof BatchRetrySurvivorsError) continue;
      if (live.length === 1) {
        live[0]!.reject(error);
        return;
      }
      await Promise.all(live.map((item) => flushViews(pool, tenantId, [item])));
      return;
    }
  }
}

async function drainWrites(
  pool: pg.Pool,
  tenants: Map<string, TenantWriteQueue>,
  tenantId: string,
  queue: TenantWriteQueue,
) {
  queue.flushing = true;
  try {
    while (queue.queued.length > 0) {
      await flushViews(pool, tenantId, queue.queued.splice(0, MAX_EXPOSURE_BATCH_SIZE));
    }
  } finally {
    queue.flushing = false;
    if (tenants.get(tenantId) === queue && queue.queued.length === 0) tenants.delete(tenantId);
  }
}

/**
 * Durably commits one render's exposures and impressions before resolving with the experiment keys it exposed first.
 * Group commit per (pool, tenant): an idle tenant writes at once; renders arriving while a write is in flight share
 * the next transaction. A render with under 50 ms left writes alone so it never holds up, or rolls back, a batch.
 */
function writeViews(
  pool: pg.Pool,
  tenantId: string,
  write: Omit<ViewWrite, "resolve" | "reject">,
): Promise<ReadonlySet<string>> {
  return new Promise((resolve, reject) => {
    const item: ViewWrite = { ...write, resolve, reject };
    if (remainingBudgetMs(write.deadlineAt) < COALESCE_MIN_BUDGET_MS) {
      void flushViews(pool, tenantId, [item]);
      return;
    }
    let tenants = writeQueues.get(pool);
    if (!tenants) {
      tenants = new Map();
      writeQueues.set(pool, tenants);
    }
    let queue = tenants.get(tenantId);
    if (!queue) {
      queue = { queued: [], flushing: false };
      tenants.set(tenantId, queue);
    }
    queue.queued.push(item);
    if (!queue.flushing) void drainWrites(pool, tenants, tenantId, queue);
  });
}

/**
 * Phase 3: the render's exposures and survey impressions, committed before it returns. Both arms record an exposure
 * whether or not the treatment had offers to show (intent to treat). Returns the experiment keys first exposed now.
 */
async function recordViews(
  blocks: readonly CheckoutBlock[],
  snapshot: Snapshot,
  deps: RenderDeps,
  req: InternalRenderRequest,
  experiments: ReadonlyMap<string, ExperimentState>,
  deadlineAt: number,
  latch: RenderLatch,
): Promise<ReadonlySet<string>> {
  if (req.readOnly) return new Set();
  const running = [...experiments.values()].filter(isRunning);
  const orderId = req.orderId;
  const impressions: OrderImpressionItem[] =
    orderId === undefined
      ? []
      : blocks.flatMap((block) => {
          if (block.type !== "survey_card") return [];
          const surface = snapshot.blocks.find((b) => b.key === block.blockKey)?.surface;
          return surface === "thank_you" || surface === "order_status"
            ? [{ orderId, surveyKey: block.surveyKey, slot: req.slot, surface }]
            : [];
        });
  if (running.length === 0 && impressions.length === 0) {
    return new Set();
  }
  if (latch.aborted) {
    throw new RenderDeadlineError();
  }
  // Skipping the write never extends the budget: a render past its deadline fails open either way.
  remainingBudgetMs(deadlineAt);
  const dedup = exposureDedupFor(deps.snapshotCache);
  // A repeat render whose exposures all committed (with any order id it carries) would write nothing new.
  if (
    dedup &&
    impressions.length === 0 &&
    running.every(({ row, assignment }) => {
      const seen = dedup.get({
        tenantId: req.tenantId,
        revision: snapshot.revision,
        experimentId: row.experiment_id,
        experimentKey: row.key,
        exposureHash: assignment.exposureHash,
      });
      return seen !== undefined && (seen.hasOrderId || orderId === undefined);
    })
  ) {
    return new Set();
  }
  const cartTokenHash = hashCartToken(deps.subjectHashKey, req.tenantId, req.cartToken);
  const exposures = running.map(({ row, assignment }): ExposureRecord => ({
    experimentKey: row.key,
    experimentId: row.experiment_id,
    variantKey: assignment.variantKey,
    isHoldout: assignment.isHoldout,
    exposureHash: assignment.exposureHash,
    cartTokenHash,
    orderId: orderId ?? null,
    surface: row.surface,
    slot: req.slot,
    currencyCode: req.currencyCode,
    subtotalCents: req.subtotalCents,
  }));
  const epoch = deps.snapshotCache ? deps.snapshotCache.epoch(req.tenantId) : undefined;
  const inserted = await writeViews(deps.pool, req.tenantId, {
    exposures,
    impressions,
    deadlineAt,
    latch,
  });
  // Committed. An invalidation since the write began may have removed these rows, so it is not remembered then.
  if (dedup && deps.snapshotCache && deps.snapshotCache.epoch(req.tenantId) === epoch) {
    for (const e of exposures)
      dedup.remember(
        {
          tenantId: req.tenantId,
          revision: snapshot.revision,
          experimentId: e.experimentId,
          experimentKey: e.experimentKey,
          exposureHash: e.exposureHash,
        },
        e.orderId !== null,
      );
  }
  return inserted;
}

interface Rendered {
  readonly blocks: CheckoutBlock[];
  readonly newExposures: ReadonlySet<string>;
  readonly commerceEncoded?: string | undefined;
}

/** Where a CHECKOUTBLOCKS1B render lands on the Commerce page and which content types that page can render. */
interface CommercePlacement {
  readonly acceptedTypes: ReadonlySet<CommerceBlockType> | undefined;
  readonly placementId: string | undefined;
  /** From `/blocks/:blockKey`: binds the render to that block even when it is not in the slot. */
  readonly blockKey: string | undefined;
}

async function renderPhases(
  deps: RenderDeps,
  req: InternalRenderRequest,
  deadlineAt: number,
  signal: AbortSignal,
  latch: RenderLatch,
  commerce: CommercePlacement | undefined,
): Promise<Rendered> {
  let snapshot = await loadSnapshot(deps, req, deadlineAt);
  if (latch.aborted) {
    throw new RenderDeadlineError();
  }
  if (snapshot === null) {
    return { blocks: [], newExposures: new Set() };
  }
  let experiments = assignExperiments(deps, req, snapshot.experiments);
  const nowIso = (deps.now?.() ?? new Date()).toISOString();
  let planned = plan(req, snapshot, experiments, nowIso);
  if (planned.some((p) => p.kind === "upsell" && p.needsEdges)) {
    // Answers already read must not meet edges read later (see `Snapshot.queriedSurveyAnswers`): such a render re-reads
    // the workspace, answers and edges in one snapshot. Every other render takes the coalesced edge read.
    let consistentRead = snapshot.queriedSurveyAnswers;
    if (!consistentRead) {
      const live = await readEdges(deps, req, snapshot.productIds, deadlineAt);
      if (latch.aborted) {
        throw new RenderDeadlineError();
      }
      // The edges' own statement saw the tenant row: a pause since the workspace probe fails closed, and a
      // configuration change re-reads everything in one snapshot instead of mixing old blocks with new edges.
      if (live.tenant?.status !== "active") {
        return { blocks: [], newExposures: new Set() };
      }
      if (sameRevision(snapshot, live.tenant)) {
        snapshot = { ...snapshot, edges: live.edges, edgesLoaded: true };
      } else {
        consistentRead = true;
      }
    }
    if (consistentRead) {
      const consistent = await loadConsistentSnapshot(deps, req, snapshot.productIds, deadlineAt);
      if (latch.aborted) {
        throw new RenderDeadlineError();
      }
      if (consistent === null) {
        return { blocks: [], newExposures: new Set() };
      }
      snapshot = consistent;
      experiments = assignExperiments(deps, req, snapshot.experiments);
    }
    planned = plan(req, snapshot, experiments, nowIso);
  }
  const catalog = await resolveCatalog(deps, req, planned, signal);
  const allBlocks = planned.flatMap((p) => {
    if (p.kind === "ready") return [p.block];
    const upsell = upsellBlock(p, catalog);
    return upsell ? [upsell] : [];
  });

  if (commerce) {
    const baseBlocks = new Map(snapshot.blocks.map((b) => [b.key, b]));
    // A placement naming any configured block stays bound to it, even when that block is disabled, answered or in
    // another slot: it then renders nothing rather than whichever sibling comes next in the slot.
    const targetBlockKey =
      commerce.blockKey ??
      (commerce.placementId !== undefined &&
      Object.hasOwn(snapshot.knownBlockKeys, commerce.placementId)
        ? commerce.placementId
        : undefined);
    const match = selectCommerceRenderMatch(
      allBlocks,
      req.slot,
      {
        acceptedTypes: commerce.acceptedTypes,
        hasOrderId: req.orderId !== undefined,
        targetBlockKey,
      },
      baseBlocks,
    );
    if (match === null) {
      // No deliverable Commerce block (or >16 KiB): skip exposure/impression writes so 204 leaves no phantom state.
      return { blocks: [], newExposures: new Set(), commerceEncoded: undefined };
    }
    const deliveredBlocks = [match.sourceBlock];
    const deliveredExpId =
      "experiment" in match.sourceBlock ? match.sourceBlock.experiment?.experimentId : undefined;
    const deliveredExperiments = new Map<string, ExperimentState>();
    if (deliveredExpId !== undefined) {
      const state = experiments.get(deliveredExpId);
      if (state) deliveredExperiments.set(deliveredExpId, state);
    }
    const newExposures = await recordViews(
      deliveredBlocks,
      snapshot,
      deps,
      req,
      deliveredExperiments,
      deadlineAt,
      latch,
    );
    return { blocks: deliveredBlocks, newExposures, commerceEncoded: match.encoded };
  }

  const newExposures = await recordViews(
    allBlocks,
    snapshot,
    deps,
    req,
    experiments,
    deadlineAt,
    latch,
  );
  return { blocks: allBlocks, newExposures };
}

/** Experiment-tagged views are emitted once per exposure; untagged blocks on every render. */
function emitViewed(deps: RenderDeps, req: InternalRenderRequest, rendered: Rendered): void {
  for (const block of rendered.blocks) {
    const experiment = "experiment" in block ? block.experiment : undefined;
    if (experiment && !rendered.newExposures.has(experiment.experimentId)) continue;
    // Analytics never delays or fails the render; an event that fails its own guard is dropped.
    try {
      const event = createConvertEvent({
        eventName: "checkout_block_viewed",
        tenantId: req.tenantId,
        properties: {
          blockKey: block.blockKey,
          blockType: block.type,
          slot: req.slot,
          currencyCode: req.currencyCode,
          subtotalCents: req.subtotalCents,
          ...(experiment
            ? {
                experimentKey: experiment.experimentId,
                variantKey: experiment.variantKey,
                holdout: block.type === "control_holdout",
              }
            : {}),
        },
      });
      deps.hostPort.emitAnalyticsEvent(event).catch(() => undefined);
    } catch {
      // Dropped.
    }
  }
}

function respond(
  req: InternalRenderRequest,
  blocks: CheckoutBlock[],
  failOpen: boolean,
): CheckoutBlocksResponse {
  return {
    contract: CHECKOUT_BLOCKS_CONTRACT,
    tenantId: req.tenantId,
    slot: req.slot,
    failOpen,
    blocks,
  };
}

/**
 * Renders within the budget or fails open with no blocks: checkout never waits past 800 ms and never sees a 500.
 * No transaction is open during host I/O, and the latch guarantees a fail-open render records no exposure.
 */
export async function renderCheckoutBlocks(
  deps: RenderDeps,
  req: RenderRequest,
): Promise<CheckoutBlocksResponse> {
  return renderCheckoutBlocksInternal(deps, req);
}

async function renderCheckoutBlocksInternal(
  deps: RenderDeps,
  req: InternalRenderRequest,
  commerce?: CommercePlacement,
): Promise<CheckoutBlocksResponse & { readonly commerceEncoded?: string | undefined }> {
  const budgetMs = Math.min(
    Math.max(deps.renderTimeoutMs ?? MAX_RENDER_BUDGET_MS, 1),
    MAX_RENDER_BUDGET_MS,
  );
  const deadlineAt = Date.now() + budgetMs;
  const latch = new RenderLatch();
  const controller = new AbortController();
  // The latch cannot gate telemetry: abort() returns false once a commit has begun, yet that failure is still a fail-open.
  let failOpenRecorded = false;
  const recordFailOpenOnce = (reason: "timeout" | "error"): void => {
    if (failOpenRecorded) return;
    failOpenRecorded = true;
    deps.telemetry?.recordFailOpen({ component: "checkout_render", reason });
  };
  const rendered = await new Promise<Rendered | null>((resolve) => {
    const timer = setTimeout(() => {
      if (latch.abort()) {
        recordFailOpenOnce("timeout");
        controller.abort();
        resolve(null);
      }
    }, budgetMs);
    renderPhases(deps, req, deadlineAt, controller.signal, latch, commerce).then(
      (result) => {
        clearTimeout(timer);
        resolve(latch.aborted ? null : result);
      },
      (error: unknown) => {
        clearTimeout(timer);
        recordFailOpenOnce(error instanceof RenderDeadlineError ? "timeout" : "error");
        resolve(null);
      },
    );
  });
  if (rendered === null) {
    return respond(req, [], true);
  }
  emitViewed(deps, req, rendered);
  return { ...respond(req, rendered.blocks, false), commerceEncoded: rendered.commerceEncoded };
}

const SESSION_ORDER_TIMEOUT_MS = 350;
const SESSION_ORDER_CACHE_TTL_MS = 30_000;
const SESSION_ORDER_CACHE_MAX_ENTRIES = 4_096;
const SESSION_WRITE_RENDERS = 16;
const SESSION_WRITE_WINDOW_MS = 10 * 60 * 1000;
const SESSION_WRITE_MAX_KEYS = 10_000;

/** Bounded map of expiring entries; when full, expired entries are swept and the oldest live entry is evicted. */
function expiringMap<V>(maxEntries: number) {
  const entries = new Map<string, { value: V; expiresAt: number }>();
  return {
    get(key: string, now: number): V | undefined {
      const entry = entries.get(key);
      if (entry === undefined) return undefined;
      if (entry.expiresAt > now) return entry.value;
      entries.delete(key);
      return undefined;
    },
    /** False when the map is full of live entries and `evict` is false. */
    set(key: string, value: V, expiresAt: number, now: number, evict: boolean): boolean {
      entries.delete(key);
      if (entries.size >= maxEntries) {
        for (const [k, entry] of entries) if (entry.expiresAt <= now) entries.delete(k);
      }
      if (entries.size >= maxEntries) {
        if (!evict) return false;
        entries.delete(entries.keys().next().value!);
      }
      entries.set(key, { value, expiresAt });
      return true;
    },
  };
}

/**
 * A Shopify checkout session proves the shop, not the cart or order it describes. Its inventory signals are dropped,
 * an `orderId` survives only once the host confirms it (cached briefly, bounded to 350 ms), and each session token
 * may record exposures and impressions on at most 16 renders per 10 minutes; later renders still render.
 */
function sessionRenderGuard(deps: RenderDeps) {
  const orders = expiringMap<boolean>(SESSION_ORDER_CACHE_MAX_ENTRIES);
  const writes = expiringMap<{ count: number }>(SESSION_WRITE_MAX_KEYS);
  const clock = () => (deps.now?.() ?? new Date()).getTime();

  async function orderVerified(req: RenderRequest, customerId: string | undefined) {
    const key = [req.tenantId, req.orderId, customerId ?? ""].join("\0");
    const cached = orders.get(key, clock());
    if (cached !== undefined) return cached;
    const check = await verifySessionOrder(deps, {
      tenantId: req.tenantId,
      orderId: req.orderId!,
      customerId,
      timeoutMs: SESSION_ORDER_TIMEOUT_MS,
    }).catch(() => undefined);
    if (check === undefined || (!check.ok && check.status === 503)) return false;
    const now = clock();
    orders.set(key, check.ok, now + SESSION_ORDER_CACHE_TTL_MS, now, true);
    return check.ok;
  }

  function mayWrite(tenantId: string, jti: string | undefined): boolean {
    if (jti === undefined) return false;
    const key = `${tenantId}\0${jti}`;
    const now = clock();
    const entry = writes.get(key, now);
    if (entry !== undefined) {
      if (entry.count >= SESSION_WRITE_RENDERS) return false;
      entry.count++;
      return true;
    }
    return writes.set(key, { count: 1 }, now + SESSION_WRITE_WINDOW_MS, now, false);
  }

  return async (c: Context<SignedEnv>, req: RenderRequest): Promise<InternalRenderRequest> => {
    if (c.get("authKind") !== "shopify_session") return req;
    const cartLines = req.cartLines.map(({ inventoryQuantity: _dropped, ...line }) => line);
    const { orderId, ...rest } = req;
    const keepOrder =
      orderId !== undefined && (await orderVerified(req, c.get("shopifySessionSub")));
    return {
      ...rest,
      cartLines,
      ...(keepOrder && { orderId }),
      readOnly: !mayWrite(req.tenantId, c.get("shopifySessionJti")),
    };
  };
}

export function checkoutBlocksRoutes(options: RenderDeps): Hono<SignedEnv> {
  const deps = withSnapshotCache(options);
  const activeTenants =
    options.activeTenants ?? createActiveTenantCache({ snapshotCache: deps.snapshotCache });
  const sessionGuard = sessionRenderGuard(deps);
  const app = new Hono<SignedEnv>();
  app.post("/render", async (c) => {
    const body = parseJsonBody(c.var.rawBody);
    const parsed = RenderRequestSchema.safeParse(body.ok ? body.value : undefined);
    if (!body.ok || !parsed.success) {
      return c.json(
        {
          error: "invalid_request",
          issues: body.ok && !parsed.success ? zodIssues(parsed.error) : [],
        },
        400,
      );
    }
    return c.json(
      await renderCheckoutBlocksInternal(deps, await sessionGuard(c, parsed.data)),
      200,
    );
  });
  app.post("/event", async (c) => {
    const body = parseJsonBody(c.var.rawBody);
    const parsed = CheckoutBlockEventSchema.safeParse(body.ok ? body.value : undefined);
    if (!body.ok || !parsed.success) {
      return c.json(
        {
          error: "invalid_request",
          issues: body.ok && !parsed.success ? zodIssues(parsed.error) : [],
        },
        400,
      );
    }
    const req = parsed.data;
    // Validate event envelope (including PII/secret checks on variantId) before touching DB or returning 200.
    let event: ReturnType<typeof createConvertEvent>;
    try {
      event = createConvertEvent({
        eventName: req.event === "view" ? "checkout_block_viewed" : "checkout_block_interacted",
        tenantId: req.tenantId,
        properties: {
          blockKey: req.blockKey,
          slot: req.slot,
          surface: req.surface,
          interaction: req.event,
          ...(req.variantId !== undefined ? { variantId: req.variantId } : {}),
        },
      });
    } catch {
      return c.json(
        { error: "invalid_request", issues: ["variantId: invalid event property"] },
        400,
      );
    }
    let active = activeTenants.isKnownActive(req.tenantId);
    if (!active) {
      // An invalidation while the read is in flight makes this generation stale, so the result is not cached.
      const generation = activeTenants.generation(req.tenantId);
      active = await withTenantTransaction(
        deps.pool,
        req.tenantId,
        async (client) => {
          const res = await client.query<{ status: string }>(
            "select status from convert.tenants where tenant_id = $1",
            [req.tenantId],
          );
          return res.rows[0]?.status === "active";
        },
        { readOnly: true, statementTimeoutMs: 500 },
      );
      if (active) activeTenants.markActive(req.tenantId, generation);
    }
    if (!active) return c.json({ error: "tenant_inactive" }, 403);
    deps.hostPort.emitAnalyticsEvent(event).catch(() => undefined);
    return c.json({ status: "recorded" }, 200);
  });
  return app;
}

const COMMERCE_MAX_RESPONSE_BYTES = 16_384;
const COMMERCE_MAX_INT64 = 9_223_372_036_854_775_807n;

/** C0, DEL, C1, LS, PS, and markup brackets. Format characters stay legal so emoji ZWJ sequences render. */
const DISALLOWED_PLAIN_CHAR_RE = /[\p{Cc}\u2028\u2029<>]/u;
/** Survey text also refuses invisible format characters: Bidi overrides, zero-width spaces, soft hyphens. */
const DISALLOWED_SURVEY_CHAR_RE = /\p{Cf}/u;
/**
 * An executable `javascript:` or `vbscript:` scheme even with nothing after the colon, an RFC 3986 scheme immediately
 * followed by a non-space (`https://x`, `sms:1`, `geo:1,2`), a protocol-relative `//host`, or a bare `www.` host:
 * survey copy never carries a link. Prose such as `Note: pick one` or `10:30` passes.
 */
const SURVEY_URL_RE = /(?:javascript|vbscript):|[a-z][a-z0-9+.-]{1,15}:\S|\/\/\S|\bwww\.\S/i;

function isCommerceIdentifier(value: string): boolean {
  return COMMERCE_IDENTIFIER_RE.test(value) && !Object.hasOwn(Object.prototype, value);
}

function toCommercePlain(value: string, limit: number): string | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0 || DISALLOWED_PLAIN_CHAR_RE.test(trimmed)) return undefined;
  if ([...trimmed].length > limit) return undefined;
  return trimmed;
}

function toCommerceSurveyText(value: string, limit: number): string | undefined {
  const plain = toCommercePlain(value, limit);
  if (plain === undefined || DISALLOWED_SURVEY_CHAR_RE.test(plain) || SURVEY_URL_RE.test(plain)) {
    return undefined;
  }
  return plain;
}

const COMMERCE_ARCHWAY_VARIANT_GID_RE =
  /^gid:\/\/archway\/ProductVariant\/([0-9A-Za-z][0-9A-Za-z_-]{0,63})$/;
const COMMERCE_NUMERIC_RE = /^[1-9]\d{0,18}$/;

function toCommerceVariantId(raw: string): string | undefined {
  const archway = COMMERCE_ARCHWAY_VARIANT_GID_RE.exec(raw);
  if (archway) {
    const id = archway[1]!;
    if (/^\d+$/.test(id) && !(COMMERCE_NUMERIC_RE.test(id) && BigInt(id) <= COMMERCE_MAX_INT64)) {
      return undefined;
    }
    return raw;
  }
  const match = COMMERCE_VARIANT_ID_RE.exec(raw);
  if (!match || BigInt(match[1]!) > COMMERCE_MAX_INT64) return undefined;
  return `gid://shopify/ProductVariant/${match[1]!}`;
}

function toCommerceExperiment(
  tag: ExperimentTag | undefined,
): CommerceExperimentMetadata | undefined {
  if (!tag) return undefined;
  if (!isCommerceIdentifier(tag.experimentId) || !isCommerceIdentifier(tag.variantKey)) {
    return undefined;
  }
  return { experimentId: tag.experimentId, variantKey: tag.variantKey };
}

interface CommerceRenderMatch {
  readonly content: CommerceContentBlock;
  readonly sourceBlock: CheckoutBlock;
  readonly encoded: string;
}

export interface CommerceRenderSelectOptions {
  /** Defaults to the v1.0 types: everything but `survey_card`. */
  readonly acceptedTypes?: ReadonlySet<CommerceBlockType> | undefined;
  readonly hasOrderId?: boolean | undefined;
  readonly targetBlockKey?: string | undefined;
}

const COMMERCE_V1_TYPES: ReadonlySet<CommerceBlockType> = new Set([
  "upsell_offer",
  "callout_banner",
  "control_holdout",
]);
const COMMERCE_SURVEY_SLOT = "thank_you_after_details";
const COMMERCE_MAX_SURVEY_OPTIONS = 20;

/**
 * Fails closed: a choice survey with fewer than two Commerce-safe named options is not delivered at all. With
 * `allowOther`, the `"other"` key belongs to the synthetic Other choice, so a configured `"other"` option is never
 * listed twice; its label stands in for a missing `otherLabel`.
 */
function toCommerceSurveyCard(
  block: Extract<CheckoutBlock, { type: "survey_card" }>,
): CommerceContentBlock | undefined {
  const prompt = toCommerceSurveyText(block.prompt, 200);
  if (!isCommerceIdentifier(block.surveyKey) || prompt === undefined) return undefined;
  const questionType = block.questionType ?? "single_choice";
  const card = { type: "survey_card", surveyKey: block.surveyKey, prompt, questionType } as const;
  if (questionType !== "single_choice" && questionType !== "multi_response") {
    return { ...card, submitLabel: "Submit" };
  }
  const allowOther = block.allowOther === true;
  let configuredOtherLabel: string | undefined;
  const options = new Map<string, string>();
  for (const option of block.options) {
    if (allowOther && option.key === OTHER_OPTION_KEY) {
      configuredOtherLabel ??= toCommerceSurveyText(option.label, 100);
      continue;
    }
    if (options.size === COMMERCE_MAX_SURVEY_OPTIONS) continue;
    const label = toCommerceSurveyText(option.label, 100);
    if (!isCommerceIdentifier(option.key) || label === undefined || options.has(option.key)) {
      continue;
    }
    options.set(option.key, label);
  }
  if (options.size < 2) return undefined;
  const choices = options.size + (allowOther ? 1 : 0);
  const max = block.maxSelections;
  const otherLabel = !allowOther
    ? undefined
    : block.otherLabel !== undefined
      ? toCommerceSurveyText(block.otherLabel, 100)
      : configuredOtherLabel;
  return {
    ...card,
    ...(questionType === "multi_response" &&
    max !== undefined &&
    Number.isInteger(max) &&
    max >= 1 &&
    max <= COMMERCE_MAX_SURVEY_OPTIONS
      ? { maxSelections: Math.min(max, choices) }
      : {}),
    options: [...options].map(([key, label]) => ({ key, label })),
    ...(allowOther ? { allowOther: true } : {}),
    ...(otherLabel !== undefined ? { otherLabel } : {}),
    submitLabel: "Submit",
  };
}

function selectCommerceRenderMatch(
  blocks: readonly CheckoutBlock[],
  slot: string,
  options: CommerceRenderSelectOptions = {},
  baseBlocks?: ReadonlyMap<string, ProfileBlock>,
): CommerceRenderMatch | null {
  const acceptedTypes = options.acceptedTypes ?? COMMERCE_V1_TYPES;
  for (const block of blocks) {
    if (!acceptedTypes.has(block.type)) continue;
    if (options.targetBlockKey !== undefined && block.blockKey !== options.targetBlockKey) continue;
    let content: CommerceContentBlock | undefined;
    if (block.type === "upsell_offer") {
      if (slot === "order_status_after_details") continue;
      const base = baseBlocks?.get(block.blockKey);
      const baseUpsell = base?.blockType === "upsell_offer" ? base : undefined;
      // Fall back to base block copy if a dynamic copyOverride exceeds Commerce's 100/40 char limits.
      const heading =
        toCommercePlain(block.heading, 100) ??
        (baseUpsell ? toCommercePlain(baseUpsell.heading, 100) : undefined);
      const ctaLabel =
        toCommercePlain(block.ctaLabel, 40) ??
        (baseUpsell ? toCommercePlain(baseUpsell.ctaLabel, 40) : undefined);
      if (!heading || !ctaLabel) continue;
      // If the block belongs to an experiment, require Commerce-valid experiment metadata so attribution never splits.
      let experiment: CommerceExperimentMetadata | undefined;
      if (block.experiment !== undefined) {
        experiment = toCommerceExperiment(block.experiment);
        if (!experiment) continue;
      }
      const uniqueIds = new Set<string>();
      const acceptedAttrs = new Map<string, string>();
      for (const offer of block.offers) {
        const normalized = toCommerceVariantId(offer.variantId);
        if (!normalized || uniqueIds.has(normalized)) continue;
        // Commerce upsell_offer is direct-add only; never leak offers requiring configuration
        // or bound offers whose requiredKeys cannot survive Commerce attribute sanitization/cap.
        const binding = offer.attributeBinding;
        if (binding?.mode === "requires_configuration") continue;
        const offerValidAttrs = new Map<string, string>();
        for (const attr of offer.customAttributes) {
          if (!isCommerceIdentifier(attr.key)) continue;
          const value = toCommercePlain(attr.value, 128);
          if (value === undefined) continue;
          offerValidAttrs.set(attr.key, value);
        }
        const tentative = new Map(acceptedAttrs);
        for (const [key, value] of offerValidAttrs) {
          if (!tentative.has(key) && tentative.size < COMMERCE_MAX_CUSTOM_ATTRIBUTES) {
            tentative.set(key, value);
          }
        }
        if (binding?.mode === "inherit_from_cart") {
          const required = binding.requiredKeys ?? [];
          if (
            required.length === 0 ||
            !required.every((key) => {
              const expected = offerValidAttrs.get(key);
              return expected !== undefined && tentative.get(key) === expected;
            })
          ) {
            continue;
          }
        }
        uniqueIds.add(normalized);
        acceptedAttrs.clear();
        for (const [k, v] of tentative) acceptedAttrs.set(k, v);
        if (uniqueIds.size === MAX_UPSELL_OFFERS) break;
      }
      if (uniqueIds.size === 0) continue;
      const customAttributes = [...acceptedAttrs.entries()].map(([key, value]) => ({ key, value }));
      content = {
        type: "upsell_offer",
        heading,
        variantIds: [...uniqueIds],
        ctaLabel,
        ...(customAttributes.length > 0 ? { customAttributes } : {}),
        ...(experiment ? { experiment } : {}),
      };
    } else if (block.type === "callout_banner") {
      const title = toCommercePlain(block.title, 100);
      const body = toCommercePlain(block.body, 280);
      if (!title || !body) continue;
      content = { type: "callout_banner", tone: block.tone, title, body };
    } else if (block.type === "control_holdout") {
      const experiment = toCommerceExperiment(block.experiment);
      if (!experiment) continue;
      content = { type: "control_holdout", experiment };
    } else if (block.type === "survey_card") {
      // Surveys are answered per order, so only the order-bearing Thank-You page can show one.
      if (slot !== COMMERCE_SURVEY_SLOT || options.hasOrderId !== true) continue;
      content = toCommerceSurveyCard(block);
    }
    if (!content) continue;
    const encoded = JSON.stringify(content);
    if (Buffer.byteLength(encoded, "utf8") > COMMERCE_MAX_RESPONSE_BYTES) continue;
    return { content, sourceBlock: block, encoded };
  }
  return null;
}

/**
 * Maps rendered CHECKOUTBLOCKS1 blocks to Commerce PR #182's single top-level content object with zero placement keys.
 * Returns null when no compatible block applies (caller returns HTTP 204 so Commerce uses its configured fallback).
 */
export function selectCommerceContentBlock(
  blocks: readonly CheckoutBlock[],
  slot: string,
  options?: CommerceRenderSelectOptions,
): CommerceContentBlock | null {
  return selectCommerceRenderMatch(blocks, slot, options)?.content ?? null;
}

async function commerceRender(
  c: Context<CommerceSignedEnv>,
  deps: RenderDeps,
  blockKey: string | undefined,
): Promise<Response> {
  const body = c.var.parsedBody ?? parseJsonBody(c.var.rawBody);
  const parsed = CommerceRenderRequestSchema.safeParse(body.ok ? body.value : undefined);
  if (!body.ok || !parsed.success) {
    return c.json(
      {
        error: "invalid_request",
        issues: body.ok && !parsed.success ? zodIssues(parsed.error) : [],
      },
      400,
    );
  }
  const req = parsed.data;
  if (req.orgId !== c.var.orgId || req.clientId !== c.var.clientId) {
    return c.json({ error: "tenant_mismatch" }, 403);
  }
  if (!c.var.customResolvedTenant && req.orgId !== c.var.tenantId) {
    return c.json({ error: "tenant_mismatch" }, 403);
  }
  const subtotalCents = parseDecimalMoneyToMinorUnits(req.subtotal, req.currencyCode);
  if (subtotalCents === undefined) {
    return c.json({ error: "invalid_request", issues: ["subtotal: invalid decimal amount"] }, 400);
  }

  const adapted: InternalRenderRequest = {
    tenantId: c.var.tenantId,
    slot: req.slot,
    cartToken: req.cartToken,
    clientId: req.clientId,
    cartLines: req.cartLines.map((line, index) => ({
      lineId: `commerce-line-${index}`,
      productId: line.productId,
      variantId: line.variantId,
      quantity: line.quantity,
      unitPriceCents: 0,
    })),
    subtotalCents,
    currencyCode: req.currencyCode,
    ...(req.countryCode ? { countryCode: req.countryCode } : {}),
    // Suppresses answered surveys, records survey impressions, and stamps Thank-You exposures with the order.
    ...(req.orderId !== undefined ? { orderId: req.orderId } : {}),
  };

  const rendered = await renderCheckoutBlocksInternal(deps, adapted, {
    acceptedTypes: req.acceptedTypes && new Set(req.acceptedTypes),
    placementId: req.placementId,
    blockKey,
  });
  if (rendered.failOpen || rendered.commerceEncoded === undefined) {
    return c.body(null, 204);
  }
  return c.body(rendered.commerceEncoded, 200, { "content-type": "application/json" });
}

/**
 * CHECKOUTBLOCKS1B provider routes for Archway Commerce: `POST /v1/checkout-blocks/commerce-render` picks the first
 * deliverable block in the slot, and `.../commerce-render/blocks/:blockKey` renders only the named block.
 */
export function commerceCheckoutBlocksRoutes(options: RenderDeps): Hono<CommerceSignedEnv> {
  const deps = withSnapshotCache(options);
  const app = new Hono<CommerceSignedEnv>();
  app.post("/", (c) => commerceRender(c, deps, undefined));
  app.post("/blocks/:blockKey", (c) => {
    const blockKey = KeySchema.safeParse(c.req.param("blockKey"));
    if (!blockKey.success) {
      return c.json({ error: "invalid_request", issues: ["blockKey: invalid block key"] }, 400);
    }
    return commerceRender(c, deps, blockKey.data);
  });
  return app;
}
