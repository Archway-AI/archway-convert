import type { CheckoutClient } from "./client.ts";
import type {
  Attribute,
  CartLine,
  CheckoutBlock,
  Clarification,
  FollowUp,
  RenderRequest,
  Surface,
  SurveyAnswer,
  SurveyIncentive,
  SurveyOption,
  SurveyQuestionType,
  UpsellOffer,
} from "./contract.ts";

export type CartChange =
  | { type: "addCartLine"; merchandiseId: string; quantity: 1; attributes: Attribute[] }
  | { type: "updateCartLine"; id: string; merchandiseId: string; attributes: Attribute[] };
export interface MountOptions {
  client: CheckoutClient;
  request: RenderRequest;
  applyCartLinesChange?: (change: CartChange) => Promise<{ type: "success" | "error" }>;
  /** The live cart lines at accept time; falls back to the mount-time `request.cartLines`. */
  readCartLines?: () => readonly CartLine[] | undefined;
  /** False when Shopify forbids adding cart lines here (Thank You, Order Status, restricted checkouts). */
  canAddCartLine?: () => boolean;
  /** False when Shopify forbids updating cart lines here. */
  canUpdateCartLine?: () => boolean;
}
type SurveyCard = Extract<CheckoutBlock, { type: "survey_card" }>;
type PendingOffer = { block: Extract<CheckoutBlock, { type: "upsell_offer" }>; variantId: string };
export type BlockView =
  | Exclude<CheckoutBlock, { type: "control_holdout" }>
  | { type: "clarification"; blockKey: string; surveyKey: string; followUp: FollowUp }
  | { type: "incentive"; blockKey: string; surveyKey: string; incentive: SurveyIncentive }
  | { type: "pending"; blockKey: string; adding?: PendingOffer; survey?: SurveyCard };
export type CheckoutView = { kind: "empty" } | { kind: "blocks"; blocks: readonly BlockView[] };

const UNSAFE_TEXT_RE = /[<>\p{Cc}\p{Cf}\u2028\u2029]/u;

/** Length in Unicode code points, so an astral emoji counts once as it does in the producer schemas. */
const codePoints = (value: string) => [...value].length;

function parseIncentive(raw: unknown): SurveyIncentive | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "couponCode" && key !== "label" && key !== "autoApply") return undefined;
  }
  const { couponCode, label, autoApply } = record;
  if (
    typeof couponCode !== "string" ||
    codePoints(couponCode) > 64 ||
    couponCode.trim().length === 0 ||
    UNSAFE_TEXT_RE.test(couponCode)
  ) {
    return undefined;
  }
  if (
    label !== undefined &&
    (typeof label !== "string" ||
      codePoints(label) > 160 ||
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

const CONTROL_RE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const BLOCK_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const MAX_BLOCKS = 16;
const MAX_OFFERS = 10;
const MAX_OPTIONS = 32;
// Bounds mirror `packages/config` and `apps/api/src/contract.ts` so no valid server block is dropped.
const MAX_ATTRIBUTES = 64;
const MAX_ATTRIBUTE_KEY = 128;
const MAX_ATTRIBUTE_VALUE = 512;
const MAX_COPY = 200;
const MAX_ID = 256;
// Host catalog titles join a product title and its variant option values, each up to 255 characters.
const MAX_OFFER_TITLE = 2048;
const BANNER_TONES: ReadonlySet<string> = new Set(["info", "success", "warning", "neutral"]);
const QUESTION_TYPES: ReadonlySet<string> = new Set([
  "single_choice",
  "multi_response",
  "nps",
  "open_ended",
  "date",
]);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A non-blank string of at most `max` code points, free of control, format and line-separator characters. */
function text(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    value.length <= max * 2 &&
    codePoints(value) <= max &&
    value.trim().length > 0 &&
    !CONTROL_RE.test(value)
  );
}
const optionalText = (value: unknown, max: number) => value === undefined || text(value, max);
const isBlockKey = (value: unknown): value is string =>
  typeof value === "string" && BLOCK_KEY_RE.test(value);
const nonNegInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const safeInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value);

function parseList<T>(raw: unknown, max: number, item: (value: unknown) => T | undefined) {
  if (!Array.isArray(raw) || raw.length > max) return undefined;
  const parsed: T[] = [];
  for (const value of raw) {
    const result = item(value);
    if (result === undefined) return undefined;
    parsed.push(result);
  }
  return parsed;
}

