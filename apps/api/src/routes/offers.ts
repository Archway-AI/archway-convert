import type { ProfileBlock } from "@archwayai/convert-config";
import type { CatalogVariant } from "@archwayai/convert-host";
import {
  evaluateRuleset,
  type CopurchaseEdge,
  type EvaluationContext,
  type Ruleset,
} from "@archwayai/convert-rules-engine";
import {
  liveEdges,
  loadActiveWorkspace,
  needsCopurchaseEdges,
  readConsistently,
  readLiveEdgesCoalesced,
  sameRevision,
  withSnapshotCache,
  type SnapshotDeps,
} from "../cache.ts";
import { Hono } from "hono";
import { z } from "zod";
import type { ApiDeps } from "../app.ts";
import { EvaluationContextSchema, KeySchema, TenantIdSchema } from "../contract.ts";
import {
  CATALOG_TIMEOUT_MS,
  canonicalShopifyId,
  catalogNeeds,
  hydrateCatalogDetailed,
  MAX_HYDRATED_VARIANTS,
  withHostInventory,
} from "../offer-catalog.ts";
import { resolveOfferBinding } from "../offer-binding.ts";
import { parseJsonBody } from "../json.ts";

const NO_STORE = { "cache-control": "private, no-store" } as const;

const OFFERS_STATEMENT_TIMEOUT_MS = 1000;

const OffersRequest = z.strictObject({ rulesetId: KeySchema, context: EvaluationContextSchema });

type ProgressBarBlock = Extract<ProfileBlock, { blockType: "smart_cart_progress_bar" }>;
type CrossSellBlock = Extract<ProfileBlock, { blockType: "smart_cart_cross_sell" }>;
type AddonBlock = Extract<ProfileBlock, { blockType: "smart_cart_addon" }>;

const PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function lookupVariant(
  variantsById: ReadonlyMap<string, CatalogVariant>,
  id: string,
): CatalogVariant | undefined {
  return variantsById.get(id) ?? variantsById.get(canonicalShopifyId("ProductVariant", id));
}

function isSmartCartAddonEligible(
  block: AddonBlock,
  context: Omit<EvaluationContext, "copurchaseEdges">,
): boolean {
  const addonVariantKey = canonicalShopifyId("ProductVariant", block.variantId);
  const anchorLines = context.cart.lines.filter(
    (line) =>
      line.quantity > 0 && canonicalShopifyId("ProductVariant", line.variantId) !== addonVariantKey,
  );
  if (block.requiredProductIds && block.requiredProductIds.length > 0) {
    const required = new Set(
      block.requiredProductIds.map((id) => canonicalShopifyId("Product", id)),
    );
    if (!anchorLines.some((line) => required.has(canonicalShopifyId("Product", line.productId)))) {
      return false;
    }
  }
  if (block.requiredVariantIds && block.requiredVariantIds.length > 0) {
    const required = new Set(
      block.requiredVariantIds.map((id) => canonicalShopifyId("ProductVariant", id)),
    );
    if (
      !anchorLines.some((line) =>
        required.has(canonicalShopifyId("ProductVariant", line.variantId)),
      )
    ) {
      return false;
    }
  }
  if (block.requiredTags && block.requiredTags.length > 0) {
    const required = new Set(block.requiredTags);
    const lineTagHit = anchorLines.some((line) => line.tags?.some((tag) => required.has(tag)));
    const customerTagHit = context.customer?.tags?.some((tag) => required.has(tag)) ?? false;
    if (!lineTagHit && !customerTagHit) return false;
  }
  return true;
}

function addonProperties(
  attributes: readonly { readonly key: string; readonly value: string }[] | undefined,
): Record<string, string> | undefined {
  if (!attributes || attributes.length === 0) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const { key, value } of attributes) {
    if (PROTO_KEYS.has(key)) continue;
    out[key] = value;
    count++;
  }
  return count > 0 ? out : undefined;
}

