/**
 * The offer check's wire format: what the browser may send to `/api/debug/trace-offer`, and which
 * fields of the Convert API's trace it gets back. Everything not named here is dropped.
 */
import { DIGEST, SLUG } from "./http";

type Json = Readonly<Record<string, unknown>>;

export interface TraceCondition {
  readonly type: string;
  readonly passed: boolean;
  /** The engine skipped this condition, and everything inside it, because its parent was decided. */
  readonly shortCircuited?: boolean;
  /** The conditions inside a group. */
  readonly conditions?: readonly TraceCondition[];
}

/** Products an action left out of the offers. */
export interface TraceSkip {
  readonly variantId?: string;
  readonly reason: string;
}

export const ruleStatuses = [
  "matched",
  "not_matched",
  "skipped_max_results",
  "skipped_after_stop",
] as const;

export interface TraceRule {
  readonly ruleId: string;
  readonly match: "all" | "any";
  readonly status: (typeof ruleStatuses)[number];
  readonly conditions: readonly TraceCondition[];
  readonly skipped: readonly TraceSkip[];
  /** The rule matched and turned off every offer for this cart. */
  readonly hidesOffers: boolean;
}

export interface TraceBlock {
  readonly blockKey: string;
  readonly found: boolean;
  readonly enabled?: boolean;
  readonly wouldShow: boolean;
  readonly reasons: readonly string[];
  readonly experimentKey?: string;
  readonly experimentStatus?: string;
  readonly assignment?:
    | { readonly assigned: true; readonly variantKey: string; readonly isHoldout: boolean }
    | { readonly assigned: false; readonly reason: string };
  readonly recordsExposure?: boolean;
}

interface OfferProduct {
  readonly title: string;
  readonly variantTitle?: string | undefined;
  readonly priceCents: number;
  readonly currencyCode: string;
  readonly imageUrl?: string | undefined;
}

export interface OfferTrace {
  readonly rulesetId: string;
  /** The published configuration that was checked. */
  readonly configDigest?: string;
  readonly wouldServe: boolean;
  readonly catalogSource: "host" | "synthetic";
  readonly catalogSize: number;
  readonly edgeSource: "live" | "synthetic";
  readonly offers: readonly {
    readonly variantId: string;
    readonly sourceRuleId: string;
    readonly actionType: string;
    readonly score: number;
    readonly product?: OfferProduct;
    readonly customAttributeKeys: readonly string[];
  }[];
  readonly bindingDrops: readonly {
    readonly variantId: string;
    readonly sourceRuleId: string;
    readonly reason: string;
  }[];
  readonly trace: {
    readonly rules: readonly TraceRule[];
    /** What the ruleset's fallback offer left out, when the fallback ran. */
    readonly fallbackSkipped?: readonly TraceSkip[];
  };
  readonly block?: TraceBlock;
}

export interface TraceCart {
  readonly lines: readonly {
    readonly productId: string;
    readonly variantId: string;
    readonly quantity: number;
    readonly unitPriceCents: number;
    readonly tags?: readonly string[] | undefined;
    readonly collectionIds?: readonly string[] | undefined;
    readonly sku?: string | undefined;
  }[];
  readonly subtotalCents: number;
  readonly currencyCode: string;
}

/** What the browser sends. The server adds the verified store. */
export interface TraceRequest {
  readonly rulesetId: string;
  readonly context: {
    readonly cart: TraceCart;
    readonly countryCode?: string | undefined;
    readonly discountCodes?: readonly string[] | undefined;
    readonly customer?:
      | {
          readonly orderCount?: number | undefined;
          readonly totalSpentCents?: number | undefined;
          readonly isSubscriber?: boolean | undefined;
          readonly tags?: readonly string[] | undefined;
        }
      | undefined;
  };
  readonly blockKey?: string | undefined;
  readonly subjectToken?: string | undefined;
}

type Guard<T> = (value: unknown) => value is T;

const CODE = /^[a-z][a-z0-9_]{0,63}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const MAX_CONDITION_DEPTH = 16;

const isObject: Guard<Json> = (value): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isBoolean: Guard<boolean> = (value): value is boolean => typeof value === "boolean";
const isSlug: Guard<string> = (value): value is string =>
  typeof value === "string" && SLUG.test(value);
const isCode: Guard<string> = (value): value is string =>
  typeof value === "string" && CODE.test(value);
const isCount: Guard<number> = (value): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;
const text =
  (max: number, min = 1): Guard<string> =>
  (value): value is string =>
    typeof value === "string" && value.length >= min && value.length <= max;
const isId = text(256);
const matching =
  (pattern: RegExp): Guard<string> =>
  (value): value is string =>
    typeof value === "string" && pattern.test(value);
const oneOf =
  <T extends string>(values: readonly T[]): Guard<T> =>
  (value): value is T =>
    values.some((candidate) => candidate === value);
const listOf =
  <T>(guard: Guard<T>, max: number): Guard<T[]> =>
  (value): value is T[] =>
    Array.isArray(value) && value.length <= max && value.every(guard);