function parseAttribute(raw: unknown): Attribute | undefined {
  if (!isObject(raw) || !text(raw["key"], MAX_ATTRIBUTE_KEY) || typeof raw["value"] !== "string")
    return undefined;
  const value = raw["value"];
  if (value.length > MAX_ATTRIBUTE_VALUE * 2 || codePoints(value) > MAX_ATTRIBUTE_VALUE)
    return undefined;
  if (CONTROL_RE.test(value)) return undefined;
  return { key: raw["key"], value };
}

function parseOption(raw: unknown): SurveyOption | undefined {
  if (!isObject(raw) || !isBlockKey(raw["key"]) || !text(raw["label"], 160)) return undefined;
  return { key: raw["key"], label: raw["label"] };
}

function parseOffer(raw: unknown): UpsellOffer | undefined {
  if (!isObject(raw) || !text(raw["variantId"], MAX_ID)) return undefined;
  const { productId, title, priceCents, currencyCode, badge, discountPercent } = raw;
  const { upgradeFromVariantId, priceDeltaCents } = raw;
  const customAttributes = parseList(raw["customAttributes"] ?? [], MAX_ATTRIBUTES, parseAttribute);
  if (
    !customAttributes ||
    !optionalText(productId, MAX_ID) ||
    !optionalText(title, MAX_OFFER_TITLE) ||
    !optionalText(badge, MAX_COPY) ||
    !optionalText(upgradeFromVariantId, MAX_ID) ||
    (priceCents !== undefined && !nonNegInt(priceCents)) ||
    (priceDeltaCents !== undefined && !safeInt(priceDeltaCents)) ||
    (currencyCode !== undefined &&
      (typeof currencyCode !== "string" || !CURRENCY_RE.test(currencyCode))) ||
    (discountPercent !== undefined &&
      (typeof discountPercent !== "number" ||
        !Number.isFinite(discountPercent) ||
        discountPercent < 0 ||
        discountPercent > 100))
  ) {
    return undefined;
  }
  return {
    variantId: raw["variantId"] as string,
    ...(productId !== undefined ? { productId: productId as string } : {}),
    ...(title !== undefined ? { title: title as string } : {}),
    ...(priceCents !== undefined ? { priceCents: priceCents as number } : {}),
    ...(currencyCode !== undefined ? { currencyCode: currencyCode as string } : {}),
    ...(badge !== undefined ? { badge: badge as string } : {}),
    ...(discountPercent !== undefined ? { discountPercent: discountPercent as number } : {}),
    ...(upgradeFromVariantId !== undefined
      ? { upgradeFromVariantId: upgradeFromVariantId as string }
      : {}),
    ...(priceDeltaCents !== undefined ? { priceDeltaCents: priceDeltaCents as number } : {}),
    customAttributes,
  };
}

/** An offer that needs a configurator flow before it can be added; checkout upsells are direct-add only. */
const requiresConfiguration = (raw: unknown) =>
  isObject(raw) &&
  isObject(raw["attributeBinding"]) &&
  raw["attributeBinding"]["mode"] === "requires_configuration";

/**
 * One server-returned block rebuilt from an allowlist of bounded, control-character-free fields, or undefined. Unknown
 * fields are dropped; a malformed block is skipped rather than rendered.
 */
export function parseCheckoutBlock(raw: unknown): CheckoutBlock | undefined {
  if (!isObject(raw) || !isBlockKey(raw["blockKey"])) return undefined;
  const key = raw["blockKey"];
  switch (raw["type"]) {
    case "control_holdout":
      return isObject(raw["experiment"])
        ? { type: "control_holdout", blockKey: key, experiment: raw["experiment"] as never }
        : undefined;
    case "callout_banner": {
      const { title, body, tone } = raw;
      if (!text(title, 160) || !text(body, 1000) || typeof tone !== "string") return undefined;
      if (!BANNER_TONES.has(tone)) return undefined;
      return { type: "callout_banner", blockKey: key, title, body, tone: tone as never };
    }
    case "upsell_offer": {
      const { heading, ctaLabel } = raw;
      const rawOffers = raw["offers"];
      const offers =
        Array.isArray(rawOffers) && rawOffers.length <= MAX_OFFERS
          ? parseList(
              rawOffers.filter((offer) => !requiresConfiguration(offer)),
              MAX_OFFERS,
              parseOffer,
            )
          : undefined;
      if (!text(heading, MAX_COPY) || !text(ctaLabel, MAX_COPY) || !offers) return undefined;
      return { type: "upsell_offer", blockKey: key, heading, ctaLabel, offers };
    }
    case "survey_card": {
      const { surveyKey, prompt, questionType, maxSelections, allowOther, otherLabel } = raw;
      const options = parseList(raw["options"], MAX_OPTIONS, parseOption);
      if (
        !isBlockKey(surveyKey) ||
        !text(prompt, 500) ||
        !options ||
        typeof allowOther !== "boolean" ||
        !optionalText(otherLabel, 160) ||
        (questionType !== undefined &&
          (typeof questionType !== "string" || !QUESTION_TYPES.has(questionType))) ||
        (maxSelections !== undefined &&
          (!nonNegInt(maxSelections) || maxSelections < 1 || maxSelections > MAX_OPTIONS))
      ) {
        return undefined;
      }
      return {
        type: "survey_card",
        blockKey: key,
        surveyKey,
        prompt,
        ...(questionType !== undefined ? { questionType: questionType as SurveyQuestionType } : {}),
        ...(maxSelections !== undefined ? { maxSelections } : {}),
        options,
        allowOther,
        ...(otherLabel !== undefined ? { otherLabel: otherLabel as string } : {}),
      };
    }
    default:
      return undefined;
  }
}

