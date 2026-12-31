import { timingSafeEqual } from "node:crypto";
import { parseDecimalMoneyToMinorUnits, type ProfileBlock } from "@archwayai/convert-config";
import { withTenantTransaction } from "@archwayai/convert-db";
import {
  evaluateRuleset,
  type CopurchaseEdge,
  type EvaluationContext,
  type Ruleset,
} from "@archwayai/convert-rules-engine";
import { Hono, type Context } from "hono";
import type pg from "pg";
import { z } from "zod";
import {
  OfferSchema,
  POST_PURCHASE_DEFAULT_TIMER_SECONDS,
  POST_PURCHASE_MAX_DEPTH,
  ShopifyTokenError,
  evaluatePostPurchaseStep,
  type ShopifyMoney,
  type ShopifyPostPurchaseClaims,
  signShopifyChangesetJwt,
  verifyOffer,
  verifyShopifyPostPurchaseToken,
} from "@archwayai/convert-post-purchase";
import type { ApiDeps } from "../app.ts";
import { EvaluationContextSchema, KeySchema, OrderIdSchema, TenantIdSchema } from "../contract.ts";
import { MAX_EDGES_PER_SOURCE_PRODUCT } from "../cache.ts";
import { resolveOfferBinding } from "../offer-binding.ts";
import { parseJsonBody } from "../json.ts";
import type { SignedEnv } from "../signature.ts";
import { verifyShopifyTenantConnection } from "../shopify-session-auth.ts";

const PurchaseSchema = z.strictObject({
  tenantId: TenantIdSchema,
  referenceId: z
    .string()
    .min(1)
    .max(256)
    .regex(/^[^\s\0]+$/),
  orderId: OrderIdSchema.optional(),
  funnelKey: KeySchema.optional(),
});
type Purchase = z.output<typeof PurchaseSchema>;
// A Shopify bearer caller may omit `tenantId`; the auth middleware then supplies the verified `resolvedTenantId`.
const RequestSchema = PurchaseSchema.extend({ tenantId: TenantIdSchema.optional() });
const StepSchema = RequestSchema.extend({
  context: EvaluationContextSchema,
  paymentSucceeded: z.boolean().default(true),
  stepStartedAt: z.int().nonnegative().optional(),
  stepKey: KeySchema.optional(),
  stepHistory: z.array(KeySchema).max(5).optional(),
  acceptedVariantIds: z.array(z.string().min(1).max(256)).max(5).optional(),
});
const ChangesetSchema = RequestSchema.extend({
  offer: OfferSchema,
  shopifyToken: z.string().min(1).optional(),
});

