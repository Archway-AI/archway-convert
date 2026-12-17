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

const EMAIL_RE = /[^\s@"'<>()]+@[^\s@"'<>()]+\.[^\s@"'<>()]+/;
// International (+CC ...) and formatted national numbers. Bare digit runs are deliberately not matched, because
// Shopify order ids are long digit strings.
const PHONE_PATTERNS: readonly RegExp[] = [
  /(?<![\w+])\+\d[\d\s().-]{7,17}\d(?!\d)/,
  /(?<![\d])\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}(?!\d)/,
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
    if (EMAIL_RE.test(value)) {
      throw new PiiViolationError(path, "email address");
    }
    if (PHONE_PATTERNS.some((pattern) => pattern.test(value))) {
      throw new PiiViolationError(path, "phone number");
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