/** A server-returned survey follow-up rebuilt from bounded fields, or undefined. */
export function parseFollowUp(raw: unknown): FollowUp | undefined {
  if (!isObject(raw)) return undefined;
  const { parentOptionKey, prompt, allowFreeText } = raw;
  const options =
    raw["options"] === undefined ? undefined : parseList(raw["options"], MAX_OPTIONS, parseOption);
  if (
    !isBlockKey(parentOptionKey) ||
    !text(prompt, 500) ||
    typeof allowFreeText !== "boolean" ||
    (raw["options"] !== undefined && !options)
  ) {
    return undefined;
  }
  return { parentOptionKey, prompt, ...(options ? { options } : {}), allowFreeText };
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
  const { client, request, applyCartLinesChange, readCartLines } = options;
  const canAdd = options.canAddCartLine ?? (() => true);
  const canUpdate = options.canUpdateCartLine ?? (() => true);
  // Never show an add or upgrade button the buyer cannot use.
  const actionable = (offer: UpsellOffer) =>
    offer.upgradeFromVariantId === undefined ? canAdd() : canUpdate();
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
      response.failOpen === false &&
      Array.isArray(response.blocks)
    ) {
      for (const raw of response.blocks.slice(0, MAX_BLOCKS)) {
        const block = parseCheckoutBlock(raw);
        if (!block) continue;
        switch (block.type) {
          case "control_holdout":
            // The render endpoint commits both arms' exposures, including the holdout.
            break;
          case "callout_banner":
            blocks.set(block.blockKey, block);
            break;
          case "upsell_offer": {
            if (!applyCartLinesChange) break;
            const offers = block.offers.filter(actionable);
            if (offers.length) blocks.set(block.blockKey, { ...block, offers });
            break;
          }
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
  async function run(
    blockKey: string,
    action: () => Promise<BlockView | void>,
    adding?: PendingOffer,
  ) {
    const current = blocks.get(blockKey);
    const pending = {
      type: "pending",
      blockKey,
      ...(adding ? { adding } : {}),
      ...(current?.type === "survey_card" ? { survey: current } : {}),
    } as const;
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
      await run(
        blockKey,
        async () => {
          const from = offer.upgradeFromVariantId;
          // Resolve against the live cart: line IDs and attributes may have changed since mount.
          const lines = readCartLines?.() ?? request.cartLines;
          const original = from ? lines.find((line) => line.variantId === from) : undefined;
          if (from && !original) return;
          // Updating a cart line replaces its attributes. Keep unrelated customizations.
          const merged = new Map(
            original?.attributes?.map((attribute) => [attribute.key, attribute]),
          );
          for (const attribute of offer.customAttributes) merged.set(attribute.key, attribute);
          const attributes = [...merged.values()];
          const result = await applyCartLinesChange(
            original
              ? {
                  type: "updateCartLine",
                  id: original.lineId,
                  merchandiseId: variantId,
                  attributes,
                }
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
        },
        { block, variantId },
      );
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
        const followUp =
          response.followUp === undefined ? undefined : parseFollowUp(response.followUp);
        if (response.followUp !== undefined && !followUp) return;
        if (followUp) {
          if (incentive && blocks.get(blockKey)?.type === "pending") {
            earnedIncentives.set(blockKey, incentive);
          }
          return { type: "clarification", blockKey, surveyKey, followUp };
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
