import { type ProfileBlock } from "@archwayai/convert-config";
import { withTenantTransaction } from "@archwayai/convert-db";
import type { Ruleset } from "@archwayai/convert-rules-engine";
import { Hono } from "hono";
import { z } from "zod";
import {
  OfferSchema,
  ShopifyTokenError,
  evaluatePostPurchaseStep,
  signShopifyChangesetJwt,
  verifyOffer,
  verifyShopifyPostPurchaseToken,
} from "../../../../packages/post-purchase/dist/index.js";
import type { ApiDeps } from "../app.ts";
import { EvaluationContextSchema, KeySchema, OrderIdSchema, TenantIdSchema } from "../contract.ts";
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
const StepSchema = PurchaseSchema.extend({
  context: EvaluationContextSchema,
  paymentSucceeded: z.boolean().default(true),
  stepStartedAt: z.int().nonnegative().optional(),
  stepKey: KeySchema.optional(),
  stepHistory: z.array(KeySchema).max(5).optional(),
  acceptedVariantIds: z.array(z.string().min(1).max(256)).max(5).optional(),
});
const ChangesetSchema = PurchaseSchema.extend({
  offer: OfferSchema,
  shopifyToken: z.string().min(1).optional(),
});

async function loadFunnel(deps: ApiDeps, purchase: Purchase, includeRules: boolean) {
  const { tenantId, funnelKey, orderId, referenceId } = purchase;
  return withTenantTransaction(deps.pool, tenantId, async (client) => {
    const blocks = await client.query<{ config_json: ProfileBlock }>(
      `select b.config_json from convert.blocks b join convert.tenants t using (tenant_id)
       where tenant_id=$1 and t.status='active' and b.enabled and b.surface='post_purchase'
       and b.block_type='post_purchase_funnel' and b.slot='purchase.checkout.post-purchase.render'
       and ($2::text is null or b.key=$2)
       order by b.display_order,b.key limit 1`,
      [tenantId, funnelKey ?? null],
    );
    const funnel = blocks.rows[0]?.config_json;
    if (funnel?.blockType !== "post_purchase_funnel") return null;
    const keys = funnel.steps.flatMap((step) => (step.rulesetKey ? [step.rulesetKey] : []));
    const rulesets =
      includeRules && keys.length > 0
        ? (
            await client.query<{ definition_json: Ruleset }>(
              `select definition_json from convert.rulesets where tenant_id=$1 and enabled and key=any($2::text[])`,
              [tenantId, keys],
            )
          ).rows.map((row) => row.definition_json)
        : [];
    // Bind the Shopify purchase reference as well as the optional host order to the offer HMAC.
    return {
      tenantId,
      orderId: JSON.stringify([referenceId, orderId ?? null]),
      funnel,
      rulesets,
      signingKey: (deps.postPurchaseSigningKey ?? deps.subjectHashKey).reveal(),
    };
  });
}

export function postPurchaseRoutes(deps: ApiDeps) {
  const app = new Hono<SignedEnv>();
  const now = () => deps.now?.().getTime() ?? Date.now();
  app.post("/offer", async (c) => {
    const body = parseJsonBody(c.var.rawBody);
    const parsed = StepSchema.safeParse(body.ok ? body.value : null);
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    const request = parsed.data;
    const scope = await loadFunnel(deps, request, true);
    if (!scope) return c.json({ decision: "complete", redirectTo: "/orders/thanks" });
    const nowMs = now();
    const result = evaluatePostPurchaseStep(
      { ...request, ...scope, stepStartedAt: request.stepStartedAt ?? nowMs },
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
      heading: step.heading,
      body: step.subheading ?? "",
      acceptLabel: "Add to order",
      declineLabel: "No thanks",
      timerSeconds: Math.ceil((result.offer.expiresAt - nowMs) / 1000),
    });
  });
  app.post("/sign-changeset", async (c) => {
    const body = parseJsonBody(c.var.rawBody);
    const parsed = ChangesetSchema.safeParse(body.ok ? body.value : null);
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    const apiKey = deps.shopifyApiKey;
    const appSecret = deps.shopifyAppSecret?.reveal();
    if (!apiKey || !appSecret) return c.json({ error: "shopify_not_configured" }, 503);
    const { referenceId, offer, shopifyToken } = parsed.data;
    const scope = await loadFunnel(deps, parsed.data, false);
    const nowMs = now();
    if (!scope || !verifyOffer(scope, offer, nowMs)) return c.json({ error: "invalid_offer" }, 403);
    if (shopifyToken !== undefined) {
      try {
        verifyShopifyPostPurchaseToken(shopifyToken, appSecret, {
          expectedReferenceId: referenceId,
          nowMs,
        });
      } catch (error) {
        if (error instanceof ShopifyTokenError)
          return c.json({ error: "invalid_shopify_token" }, 401);
        throw error;
      }
    }
    try {
      const title = scope.funnel.steps.find((step) => step.stepKey === offer.stepKey)!.heading;
      return c.json(
        signShopifyChangesetJwt({ apiKey, appSecret, referenceId, offer, title, nowMs }),
      );
    } catch (error) {
      if (error instanceof ShopifyTokenError) return c.json({ error: "invalid_offer" }, 400);
      throw error;
    }
  });
  return app;
}
