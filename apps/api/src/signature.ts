import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { isValidUuid } from "@archwayai/convert-db";
import { Secret as SecretCtor, type Secret } from "@archwayai/convert-host";
import type { MiddlewareHandler } from "hono";
import { parseJsonBody, type JsonBody } from "./json.ts";

export const SIGNATURE_HEADER = "x-archway-signature";
export const TIMESTAMP_HEADER = "x-archway-timestamp";
export const TENANT_HEADER = "x-archway-tenant-id";
export const CLIENT_ID_HEADER = "x-archway-client-id";
export const ORG_ID_HEADER = "x-archway-org-id";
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
/** Entries examined from the oldest end of the map on every claim. */
const REPLAY_PURGE_WINDOW = 64;

export interface ReplayGuard {
  /**
   * `true` the first time `key` is claimed before `expiresAtMs`, `false` for a replay. `expiresAtMs` must be
   * the instant the signed timestamp stops verifying, so an entry never expires while its signature is valid.
   */
  claim(key: string, expiresAtMs: number, nowMs: number): boolean;
}

/**
 * An in-memory, per-process replay window holding at most `maxEntries` keys (default 50,000). Expired entries are
 * purged from the oldest end on every claim, and fully swept when the map is full before any live entry is
 * evicted. Under sustained pressure beyond `maxEntries` unexpired requests the oldest live entry is evicted, so
 * the guarantee is bounded; multi-process deployments need a shared store for cross-instance replay protection.
 */
export function createReplayGuard(maxEntries: number = REPLAY_GUARD_MAX_ENTRIES): ReplayGuard {
  const seen = new Map<string, number>();
  return {
    claim(key, expiresAtMs, nowMs) {
      // Timestamps arrive up to the tolerance out of order, so expiry is not monotonic in insertion order:
      // look past live entries at the head instead of stopping at the first one.
      let scanned = 0;
      for (const [entry, expiresAt] of seen) {
        if (scanned++ >= REPLAY_PURGE_WINDOW) break;
        if (expiresAt <= nowMs) seen.delete(entry);
      }
      const existing = seen.get(key);
      if (existing !== undefined && existing > nowMs) return false;
      seen.delete(key);
      if (seen.size >= maxEntries) {
        for (const [entry, expiresAt] of seen) {
          if (expiresAt <= nowMs) seen.delete(entry);
        }
      }
      while (seen.size >= maxEntries) {
        const oldest = seen.keys().next();
        if (oldest.done) break;
        seen.delete(oldest.value);
      }
      seen.set(key, expiresAtMs);
      return true;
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
 * Claims the exact signed request. The key binds method, path, verified tenant (or `shared`), timestamp and
 * signature, so identical signed bytes on another endpoint or tenant never collide while a resend always does.
 * Call only after every authentication and tenant check has passed.
 */
function claimReplay(
  guard: ReplayGuard | undefined,
  request: {
    readonly method: string;
    readonly path: string;
    readonly tenantId: string;
    readonly timestamp: string | undefined;
    readonly signature: string | undefined;
  },
  toleranceSeconds: number | undefined,
  nowMs: number,
): boolean {
  if (guard === undefined || request.timestamp === undefined || request.signature === undefined) {
    return true;
  }
  const tolerance = toleranceSeconds ?? DEFAULT_TIMESTAMP_TOLERANCE_SECONDS;
  // verifySignature accepts |now - ts| <= tolerance, so the request replays until one millisecond past that.
  const expiresAtMs = (Number(request.timestamp) + tolerance) * 1000 + 1;
  const key = createHash("sha256")
    .update(
      [
        request.method,
        request.path,
        request.tenantId,
        request.timestamp,
        request.signature.trim(),
      ].join("\0"),
    )
    .digest("hex");
  return guard.claim(key, expiresAtMs, nowMs);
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
    const bodyTenant = bodyTenantId(rawBody);
    if (headerTenant !== undefined && bodyTenant !== headerTenant.toLowerCase()) {
      return c.json({ error: "tenant_mismatch" }, 403);
    }
    // One canonical identity so a request with and without a matching X-Archway-Tenant-Id shares a replay key.
    const canonicalTenant = headerTenant?.toLowerCase() ?? bodyTenant ?? "shared";
    // Last gate: only a fully authenticated, tenant-consistent request consumes a replay claim.
    if (
      !claimReplay(
        replays,
        {
          method: c.req.method,
          path: c.req.path,
          tenantId: canonicalTenant,
          timestamp: c.req.header(TIMESTAMP_HEADER),
          signature: c.req.header(SIGNATURE_HEADER),
        },
        options.toleranceSeconds,
        now().getTime(),
      )
    ) {
      return c.json({ error: "replayed_request" }, 401);
    }

    c.set("rawBody", rawBody);
    await next();
    const body = await c.res.text();
    const timestamp = String(Math.floor(now().getTime() / 1000));
    const headers = new Headers(c.res.headers);
    headers.set(TIMESTAMP_HEADER, timestamp);
    headers.set(SIGNATURE_HEADER, signPayload(secret, body, timestamp));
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
 * enforces replay-protected `X-Archway-Timestamp` + `X-Archway-Signature` (`<ts>.<body>`), and signs the response.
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
    if (
      !claimReplay(
        replays,
        {
          method: c.req.method,
          path: c.req.path,
          tenantId: resolvedTenantId,
          timestamp: c.req.header(TIMESTAMP_HEADER),
          signature: c.req.header(SIGNATURE_HEADER),
        },
        options.toleranceSeconds,
        now().getTime(),
      )
    ) {
      return c.json({ error: "replayed_request" }, 401);
    }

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
    headers.set(SIGNATURE_HEADER, signPayload(secret, body, timestamp));
    c.res = new Response(status === 204 ? null : body, { status, headers });
  };
}
