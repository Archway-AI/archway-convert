import {
  activeWorkspace,
  liveEdges,
  createActiveTenantCache,
  type ActiveTenantCache,
  withSnapshotCache,
  type ExperimentRow,
  type SurveyDefinition,
  type SnapshotDeps,
} from "../cache.ts";
import { createHash } from "node:crypto";
import type { ProfileBlock } from "@archwayai/convert-config";
import { withTenantTransaction } from "@archwayai/convert-db";
import {
  createConvertEvent,
  hashCartToken,
  recordExposuresBatch,
  type CatalogVariant,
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
import { OTHER_OPTION_KEY, recordImpressionsBatch } from "./surveys.ts";
import type { CommerceSignedEnv, SignedEnv } from "../signature.ts";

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

/** Everything a render reads from Postgres, loaded in one short read-only transaction. */
interface Snapshot {
  readonly blocks: readonly ProfileBlock[];
  readonly knownBlockKeys: Readonly<Record<string, true>>;
  readonly experiments: readonly ExperimentRow[];
  readonly rulesets: ReadonlyMap<string, Ruleset>;
  readonly edges: readonly CopurchaseEdge[];
  readonly surveys: ReadonlyMap<string, SurveyRow>;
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
};

async function loadSnapshot(
  deps: RenderDeps,
  req: InternalRenderRequest,
  deadlineAt: number,
): Promise<Snapshot | null> {
  const productIds = [...new Set(req.cartLines.map((line) => line.productId))];
  const statementTimeoutMs = remainingBudgetMs(deadlineAt);
  return withTenantTransaction(
    deps.pool,
    req.tenantId,
    async (client) => {
      const workspace = await activeWorkspace(
        client,
        req.tenantId,
        deps.snapshotCache,
        deps.telemetry,
      );
      if (!workspace) return null;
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
      const answered = new Set<string>();
      if (req.orderId && definitions.length) {
        const { rows } = await client.query<{ survey_key: string }>(
          "select survey_key from convert.survey_responses where tenant_id=$1 and order_id=$2 and survey_key=any($3::text[])",
          [req.tenantId, req.orderId, definitions.map((q) => q.key)],
        );
        for (const row of rows) answered.add(row.survey_key);
      }
      return {
        blocks,
        knownBlockKeys: workspace.knownBlockKeys,
        experiments: workspace.experiments.filter((e) => experimentKeys.has(e.key)),
        rulesets,
        edges: await liveEdges(client, req.tenantId, productIds, [...rulesets.values()]),
        surveys: new Map(definitions.map((q) => [q.key, { ...q, answered: answered.has(q.key) }])),
      };
    },
    { readOnly: true, isolationLevel: "repeatable read", statementTimeoutMs },
  );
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
): BoundCandidate[] {
  let ranked: readonly RankedCandidate[];
  const ruleset =
    block.rulesetKey === undefined ? undefined : snapshot.rulesets.get(block.rulesetKey);
  if (block.rulesetKey !== undefined) {
    ranked = ruleset ? evaluateRuleset(ruleset, context).candidates : [];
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
  return pool;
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
          pool: candidatePool(block, snapshot, context, inCart, req.triggerLineId),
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
              title: variant.title,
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

/**
 * Phase 3: one batched write transaction for exposures and survey impressions. Both arms record an exposure whether
 * or not the treatment had offers to show (intent to treat). Returns the experiment keys first exposed now.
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
  const running = [...experiments.values()].filter(isRunning);
  const impressionItems =
    req.orderId === undefined
      ? []
      : blocks.flatMap((block) => {
          if (block.type !== "survey_card") return [];
          const surface = snapshot.blocks.find((b) => b.key === block.blockKey)?.surface;
          return surface === "thank_you" || surface === "order_status"
            ? [{ surveyKey: block.surveyKey, slot: req.slot, surface }]
            : [];
        });
  if (running.length === 0 && impressionItems.length === 0) {
    return new Set();
  }
  if (latch.aborted) {
    throw new RenderDeadlineError();
  }
  const statementTimeoutMs = remainingBudgetMs(deadlineAt);
  const cartTokenHash = hashCartToken(deps.subjectHashKey, req.tenantId, req.cartToken);
  return withTenantTransaction(
    deps.pool,
    req.tenantId,
    async (client) => {
      const inserted = await recordExposuresBatch(
        client,
        req.tenantId,
        running.map(({ row, assignment }) => ({
          experimentKey: row.key,
          experimentId: row.experiment_id,
          variantKey: assignment.variantKey,
          isHoldout: assignment.isHoldout,
          exposureHash: assignment.exposureHash,
          cartTokenHash,
          orderId: req.orderId ?? null,
          surface: row.surface,
          slot: req.slot,
          currencyCode: req.currencyCode,
          subtotalCents: req.subtotalCents,
        })),
      );
      // Only count cards returned to the buyer. A failed insert must not roll back experiment exposures.
      if (req.orderId !== undefined && impressionItems.length > 0) {
        await client.query("savepoint impressions; set local lock_timeout = '20ms'");
        try {
          await recordImpressionsBatch(client, req.tenantId, req.orderId, impressionItems);
        } catch {
          await client.query("rollback to savepoint impressions");
        }
      }
      return inserted;
    },
    { statementTimeoutMs, beforeCommit: () => latch.beginCommit() },
  );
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
  const snapshot = await loadSnapshot(deps, req, deadlineAt);
  if (latch.aborted) {
    throw new RenderDeadlineError();
  }
  if (snapshot === null) {
    return { blocks: [], newExposures: new Set() };
  }
  const experiments = assignExperiments(deps, req, snapshot.experiments);
  const planned = plan(req, snapshot, experiments, (deps.now?.() ?? new Date()).toISOString());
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

export function checkoutBlocksRoutes(options: RenderDeps): Hono<SignedEnv> {
  const deps = withSnapshotCache(options);
  const activeTenants =
    options.activeTenants ?? createActiveTenantCache({ snapshotCache: deps.snapshotCache });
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
    return c.json(await renderCheckoutBlocks(deps, parsed.data), 200);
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
  const body = parseJsonBody(c.var.rawBody);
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
