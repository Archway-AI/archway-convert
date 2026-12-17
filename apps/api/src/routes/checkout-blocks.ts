import { createHash } from "node:crypto";
import type { ProfileBlock, ProfileExperiment } from "@archwayai/convert-config";
import { withTenantTransaction, type DbClient } from "@archwayai/convert-db";
import {
  createConvertEvent,
  hashCartToken,
  recordExposure,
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
  type LineAttribute,
  type RankedCandidate,
  type Ruleset,
} from "@archwayai/convert-rules-engine";
import { Hono } from "hono";
import type pg from "pg";
import {
  CHECKOUT_BLOCKS_CONTRACT,
  MAX_RENDER_BUDGET_MS,
  MAX_UPSELL_OFFERS,
  RenderRequestSchema,
  zodIssues,
  type CheckoutBlock,
  type CheckoutBlocksResponse,
  type ExperimentTag,
  type RenderRequest,
  type UpsellOffer,
} from "../contract.ts";
import { parseJsonBody } from "../json.ts";
import { recordImpression } from "./surveys.ts";
import type { SignedEnv } from "../signature.ts";

export interface RenderDeps {
  readonly pool: pg.Pool;
  readonly hostPort: ConvertHostPort;
  readonly subjectHashKey: Secret;
  /** Clamped to [1, 800] ms. */
  readonly renderTimeoutMs?: number | undefined;
}

type UpsellBlock = Extract<ProfileBlock, { blockType: "upsell_offer" }>;
type SurveyCardBlock = Extract<ProfileBlock, { blockType: "survey_card" }>;
type Assigned = Extract<BucketAssignment, { assigned: true }>;

/** Surfaces whose UI extensions accept only declarative CHECKOUTBLOCKS1 blocks. */
const CHECKOUT_SURFACES = ["checkout", "thank_you", "order_status"];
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

interface ExperimentRow {
  readonly experiment_id: string;
  readonly key: string;
  readonly surface: string;
  readonly status: ProfileExperiment["status"];
  readonly variants_json: ProfileExperiment["variants"];
  readonly winner_variant_key: string | null;
}

interface SurveyRow {
  readonly key: string;
  readonly prompt: string;
  readonly options_json: ReadonlyArray<{ key: string; label: string }>;
  readonly randomize_options: boolean;
  readonly allow_other: boolean;
  readonly other_label: string | null;
  readonly skip_returning_customers: boolean;
  readonly exclude_order_tags: string[];
  readonly answered: boolean;
}

/** Everything a render reads from Postgres, loaded in one short read-only transaction. */
interface Snapshot {
  readonly blocks: readonly ProfileBlock[];
  readonly experiments: readonly ExperimentRow[];
  readonly rulesets: ReadonlyMap<string, Ruleset>;
  readonly edges: readonly CopurchaseEdge[];
  readonly surveys: ReadonlyMap<string, SurveyRow>;
}

interface ExperimentState {
  readonly row: ExperimentRow;
  readonly assignment: BucketAssignment;
}

interface UpsellPlan {
  readonly kind: "upsell";
  readonly block: UpsellBlock;
  readonly tag: ExperimentTag | undefined;
  readonly pool: readonly RankedCandidate[];
}

type Planned = { readonly kind: "ready"; readonly block: CheckoutBlock } | UpsellPlan;

