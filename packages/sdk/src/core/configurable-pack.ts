import type { CartLine, CartLineInput, LineAttribute } from "./cart.js";
import type { ConfiguratorLaunchIntent, ExperimentTag } from "./context-binding.js";
import { buildConfiguratorCompletedEvent } from "./telemetry.js";

type UpgradeLine = Pick<CartLine, "lineId" | "variantId" | "quantity" | "attributes"> &
  Pick<Partial<CartLine>, "sellingPlanId">;

export interface OverlayPolicy {
  /** Existing line keys the overlay may replace. By default an overlay never replaces a key already on the line. */
  overwriteKeys?: readonly string[] | "all" | undefined;
  /** Keys the overlay may never write, even when `overwriteKeys` names them or is "all". */
  protectedKeys?: readonly string[] | undefined;
}

export interface VariantUpgrade {
  fromVariantId: string;
  toVariantId: string;
  /** Pins the exact line to upgrade. */
  lineId?: string | undefined;
  /** Narrows candidates to lines that carry every one of these attributes. */
  matchAttributes?: readonly LineAttribute[] | undefined;
  overlayAttributes?: readonly LineAttribute[] | undefined;
  overlayPolicy?: OverlayPolicy | undefined;
}

export type VariantUpgradePlan =
  | {
      kind: "update_line";
      lineId: string;
      fromVariantId: string;
      toVariantId: string;
      quantity: number;
      attributes: LineAttribute[];
      sellingPlanId?: string;
      /** Original line keys whose values are carried over unchanged. */
      preservedKeys: string[];
    }
  | { kind: "ambiguous_target"; matchingLineIds: string[] }
  | {
      kind: "not_eligible";
      reason: "line_not_found" | "variant_mismatch" | "already_upgraded" | "no_matching_line";
    };

function nonblank(value: string, name: string) {
  if (!value.trim()) throw new RangeError(`Expected a nonempty ${name}`);
}

/** Two lines are interchangeable only when attributes, selling plan and quantity all match. */
function lineSignature(line: UpgradeLine) {
  return JSON.stringify([
    (line.attributes ?? [])
      .map(({ key, value }) => [key, value])
      .toSorted(([a], [b]) => (a! < b! ? -1 : a! > b! ? 1 : 0)),
    line.sellingPlanId ?? null,
    line.quantity,
  ]);
}

function hasAttributes(line: UpgradeLine, wanted: readonly LineAttribute[]) {
  return wanted.every(({ key, value }) =>
    line.attributes?.some((attr) => attr.key === key && attr.value === value),
  );
}

/**
 * Plans a variant swap on one cart line without losing its personalization.
 * Lines that share `fromVariantId` but differ in attributes, selling plan or quantity are never guessed between.
 */
export function planVariantUpgradePreservingAttributes(
  cartLines: readonly UpgradeLine[],
  upgrade: VariantUpgrade,
): VariantUpgradePlan {
  const { fromVariantId, toVariantId, lineId, matchAttributes = [] } = upgrade;
  nonblank(fromVariantId, "fromVariantId");
  nonblank(toVariantId, "toVariantId");
  if (fromVariantId === toVariantId)
    throw new RangeError("fromVariantId and toVariantId must differ");

  let target: UpgradeLine;
  if (lineId !== undefined) {
    const line = cartLines.find((candidate) => candidate.lineId === lineId);
    if (!line || line.quantity < 1) return { kind: "not_eligible", reason: "line_not_found" };
    if (line.variantId === toVariantId) return { kind: "not_eligible", reason: "already_upgraded" };
    if (line.variantId !== fromVariantId || !hasAttributes(line, matchAttributes))
      return { kind: "not_eligible", reason: "variant_mismatch" };
    target = line;
  } else {
    const candidates = cartLines.filter(
      (line) =>
        line.quantity > 0 &&
        line.variantId === fromVariantId &&
        hasAttributes(line, matchAttributes),
    );
    const [first] = candidates;
    if (!first) return { kind: "not_eligible", reason: "no_matching_line" };
    // Identical lines are interchangeable, so the first one is safe; distinct personalization, a different
    // selling plan (subscription vs one-time) or a different quantity is not.
    const signature = lineSignature(first);
    if (candidates.some((line) => lineSignature(line) !== signature))
      return { kind: "ambiguous_target", matchingLineIds: candidates.map((line) => line.lineId) };
    target = first;
  }

  const values = new Map<string, string>();
  for (const { key, value } of target.attributes ?? []) values.set(key, value);
  const original = new Map(values);
  const { overwriteKeys = [], protectedKeys = [] } = upgrade.overlayPolicy ?? {};
  for (const { key, value } of upgrade.overlayAttributes ?? []) {
    if (!key.trim() || !value.trim() || protectedKeys.includes(key)) continue;
    if (values.has(key) && overwriteKeys !== "all" && !overwriteKeys.includes(key)) continue;
    values.set(key, value);
  }

  return {
    kind: "update_line",
    lineId: target.lineId,
    fromVariantId,
    toVariantId,
    quantity: target.quantity,
    attributes: Array.from(values, ([key, value]) => ({ key, value })),
    ...(typeof target.sellingPlanId === "string" && { sellingPlanId: target.sellingPlanId }),
    preservedKeys: [...original.keys()].filter((key) => values.get(key) === original.get(key)),
  };
}