function enrichCandidate<T extends { readonly variantId: string }>(
  candidate: T,
  variant: CatalogVariant | undefined,
) {
  if (!variant) return candidate;
  return {
    ...candidate,
    ...(variant.title ? { title: variant.title } : {}),
    ...(variant.variantTitle ? { variantTitle: variant.variantTitle } : {}),
    priceCents: variant.priceCents,
    ...(variant.currencyCode ? { currencyCode: variant.currencyCode } : {}),
    ...(variant.imageUrl ? { imageUrl: variant.imageUrl } : {}),
    available: variant.available,
  };
}

function projectSmartCart(
  smartCartBlocks: readonly ProfileBlock[],
  rulesetId: string,
  eligibleAddons: readonly AddonBlock[],
  variantsById: ReadonlyMap<string, CatalogVariant>,
) {
  const progressBar = smartCartBlocks.find(
    (block): block is ProgressBarBlock => block.blockType === "smart_cart_progress_bar",
  );
  const crossSellBlocks = smartCartBlocks.filter(
    (block): block is CrossSellBlock => block.blockType === "smart_cart_cross_sell",
  );
  const crossSell =
    crossSellBlocks.find((block) => block.rulesetKey === rulesetId) ?? crossSellBlocks[0];
  const addon = eligibleAddons.find(
    (block) => lookupVariant(variantsById, block.variantId)?.available !== false,
  );

  const tiers = progressBar?.tiers
    .toSorted((a, b) => a.thresholdCents - b.thresholdCents)
    .map((tier) => {
      const gift = tier.giftVariantId ? lookupVariant(variantsById, tier.giftVariantId) : undefined;
      return {
        thresholdCents: tier.thresholdCents,
        rewardType: tier.rewardType,
        label: tier.label,
        ...(tier.completedLabel !== undefined ? { completedLabel: tier.completedLabel } : {}),
        ...(tier.giftVariantId !== undefined ? { giftVariantId: tier.giftVariantId } : {}),
        ...(gift?.title ? { giftTitle: gift.title } : {}),
        ...(gift?.imageUrl ? { giftImageUrl: gift.imageUrl } : {}),
        ...(tier.discountPercent !== undefined ? { discountPercent: tier.discountPercent } : {}),
        ...(tier.discountCents !== undefined ? { discountCents: tier.discountCents } : {}),
      };
    });

  const excludedVariantIds =
    progressBar?.excludedVariantIds && progressBar.excludedVariantIds.length > 0
      ? [...progressBar.excludedVariantIds]
      : undefined;
  const excludedTags =
    progressBar?.excludedTags && progressBar.excludedTags.length > 0
      ? [...progressBar.excludedTags]
      : undefined;
  const tiersCurrencyCode = progressBar?.currencyCode;

  let addOn: Record<string, unknown> | undefined;
  if (addon) {
    const variant = lookupVariant(variantsById, addon.variantId);
    const properties = addonProperties(addon.customAttributes);
    addOn = {
      variantId: addon.variantId,
      title: addon.heading,
      ...(addon.description !== undefined ? { description: addon.description } : {}),
      ...(variant !== undefined ? { priceCents: variant.priceCents } : {}),
      ...(variant?.currencyCode ? { currencyCode: variant.currencyCode } : {}),
      ...(variant?.imageUrl ? { imageUrl: variant.imageUrl } : {}),
      ...(addon.ctaLabel !== undefined ? { ctaLabel: addon.ctaLabel } : {}),
      ...(addon.defaultEnabled !== undefined ? { defaultEnabled: addon.defaultEnabled } : {}),
      ...(properties !== undefined ? { properties } : {}),
    };
  }

  return {
    ...(tiers !== undefined ? { tiers } : {}),
    ...(tiersCurrencyCode !== undefined ? { tiersCurrencyCode } : {}),
    ...(excludedVariantIds !== undefined ? { excludedVariantIds } : {}),
    ...(excludedTags !== undefined ? { excludedTags } : {}),
    ...(crossSell !== undefined
      ? {
          crossSellHeading: crossSell.heading,
          crossSellCtaLabel: crossSell.ctaLabel,
          crossSellMaxItems: crossSell.maxItems,
        }
      : {}),
    ...(addOn !== undefined ? { addOn } : {}),
    noteEnabled: true as const,
  };
}

