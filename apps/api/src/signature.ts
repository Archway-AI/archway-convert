import { createHmac, timingSafeEqual } from "node:crypto";
import { isValidUuid } from "@archwayai/convert-db";
import type { Secret } from "@archwayai/convert-host";
import type { MiddlewareHandler } from "hono";
import { parseJsonBody } from "./json.ts";

export const SIGNATURE_HEADER = "x-archway-signature";
export const TIMESTAMP_HEADER = "x-archway-timestamp";
export const TENANT_HEADER = "x-archway-tenant-id";
export const DEFAULT_TIMESTAMP_TOLERANCE_SECONDS = 300;
/** HMAC-SHA256 keys shorter than this are refused at startup and at resolution. */
export const MIN_SECRET_BYTES = 16;

const SIGNATURE_RE = /^v1=([0-9a-f]{64})$/;
const UTF8 = new TextDecoder("utf-8", { fatal: true });

export function isStrongSecret(secret: Secret): boolean {
  return Buffer.byteLength(secret.reveal(), "utf8") >= MIN_SECRET_BYTES;
}

/** `v1=<hex>` HMAC-SHA256 of the raw body bytes, or of `<timestamp>.<body>` when a timestamp is sent. */
export function signPayload(
  secret: Secret,
  payload: string | Uint8Array,
  timestamp?: string,
): string {
  const hmac = createHmac("sha256", secret.reveal());
  if (timestamp !== undefined) {
    hmac.update(`${timestamp}.`);
  }
  return `v1=${hmac.update(payload).digest("hex")}`;
}

export type SignatureFailure =
  | "missing_signature"
  | "malformed_signature"
  | "invalid_signature"
  | "missing_timestamp"
  | "malformed_timestamp"
  | "stale_timestamp";

export type SignatureCheck =
  { readonly ok: true } | { readonly ok: false; readonly reason: SignatureFailure };

export interface VerifySignatureInput {
  readonly secret: Secret;
  readonly rawBody: string | Uint8Array;
  readonly signature: string | undefined;
  readonly timestamp?: string | undefined;
  /** Defaults to true: an untimestamped request could be replayed forever. */
  readonly requireTimestamp?: boolean | undefined;
  readonly toleranceSeconds?: number | undefined;
  readonly now: Date;
}

export function verifySignature(input: VerifySignatureInput): SignatureCheck {
  if (input.signature === undefined || input.signature.length === 0) {
    return { ok: false, reason: "missing_signature" };
  }
  const match = SIGNATURE_RE.exec(input.signature.trim());
  if (!match) {
    return { ok: false, reason: "malformed_signature" };
  }
  if (input.timestamp === undefined) {
    if (input.requireTimestamp ?? true) {
      return { ok: false, reason: "missing_timestamp" };
    }
  } else {
    if (!/^\d{1,12}$/.test(input.timestamp)) {
      return { ok: false, reason: "malformed_timestamp" };
    }
    const tolerance = input.toleranceSeconds ?? DEFAULT_TIMESTAMP_TOLERANCE_SECONDS;
    if (!Number.isFinite(tolerance) || tolerance < 0) {
      throw new RangeError("toleranceSeconds must be a finite number >= 0");
    }
    const skew = Math.abs(input.now.getTime() / 1000 - Number(input.timestamp));
    if (skew > tolerance) {
      return { ok: false, reason: "stale_timestamp" };
    }
  }
  const expected = Buffer.from(
    signPayload(input.secret, input.rawBody, input.timestamp).slice(3),
    "hex",
  );
  const provided = Buffer.from(match[1]!, "hex");
  return timingSafeEqual(expected, provided)
    ? { ok: true }
    : { ok: false, reason: "invalid_signature" };
}

/** Per-tenant provider secrets. `null` (or a secret under 16 bytes) refuses the request. */
export type ProviderSecretResolver = (tenantId: string) => Promise<Secret | null> | Secret | null;

/** One secret for every tenant, or one per tenant bound to `X-Archway-Tenant-Id`. */
export type ProviderSecrets =
  | { readonly kind: "shared"; readonly secret: Secret }
  | { readonly kind: "per_tenant"; readonly resolve: ProviderSecretResolver };