export interface ConfiguratorReturnIntent extends ConfiguratorLaunchIntent {
  requiredKeys: readonly string[];
}

export interface ConfiguratorAttribution {
  experiment?: ExperimentTag | undefined;
  utm?: Readonly<Partial<Record<UtmKey, string>>> | undefined;
  metadata?: Readonly<Record<string, string>> | undefined;
}

const UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"] as const;
type UtmKey = (typeof UTM_KEYS)[number];
const RESERVED_PREFIX = "_archway_";

const SENSITIVE_KEY_RE =
  /pass(?:word|wd)?|secret|token|api[-_]?key|auth|session|cookie|email|e-mail|phone|address|card|cvv|ssn/i;
const SENSITIVE_VALUE_RES = [
  /[^\s@]+@[^\s@]+\.[^\s@]+/, // email
  /\b(?:\d[ -]?){13,19}\b/, // payment card
  /(?:\+\d{1,3}[ .-]?)?\(?\b\d{3}\)?[ .-]?\d{3}[ .-]?\d{4}\b/, // phone
  /\beyJ[\w-]+\.[\w-]+\.[\w-]*/, // JWT
  /\b(?:sk|pk|rk)_(?:live|test)_\w+|\bshp(?:at|ss|ca|pa)_\w+|\bBearer\s+\S+/i, // provider keys
  /:\/\/[^/\s:@]+:[^/\s@]+@/, // URL credentials
];

function isSensitive(key: string, value: string) {
  return SENSITIVE_KEY_RE.test(key) || SENSITIVE_VALUE_RES.some((re) => re.test(value));
}

export type ConfiguratorReturnPlan =
  | {
      kind: "ready";
      line: CartLineInput;
      telemetry: ReturnType<typeof buildConfiguratorCompletedEvent> & {
        attributeKeys: string[];
        metadata: Record<string, string>;
      };
    }
  | { kind: "incomplete"; missingKeys: string[] };

/**
 * Turns a finished configurator session into a cart line plus a completion event.
 * Telemetry carries attribute keys only, never the shopper's personalization values.
 */
export function buildConfiguratorReturnPlan(
  intent: ConfiguratorReturnIntent,
  configuredAttributes: readonly LineAttribute[],
  attribution: ConfiguratorAttribution = {},
): ConfiguratorReturnPlan {
  nonblank(intent.variantId, "variantId");
  if (!Number.isSafeInteger(intent.quantity) || intent.quantity < 1)
    throw new RangeError("Invalid configurator quantity");
  const values = new Map<string, string>();
  // Configurator output may never forge Archway attribution keys.
  for (const { key, value } of [...intent.prefillAttributes, ...configuredAttributes])
    if (!key.startsWith(RESERVED_PREFIX)) values.set(key, value);

  const missingKeys = intent.requiredKeys.filter((key) => !values.get(key)?.trim());
  if (intent.requiredKeys.length === 0 || missingKeys.length > 0)
    return { kind: "incomplete", missingKeys };

  const attributeKeys = [...values.keys()];
  const experiment = attribution.experiment ?? intent.experiment;
  if (experiment) {
    values.set(`${RESERVED_PREFIX}exp`, experiment.experimentId);
    values.set(`${RESERVED_PREFIX}var`, experiment.variantKey);
  }
  for (const key of UTM_KEYS) {
    const value = attribution.utm?.[key]?.trim();
    if (value && !isSensitive(key, value)) values.set(`${RESERVED_PREFIX}${key}`, value);
  }
  const metadata: Record<string, string> = {};
  for (const [key, value] of Object.entries(attribution.metadata ?? {}))
    if (!isSensitive(key, value)) metadata[key] = value;

  return {
    kind: "ready",
    line: {
      merchandiseId: intent.variantId,
      quantity: intent.quantity,
      attributes: Array.from(values, ([key, value]) => ({ key, value })),
    },
    telemetry: {
      ...buildConfiguratorCompletedEvent({ ...intent, ...(experiment && { experiment }) }),
      attributeKeys,
      metadata,
    },
  };
}