export function offersRoutes(options: ApiDeps & SnapshotDeps) {
  const deps = withSnapshotCache(options);
  const app = new Hono();
  app.post("/", async (c) => {
    // Fail closed unless an explicit storefront session resolver authenticates the caller.
    if (!deps.resolveStorefrontSession) return c.json({ error: "unauthorized" }, 401, NO_STORE);
    const headers = [c.req.header("x-tenant-id"), c.req.header("x-archway-tenant-id")].filter(
      (id): id is string => id !== undefined,
    );
    const session = await deps.resolveStorefrontSession(c.req.raw);
    const tenant = TenantIdSchema.safeParse(session?.tenantId);
    if (!tenant.success) return c.json({ error: "unauthorized" }, 401, NO_STORE);
    const tenantId = tenant.data;
    if (headers.some((id) => id.toLowerCase() !== tenantId))
      return c.json({ error: "forbidden" }, 403, NO_STORE);
    const limited = deps.checkTenantRateLimit?.(c, "/v1/offers", tenantId);
    if (limited) return limited;
    const raw = parseJsonBody(await c.req.text());
    const parsed = OffersRequest.safeParse(raw.ok ? raw.value : null);
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400, NO_STORE);
    // Shopper-supplied catalog data is never trusted: inventory and availability come from the host only.
    const { catalog: _ignoredCatalog, ...safeContext } = parsed.data.context;
    const { rulesetId } = parsed.data;
    const context = safeContext;
    const productIds = [...new Set(context.cart.lines.map((line) => line.productId))];
    const workspace = await loadActiveWorkspace(
      deps.pool,
      tenantId,
      deps.snapshotCache,
      deps.telemetry,
      { statementTimeoutMs: OFFERS_STATEMENT_TIMEOUT_MS },
    );
    let activeWorkspace = workspace;
    let ruleset = workspace?.rulesetsByKey[rulesetId];
    if (!workspace || !ruleset) return c.json({ error: "ruleset_not_found" }, 404, NO_STORE);
    const evaluate = async (active: Ruleset, copurchaseEdges: readonly CopurchaseEdge[]) => {
      const { catalog, variantsById } = await hydrateCatalogDetailed(
        deps.hostPort,
        tenantId,
        catalogNeeds(active, context.cart.lines),
      );
      const evaluation: Omit<EvaluationContext, "copurchaseEdges"> = {
        ...context,
        cart: { ...context.cart, lines: withHostInventory(context.cart.lines, catalog) },
        ...(catalog.length > 0 ? { catalog } : {}),
        nowIso: (deps.now?.() ?? new Date()).toISOString(),
      };
      return {
        evaluation,
        variantsById,
        result: evaluateRuleset(active, { ...evaluation, copurchaseEdges }),
      };
    };
    // Edges are read only when the edgeless result shows a co-purchase rule or fallback would consume them.
    const edgeless = await evaluate(ruleset, []);
    let result = edgeless.result;
    let variantsById = edgeless.variantsById;
    if (productIds.length > 0 && needsCopurchaseEdges(ruleset, result)) {
      const live = await readLiveEdgesCoalesced(
        deps.pool,
        tenantId,
        productIds,
        deps.snapshotCache,
        OFFERS_STATEMENT_TIMEOUT_MS,
      );
      // The edges' own statement saw the tenant row: a pause since the workspace probe fails closed.
      if (live.tenant?.status !== "active")
        return c.json({ error: "ruleset_not_found" }, 404, NO_STORE);
      if (sameRevision(workspace, live.tenant)) {
        result = evaluateRuleset(ruleset, { ...edgeless.evaluation, copurchaseEdges: live.edges });
      } else {
        // The configuration changed between the two reads: re-read both in one snapshot so the ruleset and its edges
        // come from a state that actually existed.
        const consistent = await readConsistently(
          deps.pool,
          tenantId,
          deps.snapshotCache,
          deps.telemetry,
          OFFERS_STATEMENT_TIMEOUT_MS,
          async (client, fresh) => {
            const current = fresh.rulesetsByKey[rulesetId];
            return current ? liveEdges(client, tenantId, productIds, [current]) : [];
          },
        );
        ruleset = consistent?.workspace.rulesetsByKey[rulesetId];
        if (!consistent || !ruleset) return c.json({ error: "ruleset_not_found" }, 404, NO_STORE);
        activeWorkspace = consistent.workspace;
        const reEvaluated = await evaluate(ruleset, consistent.data);
        result = reEvaluated.result;
        variantsById = reEvaluated.variantsById;
      }
    }
    const active = ruleset;
    const { candidates: ranked, matchedRuleIds } = result;
    const boundCandidates = ranked.flatMap((candidate) => {
      const resolved = resolveOfferBinding(
        context.cart.lines,
        candidate,
        undefined,
        active,
        context.triggerLineId,
      );
      return resolved ? [{ ...candidate, ...resolved }] : [];
    });

    const smartCartBlocks = activeWorkspace?.smartCartBlocks ?? [];
    const hydratedVariants = new Map(variantsById);
    const eligibleAddons =
      smartCartBlocks.length > 0
        ? smartCartBlocks.filter(
            (block): block is AddonBlock =>
              block.blockType === "smart_cart_addon" && isSmartCartAddonEligible(block, context),
          )
        : [];

    if (smartCartBlocks.length > 0) {
      const progressBar = smartCartBlocks.find(
        (block): block is ProgressBarBlock => block.blockType === "smart_cart_progress_bar",
      );
      const missingIds: string[] = [];
      const seen = new Set<string>(
        [...hydratedVariants.keys()].map((id) => canonicalShopifyId("ProductVariant", id)),
      );
      const queue = (id: string | undefined): void => {
        if (!id || missingIds.length >= MAX_HYDRATED_VARIANTS) return;
        const key = canonicalShopifyId("ProductVariant", id);
        if (!seen.has(key)) {
          seen.add(key);
          missingIds.push(key);
        }
      };
      for (const candidate of boundCandidates) queue(candidate.variantId);
      for (const tier of progressBar?.tiers ?? []) queue(tier.giftVariantId);
      for (const addon of eligibleAddons) queue(addon.variantId);

      if (missingIds.length > 0) {
        try {
          const extra = await deps.hostPort.resolveCatalogVariants({
            tenantId,
            variantIds: missingIds,
            signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
          });
          for (const variant of extra) {
            hydratedVariants.set(variant.variantId, variant);
            hydratedVariants.set(canonicalShopifyId("ProductVariant", variant.variantId), variant);
          }
        } catch {
          // Fail open: keep rules and Smart Cart projections working when the host is unbound or slow.
        }
      }
    }

    const candidates = boundCandidates.map((candidate) =>
      enrichCandidate(candidate, lookupVariant(hydratedVariants, candidate.variantId)),
    );
    const effectiveCopy = candidates.find((candidate) => candidate.copyOverride)?.copyOverride;
    const smartCart =
      smartCartBlocks.length > 0
        ? projectSmartCart(smartCartBlocks, rulesetId, eligibleAddons, hydratedVariants)
        : undefined;

    return c.json(
      {
        rulesetId,
        candidates,
        matchedRuleIds,
        ...(effectiveCopy ? { copyOverride: effectiveCopy } : {}),
        ...smartCart,
      },
      200,
      NO_STORE,
    );
  });
  return app;
}
