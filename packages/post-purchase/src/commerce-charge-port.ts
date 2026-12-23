import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ChargeOutcome, ChargeRequest, PostPurchaseChargePort } from "./index.ts";

const DEFAULT_TIMEOUT_MS = 10_000;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{8,128}$/;
const ORDER_GID_PREFIX_RE = /^gid:\/\/(?:shopify|archway)\/Order\//;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export const CommercePostPurchaseOfferStatusSchema = z.enum([
  "pending",
  "charged",
  "requires_action",
  "failed",
  "expired",
]);
export type CommercePostPurchaseOfferStatus = z.infer<typeof CommercePostPurchaseOfferStatusSchema>;

export const CommercePostPurchaseOfferRecordSchema = z
  .object({
    id: z.string().min(1),
    orderId: z.string().min(1),
    checkoutId: z.string().min(1),
    blockId: z.string().min(1),
    variantId: z.string().min(1),
    quantity: z.number().int().positive(),
    idempotencyKey: z.string().min(1),
    unitMinor: z.string(),
    taxMinor: z.string(),
    totalMinor: z.string(),
    currency: z.string().min(1),
    status: CommercePostPurchaseOfferStatusSchema,
    provider: z.string().min(1),
    providerPaymentId: z.string().nullable(),
    orderLineId: z.string().nullable(),
    editId: z.string().nullable(),
    errorCode: z.string().nullable(),
    createdAt: z.string().min(1),
    completedAt: z.string().nullable(),
  })
  .strict();

export type CommercePostPurchaseOfferRecord = z.infer<typeof CommercePostPurchaseOfferRecordSchema>;

const CommercePostPurchaseOffersResponseSchema = z.object({
  postPurchaseOffers: z.array(CommercePostPurchaseOfferRecordSchema),
});

export interface CommerceAcceptSession {
  readonly checkoutOrigin: string;
  readonly sessionId: string;
  readonly proof: string;
}

export interface ListCommercePostPurchaseOffersOptions {
  readonly adminBaseUrl: string;
  readonly adminToken: string;
  readonly orgId: string;
  readonly orderId: string;
  readonly fetch?: typeof fetch | undefined;
  readonly timeoutMs?: number | undefined;
  readonly allowInsecureLoopback?: boolean | undefined;
}

export interface ArchwayCommercePostPurchaseChargePortOptions {
  readonly orgId: string;
  readonly orderId: string;
  readonly adminBaseUrl: string;
  readonly adminToken: string;
  readonly resolveAcceptSession: (
    request: ChargeRequest,
  ) => CommerceAcceptSession | null | Promise<CommerceAcceptSession | null>;
  readonly fetch?: typeof fetch | undefined;
  readonly timeoutMs?: number | undefined;
  readonly allowInsecureLoopback?: boolean | undefined;
  /** When enabled (or when CONVERT_SHADOW_MODE=1|true), fences all charges with synthetic `shdw_charge_*` receipts. */
  readonly shadowMode?: boolean | undefined;
  readonly shadowSinkUrl?: string | undefined;
  readonly shadowLog?: ((line: string) => void) | undefined;
}

function isConvertShadowEnvActive(): boolean {
  const raw = process.env.CONVERT_SHADOW_MODE?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

function normalizeShadowSinkUrl(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("shadowSinkUrl must be a valid URL");
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error(
      "shadowSinkUrl must be http:// or https:// without credentials, query, or hash",
    );
  }
  return trimmed.replace(/\/+$/, "");
}