/** Constant-time string equality; a length mismatch is refused before comparing. */
function sameToken(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Offers are signed with a dedicated key; the tenant subject-hash key is never reused for them. */
class PostPurchaseNotConfiguredError extends Error {}

/** Exported for the co-purchase edge regression tests. */
export async function loadFunnel(
  deps: ApiDeps,
  purchase: Purchase,
  includeRules: boolean,
  cartProductIds: readonly string[] = [],
) {
  const { tenantId, funnelKey, orderId, referenceId } = purchase;
  const signingKey = deps.postPurchaseSigningKey?.reveal();
  if (signingKey === undefined) throw new PostPurchaseNotConfiguredError();
  const uniqueProductIds = [...new Set(cartProductIds)];
  return withTenantTransaction(
    deps.pool,
    tenantId,
    async (client) => {
      const res = await client.query<{
        funnel: ProfileBlock | null;
        rulesets: Ruleset[];
        edges: CopurchaseEdge[];
      }>(
        `with picked as (
           select b.config_json
           from convert.blocks b
           join convert.tenants t using (workspace_id)
           where workspace_id = $1 and t.status = 'active' and b.enabled and b.surface = 'post_purchase'
             and b.block_type = 'post_purchase_funnel' and b.slot = 'purchase.checkout.post-purchase.render'
             and ($2::text is null or b.key = $2)
           order by b.display_order, b.key
           limit 1
         ),
         rs_keys as (
           select distinct step->>'rulesetKey' as key
           from picked, jsonb_array_elements(picked.config_json->'steps') step
           where $3::boolean and step ? 'rulesetKey' and step->>'rulesetKey' is not null
         ),
         rsets as (
           select definition_json
           from convert.rulesets
           where workspace_id = $1 and enabled and key in (select key from rs_keys)
         ),
         ed as (
           select e.source_product_id as "sourceProductId",
                  e.target_product_id as "targetProductId",
                  e.target_variant_id as "targetVariantId",
                  e.cooccurrence_count as "cooccurrenceCount",
                  case when coalesce(tc.order_count, 0) > 0
                       then least(1::float8, e.cooccurrence_count::float8 / tc.order_count::float8)
                       else e.support end as support,
                  e.confidence, e.lift
           from (
             select x.*, row_number() over (
               partition by x.source_product_id
               order by x.confidence desc, x.cooccurrence_count desc, x.target_variant_id asc) as rn
             from convert.copurchase_edges x
             where x.workspace_id = $1
               and exists (select 1 from rs_keys)
               and cardinality($4::text[]) > 0
               and x.source_product_id = any($4::text[])
           ) e
           left join convert.tenant_order_counters tc on tc.workspace_id = e.workspace_id
           where e.rn <= ${MAX_EDGES_PER_SOURCE_PRODUCT}
           order by e.confidence desc, e.cooccurrence_count desc, e.target_variant_id asc,
             e.source_product_id asc
           limit 200
         )
         select
           (select config_json from picked limit 1) as funnel,
           coalesce((select jsonb_agg(definition_json) from rsets), '[]'::jsonb) as rulesets,
           coalesce((select jsonb_agg(to_jsonb(ed) order by confidence desc, "cooccurrenceCount" desc, "targetVariantId" asc, "sourceProductId" asc) from ed), '[]'::jsonb) as edges`,
        [tenantId, funnelKey ?? null, includeRules, uniqueProductIds],
      );
      const row = res.rows[0];
      const funnel = row?.funnel;
      if (!row || funnel?.blockType !== "post_purchase_funnel") return null;
      // Bind the Shopify purchase reference as well as the optional host order to the offer HMAC.
      return {
        tenantId,
        orderId: JSON.stringify([referenceId, orderId ?? null]),
        funnel,
        rulesets: row.rulesets,
        edges: row.edges,
        signingKey,
      };
    },
    { readOnly: true, isolationLevel: "repeatable read", statementTimeoutMs: 1000 },
  );
}

/** Resolves authoritative host catalog prices & availability; never trusts caller-supplied prices/edges. */
async function trustedPostPurchaseContext(
  deps: ApiDeps,
  tenantId: string,
  funnel: Funnel,
  rulesets: readonly Ruleset[],
  edges: readonly CopurchaseEdge[],
  rawContext: RawContext,
  requestedStepKey?: string,
): Promise<EvaluationContext> {
  const baseContext: EvaluationContext = {
    cart: rawContext.cart,
    nowIso: (deps.now?.() ?? new Date()).toISOString(),
    cartAttributes: rawContext.cartAttributes,
    appliedDiscountCodes: rawContext.appliedDiscountCodes,
    ...(rawContext.customer !== undefined ? { customer: rawContext.customer } : {}),
    ...(rawContext.countryCode !== undefined ? { countryCode: rawContext.countryCode } : {}),
    ...(rawContext.utm !== undefined ? { utm: rawContext.utm } : {}),
    copurchaseEdges: edges,
  };
  const stepKey = requestedStepKey ?? funnel.steps[0]?.stepKey;
  const activeStep = funnel.steps.find((s) => s.stepKey === stepKey);
  const candidateIds = new Set<string>();
  if (activeStep?.variantId) candidateIds.add(activeStep.variantId);
  if (activeStep?.rulesetKey) {
    const ruleset = rulesets.find((r) => r.id === activeStep.rulesetKey);
    if (ruleset) {
      for (const candidate of evaluateRuleset(ruleset, baseContext).candidates.slice(0, 12)) {
        candidateIds.add(candidate.variantId);
      }
    }
  }
  const variantIds = [...candidateIds];
  if (variantIds.length === 0) return { ...baseContext, catalog: [] };
  const resolved = await deps.hostPort.resolveCatalogVariants({
    tenantId,
    variantIds,
    signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
  });
  // Prices are only comparable in the cart's currency; a variant priced in another is dropped, never relabelled.
  return {
    ...baseContext,
    catalog: resolved
      .filter((v) => v.currencyCode === baseContext.cart.currencyCode)
      .map((v) => ({
        productId: v.productId,
        variantId: v.variantId,
        priceCents: v.priceCents,
        collectionIds: [],
        available: v.available,
      })),
  };
}

const CATALOG_TIMEOUT_MS = 3_000;

type Funnel = Extract<ProfileBlock, { blockType: "post_purchase_funnel" }>;
type RawContext = z.output<typeof EvaluationContextSchema>;
type CartLine = RawContext["cart"]["lines"][number];

/** A Shopify money amount in its currency's minor units, or undefined when it is missing or unparseable. */
function minorUnits(money: ShopifyMoney | undefined) {
  if (!money) return undefined;
  const cents = parseDecimalMoneyToMinorUnits(money.amount, money.currencyCode, {
    roundHalfUp: true,
  });
  return cents === undefined ? undefined : { cents, currencyCode: money.currencyCode };
}

/**
 * A Shopify bearer caller's cart is the purchase Shopify signed into its token, rebuilt exactly as the extension
 * does (`extensions/shopify-post-purchase/src/shopify-runtime.ts`): every line priced in shop money, the subtotal the
 * exact sum of the lines' merchandise totals (never `initialPurchase.totalPriceSet`, which includes shipping and tax).
 * Host catalog prices are in shop currency, so presentment money is never used. Body lines contribute only the
 * descriptive fields the token lacks, matched by variant; caller inventory signals are dropped. Undefined, so the
 * offer declines, when the token signs no purchase lines, any line lacks shop money, the lines mix currencies, or a
 * signed order total disagrees with the lines' shop currency. Exported for the shop-money regression tests.
 */
export function shopifySessionContext(
  raw: RawContext,
  claims: ShopifyPostPurchaseClaims,
): RawContext | undefined {
  const purchase = claims.initialPurchase;
  const items = purchase?.lineItems;
  if (purchase === undefined || items === undefined || items.length === 0) return undefined;
  const { countryCode: _ignored, ...rest } = raw;
  const country = purchase.destinationCountryCode !== undefined && {
    countryCode: purchase.destinationCountryCode,
  };
  const bodyLines = new Map(raw.cart.lines.map((line) => [line.variantId, line]));
  const lines: CartLine[] = [];
  let currencyCode: string | undefined;
  let subtotalCents = 0;
  for (const [index, item] of items.entries()) {
    const total = minorUnits(item.totalPriceSet?.shopMoney);
    if (total === undefined || total.cents < 0) return undefined;
    if (currencyCode !== undefined && total.currencyCode !== currencyCode) return undefined;
    currencyCode = total.currencyCode;
    subtotalCents += total.cents;
    if (!Number.isSafeInteger(subtotalCents)) return undefined;
    const body = bodyLines.get(item.variantId);
    lines.push({
      lineId: body?.lineId ?? `purchase-line-${index}`,
      productId: item.productId,
      variantId: item.variantId,
      quantity: item.quantity,
      unitPriceCents: Math.round(total.cents / item.quantity),
      ...(body?.sku !== undefined && { sku: body.sku }),
      ...(body?.collectionIds !== undefined && { collectionIds: body.collectionIds }),
      ...(body?.tags !== undefined && { tags: body.tags }),
      ...(body?.attributes !== undefined && { attributes: body.attributes }),
    });
  }
  if (currencyCode === undefined) return undefined;
  if (
    purchase.totalPriceSet !== undefined &&
    purchase.totalPriceSet.shopMoney?.currencyCode !== currencyCode
  )
    return undefined;
  return { ...rest, cart: { currencyCode, subtotalCents, lines }, ...country };
}

/**
 * Takes the locks every funnel-state and ledger write needs, first in its transaction and held to commit, in the order
 * migration 0016 documents: the tenant row (shared), the tenant post-purchase lock (shared), then the purchase itself.
 * `shop/redact` takes the first two exclusively in the same order, so it and this never deadlock. The purchase lock
 * serializes every transition of one purchase, including the first, before any state row exists.
 * Returns false, with nothing past the tenant row locked, when the tenant is not active: a redacted or uninstalled shop
 * never gains post-purchase state.
 */
async function lockActivePurchase(
  client: pg.PoolClient,
  tenantId: string,
  referenceId: string,
): Promise<boolean> {
  const tenant = await client.query<{ status: string }>(
    "select status from convert.tenants where workspace_id = $1 for share",
    [tenantId],
  );
  if (tenant.rows[0]?.status !== "active") return false;
  await client.query(
    `select pg_catalog.pg_advisory_xact_lock_shared(
       pg_catalog.hashtextextended('convert.post_purchase_tenant:' || $1::uuid::pg_catalog.text, 0))`,
    [tenantId],
  );
  await lockPurchase(client, tenantId, referenceId);
  return true;
}

async function lockPurchase(client: pg.PoolClient, tenantId: string, referenceId: string) {
  // The key convert.lock_post_purchase_references takes, so orders/create links under the same lock.
  await client.query(
    "select pg_advisory_xact_lock(hashtextextended($1::uuid::text || ':' || $2, 0))",
    [tenantId, referenceId],
  );
}

/**
 * The order whose orders/create receipt names this purchase by checkout token or order token, when it arrived first.
 * Read under `lockPurchase`, so a receipt committing concurrently either is seen here or links the row itself.
 */
async function receiptOrderId(
  client: pg.PoolClient,
  tenantId: string,
  referenceId: string,
): Promise<string | null> {
  const res = await client.query<{ order_id: string }>(
    `select order_id from convert.order_receipts
     where workspace_id = $1 and (checkout_token = $2 or order_token = $2)
     order by received_at, order_id limit 1`,
    [tenantId, referenceId],
  );
  return res.rows[0]?.order_id ?? null;
}

interface FunnelState {
  readonly stepKey: string;
  readonly stepHistory: readonly string[];
  readonly acceptedVariantIds: readonly string[];
  readonly stepStartedAt: number;
}

interface FunnelStateRow {
  order_id: string | null;
  funnel_key: string;
  current_step_key: string;
  step_history: string[];
  accepted_variant_ids: string[];
  started_ms: string;
}

const STATE_COLUMNS = `order_id, funnel_key, current_step_key, step_history, accepted_variant_ids,
  floor(extract(epoch from step_started_at) * 1000)::bigint as started_ms`;
const AT_MS = (param: string) =>
  `timestamptz 'epoch' + ${param}::bigint * interval '1 millisecond'`;

const toState = (row: FunnelStateRow): FunnelState => ({
  stepKey: row.current_step_key,
  stepHistory: row.step_history,
  acceptedVariantIds: row.accepted_variant_ids,
  stepStartedAt: Number(row.started_ms),
});

/**
 * Moves the purchase's persisted funnel position to the requested step, or returns null when that move is not
 * allowed or the tenant is no longer active. A purchase enters at the funnel's first step and stays on the funnel it
 * entered. Re-requesting the current step keeps its original start, so a refresh never resets the countdown. Advancing
 * follows the current step's accept branch only once its changeset was signed and its decline branch only while none was.
 */
async function advanceFunnelState(
  deps: ApiDeps,
  tenantId: string,
  referenceId: string,
  orderId: string | null,
  funnel: Funnel,
  requestedStepKey: string | undefined,
  entryStartedAt: number,
  nowMs: number,
): Promise<FunnelState | null> {
  return withTenantTransaction(
    deps.pool,
    tenantId,
    async (client) => {
      if (!(await lockActivePurchase(client, tenantId, referenceId))) return null;
      const select = async () =>
        (
          await client.query<FunnelStateRow>(
            `select ${STATE_COLUMNS} from convert.post_purchase_funnel_state
             where workspace_id = $1 and reference_id = $2 for update`,
            [tenantId, referenceId],
          )
        ).rows[0];
      const entry = funnel.steps[0]?.stepKey;
      if (entry === undefined) return null;
      let row = await select();
      if (row === undefined) {
        if (requestedStepKey !== undefined && requestedStepKey !== entry) return null;
        const inserted = await client.query<FunnelStateRow>(
          `insert into convert.post_purchase_funnel_state
             (workspace_id, reference_id, funnel_key, current_step_key, step_started_at, order_id)
           values ($1, $2, $3, $4, ${AT_MS("$5")}, $6)
           on conflict (workspace_id, reference_id) do nothing
           returning ${STATE_COLUMNS}`,
          [
            tenantId,
            referenceId,
            funnel.key,
            entry,
            entryStartedAt,
            orderId ?? (await receiptOrderId(client, tenantId, referenceId)),
          ],
        );
        if (inserted.rows[0] !== undefined) return toState(inserted.rows[0]);
        row = await select();
        if (row === undefined) return null;
      }
      if (orderId !== null && row.order_id === null) {
        // customers/redact names orders, so the first order id a caller reports for this purchase is kept beside it.
        await client.query(
          `update convert.post_purchase_funnel_state set order_id = $3
           where workspace_id = $1 and reference_id = $2 and order_id is null`,
          [tenantId, referenceId, orderId],
        );
      }
      if (row.funnel_key !== funnel.key) return null;
      if (requestedStepKey === undefined || requestedStepKey === row.current_step_key)
        return toState(row);
      const current = funnel.steps.find((step) => step.stepKey === row.current_step_key);
      const history = [...row.step_history, row.current_step_key];
      if (
        current === undefined ||
        !funnel.steps.some((step) => step.stepKey === requestedStepKey) ||
        history.length + 1 > POST_PURCHASE_MAX_DEPTH
      )
        return null;
      const signed = await client.query(
        `select 1 from convert.post_purchase_changeset_ledger
         where workspace_id = $1 and reference_id = $2 and funnel_key = $3 and step_key = $4`,
        [tenantId, referenceId, funnel.key, current.stepKey],
      );
      const allowed =
        signed.rowCount === 1
          ? current.acceptNextStepKey === requestedStepKey
          : current.declineNextStepKey === requestedStepKey;
      if (!allowed) return null;
      const updated = await client.query<FunnelStateRow>(
        `update convert.post_purchase_funnel_state
         set current_step_key = $3, step_history = $4::jsonb, step_started_at = ${AT_MS("$5")},
             updated_at = now()
         where workspace_id = $1 and reference_id = $2
         returning ${STATE_COLUMNS}`,
        [tenantId, referenceId, requestedStepKey, JSON.stringify(history), nowMs],
      );
      return toState(updated.rows[0]!);
    },
    { statementTimeoutMs: 1000 },
  );
}

/**
 * The authoritative tenant: the one the Shopify bearer middleware verified, else the body's (HMAC callers, whose
 * middleware already bound it). A body tenant that disagrees with the verified one is refused.
 */
function requestTenant(
  c: Context<SignedEnv>,
  bodyTenantId: string | undefined,
): { readonly tenantId: string } | { readonly response: Response } {
  const resolvedTenantId = c.get("resolvedTenantId");
  if (
    resolvedTenantId !== undefined &&
    bodyTenantId !== undefined &&
    resolvedTenantId !== bodyTenantId
  ) {
    return { response: c.json({ error: "tenant_mismatch" }, 403) };
  }
  const tenantId = resolvedTenantId ?? bodyTenantId;
  if (tenantId === undefined) return { response: c.json({ error: "invalid_request" }, 400) };
  return { tenantId };
}

export function postPurchaseRoutes(deps: ApiDeps) {
  const app = new Hono<SignedEnv>();
  const now = () => deps.now?.().getTime() ?? Date.now();
  const notConfigured = { error: "post_purchase_not_configured" } as const;
  app.post("/offer", async (c) => {
    if (!deps.postPurchaseSigningKey) return c.json(notConfigured, 503);
    const body = c.get("parsedBody") ?? parseJsonBody(c.var.rawBody);
    const parsed = StepSchema.safeParse(body.ok ? body.value : null);
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    const tenant = requestTenant(c, parsed.data.tenantId);
    if ("response" in tenant) return tenant.response;
    const claims =
      c.get("authKind") === "shopify_session" ? c.get("shopifyPostPurchaseClaims") : undefined;
    const context = claims
      ? shopifySessionContext(parsed.data.context, claims)
      : parsed.data.context;
    if (context === undefined)
      return c.json({ decision: "complete", redirectTo: "/orders/thanks" });
    const request = { ...parsed.data, tenantId: tenant.tenantId, context };
    const scope = await loadFunnel(
      deps,
      request,
      true,
      request.context.cart.lines.map((line) => line.productId),
    );
    if (!scope) return c.json({ decision: "complete", redirectTo: "/orders/thanks" });
    const nowMs = now();
    const state = await advanceFunnelState(
      deps,
      scope.tenantId,
      request.referenceId,
      request.orderId ?? null,
      scope.funnel,
      request.stepKey,
      claims ? nowMs : (request.stepStartedAt ?? nowMs),
      nowMs,
    );
    if (!state) return c.json({ decision: "complete", redirectTo: "/orders/thanks" });
    const trustedContext = await trustedPostPurchaseContext(
      deps,
      scope.tenantId,
      scope.funnel,
      scope.rulesets,
      scope.edges,
      request.context,
      state.stepKey,
    );
    const result = evaluatePostPurchaseStep(
      {
        ...request,
        ...scope,
        context: trustedContext,
        resolveBinding: (step, candidate, ruleset) => {
          if (!candidate?.attributeBinding && !step.attributeBinding) return {};
          const resolved = resolveOfferBinding(
            trustedContext.cart.lines,
            candidate,
            step,
            ruleset,
            request.context.triggerLineId,
          );
          if (!resolved) return null;
          // Post-purchase is 1-click acceptance (cannot launch an external configurator);
          // suppress offers that still require configuration or are missing requiredKeys.
          const binding = resolved.attributeBinding;
          if (binding?.mode === "requires_configuration") return null;
          if (binding?.mode === "inherit_from_cart") {
            const required = binding.requiredKeys ?? [];
            const values = new Map(resolved.customAttributes.map((a) => [a.key, a.value]));
            if (required.length === 0 || !required.every((k) => Boolean(values.get(k)?.trim()))) {
              return null;
            }
          }
          return resolved;
        },
        stepKey: state.stepKey,
        stepHistory: state.stepHistory,
        // A bearer caller's accepted variants are only the ones its signed changesets recorded.
        acceptedVariantIds: claims
          ? state.acceptedVariantIds
          : [...new Set([...state.acceptedVariantIds, ...(request.acceptedVariantIds ?? [])])],
        stepStartedAt: state.stepStartedAt,
      },
      nowMs,
    );
    if (result.status !== "offered")
      return c.json({ decision: "complete", redirectTo: result.redirect });
    const step = scope.funnel.steps.find(
      (candidate) => candidate.stepKey === result.offer.stepKey,
    )!;
    return c.json({
      decision: "show",
      offer: result.offer,
      ...(result.offer.attributeBinding && { attributeBinding: result.offer.attributeBinding }),
      ...(result.offer.configuratorFlowKey && {
        configuratorFlowKey: result.offer.configuratorFlowKey,
      }),
      ...(step.flowBindings && { flowBindings: step.flowBindings }),
      heading: step.heading,
      body: step.subheading ?? "",
      acceptLabel: "Add to order",
      declineLabel: "No thanks",
      timerSeconds: Math.ceil((result.offer.expiresAt - nowMs) / 1000),
      ...(step.acceptNextStepKey !== undefined
        ? { acceptNextStepKey: step.acceptNextStepKey }
        : {}),
      ...(step.declineNextStepKey !== undefined
        ? { declineNextStepKey: step.declineNextStepKey }
        : {}),
    });
  });
  app.post("/sign-changeset", async (c) => {
    if (!deps.postPurchaseSigningKey) return c.json(notConfigured, 503);
    const body = c.get("parsedBody") ?? parseJsonBody(c.var.rawBody);
    const parsed = ChangesetSchema.safeParse(body.ok ? body.value : null);
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    const tenant = requestTenant(c, parsed.data.tenantId);
    if ("response" in tenant) return tenant.response;
    const { tenantId } = tenant;
    const apiKey = deps.shopifyApiKey;
    const appSecret = deps.shopifyAppSecret?.reveal();
    if (!apiKey || !appSecret) return c.json({ error: "shopify_not_configured" }, 503);
    const { referenceId, offer } = parsed.data;
    const orderId = parsed.data.orderId ?? null;
    // A bearer caller already authenticated with its Shopify input token; that token is authoritative, and a body
    // token, when sent, must be byte-for-byte the same one. HMAC callers keep supplying `shopifyToken` in the body.
    const bearerToken = c.get("shopifyPostPurchaseToken");
    if (
      bearerToken !== undefined &&
      parsed.data.shopifyToken !== undefined &&
      !sameToken(parsed.data.shopifyToken, bearerToken)
    ) {
      return c.json({ error: "invalid_shopify_token" }, 401);
    }
    const shopifyToken = bearerToken ?? parsed.data.shopifyToken;
    if (shopifyToken === undefined) return c.json({ error: "missing_shopify_token" }, 401);
    const scope = await loadFunnel(deps, { ...parsed.data, tenantId }, false);
    const nowMs = now();
    if (!scope || !verifyOffer(scope, offer, nowMs)) return c.json({ error: "invalid_offer" }, 403);
    let claims: ShopifyPostPurchaseClaims;
    try {
      claims = verifyShopifyPostPurchaseToken(shopifyToken, appSecret, {
        expectedReferenceId: referenceId,
        requireShopifyIssuer: true,
        requireSubject: true,
        requireJti: true,
        nowMs,
      });
    } catch (error) {
      if (error instanceof ShopifyTokenError) {
        return c.json({ error: "invalid_shopify_token" }, 401);
      }
      throw error;
    }
    // The bearer middleware already bound the token's shop to this tenant; an HMAC caller's body token is bound here.
    if (
      c.get("authKind") !== "shopify_session" &&
      (claims.shopDomain === undefined ||
        !(await verifyShopifyTenantConnection(deps.pool, tenantId, claims.shopDomain)))
    ) {
      return c.json({ error: "invalid_shopify_token" }, 401);
    }
    const step = scope.funnel.steps.find((candidate) => candidate.stepKey === offer.stepKey)!;
    let signed: ReturnType<typeof signShopifyChangesetJwt>;
    try {
      signed = signShopifyChangesetJwt({
        apiKey,
        appSecret,
        referenceId,
        offer,
        title: step.heading,
        nowMs,
      });
    } catch (error) {
      if (error instanceof ShopifyTokenError) return c.json({ error: "invalid_offer" }, 400);
      throw error;
    }
    // One signed changeset per (reference, funnel, step), at most POST_PURCHASE_MAX_DEPTH per reference, and only for
    // the purchase's active step while its countdown runs. The locks serialize against uninstall and shop/redact, so
    // neither is ever followed by a new ledger row.
    const claimed = await withTenantTransaction(deps.pool, tenantId, async (client) => {
      if (!(await lockActivePurchase(client, tenantId, referenceId)))
        return "tenant_inactive" as const;
      const state = (
        await client.query<FunnelStateRow>(
          `select ${STATE_COLUMNS} from convert.post_purchase_funnel_state
           where workspace_id = $1 and reference_id = $2 for update`,
          [tenantId, referenceId],
        )
      ).rows[0];
      if (state !== undefined) {
        if (state.funnel_key !== scope.funnel.key || state.current_step_key !== offer.stepKey)
          return "step_not_active" as const;
        const timerMs = (step.timerSeconds ?? POST_PURCHASE_DEFAULT_TIMER_SECONDS) * 1000;
        if (nowMs >= Number(state.started_ms) + timerMs) return "offer_expired" as const;
      }
      const ledger = await client.query<{ funnel_key: string; step_key: string }>(
        `select funnel_key, step_key from convert.post_purchase_changeset_ledger
         where workspace_id = $1 and reference_id = $2`,
        [tenantId, referenceId],
      );
      if (
        ledger.rows.some((r) => r.funnel_key === scope.funnel.key && r.step_key === offer.stepKey)
      )
        return "already_signed" as const;
      if (ledger.rows.length >= POST_PURCHASE_MAX_DEPTH) return "max_depth_reached" as const;
      const linkedOrderId =
        orderId ?? state?.order_id ?? (await receiptOrderId(client, tenantId, referenceId));
      const inserted = await client.query(
        `insert into convert.post_purchase_changeset_ledger
           (workspace_id, reference_id, funnel_key, step_key, order_id)
         values ($1, $2, $3, $4, $5)
         on conflict do nothing
         returning 1`,
        [tenantId, referenceId, scope.funnel.key, offer.stepKey, linkedOrderId],
      );
      if (inserted.rowCount !== 1) return "already_signed" as const;
      if (state !== undefined) {
        await client.query(
          `update convert.post_purchase_funnel_state
           set accepted_variant_ids = accepted_variant_ids || jsonb_build_array($3::text),
               signed_steps = signed_steps + 1, order_id = coalesce(order_id, $4), updated_at = now()
           where workspace_id = $1 and reference_id = $2`,
          [tenantId, referenceId, offer.variantId, linkedOrderId],
        );
      }
      return "claimed" as const;
    });
    if (claimed === "tenant_inactive") return c.json({ error: "tenant_inactive" }, 403);
    if (claimed === "offer_expired") return c.json({ error: "offer_expired" }, 403);
    if (claimed === "step_not_active") return c.json({ error: "step_not_active" }, 409);
    if (claimed === "max_depth_reached") return c.json({ error: "max_depth_reached" }, 409);
    if (claimed === "already_signed") return c.json({ error: "changeset_already_signed" }, 409);
    return c.json(signed);
  });
  return app;
}
