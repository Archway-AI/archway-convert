import type { CheckoutClient } from "./client.ts";
import type {
  Attribute,
  CheckoutBlock,
  Clarification,
  FollowUp,
  RenderRequest,
  Surface,
  SurveyAnswer,
  SurveyIncentive,
} from "./contract.ts";

export type CartChange =
  | { type: "addCartLine"; merchandiseId: string; quantity: 1; attributes: Attribute[] }
  | { type: "updateCartLine"; id: string; merchandiseId: string; attributes: Attribute[] };
export interface MountOptions {
  client: CheckoutClient;
  request: RenderRequest;
  applyCartLinesChange?: (change: CartChange) => Promise<{ type: "success" | "error" }>;
}
type SurveyCard = Extract<CheckoutBlock, { type: "survey_card" }>;
export type BlockView =
  | Exclude<CheckoutBlock, { type: "control_holdout" }>
  | { type: "clarification"; blockKey: string; surveyKey: string; followUp: FollowUp }
  | { type: "incentive"; blockKey: string; surveyKey: string; incentive: SurveyIncentive }
  | { type: "pending"; blockKey: string };
export type CheckoutView = { kind: "empty" } | { kind: "blocks"; blocks: readonly BlockView[] };

const UNSAFE_TEXT_RE = /[<>\p{Cc}\p{Cf}\u2028\u2029]/u;

function parseIncentive(raw: unknown): SurveyIncentive | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "couponCode" && key !== "label" && key !== "autoApply") return undefined;
  }
  const { couponCode, label, autoApply } = record;
  if (
    typeof couponCode !== "string" ||
    couponCode.length > 64 ||
    couponCode.trim().length === 0 ||
    UNSAFE_TEXT_RE.test(couponCode)
  ) {
    return undefined;
  }
  if (
    label !== undefined &&
    (typeof label !== "string" ||
      label.length > 160 ||
      label.trim().length === 0 ||
      UNSAFE_TEXT_RE.test(label))
  ) {
    return undefined;
  }
  if (autoApply !== undefined && typeof autoApply !== "boolean") {
    return undefined;
  }
  return {
    couponCode: couponCode.trim(),
    ...(label !== undefined ? { label: label.trim() } : {}),
    ...(autoApply !== undefined ? { autoApply } : {}),
  };
}

// One client per checkout session. Remounts share impressions without retaining old sessions.
const impressions = new WeakMap<CheckoutClient, Set<string>>();
/** A canonical Shopify Order or OrderIdentity GID keys by its numeric id; anything else keys as given. */
function orderKey(orderId: string) {
  return SHOPIFY_ORDER_GID_RE.exec(orderId)?.[1] ?? orderId;
}
const SHOPIFY_ORDER_GID_RE = /^gid:\/\/shopify\/(?:Order|OrderIdentity)\/([1-9]\d{0,19})$/;
async function beacon(send: () => Promise<unknown>) {
  try {
    await send();
  } catch {
    /* Analytics must never interrupt checkout. */
  }
}