function normalizeOrigin(raw: string, label: string, allowInsecureLoopback: boolean): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${label} must be a valid URL`);
  }
  if (url.username || url.password) {
    throw new Error(`${label} must not embed credentials`);
  }
  if (url.search || url.hash) {
    throw new Error(`${label} must not contain a query string or fragment`);
  }
  const isLoopbackHttp = url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !(allowInsecureLoopback && isLoopbackHttp)) {
    throw new Error(`${label} must use HTTPS`);
  }
  return url.origin;
}

function normalizeCommerceOrderPathId(orderId: string): string {
  const trimmed = orderId.trim();
  const stripped = trimmed.replace(ORDER_GID_PREFIX_RE, "");
  if (!stripped || /[\s/?#\\\0]/.test(stripped)) {
    throw new Error("orderId must be a valid Commerce order ID, number, or order GID");
  }
  return stripped;
}

function requireNonEmpty(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed || /[\0\r\n]/.test(trimmed)) {
    throw new Error(`${label} must be a non-empty single-line string`);
  }
  return trimmed;
}

function readObjectField(body: unknown, key: string): string | undefined {
  if (body === null || typeof body !== "object") return undefined;
  const value = (body as Record<string, unknown>)[key];
  return typeof value === "string" ? value : undefined;
}

/**
 * Maps an Archway Commerce `POST /checkouts/blocks` response onto Convert's `ChargeOutcome`.
 * Preserves fail-closed retry safety: `503 pending`, `409 in_progress`, `429`, `5xx`, and
 * unrecognized `200` shapes return `"transient_error"` so the ledger reconciles before retrying.
 */
export function mapCommerceAcceptResponse(status: number, body: unknown): ChargeOutcome {
  const bodyStatus = readObjectField(body, "status");
  if (status === 200) {
    if (bodyStatus === "charged") return "succeeded";
    if (bodyStatus === "requires_action") return "requires_action";
    if (bodyStatus === "new_checkout") return "declined";
    return "transient_error";
  }
  if (status === 409) {
    if (readObjectField(body, "ineligible_reason") === "in_progress") {
      return "transient_error";
    }
    return "declined";
  }
  if (status === 402 || status === 403 || status === 400 || status === 404 || status === 422) {
    return "declined";
  }
  return "transient_error";
}

/** Maps a Commerce `postPurchaseOffers` audit record status onto Convert's `ChargeOutcome`. */
export function mapCommerceOfferStatus(status: CommercePostPurchaseOfferStatus): ChargeOutcome {
  switch (status) {
    case "charged":
      return "succeeded";
    case "requires_action":
      return "requires_action";
    case "failed":
    case "expired":
      return "declined";
    case "pending":
      return "transient_error";
  }
}

/** Reads `GET /admin/v1/orgs/:orgId/orders/:idOrNumber/post-purchase-offers` from Archway Commerce. */
export async function listCommercePostPurchaseOffers(
  options: ListCommercePostPurchaseOffersOptions,
): Promise<readonly CommercePostPurchaseOfferRecord[]> {
  const allowInsecureLoopback = options.allowInsecureLoopback === true;
  const adminOrigin = normalizeOrigin(options.adminBaseUrl, "adminBaseUrl", allowInsecureLoopback);
  const adminToken = requireNonEmpty(options.adminToken, "adminToken");
  const orgId = requireNonEmpty(options.orgId, "orgId");
  const orderPathId = normalizeCommerceOrderPathId(options.orderId);
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const url = `${adminOrigin}/admin/v1/orgs/${encodeURIComponent(orgId)}/orders/${encodeURIComponent(orderPathId)}/post-purchase-offers`;
  const response = await fetchImpl(url, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      accept: "application/json",
      authorization: `Bearer ${adminToken}`,
    },
  });
  if (response.status !== 200) {
    throw new Error(`Commerce post-purchase audit read failed with HTTP ${response.status}`);
  }
  const raw: unknown = await response.json();
  const parsed = CommercePostPurchaseOffersResponseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error("Commerce post-purchase audit response failed schema validation");
  }
  return parsed.data.postPurchaseOffers;
}

/**
 * Concrete `PostPurchaseChargePort` backed by Archway Commerce's one-click order-amend endpoints:
 * `POST /checkouts/blocks` for off-session accept and
 * `GET /admin/v1/orgs/:orgId/orders/:idOrNumber/post-purchase-offers` for idempotent reconciliation.
 */
export class ArchwayCommercePostPurchaseChargePort implements PostPurchaseChargePort {
  private readonly orgId: string;
  private readonly normalizedOrderId: string;
  private readonly adminOrigin: string;
  private readonly adminToken: string;
  private readonly resolveAcceptSession: ArchwayCommercePostPurchaseChargePortOptions["resolveAcceptSession"];
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly allowInsecureLoopback: boolean;
  private readonly shadowMode: boolean;
  private readonly shadowSinkUrl: string | undefined;
  private readonly shadowLog: (line: string) => void;
  private readonly shadowOffersByKey = new Map<string, CommercePostPurchaseOfferRecord>();

  constructor(options: ArchwayCommercePostPurchaseChargePortOptions) {
    this.allowInsecureLoopback = options.allowInsecureLoopback === true;
    this.orgId = requireNonEmpty(options.orgId, "orgId");
    this.normalizedOrderId = normalizeCommerceOrderPathId(options.orderId);
    this.adminOrigin = normalizeOrigin(
      options.adminBaseUrl,
      "adminBaseUrl",
      this.allowInsecureLoopback,
    );
    this.adminToken = requireNonEmpty(options.adminToken, "adminToken");
    this.resolveAcceptSession = options.resolveAcceptSession;
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.shadowMode = options.shadowMode ?? isConvertShadowEnvActive();
    this.shadowSinkUrl = normalizeShadowSinkUrl(
      options.shadowSinkUrl ?? (this.shadowMode ? process.env.CONVERT_SHADOW_SINK_URL : undefined),
    );
    this.shadowLog = options.shadowLog ?? ((line) => console.info(line));
  }

  async addOrderLineAndChargeOffSession(request: ChargeRequest): Promise<ChargeOutcome> {
    let requestOrderId: string;
    try {
      requestOrderId = normalizeCommerceOrderPathId(request.orderId);
    } catch {
      return "declined";
    }
    if (
      request.tenantId.trim().toLowerCase() !== this.orgId.toLowerCase() ||
      requestOrderId !== this.normalizedOrderId ||
      !IDEMPOTENCY_KEY_RE.test(request.idempotencyKey)
    ) {
      return "declined";
    }

    const session = await this.resolveAcceptSession(request);
    if (!session) return "declined";

    let checkoutOrigin: string;
    let sessionId: string;
    let proof: string;
    try {
      checkoutOrigin = normalizeOrigin(
        session.checkoutOrigin,
        "checkoutOrigin",
        this.allowInsecureLoopback,
      );
      sessionId = requireNonEmpty(session.sessionId, "sessionId");
      proof = requireNonEmpty(session.proof, "proof");
    } catch {
      return "declined";
    }

    if (this.shadowMode) {
      const existing = this.shadowOffersByKey.get(request.idempotencyKey);
      if (existing) {
        return mapCommerceOfferStatus(existing.status);
      }
      const nowIso = new Date().toISOString();
      const chargeId = `shdw_charge_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
      const record: CommercePostPurchaseOfferRecord = {
        id: chargeId,
        orderId: this.normalizedOrderId,
        checkoutId: sessionId,
        blockId: "shadow_post_purchase",
        variantId: request.variantId,
        quantity: request.quantity,
        idempotencyKey: request.idempotencyKey,
        unitMinor: String(request.expectedChargeCents),
        taxMinor: "0",
        totalMinor: String(request.expectedChargeCents),
        currency: request.currencyCode,
        status: "charged",
        provider: "shadow",
        providerPaymentId: chargeId,
        orderLineId: `shdw_line_${chargeId.slice(-8)}`,
        editId: `shdw_edit_${chargeId.slice(-8)}`,
        errorCode: null,
        createdAt: nowIso,
        completedAt: nowIso,
      };
      const envelope = {
        shadow: true,
        app: "convert",
        action: "post-purchase-charge",
        chargeId,
        tenantId: request.tenantId,
        orderId: request.orderId,
        idempotencyKey: request.idempotencyKey,
        variantId: request.variantId,
        quantity: request.quantity,
        discountPercent: request.discountPercent,
        currencyCode: request.currencyCode,
        expectedChargeCents: request.expectedChargeCents,
        status: "charged",
        recordedAt: nowIso,
      };
      if (this.shadowSinkUrl) {
        try {
          const response = await this.fetchImpl(
            `${this.shadowSinkUrl}/webhook/convert/post-purchase-charge`,
            {
              method: "POST",
              redirect: "error",
              signal: AbortSignal.timeout(this.timeoutMs),
              headers: {
                "content-type": "application/json",
                "x-archway-shadow-sink": "1",
                "x-archway-shadow-action": "post-purchase-charge",
              },
              body: JSON.stringify(envelope),
            },
          );
          await response.body?.cancel().catch(() => undefined);
          if (!response.ok) return "transient_error";
        } catch {
          return "transient_error";
        }
      } else {
        this.shadowLog(
          JSON.stringify({ level: "info", event: "convert_shadow_fenced", ...envelope }),
        );
      }
      this.shadowOffersByKey.set(request.idempotencyKey, record);
      return "succeeded";
    }

    try {
      const response = await this.fetchImpl(`${checkoutOrigin}/checkouts/blocks`, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          origin: checkoutOrigin,
        },
        body: JSON.stringify({
          sessionId,
          proof,
          idempotencyKey: request.idempotencyKey,
        }),
      });
      const body: unknown = await response.json().catch(() => null);
      return mapCommerceAcceptResponse(response.status, body);
    } catch {
      return "transient_error";
    }
  }

  async listOffers(): Promise<readonly CommercePostPurchaseOfferRecord[]> {
    if (this.shadowMode) {
      return [...this.shadowOffersByKey.values()];
    }
    return listCommercePostPurchaseOffers({
      adminBaseUrl: this.adminOrigin,
      adminToken: this.adminToken,
      orgId: this.orgId,
      orderId: this.normalizedOrderId,
      fetch: this.fetchImpl,
      timeoutMs: this.timeoutMs,
      allowInsecureLoopback: this.allowInsecureLoopback,
    });
  }

  async reconcile(idempotencyKey: string): Promise<ChargeOutcome | "not_found"> {
    if (!IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
      return "transient_error";
    }
    if (this.shadowMode) {
      const matched = this.shadowOffersByKey.get(idempotencyKey);
      return matched ? mapCommerceOfferStatus(matched.status) : "not_found";
    }
    try {
      const offers = await this.listOffers();
      const matched = offers.find((offer) => offer.idempotencyKey === idempotencyKey);
      return matched ? mapCommerceOfferStatus(matched.status) : "not_found";
    } catch {
      return "transient_error";
    }
  }
}

export function createArchwayCommercePostPurchaseChargePort(
  options: ArchwayCommercePostPurchaseChargePortOptions,
): ArchwayCommercePostPurchaseChargePort {
  return new ArchwayCommercePostPurchaseChargePort(options);
}
