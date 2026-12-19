import { timingSafeEqual } from "node:crypto";
import { type ProfileBlock } from "@archwayai/convert-config";
import { withTenantTransaction } from "@archwayai/convert-db";
import {
  evaluateRuleset,
  type CopurchaseEdge,
  type EvaluationContext,
  type Ruleset,
} from "@archwayai/convert-rules-engine";
import { Hono, type Context } from "hono";
import { z } from "zod";
import {
  OfferSchema,
  ShopifyTokenError,
  evaluatePostPurchaseStep,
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
           join convert.tenants t using (tenant_id)
           where tenant_id = $1 and t.status = 'active' and b.enabled and b.surface = 'post_purchase'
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
           where tenant_id = $1 and enabled and key in (select key from rs_keys)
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
             where x.tenant_id = $1
               and exists (select 1 from rs_keys)
               and cardinality($4::text[]) > 0
               and x.source_product_id = any($4::text[])
           ) e
           left join convert.tenant_order_counters tc on tc.tenant_id = e.tenant_id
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
  funnel: Extract<ProfileBlock, { blockType: "post_purchase_funnel" }>,
  rulesets: readonly Ruleset[],
  edges: readonly CopurchaseEdge[],
  rawContext: z.output<typeof EvaluationContextSchema>,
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
  const resolved = await deps.hostPort.resolveCatalogVariants({ tenantId, variantIds });
  return {
    ...baseContext,
    catalog: resolved.map((v) => ({
      productId: v.productId,
      variantId: v.variantId,
      priceCents: v.priceCents,
      collectionIds: [],
      available: v.available,
    })),
  };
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
    const request = { ...parsed.data, tenantId: tenant.tenantId };
    const scope = await loadFunnel(
      deps,
      request,
      true,
      request.context.cart.lines.map((line) => line.productId),
    );
    if (!scope) return c.json({ decision: "complete", redirectTo: "/orders/thanks" });
    const nowMs = now();
    const trustedContext = await trustedPostPurchaseContext(
      deps,
      scope.tenantId,
      scope.funnel,
      scope.rulesets,
      scope.edges,
      request.context,
      request.stepKey,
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
        stepStartedAt: request.stepStartedAt ?? nowMs,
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
    try {
      verifyShopifyPostPurchaseToken(shopifyToken, appSecret, {
        expectedReferenceId: referenceId,
        nowMs,
      });
    } catch (error) {
      if (error instanceof ShopifyTokenError) {
        return c.json({ error: "invalid_shopify_token" }, 401);
      }
      throw error;
    }
    let signed: ReturnType<typeof signShopifyChangesetJwt>;
    try {
      const title = scope.funnel.steps.find((step) => step.stepKey === offer.stepKey)!.heading;
      signed = signShopifyChangesetJwt({ apiKey, appSecret, referenceId, offer, title, nowMs });
    } catch (error) {
      if (error instanceof ShopifyTokenError) return c.json({ error: "invalid_offer" }, 400);
      throw error;
    }
    // One signed changeset per (reference, funnel, step): a replayed offer cannot mint a second add_variant.
    // The share lock on the active tenant row serializes against shop/redact, which flips status first, so a
    // concurrent uninstall can never gain a ledger row after the redaction commits.
    const claimed = await withTenantTransaction(deps.pool, tenantId, async (client) => {
      const active = await client.query(
        "select 1 from convert.tenants where tenant_id = $1 and status = 'active' for share",
        [tenantId],
      );
      if (active.rowCount !== 1) return "tenant_inactive" as const;
      const inserted = await client.query(
        `insert into convert.post_purchase_changeset_ledger (tenant_id, reference_id, funnel_key, step_key)
         values ($1, $2, $3, $4)
         on conflict do nothing
         returning 1`,
        [tenantId, referenceId, scope.funnel.key, offer.stepKey],
      );
      return inserted.rowCount === 1 ? ("claimed" as const) : ("already_signed" as const);
    });
    if (claimed === "tenant_inactive") return c.json({ error: "tenant_inactive" }, 403);
    if (claimed === "already_signed") return c.json({ error: "changeset_already_signed" }, 409);
    return c.json(signed);
  });
  return app;
}
