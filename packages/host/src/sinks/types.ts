import { scanForSecretsOrPii } from "@archwayai/convert-config";
import { z } from "zod";

/**
 * Cross-estate analytics events. Every shape here is identifiers, keys, counts and money in minor units: no customer
 * email, phone, name, address or free-text answer ever belongs in a `ConvertSinkEvent`.
 */
export type ConvertSinkEvent =
  | {
      readonly type: "checkout_block_viewed";
      readonly tenantId: string;
      readonly surface: string;
      readonly slot: string;
      readonly blockKey: string;
      readonly experimentKey?: string | undefined;
      readonly variantKey?: string | undefined;
      readonly occurredAtIso: string;
    }
  | {
      readonly type: "checkout_experiment_attributed";
      readonly tenantId: string;
      readonly experimentKey: string;
      readonly variantKey: string;
      readonly orderId: string;
      readonly revenueCents: number;
      readonly currencyCode: string;
      readonly occurredAtIso: string;
    }
  | {
      readonly type: "survey_submitted";
      readonly tenantId: string;
      readonly surveyKey: string;
      readonly questionType: string;
      /** Option keys only. The raw free-text answer is never part of an event. */
      readonly selectedOptionKeys: readonly string[];
      readonly orderId?: string | undefined;
      readonly npsScore?: number | undefined;
      readonly occurredAtIso: string;
    }
  | {
      readonly type: "promo_interacted";
      readonly tenantId: string;
      readonly promoKey: string;
      readonly promoKind: string;
      readonly action: PromoInteractionAction;
      readonly experimentKey?: string | undefined;
      readonly variantKey?: string | undefined;
      readonly occurredAtIso: string;
    };

export type PromoInteractionAction = "impression" | "click" | "dismiss" | "lead_relayed";

export type ConvertSinkEventType = ConvertSinkEvent["type"];

const NonEmptyString = z.string().min(1).max(256);

export const ConvertSinkEventSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("checkout_block_viewed"),
    tenantId: NonEmptyString,
    surface: NonEmptyString,
    slot: NonEmptyString,
    blockKey: NonEmptyString,
    experimentKey: NonEmptyString.optional(),
    variantKey: NonEmptyString.optional(),
    occurredAtIso: NonEmptyString,
  }),
  z.strictObject({
    type: z.literal("checkout_experiment_attributed"),
    tenantId: NonEmptyString,
    experimentKey: NonEmptyString,
    variantKey: NonEmptyString,
    orderId: NonEmptyString,
    revenueCents: z.number().int(),
    currencyCode: NonEmptyString,
    occurredAtIso: NonEmptyString,
  }),
  z.strictObject({
    type: z.literal("survey_submitted"),
    tenantId: NonEmptyString,
    surveyKey: NonEmptyString,
    questionType: NonEmptyString,
    selectedOptionKeys: z.array(NonEmptyString).max(50),
    orderId: NonEmptyString.optional(),
    npsScore: z.number().int().min(0).max(10).optional(),
    occurredAtIso: NonEmptyString,
  }),
  z.strictObject({
    type: z.literal("promo_interacted"),
    tenantId: NonEmptyString,
    promoKey: NonEmptyString,
    promoKind: NonEmptyString,
    action: z.enum(["impression", "click", "dismiss", "lead_relayed"]),
    experimentKey: NonEmptyString.optional(),
    variantKey: NonEmptyString.optional(),
    occurredAtIso: NonEmptyString,
  }),
]);

/**
 * Detaches the event through JSON serialization (evaluating any custom `toJSON()` and severing caller references
 * so post-validation mutation cannot alter what hits the wire) and strictly rejects undeclared properties.
 */
export function parseAndDetachSinkEvent(event: unknown): ConvertSinkEvent {
  let detached: unknown;
  try {
    detached = JSON.parse(JSON.stringify(event));
  } catch {
    throw new PiiViolationError("$", "unserializable event");
  }
  const parsed = ConvertSinkEventSchema.safeParse(detached);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const path = first?.path.length ? `$.${first.path.join(".")}` : "$";
    throw new PiiViolationError(path, "undeclared or invalid event field");
  }
  return parsed.data;
}

export type SinkDispatchResult =
  | { readonly ok: true; readonly sink: string; readonly status: number }
  | {
      readonly ok: false;
      readonly sink: string;
      readonly reason: string;
      readonly status?: number;
    };