/** A resolver over a fixed map, validated up front. Keys are tenant UUIDs in any case. */
export function providerSecretsFromMap(
  secrets: Iterable<readonly [string, Secret]>,
): ProviderSecretResolver {
  const byTenant = new Map<string, Secret>();
  for (const [tenantId, secret] of secrets) {
    if (!isValidUuid(tenantId)) {
      throw new Error("Provider secret map keys must be tenant UUIDs");
    }
    if (!isStrongSecret(secret)) {
      throw new Error(`Provider secrets must be at least ${MIN_SECRET_BYTES} bytes`);
    }
    byTenant.set(tenantId.toLowerCase(), secret);
  }
  return (tenantId) => byTenant.get(tenantId.toLowerCase()) ?? null;
}

export interface SignedRequestOptions {
  readonly secrets: ProviderSecrets;
  readonly requireTimestamp?: boolean | undefined;
  readonly toleranceSeconds?: number | undefined;
  readonly now?: (() => Date) | undefined;
}

export interface SignedEnv {
  Variables: { rawBody: string };
}

/** Throws at startup on a configuration that would weaken verification. */
export function assertSignedRequestOptions(options: SignedRequestOptions): void {
  if (options.secrets.kind === "shared" && !isStrongSecret(options.secrets.secret)) {
    throw new Error(`providerSecret must be at least ${MIN_SECRET_BYTES} bytes`);
  }
  const tolerance = options.toleranceSeconds;
  if (tolerance !== undefined && !(Number.isFinite(tolerance) && tolerance >= 0)) {
    throw new Error("timestampToleranceSeconds must be a finite number >= 0");
  }
}

function bodyTenantId(rawBody: string): string | undefined {
  const parsed = parseJsonBody(rawBody);
  if (!parsed.ok || typeof parsed.value !== "object" || parsed.value === null) {
    return undefined;
  }
  const tenantId = (parsed.value as Record<string, unknown>)["tenantId"];
  return typeof tenantId === "string" ? tenantId.toLowerCase() : undefined;
}

/**
 * Fails closed with 401 unless `X-Archway-Signature` matches the raw request bytes under a fresh signed
 * `X-Archway-Timestamp`. With per-tenant secrets the key is chosen by `X-Archway-Tenant-Id`, and a body naming any
 * other tenant is refused with 403. Every response is signed with the same key over `<timestamp>.<body>`.
 */
export function signedRequests(options: SignedRequestOptions): MiddlewareHandler<SignedEnv> {
  assertSignedRequestOptions(options);
  const now = (): Date => options.now?.() ?? new Date();
  return async (c, next) => {
    const bytes = Buffer.from(await c.req.arrayBuffer());
    const headerTenant = c.req.header(TENANT_HEADER);
    if (headerTenant !== undefined && !isValidUuid(headerTenant)) {
      return c.json({ error: "invalid_signature" }, 401);
    }

    let secret: Secret | null;
    if (options.secrets.kind === "shared") {
      secret = options.secrets.secret;
    } else {
      if (headerTenant === undefined) {
        return c.json({ error: "missing_tenant" }, 401);
      }
      secret = await options.secrets.resolve(headerTenant.toLowerCase());
      if (secret !== null && !isStrongSecret(secret)) {
        secret = null;
      }
    }
    const check =
      secret === null
        ? ({ ok: false, reason: "invalid_signature" } as const)
        : verifySignature({
            secret,
            rawBody: bytes,
            signature: c.req.header(SIGNATURE_HEADER),
            timestamp: c.req.header(TIMESTAMP_HEADER),
            requireTimestamp: options.requireTimestamp,
            toleranceSeconds: options.toleranceSeconds,
            now: now(),
          });
    if (!check.ok || secret === null) {
      return c.json({ error: "invalid_signature" }, 401);
    }

    let rawBody: string;
    try {
      rawBody = UTF8.decode(bytes);
    } catch {
      return c.json({ error: "invalid_request", issues: ["$: body is not UTF-8"] }, 400);
    }
    if (headerTenant !== undefined && bodyTenantId(rawBody) !== headerTenant.toLowerCase()) {
      return c.json({ error: "tenant_mismatch" }, 403);
    }

    c.set("rawBody", rawBody);
    await next();
    const body = await c.res.clone().text();
    const timestamp = String(Math.floor(now().getTime() / 1000));
    const headers = new Headers(c.res.headers);
    headers.set(TIMESTAMP_HEADER, timestamp);
    headers.set(SIGNATURE_HEADER, signPayload(secret, body, timestamp));
    c.res = new Response(body, { status: c.res.status, headers });
  };
}