const optional =
  <T>(guard: Guard<T>): Guard<T | undefined> =>
  (value): value is T | undefined =>
    value === undefined || guard(value);

/** An object with exactly the listed keys, each passing its check. */
const shape =
  <T extends object>(fields: { readonly [K in keyof T]-?: Guard<T[K]> }): Guard<T> =>
  (value): value is T =>
    isObject(value) &&
    Object.keys(value).every((key) => Object.hasOwn(fields, key)) &&
    (Object.keys(fields) as (keyof T & string)[]).every((key) => fields[key](value[key]));

const isTraceRequest = shape<TraceRequest>({
  rulesetId: isSlug,
  blockKey: optional(isSlug),
  subjectToken: optional((value): value is string => typeof value === "string"),
  context: shape<TraceRequest["context"]>({
    cart: shape<TraceCart>({
      lines: listOf(
        shape<TraceCart["lines"][number]>({
          productId: isId,
          variantId: isId,
          quantity: (value): value is number => isCount(value) && value >= 1 && value <= 10_000,
          unitPriceCents: isCount,
          tags: optional(listOf(text(255, 0), 250)),
          collectionIds: optional(listOf(isId, 100)),
          sku: optional(text(128, 0)),
        }),
        250,
      ),
      subtotalCents: isCount,
      currencyCode: matching(/^[A-Z]{3}$/),
    }),
    countryCode: optional(matching(/^[A-Z]{2}$/)),
    discountCodes: optional(listOf(isId, 50)),
    customer: optional(
      shape<NonNullable<TraceRequest["context"]["customer"]>>({
        orderCount: optional(isCount),
        totalSpentCents: optional(isCount),
        isSubscriber: optional(isBoolean),
        tags: optional(listOf(text(255, 0), 250)),
      }),
    ),
  }),
});

/**
 * Checks the browser's request against the allowlist and returns the Convert API body without its
 * tenant, or null. A `tenantId` or an inline `ruleset` is refused like any other unknown key.
 */
export function parseTraceRequest(value: unknown): (Json & { readonly rulesetId: string }) | null {
  if (!isTraceRequest(value)) return null;
  const { rulesetId, blockKey, context } = value;
  const subjectToken = value.subjectToken?.trim() || undefined;
  if (subjectToken && (subjectToken.length > 128 || CONTROL_CHARS.test(subjectToken))) return null;
  const { cart, countryCode, discountCodes, customer } = context;
  // JSON.stringify drops the fields the browser left out.
  return {
    rulesetId,
    blockKey,
    subjectToken,
    context: {
      cart: {
        currencyCode: cart.currencyCode,
        subtotalCents: cart.subtotalCents,
        lines: cart.lines.map((line, index) => ({ ...line, lineId: `line-${index + 1}` })),
      },
      countryCode,
      appliedDiscountCodes: discountCodes,
      customer,
    },
  };
}

/** Every item converted, or null when the list or any item is not what the API documents. */
function mapAll<T>(value: unknown, convert: (item: Json) => T | null): T[] | null {
  if (!Array.isArray(value)) return null;
  const items: T[] = [];
  for (const raw of value) {
    const item = isObject(raw) ? convert(raw) : null;
    if (item === null) return null;
    items.push(item);
  }
  return items;
}

function readOfferProduct(value: unknown): OfferProduct | undefined {
  if (!isObject(value)) return;
  const { title, variantTitle, priceCents, currencyCode, imageUrl } = value;
  if (!text(512)(title) || !isCount(priceCents) || !matching(/^[A-Z]{3}$/)(currencyCode)) return;
  const url = text(2048)(imageUrl) ? URL.parse(imageUrl) : null;
  return {
    title,
    priceCents,
    currencyCode,
    ...(text(512)(variantTitle) ? { variantTitle } : {}),
    ...(url?.protocol === "https:" && !url.username && !url.password ? { imageUrl: url.href } : {}),
  };
}

function readCondition(raw: Json, depth = 1): TraceCondition | null {
  const { type, passed, shortCircuited, conditions } = raw;
  if (
    !isCode(type) ||
    !isBoolean(passed) ||
    !optional(isBoolean)(shortCircuited) ||
    depth > MAX_CONDITION_DEPTH
  )
    return null;
  const condition = { type, passed, ...(shortCircuited === undefined ? {} : { shortCircuited }) };
  if (conditions === undefined) return condition;
  const children = mapAll(conditions, (child) => readCondition(child, depth + 1));
  return children && { ...condition, conditions: children };
}

function readSkipped(action: unknown): TraceSkip[] | null {
  if (action === undefined) return [];
  if (!isObject(action)) return null;
  return mapAll(action["dropped"], ({ variantId, reason }) =>
    isCode(reason) && optional(isId)(variantId)
      ? { reason, ...(variantId === undefined ? {} : { variantId }) }
      : null,
  );
}

const isRuleStatus = oneOf(ruleStatuses);
const isMatch = oneOf(["all", "any"]);

