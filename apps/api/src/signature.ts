import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { isValidUuid } from "@archwayai/convert-db";
import { Secret as SecretCtor, type Secret } from "@archwayai/convert-host";
import type { ShopifyPostPurchaseClaims } from "@archwayai/convert-post-purchase";
import type { Context, MiddlewareHandler } from "hono";
import { parseJsonBody, type JsonBody } from "./json.ts";

export const SIGNATURE_HEADER = "x-archway-signature";
export const TIMESTAMP_HEADER = "x-archway-timestamp";
export const TENANT_HEADER = "x-archway-tenant-id";
export const CLIENT_ID_HEADER = "x-archway-client-id";
export const ORG_ID_HEADER = "x-archway-org-id";
export const DEFAULT_TIMESTAMP_TOLERANCE_SECONDS = 300;
/** HMAC-SHA256 keys shorter than this are refused at startup and at resolution. */
export const MIN_SECRET_BYTES = 16;

const SIGNATURE_RE = /^(v1|v2)=([0-9a-f]{64})$/;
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

export type SignatureVersion = "v1" | "v2";
export type SignatureDirection = "request" | "response";

/** What a `v2=` signature binds besides the timestamp and body. */
export interface SignatureBinding {
  readonly method: string;
  /** The URL path exactly as requested, without the query string. */
  readonly path: string;
  /** The lower-case tenant (CHECKOUTBLOCKS1) or org (CHECKOUTBLOCKS1B) UUID the request is scoped to. */
  readonly tenantScope: string;
}

/**
 * `v2=<hex>` HMAC-SHA256 over `<direction>\n<METHOD>\n<path>\n<tenantScope>\n<timestamp>\n<body>`. Binding the
 * direction, method, path and tenant means a signature is valid for exactly one request (or one response) shape.
 */
export function signPayloadV2(
  secret: Secret,
  payload: string | Uint8Array,
  timestamp: string,
  binding: SignatureBinding,
  direction: SignatureDirection = "request",
): string {
  const hmac = createHmac("sha256", secret.reveal());
  hmac.update(
    [
      direction,
      binding.method.toUpperCase(),
      binding.path,
      binding.tenantScope,
      timestamp,
      "",
    ].join("\n"),
  );
  return `v2=${hmac.update(payload).digest("hex")}`;
}

export type SignatureFailure =
  | "missing_signature"
  | "malformed_signature"
  | "invalid_signature"
  | "missing_timestamp"
  | "malformed_timestamp"
  | "stale_timestamp";

export type SignatureCheck =
  | { readonly ok: true; readonly version: SignatureVersion }
  | { readonly ok: false; readonly reason: SignatureFailure };

export interface VerifySignatureInput {
  readonly secret: Secret;
  readonly rawBody: string | Uint8Array;
  readonly signature: string | undefined;
  readonly timestamp?: string | undefined;
  /** Defaults to true: an untimestamped request could be replayed forever. */
  readonly requireTimestamp?: boolean | undefined;
  readonly toleranceSeconds?: number | undefined;
  readonly now: Date;
  /** Required to accept `v2=`; a `v2=` signature without it never verifies. */
  readonly binding?: SignatureBinding | undefined;
  /** The response direction is only ever verified by clients; servers verify requests. */
  readonly direction?: SignatureDirection | undefined;
}