function experimentKeyOf(block: ProfileBlock): string | undefined {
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
function visibility(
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

async function boundStatements(client: DbClient, deadlineAt: number): Promise<void> {
  const remaining = Math.ceil(deadlineAt - Date.now());
  if (remaining <= 0) {
    throw new RenderDeadlineError();
  }
  await client.query("select set_config('statement_timeout', $1, true)", [String(remaining)]);
}

/** Phase 1: one short read-only transaction. Returns null for a tenant that is not active. */
async function loadSnapshot(
  deps: RenderDeps,
  req: RenderRequest,
  deadlineAt: number,
): Promise<Snapshot | null> {
  return withTenantTransaction(
    deps.pool,
    req.tenantId,
    async (client) => {
      await boundStatements(client, deadlineAt);
      const tenant = await client.query<{ status: string }>(
        "select status from convert.tenants where tenant_id = $1",
        [req.tenantId],
      );
      if (tenant.rows[0]?.status !== "active") {
        return null;
      }
      const blocksRes = await client.query<{ config_json: ProfileBlock }>(
        `select config_json from convert.blocks
         where tenant_id = $1 and enabled and slot = $2 and surface = any($3::text[])
         order by display_order asc, key asc`,
        [req.tenantId, req.slot, CHECKOUT_SURFACES],
      );
      const blocks = blocksRes.rows.map((row) => row.config_json);

      const experimentKeys = [...new Set(blocks.flatMap((b) => experimentKeyOf(b) ?? []))];
      const rulesetKeys = [
        ...new Set(
          blocks.flatMap((b) =>
            b.blockType === "upsell_offer" && b.rulesetKey !== undefined ? [b.rulesetKey] : [],
          ),
        ),
      ];
      const surveyKeys = [
        ...new Set(blocks.flatMap((b) => (b.blockType === "survey_card" ? [b.surveyKey] : []))),
      ];
      const productIds = [...new Set(req.cartLines.map((line) => line.productId))];

      const experiments =
        experimentKeys.length === 0
          ? []
          : (
              await client.query<ExperimentRow>(
                `select experiment_id::text, key, surface, status, variants_json, winner_variant_key
                 from convert.experiments where tenant_id = $1 and key = any($2::text[])`,
                [req.tenantId, experimentKeys],
              )
            ).rows;
      const rulesets =
        rulesetKeys.length === 0
          ? []
          : (
              await client.query<{ key: string; definition_json: Ruleset }>(
                `select key, definition_json from convert.rulesets
                 where tenant_id = $1 and key = any($2::text[]) and enabled`,
                [req.tenantId, rulesetKeys],
              )
            ).rows;
      // Co-purchase rules need a cart to start from; an empty cart has no edges to look up.
      const edges =
        rulesetKeys.length === 0 || productIds.length === 0
          ? []
          : (
              await client.query<{
                source_product_id: string;
                target_product_id: string;
                target_variant_id: string;
                cooccurrence_count: number;
                support: number;
                confidence: number;
                lift: number;
              }>(
                `select source_product_id, target_product_id, target_variant_id, cooccurrence_count,
                        support, confidence, lift
                 from convert.copurchase_edges
                 where tenant_id = $1 and source_product_id = any($2::text[])
                 order by confidence desc, cooccurrence_count desc, target_variant_id asc
                 limit 200`,
                [req.tenantId, productIds],
              )
            ).rows;
      const surveys =
        surveyKeys.length === 0
          ? []
          : (
              await client.query<SurveyRow>(
                `select q.key, q.prompt, q.options_json, q.randomize_options, q.allow_other,
                        q.other_label, q.skip_returning_customers, q.exclude_order_tags,
                        ($3::text is not null and exists (
                          select 1 from convert.survey_responses r
                          where r.tenant_id = q.tenant_id and r.survey_key = q.key and r.order_id = $3
                        )) as answered
                 from convert.survey_questions q
                 where q.tenant_id = $1 and q.key = any($2::text[]) and q.enabled`,
                [req.tenantId, surveyKeys, req.orderId ?? null],
              )
            ).rows;

      return {
        blocks,
        experiments,
        rulesets: new Map(rulesets.map((r) => [r.key, r.definition_json])),
        edges: edges.map((row) => ({
          sourceProductId: row.source_product_id,
          targetProductId: row.target_product_id,
          targetVariantId: row.target_variant_id,
          cooccurrenceCount: row.cooccurrence_count,
          support: row.support,
          confidence: row.confidence,
          lift: row.lift,
        })),
        surveys: new Map(surveys.map((s) => [s.key, s])),
      };
    },
    { readOnly: true, isolationLevel: "repeatable read" },
  );
}

function assignExperiments(
  deps: RenderDeps,
  req: RenderRequest,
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

/** Block-level attributes first; a rule's attribute with the same key replaces the block's. */
function mergeAttributes(
  blockAttributes: readonly LineAttribute[],
  ruleAttributes: readonly LineAttribute[],
): LineAttribute[] {
  const byKey = new Map<string, LineAttribute>();
  for (const attribute of [...blockAttributes, ...ruleAttributes]) {
    byKey.set(attribute.key, { key: attribute.key, value: attribute.value });
  }
  return [...byKey.values()];
}

/** The deduplicated, not-in-cart candidates of an upsell block, bounded to the availability pool. */
function candidatePool(
  block: UpsellBlock,
  snapshot: Snapshot,
  context: EvaluationContext,
  inCart: ReadonlySet<string>,
): RankedCandidate[] {
  let ranked: readonly RankedCandidate[];
  if (block.rulesetKey !== undefined) {
    const ruleset = snapshot.rulesets.get(block.rulesetKey);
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
  const pool: RankedCandidate[] = [];
  for (const candidate of ranked) {
    if (inCart.has(candidate.variantId) || seen.has(candidate.variantId)) continue;
    seen.add(candidate.variantId);
    pool.push(candidate);
    if (pool.length === CANDIDATE_POOL_SIZE) break;
  }
  return pool;
}

const ascii = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function surveyCard(
  block: SurveyCardBlock,
  survey: SurveyRow | undefined,
  req: RenderRequest,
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
    options: options.map((o) => ({ key: o.key, label: o.label })),
    allowOther: survey.allow_other,
    ...(survey.other_label !== null ? { otherLabel: survey.other_label } : {}),
  };
}

/** Phase 2a (pure): which blocks show, and each upsell block's candidate pool. */
function plan(
  req: RenderRequest,
  snapshot: Snapshot,
  experiments: ReadonlyMap<string, ExperimentState>,
): Planned[] {
  const context: EvaluationContext = {
    cart: {
      currencyCode: req.currencyCode,
      subtotalCents: req.subtotalCents,
      lines: req.cartLines,
    },
    countryCode: req.countryCode,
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
          pool: candidatePool(block, snapshot, context, inCart),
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
  req: RenderRequest,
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
        customAttributes: mergeAttributes(block.customAttributes ?? [], candidate.customAttributes),
      };
    });
  if (offers.length === 0) {
    return null;
  }
  return {
    type: "upsell_offer",
    blockKey: block.key,
    heading: block.heading,
    ctaLabel: block.ctaLabel,
    offers,
    ...(upsell.tag ? { experiment: upsell.tag } : {}),
  };
}

/**
 * Phase 3: one short write transaction for exposures and survey impressions. Both arms record an exposure whether
 * or not the treatment had offers to show (intent to treat). Returns the experiment keys first exposed now.
 */
async function recordViews(
  blocks: readonly CheckoutBlock[],
  snapshot: Snapshot,
  deps: RenderDeps,
  req: RenderRequest,
  experiments: ReadonlyMap<string, ExperimentState>,
  deadlineAt: number,
  latch: RenderLatch,
): Promise<ReadonlySet<string>> {
  const running = [...experiments.values()].filter(isRunning);
  const cards = blocks.filter((block) => block.type === "survey_card");
  if (running.length === 0 && (!req.orderId || cards.length === 0)) {
    return new Set();
  }
  if (latch.aborted) {
    throw new RenderDeadlineError();
  }
  const cartTokenHash = hashCartToken(deps.subjectHashKey, req.tenantId, req.cartToken);
  return withTenantTransaction(
    deps.pool,
    req.tenantId,
    async (client) => {
      await boundStatements(client, deadlineAt);
      const inserted = new Set<string>();
      for (const { row, assignment } of running) {
        const fresh = await recordExposure(client, req.tenantId, {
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
        });
        if (fresh) inserted.add(row.key);
      }
      // Only count cards returned to the buyer. A failed insert must not roll back experiment exposures.
      if (req.orderId && cards.length > 0) {
        await client.query("savepoint impressions");
        try {
          await client.query("set local lock_timeout = '20ms'");
          for (const card of cards) {
            const surface = snapshot.blocks.find((block) => block.key === card.blockKey)?.surface;
            if (surface !== "thank_you" && surface !== "order_status") continue;
            await recordImpression(client, {
              tenantId: req.tenantId,
              surveyKey: card.surveyKey,
              orderId: req.orderId,
              slot: req.slot,
              surface,
            });
          }
        } catch {
          await client.query("rollback to savepoint impressions");
        }
      }
      return inserted;
    },
    { beforeCommit: () => latch.beginCommit() },
  );
}

interface Rendered {
  readonly blocks: CheckoutBlock[];
  readonly newExposures: ReadonlySet<string>;
}

async function renderPhases(
  deps: RenderDeps,
  req: RenderRequest,
  deadlineAt: number,
  signal: AbortSignal,
  latch: RenderLatch,
): Promise<Rendered> {
  const snapshot = await loadSnapshot(deps, req, deadlineAt);
  if (latch.aborted) {
    throw new RenderDeadlineError();
  }
  if (snapshot === null) {
    return { blocks: [], newExposures: new Set() };
  }
  const experiments = assignExperiments(deps, req, snapshot.experiments);
  const planned = plan(req, snapshot, experiments);
  const catalog = await resolveCatalog(deps, req, planned, signal);
  const blocks = planned.flatMap((p) => {
    if (p.kind === "ready") return [p.block];
    const upsell = upsellBlock(p, catalog);
    return upsell ? [upsell] : [];
  });
  const newExposures = await recordViews(
    blocks,
    snapshot,
    deps,
    req,
    experiments,
    deadlineAt,
    latch,
  );
  return { blocks, newExposures };
}

/** Experiment-tagged views are emitted once per exposure; untagged blocks on every render. */
function emitViewed(deps: RenderDeps, req: RenderRequest, rendered: Rendered): void {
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
  req: RenderRequest,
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
  const budgetMs = Math.min(
    Math.max(deps.renderTimeoutMs ?? MAX_RENDER_BUDGET_MS, 1),
    MAX_RENDER_BUDGET_MS,
  );
  const deadlineAt = Date.now() + budgetMs;
  const latch = new RenderLatch();
  const controller = new AbortController();
  const rendered = await new Promise<Rendered | null>((resolve) => {
    const timer = setTimeout(() => {
      if (latch.abort()) {
        controller.abort();
        resolve(null);
      }
    }, budgetMs);
    renderPhases(deps, req, deadlineAt, controller.signal, latch).then(
      (result) => {
        clearTimeout(timer);
        resolve(latch.aborted ? null : result);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
  if (rendered === null) {
    return respond(req, [], true);
  }
  emitViewed(deps, req, rendered);
  return respond(req, rendered.blocks, false);
}

export function checkoutBlocksRoutes(deps: RenderDeps): Hono<SignedEnv> {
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
  return app;
}