function readRule(raw: Json): TraceRule | null {
  const { ruleId, match, status, action } = raw;
  const conditions = mapAll(raw["conditions"], (condition) => readCondition(condition));
  const skipped = readSkipped(action);
  const hidesOffers = isObject(action) && action["actionType"] === "no_products";
  return isId(ruleId) && isMatch(match) && isRuleStatus(status) && conditions && skipped
    ? { ruleId, match, status, conditions, skipped, hidesOffers }
    : null;
}

function readAssignment(raw: unknown): TraceBlock["assignment"] | null {
  if (!isObject(raw)) return null;
  const { assigned, variantKey, isHoldout, reason } = raw;
  if (assigned === true)
    return isId(variantKey) && isBoolean(isHoldout) ? { assigned, variantKey, isHoldout } : null;
  return assigned === false && isCode(reason) ? { assigned, reason } : null;
}

function readBlock(raw: unknown, expectedKey: string | undefined): TraceBlock | null {
  if (!isObject(raw)) return null;
  const { blockKey, found, enabled, wouldShow, reasons } = raw;
  const { experimentKey, experimentStatus, recordsExposure } = raw;
  const assignment =
    raw["assignment"] === undefined ? undefined : readAssignment(raw["assignment"]);
  if (
    !isId(blockKey) ||
    blockKey !== expectedKey ||
    !isBoolean(found) ||
    !isBoolean(wouldShow) ||
    !listOf(isCode, 20)(reasons) ||
    !optional(isBoolean)(enabled) ||
    !optional(isId)(experimentKey) ||
    !optional(isCode)(experimentStatus) ||
    !optional(isBoolean)(recordsExposure) ||
    assignment === null
  )
    return null;
  return {
    blockKey,
    found,
    wouldShow,
    reasons: [...reasons],
    ...(enabled === undefined ? {} : { enabled }),
    ...(experimentKey === undefined ? {} : { experimentKey }),
    ...(experimentStatus === undefined ? {} : { experimentStatus }),
    ...(assignment === undefined ? {} : { assignment }),
    ...(recordsExposure === undefined ? {} : { recordsExposure }),
  };
}

export type SanitizedTrace =
  | { readonly kind: "ok"; readonly data: OfferTrace }
  /** The store is paused or uninstalled, so the API traced nothing. */
  | { readonly kind: "inactive" };

/** The allowlisted trace, or null when the API's answer is malformed or is about something else. */
export function sanitizeOfferTrace(
  body: unknown,
  expected: { readonly tenantId: string; readonly rulesetId: string; readonly blockKey?: unknown },
): SanitizedTrace | null {
  if (!isObject(body) || body["tenantId"] !== expected.tenantId) return null;
  const { rulesetId, wouldServe, catalogSource, catalogSize, edgeSource, trace } = body;
  const { tenantActive, configDigest } = body;
  if (tenantActive === false && wouldServe === false) return { kind: "inactive" };
  if (
    tenantActive !== true ||
    !optional(matching(DIGEST))(configDigest) ||
    rulesetId !== expected.rulesetId ||
    !isBoolean(wouldServe) ||
    !oneOf(["host", "synthetic"])(catalogSource) ||
    !isCount(catalogSize) ||
    !oneOf(["live", "synthetic"])(edgeSource) ||
    !isObject(trace)
  )
    return null;
  const offers = mapAll(body["offers"], (raw) => {
    const { variantId, sourceRuleId, actionType, score, customAttributeKeys } = raw;
    if (
      !isId(variantId) ||
      !isId(sourceRuleId) ||
      !isCode(actionType) ||
      typeof score !== "number" ||
      !Number.isFinite(score) ||
      !listOf(isId, 250)(customAttributeKeys)
    )
      return null;
    const product = readOfferProduct(raw["product"]);
    return {
      variantId,
      sourceRuleId,
      actionType,
      score,
      customAttributeKeys,
      ...(product ? { product } : {}),
    };
  });
  const bindingDrops = mapAll(body["bindingDrops"], ({ variantId, sourceRuleId, reason }) =>
    isId(variantId) && isId(sourceRuleId) && isCode(reason)
      ? { variantId, sourceRuleId, reason }
      : null,
  );
  const rules = mapAll(trace["rules"], readRule);
  const fallbackSkipped =
    trace["fallback"] === undefined ? undefined : readSkipped(trace["fallback"]);
  const requestedBlock = isSlug(expected.blockKey) ? expected.blockKey : undefined;
  const block = requestedBlock === undefined ? undefined : readBlock(body["block"], requestedBlock);
  if (!offers || !bindingDrops || !rules || fallbackSkipped === null || block === null) return null;
  return {
    kind: "ok",
    data: {
      rulesetId: expected.rulesetId,
      ...(configDigest === undefined ? {} : { configDigest }),
      wouldServe,
      catalogSource,
      catalogSize,
      edgeSource,
      offers,
      bindingDrops,
      trace: { rules, ...(fallbackSkipped === undefined ? {} : { fallbackSkipped }) },
      ...(block === undefined ? {} : { block }),
    },
  };
}