export interface ConvertEventSink {
  readonly name: string;
  /** Never throws and never rejects: every failure comes back as `{ ok: false }`. */
  dispatch(event: ConvertSinkEvent): Promise<SinkDispatchResult>;
}

/** Thrown by `assertZeroPiiPayload`. The message names the path and rule, never the offending value. */
export class PiiViolationError extends Error {
  readonly path: string;
  constructor(path: string, rule: string) {
    super(`Zero-PII violation at ${path}: ${rule}`);
    this.name = "PiiViolationError";
    this.path = path;
  }
}

const FORBIDDEN_KEY_FRAGMENTS = [
  "email",
  "phone",
  "firstname",
  "lastname",
  "address",
  "freetext",
  "rawtoken",
  "secret",
] as const;

const MAX_SINK_STRING_LENGTH = 8192;

function isSinkSeparator(char: string): boolean {
  return (
    char === "@" ||
    char === '"' ||
    char === "'" ||
    char === "<" ||
    char === ">" ||
    char === "(" ||
    char === ")" ||
    /\s/.test(char)
  );
}

/**
 * Strictly linear equivalent of `/[^\s@"'<>()]+@[^\s@"'<>()]+\.[^\s@"'<>()]+/`. Runs after each `@` stop at the next
 * `@`, so they never overlap and total work is O(n).
 */
export function hasSinkEmail(text: string): boolean {
  let at = text.indexOf("@");
  while (at !== -1) {
    if (at > 0 && !isSinkSeparator(text.charAt(at - 1))) {
      let end = at + 1;
      while (end < text.length && !isSinkSeparator(text.charAt(end))) {
        end++;
      }
      // domain label (>= 1 char), `.`, then >= 1 more char, all inside the run
      for (let dot = at + 2; dot + 1 < end; dot++) {
        if (text.charCodeAt(dot) === 46) {
          return true;
        }
      }
    }
    at = text.indexOf("@", at + 1);
  }
  return false;
}
const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/;
// International (+CC ...) and formatted national numbers (including `(415)555-0132`). Bare digit runs are
// deliberately not matched, because Shopify order ids are long digit strings.
const PHONE_PATTERNS: readonly RegExp[] = [
  /(?<![\w+])\+\d[\d\s().-]{7,17}\d(?!\d)/,
  /(?<![\d])\(\d{3}\)[\s.-]?\d{3}[\s.-]\d{4}(?!\d)/,
  /(?<![\d])\d{3}[\s.-]\d{3}[\s.-]\d{4}(?!\d)/,
];

const MAX_DEPTH = 8;

function normalizeKey(key: string): string {
  return key.toLowerCase().replaceAll(/[^a-z0-9]/g, "");
}

function scan(value: unknown, path: string, depth: number): void {
  if (depth > MAX_DEPTH) {
    throw new PiiViolationError(path, "payload nesting too deep");
  }
  if (typeof value === "string") {
    if (value.length > MAX_SINK_STRING_LENGTH) {
      throw new PiiViolationError(
        path,
        `string exceeds ${MAX_SINK_STRING_LENGTH}-character security scan limit`,
      );
    }
    if (hasSinkEmail(value)) {
      throw new PiiViolationError(path, "email address");
    }
    if (SSN_RE.test(value)) {
      throw new PiiViolationError(path, "ssn");
    }
    if (PHONE_PATTERNS.some((pattern) => pattern.test(value))) {
      throw new PiiViolationError(path, "phone number");
    }
    if (scanForSecretsOrPii(value, path).length > 0) {
      throw new PiiViolationError(path, "secret or pii pattern");
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      scan(item, `${path}[${index}]`, depth + 1);
    });
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, nested] of Object.entries(value)) {
      const normalized = normalizeKey(key);
      if (FORBIDDEN_KEY_FRAGMENTS.some((fragment) => normalized.includes(fragment))) {
        throw new PiiViolationError(`${path}.${key}`, "forbidden key");
      }
      scan(nested, `${path}.${key}`, depth + 1);
    }
  }
}

/** Rejects any payload carrying an email, a phone number or a forbidden PII/secret key, at any depth. */
export function assertZeroPiiPayload(value: unknown): void {
  scan(value, "$", 0);
}