export async function mountCheckoutBlocks(surface: Surface, options: MountOptions) {
  const { client, request, applyCartLinesChange } = options;
  const { tenantId, slot, orderId, cartToken } = request;
  const blocks = new Map<string, BlockView>();
  const earnedIncentives = new Map<string, SurveyIncentive>();
  function mountSurvey(block: SurveyCard) {
    if (!orderId || surface === "checkout") return;
    blocks.set(block.blockKey, block);
    const seen = impressions.get(client) ?? new Set<string>();
    const { surveyKey } = block;
    const id = JSON.stringify([tenantId.toLowerCase(), surveyKey, orderKey(orderId)]);
    if (seen.has(id)) return;
    seen.add(id);
    impressions.set(client, seen);
    void beacon(() =>
      client.recordSurveyImpression({ tenantId, surveyKey, orderId, surface, slot }),
    );
  }

  try {
    const response = await client.renderBlock(request);
    if (
      response.contract === "CHECKOUTBLOCKS1" &&
      response.tenantId === tenantId.toLowerCase() &&
      response.slot === slot &&
      response.failOpen === false
    ) {
      for (const block of response.blocks) {
        switch (block.type) {
          case "control_holdout":
            // The render endpoint commits both arms' exposures, including the holdout.
            break;
          case "callout_banner":
            blocks.set(block.blockKey, block);
            break;
          case "upsell_offer":
            if (block.offers.length) blocks.set(block.blockKey, block);
            break;
          case "survey_card":
            mountSurvey(block);
            break;
        }
      }
    }
  } catch {
    blocks.clear();
  }

  // Replace the actionable state before awaiting I/O to prevent repeat clicks.
  async function run(blockKey: string, action: () => Promise<BlockView | void>) {
    const pending = { type: "pending", blockKey } as const;
    blocks.set(blockKey, pending);
    try {
      const next = await action();
      if (next && blocks.get(blockKey) === pending) blocks.set(blockKey, next);
    } catch {
      /* A failed action removes just this block. */
    } finally {
      if (blocks.get(blockKey) === pending) blocks.delete(blockKey);
    }
  }
  return {
    get view(): CheckoutView {
      return blocks.size ? { kind: "blocks", blocks: [...blocks.values()] } : { kind: "empty" };
    },
    close(blockKey: string) {
      blocks.delete(blockKey);
      earnedIncentives.delete(blockKey);
    },
    async accept(blockKey: string, variantId: string) {
      const block = blocks.get(blockKey);
      if (block?.type !== "upsell_offer" || !applyCartLinesChange) return;
      const offer = block.offers.find((item) => item.variantId === variantId);
      if (!offer) return;
      await run(blockKey, async () => {
        const from = offer.upgradeFromVariantId;
        const original = from
          ? request.cartLines.find((line) => line.variantId === from)
          : undefined;
        if (from && !original) return;
        // Updating a cart line replaces its attributes. Keep unrelated customizations.
        const merged = new Map(
          original?.attributes?.map((attribute) => [attribute.key, attribute]),
        );
        for (const attribute of offer.customAttributes) merged.set(attribute.key, attribute);
        const attributes = [...merged.values()];
        const result = await applyCartLinesChange(
          original
            ? { type: "updateCartLine", id: original.lineId, merchandiseId: variantId, attributes }
            : { type: "addCartLine", merchandiseId: variantId, quantity: 1, attributes },
        );
        if (result.type === "success") {
          void beacon(() =>
            client.trackEvent({
              tenantId,
              cartToken,
              slot,
              surface,
              blockKey,
              event: "accept",
              variantId,
            }),
          );
        }
      });
    },
    async submit(blockKey: string, answer: SurveyAnswer) {
      const block = blocks.get(blockKey);
      if (block?.type !== "survey_card" || !orderId) return;
      const { surveyKey } = block;
      await run(blockKey, async () => {
        const response = await client.submitSurvey({ ...answer, tenantId, surveyKey, orderId });
        if (
          response.status !== "recorded" ||
          response.surveyKey !== surveyKey ||
          orderKey(response.orderId) !== orderKey(orderId)
        ) {
          return;
        }
        const incentive = parseIncentive(response.incentive);
        if (response.followUp) {
          if (incentive && blocks.get(blockKey)?.type === "pending") {
            earnedIncentives.set(blockKey, incentive);
          }
          return { type: "clarification", blockKey, surveyKey, followUp: response.followUp };
        }
        if (incentive) {
          return { type: "incentive", blockKey, surveyKey, incentive };
        }
      });
    },
    async clarify(blockKey: string, answer: Clarification) {
      const block = blocks.get(blockKey);
      if (block?.type !== "clarification" || !orderId) return;
      const incentive = earnedIncentives.get(blockKey);
      earnedIncentives.delete(blockKey);
      await run(blockKey, async () => {
        await client.clarifySurvey({ ...answer, tenantId, surveyKey: block.surveyKey, orderId });
        if (incentive) {
          return { type: "incentive", blockKey, surveyKey: block.surveyKey, incentive };
        }
      });
    },
  };
}

export type CheckoutController = Awaited<ReturnType<typeof mountCheckoutBlocks>>;
export const mountCheckout = (options: MountOptions) => mountCheckoutBlocks("checkout", options);
export const mountThankYou = (options: MountOptions) => mountCheckoutBlocks("thank_you", options);
export const mountOrderStatus = (options: MountOptions) =>
  mountCheckoutBlocks("order_status", options);