/** Verifies `v1=` (`<timestamp>.<body>`) or, given a binding, `v2=`. `v2=` always requires a timestamp. */
export function verifySignature(input: VerifySignatureInput): SignatureCheck {
  if (input.signature === undefined || input.signature.length === 0) {
    return { ok: false, reason: "missing_signature" };
  }
  const match = SIGNATURE_RE.exec(input.signature.trim());
  if (!match) {
    return { ok: false, reason: "malformed_signature" };
  }
  const version = match[1] as SignatureVersion;
  if (input.timestamp === undefined) {
    if (version === "v2" || (input.requireTimestamp ?? true)) {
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
  if (version === "v2" && input.binding === undefined) {
    return { ok: false, reason: "invalid_signature" };
  }
  const expectedSignature =
    version === "v2"
      ? signPayloadV2(
          input.secret,
          input.rawBody,
          input.timestamp!,
          input.binding!,
          input.direction,
        )
      : signPayload(input.secret, input.rawBody, input.timestamp);
  const expected = Buffer.from(expectedSignature.slice(3), "hex");
  const provided = Buffer.from(match[2]!, "hex");
  return timingSafeEqual(expected, provided)
    ? { ok: true, version }
    : { ok: false, reason: "invalid_signature" };
}

/** `verifySignature` restricted to `v2=` signatures. */
export function verifySignatureV2(
  input: VerifySignatureInput & { readonly binding: SignatureBinding },
): SignatureCheck {
  if (input.signature !== undefined && !input.signature.trim().startsWith("v2=")) {
    return { ok: false, reason: "malformed_signature" };
  }
  return verifySignature(input);
}

/** Signs a response in the version the request verified under, binding `v2=` to the same request shape. */
function signResponse(
  secret: Secret,
  body: string,
  timestamp: string,
  version: SignatureVersion,
  binding: SignatureBinding,
): string {
  return version === "v2"
    ? signPayloadV2(secret, body, timestamp, binding, "response")
    : signPayload(secret, body, timestamp);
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

const DERIVED_KEY_CONTEXT = "archway-convert-provider-v1:";

/**
 * A per-tenant subkey: `HMAC-SHA256(master, "archway-convert-provider-v1:" + tenantId)` as 64 hex chars. A leaked
 * subkey signs only for its own tenant; the master secret never leaves the verifier.
 */
export function deriveTenantProviderSecret(masterSecret: Secret, tenantId: string): Secret {
  if (!isValidUuid(tenantId)) {
    throw new Error("Derived provider secrets require a tenant UUID");
  }
  if (!isStrongSecret(masterSecret)) {
    throw new Error(`The master provider secret must be at least ${MIN_SECRET_BYTES} bytes`);
  }
  const subkey = createHmac("sha256", masterSecret.reveal())
    .update(DERIVED_KEY_CONTEXT + tenantId.toLowerCase())
    .digest("hex");
  return new SecretCtor(subkey);
}

export interface TenantProviderSecretResolverOptions {
  /** Explicit per-tenant secrets; they always win over a derived key. */
  readonly explicit?: Iterable<readonly [string, Secret]> | undefined;
  readonly masterSecret?: Secret | undefined;
  /** Derive `HMAC(master, tenantId)` for tenants without an explicit secret. Off unless exactly `true`. */
  readonly deriveFallback?: boolean | undefined;
}

/** Explicit tenant secret first, then (only when enabled) a derived subkey; otherwise `null` refuses the request. */
export function createTenantProviderSecretResolver(
  options: TenantProviderSecretResolverOptions,
): ProviderSecretResolver {
  const explicit = providerSecretsFromMap(options.explicit ?? []);
  const { masterSecret } = options;
  if (options.deriveFallback === true) {
    if (masterSecret === undefined || !isStrongSecret(masterSecret)) {
      throw new Error(`A master provider secret of at least ${MIN_SECRET_BYTES} bytes is required`);
    }
  }
  const derive = options.deriveFallback === true ? masterSecret : undefined;
  return async (tenantId) => {
    const found = await explicit(tenantId);
    if (found !== null) return found;
    if (derive === undefined || !isValidUuid(tenantId)) return null;
    return deriveTenantProviderSecret(derive, tenantId);
  };
}

export interface SignedRequestOptions {
  readonly secrets: ProviderSecrets;
  readonly requireTimestamp?: boolean | undefined;
  readonly toleranceSeconds?: number | undefined;
  readonly now?: (() => Date) | undefined;
  /**
   * Reject an identical (timestamp, signature) pair seen inside the tolerance window with `401 replayed_request`.
   * Defaults to true whenever timestamps are required; the guard is bounded and per process.
   */
  readonly dedupeReplays?: boolean | undefined;
  /** One guard shared across middleware so every signed endpoint draws on the same bounded window. */
  readonly replayGuard?: ReplayGuard | undefined;
}

export const REPLAY_GUARD_MAX_ENTRIES = 50_000;
export const REPLAY_GUARD_MAX_PER_TENANT = 4_096;
/** Entries examined from the oldest end of the map on every claim. */
const REPLAY_PURGE_WINDOW = 64;
/** Seconds a client should wait before retrying a request refused because the replay window is full. */
export const REPLAY_GUARD_RETRY_AFTER_SECONDS = 5;

export type ReplayClaim = "claimed" | "replay" | "capacity";

export interface ReplayGuard {
  /**
   * `claimed` the first time `key` is seen before `expiresAtMs`, `replay` for a live duplicate, and `capacity` when
   * the tenant's or the global window is full of live entries. `expiresAtMs` must be the instant the signed
   * timestamp stops verifying, so an entry never expires while its signature is valid.
   */
  claim(key: string, tenantId: string, expiresAtMs: number, nowMs: number): ReplayClaim;
}

export interface ReplayGuardOptions {
  readonly maxEntries?: number | undefined;
  readonly maxPerTenant?: number | undefined;
}

/**
 * An in-memory, per-process replay window: at most `maxEntries` live keys overall and `maxPerTenant` per tenant.
 * Expired entries are purged from the oldest end on every claim and fully swept before a full window refuses a
 * claim. A live entry is never evicted, so a full window fails closed instead of forgetting a signature that still
 * verifies. Multi-process deployments need a shared store for cross-instance replay protection.
 */
export function createReplayGuard(options: ReplayGuardOptions = {}): ReplayGuard {
  const maxEntries = options.maxEntries ?? REPLAY_GUARD_MAX_ENTRIES;
  const maxPerTenant = Math.min(options.maxPerTenant ?? REPLAY_GUARD_MAX_PER_TENANT, maxEntries);
  if (
    !Number.isSafeInteger(maxEntries) ||
    maxEntries < 1 ||
    !Number.isSafeInteger(maxPerTenant) ||
    maxPerTenant < 1
  ) {
    throw new RangeError("Replay guard limits must be positive integers");
  }
  const seen = new Map<string, { readonly tenantId: string; readonly expiresAt: number }>();
  const perTenant = new Map<string, number>();
  const forget = (key: string, tenantId: string): void => {
    seen.delete(key);
    const remaining = (perTenant.get(tenantId) ?? 1) - 1;
    if (remaining > 0) perTenant.set(tenantId, remaining);
    else perTenant.delete(tenantId);
  };
  const sweep = (nowMs: number, limit: number): void => {
    let scanned = 0;
    for (const [entry, value] of seen) {
      if (scanned++ >= limit) break;
      if (value.expiresAt <= nowMs) forget(entry, value.tenantId);
    }
  };
  return {
    claim(key, tenantId, expiresAtMs, nowMs) {
      sweep(nowMs, REPLAY_PURGE_WINDOW);
      const existing = seen.get(key);
      if (existing !== undefined) {
        if (existing.expiresAt > nowMs) return "replay";
        forget(key, existing.tenantId);
      }
      const full = (): boolean =>
        seen.size >= maxEntries || (perTenant.get(tenantId) ?? 0) >= maxPerTenant;
      if (full()) {
        sweep(nowMs, Number.POSITIVE_INFINITY);
        if (full()) return "capacity";
      }
      seen.set(key, { tenantId, expiresAt: expiresAtMs });
      perTenant.set(tenantId, (perTenant.get(tenantId) ?? 0) + 1);
      return "claimed";
    },
  };
}

function replayGuardFor(
  options: SignedRequestOptions,
  requireTimestamp: boolean,
): ReplayGuard | undefined {
  if (options.replayGuard !== undefined) return options.replayGuard;
  return (options.dedupeReplays ?? requireTimestamp) ? createReplayGuard() : undefined;
}

/**
 * Claims the exact signed request. The key binds the verified tenant (or `shared`), timestamp and signature, never
 * the method or path: a `v1=` signature does not cover the path, so the same signature on any signed route is one
 * request. Call only after every authentication and tenant check has passed.
 */
function claimReplay(
  guard: ReplayGuard | undefined,
  request: {
    readonly tenantId: string;
    readonly timestamp: string | undefined;
    readonly signature: string | undefined;
  },
  toleranceSeconds: number | undefined,
  nowMs: number,
): ReplayClaim {
  if (guard === undefined || request.timestamp === undefined || request.signature === undefined) {
    return "claimed";
  }
  const tolerance = toleranceSeconds ?? DEFAULT_TIMESTAMP_TOLERANCE_SECONDS;
  // verifySignature accepts |now - ts| <= tolerance, so the request replays until one millisecond past that.
  const expiresAtMs = (Number(request.timestamp) + tolerance) * 1000 + 1;
  const key = createHash("sha256")
    .update([request.tenantId, request.timestamp, request.signature.trim()].join("\0"))
    .digest("hex");
  return guard.claim(key, request.tenantId, expiresAtMs, nowMs);
}

function replayRefusal(c: Context, claim: Exclude<ReplayClaim, "claimed">): Response {
  if (claim === "replay") return c.json({ error: "replayed_request" }, 401);
  return c.json({ error: "replay_guard_saturated" }, 503, {
    "retry-after": String(REPLAY_GUARD_RETRY_AFTER_SECONDS),
  });
}

export interface SignedEnv {
  /** `parsedBody` is set only by middleware that already parsed `rawBody` for its own identity checks. */
  Variables: {
    rawBody: string;
    parsedBody?: JsonBody;
    /** The verified Shopify post-purchase input token a bearer caller authenticated with; unset on the HMAC path. */
    shopifyPostPurchaseToken?: string | undefined;
    /** The tenant UUID the Shopify bearer middleware verified or resolved for this request; unset on the HMAC path. */
    resolvedTenantId?: string | undefined;
    /** How the request authenticated: a provider HMAC signature or a Shopify session token. */
    authKind?: "hmac" | "shopify_session" | undefined;
    /** The verified checkout session token's `jti`; set only for `shopify_session`. */
    shopifySessionJti?: string | undefined;
    /** The verified checkout session token's customer `sub`, when Shopify sent one; guest checkouts omit it. */
    shopifySessionSub?: string | undefined;
    /** The verified post-purchase input token claims; set only for `shopify_session` post-purchase requests. */
    shopifyPostPurchaseClaims?: ShopifyPostPurchaseClaims | undefined;
  };
}

export interface CommerceTenantLookup {
  readonly clientId?: string | undefined;
  readonly orgId?: string | undefined;
  readonly tenantId?: string | undefined;
}

export interface ResolvedCommerceTenant {
  readonly tenantId: string;
  readonly secret?: Secret | undefined;
}

export type CommerceTenantResolver = (
  lookup: CommerceTenantLookup,
) => Promise<ResolvedCommerceTenant | null> | ResolvedCommerceTenant | null;

export interface CommerceSignedOptions extends SignedRequestOptions {
  readonly resolveCommerceTenant?: CommerceTenantResolver | undefined;
}

export interface CommerceSignedEnv {
  Variables: {
    rawBody: string;
    /** `rawBody` parsed once by the middleware for its identity checks; routes reuse it. */
    parsedBody?: JsonBody;
    tenantId: string;
    clientId: string;
    orgId: string;
    customResolvedTenant: boolean;
  };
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

function requestPath(c: Context): string {
  return new URL(c.req.url).pathname;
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
 * Fails closed with 401 unless `X-Archway-Signature` (`v1=` or `v2=`) matches the raw request bytes under a fresh
 * signed `X-Archway-Timestamp`. With per-tenant secrets the key is chosen by `X-Archway-Tenant-Id`, and a body naming
 * any other tenant is refused with 403. Every response is signed with the same key in the request's version.
 */
export function signedRequests(options: SignedRequestOptions): MiddlewareHandler<SignedEnv> {
  assertSignedRequestOptions(options);
  const now = (): Date => options.now?.() ?? new Date();
  const replays = replayGuardFor(options, options.requireTimestamp !== false);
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
    let rawBody: string | undefined;
    try {
      rawBody = UTF8.decode(bytes);
    } catch {
      rawBody = undefined;
    }
    const signature = c.req.header(SIGNATURE_HEADER);
    // Parse the unauthenticated body only when a v2 signature needs its tenant to build the signing input.
    let bodyTenant =
      headerTenant === undefined && rawBody !== undefined && signature?.trim().startsWith("v2=")
        ? bodyTenantId(rawBody)
        : undefined;
    const binding: SignatureBinding = {
      method: c.req.method,
      path: requestPath(c),
      tenantScope: headerTenant?.toLowerCase() ?? bodyTenant ?? "",
    };
    const check =
      secret === null
        ? ({ ok: false, reason: "invalid_signature" } as const)
        : verifySignature({
            secret,
            rawBody: bytes,
            signature,
            timestamp: c.req.header(TIMESTAMP_HEADER),
            requireTimestamp: options.requireTimestamp,
            toleranceSeconds: options.toleranceSeconds,
            now: now(),
            binding,
          });
    if (!check.ok || secret === null) {
      return c.json({ error: "invalid_signature" }, 401);
    }
    if (rawBody === undefined) {
      return c.json({ error: "invalid_request", issues: ["$: body is not UTF-8"] }, 400);
    }
    bodyTenant ??= bodyTenantId(rawBody);
    if (headerTenant !== undefined && bodyTenant !== headerTenant.toLowerCase()) {
      return c.json({ error: "tenant_mismatch" }, 403);
    }
    // One canonical identity so a request with and without a matching X-Archway-Tenant-Id shares a replay key.
    const canonicalTenant = headerTenant?.toLowerCase() ?? bodyTenant ?? "shared";
    // Last gate: only a fully authenticated, tenant-consistent request consumes a replay claim.
    const claim = claimReplay(
      replays,
      {
        tenantId: canonicalTenant,
        timestamp: c.req.header(TIMESTAMP_HEADER),
        signature: c.req.header(SIGNATURE_HEADER),
      },
      options.toleranceSeconds,
      now().getTime(),
    );
    if (claim !== "claimed") return replayRefusal(c, claim);

    c.set("rawBody", rawBody);
    c.set("authKind", "hmac");
    await next();
    const body = await c.res.text();
    const timestamp = String(Math.floor(now().getTime() / 1000));
    const headers = new Headers(c.res.headers);
    headers.set(TIMESTAMP_HEADER, timestamp);
    headers.set(SIGNATURE_HEADER, signResponse(secret, body, timestamp, check.version, binding));
    c.res = new Response(body, { status: c.res.status, headers });
  };
}

function parseStrictHeader(
  raw: string | undefined,
): { readonly present: false } | { readonly present: true; readonly value: string | null } {
  if (raw === undefined) return { present: false };
  const trimmed = raw.trim();
  return { present: true, value: trimmed.length > 0 ? trimmed : null };
}

function isValidClientId(value: string): boolean {
  if (value.length === 0 || value.length > 256) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  return true;
}

/**
 * Verifies CHECKOUTBLOCKS1B requests from Archway Commerce before trusting the JSON body.
 * Resolves tenant + HMAC secret from `X-Archway-Client-Id` / `X-Archway-Org-Id` (or `X-Archway-Tenant-Id`),
 * enforces replay-protected `X-Archway-Timestamp` + `X-Archway-Signature` (`v1=` or `v2=`), and signs the response
 * in the request's version.
 */
export function commerceSignedRequests(
  options: CommerceSignedOptions,
): MiddlewareHandler<CommerceSignedEnv> {
  assertSignedRequestOptions(options);
  const now = (): Date => options.now?.() ?? new Date();
  const replays = replayGuardFor(options, options.requireTimestamp !== false);
  return async (c, next) => {
    const bytes = Buffer.from(await c.req.arrayBuffer());
    const rawTenant = parseStrictHeader(c.req.header(TENANT_HEADER));
    const rawOrg = parseStrictHeader(c.req.header(ORG_ID_HEADER));
    const rawClient = parseStrictHeader(c.req.header(CLIENT_ID_HEADER));

    // Reject present-but-blank or syntactically malformed headers uniformly before HMAC.
    if (
      (rawTenant.present && (rawTenant.value === null || !isValidUuid(rawTenant.value))) ||
      (rawOrg.present && (rawOrg.value === null || !isValidUuid(rawOrg.value))) ||
      (rawClient.present && (rawClient.value === null || !isValidClientId(rawClient.value)))
    ) {
      return c.json({ error: "invalid_signature" }, 401);
    }

    const headerTenant = rawTenant.present ? rawTenant.value!.toLowerCase() : undefined;
    const headerOrg = rawOrg.present ? rawOrg.value!.toLowerCase() : undefined;
    const headerClient = rawClient.present ? rawClient.value! : undefined;

    if (headerClient === undefined) {
      return c.json({ error: "missing_tenant" }, 401);
    }

    let resolvedTenantId: string | undefined;
    let resolvedSecret: Secret | null = null;
    let tenantHeaderMismatch = false;
    if (options.resolveCommerceTenant !== undefined) {
      if (headerOrg === undefined) {
        return c.json({ error: "missing_tenant" }, 401);
      }
      const resolved = await options.resolveCommerceTenant({
        clientId: headerClient,
        orgId: headerOrg,
        tenantId: headerTenant,
      });
      if (resolved === null || !isValidUuid(resolved.tenantId)) {
        return c.json({ error: "invalid_signature" }, 401);
      }
      resolvedTenantId = resolved.tenantId.toLowerCase();
      // Defer 403 mismatch until after HMAC verification so unauthenticated callers get no tenant oracle.
      if (headerTenant !== undefined && resolvedTenantId !== headerTenant) {
        tenantHeaderMismatch = true;
      }
      if (resolved.secret !== undefined) {
        resolvedSecret = isStrongSecret(resolved.secret) ? resolved.secret : null;
        if (resolvedSecret === null) {
          return c.json({ error: "invalid_signature" }, 401);
        }
      }
    } else {
      const candidate = headerOrg ?? headerTenant;
      if (candidate === undefined) {
        return c.json({ error: "missing_tenant" }, 401);
      }
      if (headerTenant !== undefined && headerOrg !== undefined && headerTenant !== headerOrg) {
        tenantHeaderMismatch = true;
      }
      resolvedTenantId = candidate;
    }

    let secret = resolvedSecret;
    if (secret === null) {
      if (options.secrets.kind === "shared") {
        secret = options.secrets.secret;
      } else {
        secret = await options.secrets.resolve(resolvedTenantId);
        if (secret !== null && !isStrongSecret(secret)) {
          secret = null;
        }
      }
    }

    const binding: SignatureBinding = {
      method: c.req.method,
      path: requestPath(c),
      tenantScope: headerOrg ?? resolvedTenantId,
    };
    const check =
      secret === null
        ? ({ ok: false, reason: "invalid_signature" } as const)
        : verifySignature({
            secret,
            rawBody: bytes,
            signature: c.req.header(SIGNATURE_HEADER),
            timestamp: c.req.header(TIMESTAMP_HEADER),
            requireTimestamp: options.requireTimestamp ?? true,
            toleranceSeconds: options.toleranceSeconds,
            now: now(),
            binding,
          });
    if (!check.ok || secret === null) {
      return c.json({ error: "invalid_signature" }, 401);
    }

    if (tenantHeaderMismatch) {
      return c.json({ error: "tenant_mismatch" }, 403);
    }

    let rawBody: string;
    try {
      rawBody = UTF8.decode(bytes);
    } catch {
      return c.json({ error: "invalid_request", issues: ["$: body is not UTF-8"] }, 400);
    }
    // Identity mismatches must not consume a replay slot (same checks the route repeats after parsing).
    const parsedBody = parseJsonBody(rawBody);
    if (parsedBody.ok && typeof parsedBody.value === "object" && parsedBody.value !== null) {
      const { clientId, orgId: rawOrgId } = parsedBody.value as Record<string, unknown>;
      // Canonicalized like the route's TenantIdSchema, so an upper-case UUID is the same org.
      const orgId =
        typeof rawOrgId === "string" && isValidUuid(rawOrgId) ? rawOrgId.toLowerCase() : rawOrgId;
      const clientMismatch = typeof clientId === "string" && clientId !== headerClient;
      const orgMismatch =
        typeof orgId === "string" &&
        (orgId !== (headerOrg ?? resolvedTenantId) ||
          (options.resolveCommerceTenant === undefined && orgId !== resolvedTenantId));
      if (clientMismatch || orgMismatch) {
        return c.json({ error: "tenant_mismatch" }, 403);
      }
    }
    const claim = claimReplay(
      replays,
      {
        tenantId: resolvedTenantId,
        timestamp: c.req.header(TIMESTAMP_HEADER),
        signature: c.req.header(SIGNATURE_HEADER),
      },
      options.toleranceSeconds,
      now().getTime(),
    );
    if (claim !== "claimed") return replayRefusal(c, claim);

    c.set("rawBody", rawBody);
    c.set("parsedBody", parsedBody);
    c.set("tenantId", resolvedTenantId);
    c.set("clientId", headerClient);
    c.set("orgId", headerOrg ?? resolvedTenantId);
    c.set("customResolvedTenant", options.resolveCommerceTenant !== undefined);
    await next();
    const status = c.res.status;
    const body = status === 204 ? "" : await c.res.text();
    const timestamp = String(Math.floor(now().getTime() / 1000));
    const headers = new Headers(c.res.headers);
    headers.set(TIMESTAMP_HEADER, timestamp);
    headers.set(SIGNATURE_HEADER, signResponse(secret, body, timestamp, check.version, binding));
    c.res = new Response(status === 204 ? null : body, { status, headers });
  };
}
