import { createHmac, timingSafeEqual } from "node:crypto";
import { scanForSecretsOrPii } from "@archwayai/convert-config";
import {
  ensureManagedShopifyTenant,
  resolveActiveShopifyTenant,
  withTenantTransaction,
} from "@archwayai/convert-db";
import type { Secret } from "@archwayai/convert-host";
import {
  ShopifyTokenError,
  verifyShopifyPostPurchaseToken,
  type ShopifyPostPurchaseClaims,
} from "@archwayai/convert-post-purchase";
import type { Context, MiddlewareHandler } from "hono";
import type pg from "pg";
import type { AdminScope, AdminSessionResolver } from "./admin-auth.ts";
import { TenantIdSchema } from "./contract.ts";
import { parseJsonBody, type JsonBody } from "./json.ts";
import { SIGNATURE_HEADER, TENANT_HEADER, type SignedEnv } from "./signature.ts";

/**
 * The origin Shopify currently serves sandboxed checkout UI extensions from. Informational only, never an allowlist:
 * Shopify's worker origins can change, so the extension routes answer CORS with `*` (see `shopifyExtensionCors`).
 */
export const SHOPIFY_EXTENSION_ORIGIN = "https://extensions.shopifycdn.com";
/** Shopify checkout session tokens live five minutes; anything longer than this was not minted by Shopify. */
export const DEFAULT_SESSION_TOKEN_MAX_TTL_SECONDS = 600;
export const DEFAULT_SESSION_TOKEN_CLOCK_SKEW_SECONDS = 10;
const MIN_APP_SECRET_BYTES = 16;
const MAX_JTI_LENGTH = 128;

export const SHOPIFY_CHECKOUT_EXTENSION_PATHS = [
  "/v1/checkout-blocks/render",
  "/v1/checkout-blocks/event",
  "/v1/surveys/impression",
  "/v1/surveys/submit",
  "/v1/surveys/clarify",
] as const;
export const SHOPIFY_POST_PURCHASE_EXTENSION_PATHS = [
  "/v1/post-purchase/offer",
  "/v1/post-purchase/sign-changeset",
] as const;

const NO_STORE = { "cache-control": "private, no-store" } as const;
const UTF8 = new TextDecoder("utf-8", { fatal: true });
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const BEARER_RE = /^bearer ([A-Za-z0-9_.-]{1,8192})$/i;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const HAS_LETTER_RE = /[a-z]/;

export class ShopifySessionTokenError extends Error {
  override name = "ShopifySessionTokenError";
}

export interface VerifiedCheckoutSession {
  readonly shopDomain: string;
  readonly aud: string;
  readonly jti: string;
  /** The customer GID; Shopify omits `sub` for guest checkouts. */
  readonly sub?: string | undefined;
}

export interface CheckoutSessionTokenOptions {
  readonly apiKey: string;
  readonly appSecret: Secret;
  readonly nowMs?: number | undefined;
  readonly clockSkewSeconds?: number | undefined;
  readonly maxTtlSeconds?: number | undefined;
}

/**
 * A lower-case shop hostname, with or without a leading `https://`. No userinfo, port, path, query, fragment or IP
 * literal can pass, because none of their characters are allowed. Labels are checked one at a time (linear time).
 */
export function parseShopDomainClaim(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const host = value.startsWith("https://") ? value.slice("https://".length) : value;
  if (host.length === 0 || host.length > 253) return undefined;
  const labels = host.split(".");
  if (labels.length < 2 || !labels.every((label) => DNS_LABEL_RE.test(label))) return undefined;
  // An all-numeric final label means an IPv4 literal, never a shop.
  return HAS_LETTER_RE.test(labels.at(-1)!) ? host : undefined;
}

function decodeSegment(segment: string): Buffer {
  if (!BASE64URL_RE.test(segment)) throw new ShopifySessionTokenError("Malformed token");
  const bytes = Buffer.from(segment, "base64url");
  if (bytes.toString("base64url") !== segment)
    throw new ShopifySessionTokenError("Malformed token");
  return bytes;
}

function decodeJson(segment: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(UTF8.decode(decodeSegment(segment)));
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // Never echo the token or parser diagnostics.
  }
  throw new ShopifySessionTokenError("Malformed token");
}

const isTime = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function isJti(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_JTI_LENGTH)
    return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  return true;
}

/** True when `iss` is an `https://` URL on exactly `shopDomain`, with no credentials or port. */
function issuerMatchesShop(iss: unknown, shopDomain: string): boolean {
  if (typeof iss !== "string" || !iss.startsWith("https://") || !URL.canParse(iss)) return false;
  const url = new URL(iss);
  return (
    url.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    url.port === "" &&
    url.hostname.toLowerCase() === shopDomain
  );
}

interface VerifiedHs256Token {
  readonly header: Record<string, unknown>;
  readonly claims: Record<string, unknown>;
  readonly aud: string;
  readonly jti: string;
}

/** The signature, header, audience, lifetime and `jti` checks every Shopify App Bridge HS256 session token shares. */
function verifyHs256SessionToken(
  token: string,
  options: CheckoutSessionTokenOptions,
): VerifiedHs256Token {
  const secret = options.appSecret.reveal();
  if (!secret.trim() || Buffer.byteLength(secret, "utf8") < MIN_APP_SECRET_BYTES) {
    throw new ShopifySessionTokenError("Invalid app secret");
  }
  const skew = options.clockSkewSeconds ?? DEFAULT_SESSION_TOKEN_CLOCK_SKEW_SECONDS;
  const maxTtl = options.maxTtlSeconds ?? DEFAULT_SESSION_TOKEN_MAX_TTL_SECONDS;
  const nowMs = options.nowMs ?? Date.now();
  if (!isTime(skew) || !isTime(maxTtl) || !isTime(nowMs)) {
    throw new ShopifySessionTokenError("Invalid verification options");
  }

  const parts = token.split(".");
  if (parts.length !== 3) throw new ShopifySessionTokenError("Malformed token");
  const [head, body, mac] = parts as [string, string, string];
  const received = decodeSegment(mac);
  const expected = createHmac("sha256", secret)
    .update(head + "." + body)
    .digest();
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
    throw new ShopifySessionTokenError("Invalid signature");
  }
  const header = decodeJson(head);
  if (header["alg"] !== "HS256" || (header["typ"] !== undefined && header["typ"] !== "JWT")) {
    throw new ShopifySessionTokenError("Unsupported algorithm");
  }
  const claims = decodeJson(body);

  const { aud, exp, nbf, iat, jti } = claims;
  if (typeof aud !== "string" || aud !== options.apiKey) {
    throw new ShopifySessionTokenError("Invalid audience");
  }
  const now = Math.floor(nowMs / 1000);
  if (
    !isTime(exp) ||
    !isTime(nbf) ||
    !isTime(iat) ||
    now >= exp + skew ||
    now + skew < nbf ||
    iat > now + skew ||
    exp <= iat ||
    exp - iat > maxTtl
  ) {
    throw new ShopifySessionTokenError("Invalid token lifetime");
  }
  if (!isJti(jti)) throw new ShopifySessionTokenError("Invalid token id");
  return { header, claims, aud, jti };
}

/**
 * Verifies a Shopify checkout UI or customer account extension session token (HS256, signed with the app secret).
 * `iss` is optional (Shopify omits it on these surfaces) but must match `dest` when present. Returns the shop,
 * audience, token id and, when Shopify sent one, the customer `sub`; the raw token never leaves this function.
 */
export function verifyShopifyCheckoutSessionToken(
  token: string,
  options: CheckoutSessionTokenOptions,
): VerifiedCheckoutSession {
  const { claims, aud, jti } = verifyHs256SessionToken(token, options);
  const { dest, iss, sub } = claims;
  const shopDomain = parseShopDomainClaim(dest);
  if (shopDomain === undefined) throw new ShopifySessionTokenError("Invalid destination");
  // Shopify's documented checkout UI and customer account session tokens carry no `iss`; the signature, `aud` and
  // `dest` already bind them. An `iss` that is present must still name exactly the `dest` shop.
  if (iss !== undefined && !issuerMatchesShop(iss, shopDomain)) {
    throw new ShopifySessionTokenError("Invalid issuer");
  }
  if (sub !== undefined && !isJti(sub)) throw new ShopifySessionTokenError("Invalid subject");
  return sub === undefined ? { shopDomain, aud, jti } : { shopDomain, aud, jti, sub };
}

export const MAX_ADMIN_SESSION_TOKEN_LENGTH = 8192;
const MYSHOPIFY_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/;
const ADMIN_SUBJECT_RE = /^[A-Za-z0-9._:-]{1,120}$/;

export interface VerifiedAdminSession {
  readonly shopDomain: string;
  readonly aud: string;
  readonly jti: string;
  /** The Shopify staff user id the embedded Admin session belongs to. */
  readonly sub: string;
}

/** `https://<shop>.myshopify.com` with an optional trailing `/` and nothing else, or `undefined`. */
function parseAdminDestination(dest: unknown): string | undefined {
  if (typeof dest !== "string" || !dest.startsWith("https://") || !URL.canParse(dest)) {
    return undefined;
  }
  const url = new URL(dest);
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    url.pathname !== "/" ||
    (dest !== url.origin && dest !== url.origin + "/") ||
    !MYSHOPIFY_HOST_RE.test(url.hostname)
  ) {
    return undefined;
  }
  return url.hostname;
}

/**
 * Verifies a Shopify App Bridge session token minted for the embedded Admin (HS256, signed with the app secret).
 * Unlike checkout and customer account tokens it must carry `iss: https://<shop>/admin` for exactly its `dest` shop
 * and a staff `sub`, so no storefront-side token can ever authenticate an Admin operator.
 */
export function verifyShopifyAdminSessionToken(
  token: string,
  options: CheckoutSessionTokenOptions,
): VerifiedAdminSession {
  if (token.length === 0 || token.length > MAX_ADMIN_SESSION_TOKEN_LENGTH) {
    throw new ShopifySessionTokenError("Malformed token");
  }
  const { header, claims, aud, jti } = verifyHs256SessionToken(token, options);
  if (header["crit"] !== undefined) throw new ShopifySessionTokenError("Unsupported header");
  const shopDomain = parseAdminDestination(claims["dest"]);
  if (shopDomain === undefined) throw new ShopifySessionTokenError("Invalid destination");
  if (claims["iss"] !== `https://${shopDomain}/admin`) {
    throw new ShopifySessionTokenError("Invalid issuer");
  }
  const sub = claims["sub"];
  if (
    typeof sub !== "string" ||
    !ADMIN_SUBJECT_RE.test(sub) ||
    scanForSecretsOrPii({ actor: `shopify:${sub}` }).length > 0
  ) {
    throw new ShopifySessionTokenError("Invalid subject");
  }
  return { shopDomain, aud, jti, sub };
}

export interface ShopifyAdminSessionResolverOptions {
  readonly apiKey: string;
  readonly appSecret: Secret;
  readonly pool: pg.Pool;
  readonly now?: (() => Date) | undefined;
  readonly autoProvision?: boolean | undefined;
}

/** Scopes an embedded Shopify Admin operator holds on its own shop's tenant. Never break-glass force. */
export const SHOPIFY_ADMIN_SCOPES = [
  "config:read",
  "config:write",
  "experiments:promote",
] as const satisfies readonly AdminScope[];

/**
 * Maps a verified Shopify Admin session token to a person principal bound to the single active tenant that holds an
 * active connection to the token's shop. An invalid token is `null` (401); an unknown or inactive shop is 403.
 */
export function createShopifyAdminSessionResolver(
  options: ShopifyAdminSessionResolverOptions,
): AdminSessionResolver {
  return async (token) => {
    let verified: VerifiedAdminSession;
    try {
      verified = verifyShopifyAdminSessionToken(token, {
        apiKey: options.apiKey,
        appSecret: options.appSecret,
        nowMs: (options.now?.() ?? new Date()).getTime(),
      });
    } catch (error) {
      if (error instanceof ShopifySessionTokenError) return null;
      throw error;
    }
    let tenantId = await resolveActiveShopifyTenant(options.pool, verified.shopDomain);
    if (tenantId === null && options.autoProvision === true) {
      tenantId = await ensureManagedShopifyTenant(options.pool, verified.shopDomain);
    }
    if (tenantId === null) return { kind: "denied", status: 403, error: "forbidden" };
    return {
      actor: `shopify:${verified.sub}`,
      allowedTenantIds: [tenantId.toLowerCase()],
      actorKind: "person",
      scopes: [...SHOPIFY_ADMIN_SCOPES],
    };
  };
}

/**
 * True only for an active Shopify tenant whose active host connection is this shop. Read-only, under RLS. The domain
 * match is the one `0013`'s unique index and `resolve_active_shopify_tenant` use.
 */
export async function verifyShopifyTenantConnection(
  pool: pg.Pool,
  tenantId: string,
  shopDomain: string,
): Promise<boolean> {
  return withTenantTransaction(
    pool,
    tenantId,
    async (client) => {
      const res = await client.query(
        `select 1
         from convert.tenants t
         join convert.host_connections hc
           on hc.workspace_id = t.workspace_id and hc.host = t.host and hc.deployment = t.deployment
         where t.workspace_id = $1
           and t.status = 'active'
           and t.host = 'shopify'
           and hc.status = 'active'
           and lower(btrim(hc.shop_domain, E' \\t\\n\\r\\f\\x0B')) = lower(btrim($2, E' \\t\\n\\r\\f\\x0B'))
         limit 1`,
        [tenantId, shopDomain],
      );
      return res.rowCount === 1;
    },
    { readOnly: true, isolationLevel: "repeatable read", statementTimeoutMs: 1000 },
  );
}

export interface ShopifyExtensionAuthConfig {
  readonly apiKey: string;
  readonly appSecret: Secret;
}

export interface ShopifyExtensionAuthOptions {
  /** The existing HMAC middleware every non-Shopify caller keeps using. */
  readonly signed: MiddlewareHandler<SignedEnv>;
  readonly pool: pg.Pool;
  /** Unset: the wrapper is exactly `signed`. */
  readonly shopify?: ShopifyExtensionAuthConfig | undefined;
  readonly now?: (() => Date) | undefined;
}

type Fail = (status: 400 | 401 | 403, error: string) => Response;

interface BearerBody<Tenant extends string | undefined> {
  readonly ok: true;
  readonly rawBody: string;
  readonly parsed: JsonBody;
  readonly record: Record<string, unknown>;
  readonly tenantId: Tenant;
}

type BodyResult<Tenant extends string | undefined> =
  BearerBody<Tenant> | { readonly ok: false; readonly response: Response };

type BearerRequest =
  | { readonly kind: "signed" }
  | { readonly kind: "response"; readonly response: Response }
  | {
      readonly kind: "bearer";
      readonly token: string;
      readonly fail: Fail;
      /** `X-Archway-Tenant-Id` as sent, if any. */
      readonly headerTenant: string | undefined;
      /** The body with a required, valid `tenantId` that any `X-Archway-Tenant-Id` must match. */
      readonly body: () => Promise<BodyResult<string>>;
      /** The body with an optional `tenantId`, valid when present. The caller compares the header after auth. */
      readonly bodyWithOptionalTenant: () => Promise<BodyResult<string | undefined>>;
    };

/** Splits a request into the HMAC path, an early refusal, or a Shopify bearer token with a lazy body reader. */
function classify(c: Context<SignedEnv>): BearerRequest {
  const fail: Fail = (status, error) => c.json({ error }, status, NO_STORE);
  const authorization = c.req.header("authorization");
  if (authorization === undefined) return { kind: "signed" };
  if (c.req.header(SIGNATURE_HEADER) !== undefined) {
    return { kind: "response", response: fail(400, "ambiguous_auth") };
  }
  const match = BEARER_RE.exec(authorization);
  if (!match) return { kind: "response", response: fail(401, "invalid_session_token") };
  const headerTenant = c.req.header(TENANT_HEADER);
  async function read(tenantOptional: boolean): Promise<BodyResult<string | undefined>> {
    let rawBody: string;
    try {
      rawBody = UTF8.decode(await c.req.arrayBuffer());
    } catch {
      return { ok: false, response: fail(400, "invalid_request") };
    }
    const parsed = parseJsonBody(rawBody);
    const record =
      parsed.ok && typeof parsed.value === "object" && parsed.value !== null
        ? (parsed.value as Record<string, unknown>)
        : undefined;
    if (!record) return { ok: false, response: fail(400, "invalid_request") };
    if (tenantOptional && record["tenantId"] === undefined) {
      return { ok: true, rawBody, parsed, record, tenantId: undefined };
    }
    const tenant = TenantIdSchema.safeParse(record["tenantId"]);
    if (!tenant.success) return { ok: false, response: fail(400, "invalid_request") };
    if (
      !tenantOptional &&
      headerTenant !== undefined &&
      headerTenant.toLowerCase() !== tenant.data
    ) {
      return { ok: false, response: fail(403, "tenant_mismatch") };
    }
    return { ok: true, rawBody, parsed, record, tenantId: tenant.data };
  }
  return {
    kind: "bearer",
    token: match[1]!,
    fail,
    headerTenant,
    body: () => read(false) as Promise<BodyResult<string>>,
    bodyWithOptionalTenant: () => read(true),
  };
}

async function proceed(
  c: Context<SignedEnv>,
  next: () => Promise<void>,
  rawBody: string,
  parsed: JsonBody,
): Promise<void> {
  c.set("rawBody", rawBody);
  c.set("parsedBody", parsed);
  await next();
  c.res.headers.set("cache-control", NO_STORE["cache-control"]);
}

/**
 * Checkout blocks and survey writes: a Shopify checkout session token (`Authorization: Bearer`) bound to the tenant's
 * active Shopify connection, or the existing `X-Archway-Signature` HMAC. Both at once is refused as ambiguous.
 */
export function shopifyCheckoutOrSignedRequests(
  options: ShopifyExtensionAuthOptions,
): MiddlewareHandler<SignedEnv> {
  const { shopify, signed } = options;
  if (shopify === undefined) return signed;
  return async (c, next) => {
    const request = classify(c);
    if (request.kind === "signed") return signed(c, next);
    if (request.kind === "response") return request.response;
    let session: VerifiedCheckoutSession;
    try {
      session = verifyShopifyCheckoutSessionToken(request.token, {
        apiKey: shopify.apiKey,
        appSecret: shopify.appSecret,
        nowMs: (options.now?.() ?? new Date()).getTime(),
      });
    } catch (error) {
      if (error instanceof ShopifySessionTokenError) {
        return request.fail(401, "invalid_session_token");
      }
      throw error;
    }
    const body = await request.body();
    if (!body.ok) return body.response;
    if (!(await verifyShopifyTenantConnection(options.pool, body.tenantId, session.shopDomain))) {
      return request.fail(401, "invalid_session_token");
    }
    c.set("authKind", "shopify_session");
    c.set("resolvedTenantId", body.tenantId);
    c.set("shopifySessionJti", session.jti);
    c.set("shopifySessionSub", session.sub);
    await proceed(c, next, body.rawBody, body.parsed);
  };
}

/**
 * Post-purchase offer and changeset signing: Shopify's signed `inputData.token` as a bearer token, bound to the
 * purchase reference in the body (`sub` and `initialPurchase.referenceId`) and to the tenant's active Shopify
 * connection for `input_data.shop.domain`, or the existing HMAC. An outbound changeset token is never accepted.
 *
 * A `checkout_post_purchase` extension has no merchant settings, so one bundle serves every shop and may omit
 * `tenantId`. The tenant is then resolved from the verified token's shop, and only when exactly one active Shopify
 * tenant holds an active connection to it. The token is always verified before any database read or any
 * `X-Archway-Tenant-Id` comparison, so an unauthenticated caller learns nothing about tenants. The verified tenant
 * is exposed to routes as `resolvedTenantId`.
 */
export function shopifyPostPurchaseOrSignedRequests(
  options: ShopifyExtensionAuthOptions,
): MiddlewareHandler<SignedEnv> {
  const { shopify, signed } = options;
  if (shopify === undefined) return signed;
  return async (c, next) => {
    const request = classify(c);
    if (request.kind === "signed") return signed(c, next);
    if (request.kind === "response") return request.response;
    const body = await request.bodyWithOptionalTenant();
    if (!body.ok) return body.response;
    const referenceId = body.record["referenceId"];
    if (typeof referenceId !== "string" || referenceId.length === 0) {
      return request.fail(400, "invalid_request");
    }
    let claims: ShopifyPostPurchaseClaims;
    try {
      // Shopify's post-purchase JWT always sets `iss: "shopify"`, `sub` to the purchase reference and a `jti`
      // (https://shopify.dev/docs/api/checkout-extensions/post-purchase/jwt-specification).
      claims = verifyShopifyPostPurchaseToken(request.token, shopify.appSecret.reveal(), {
        expectedReferenceId: referenceId,
        requireShopifyIssuer: true,
        requireSubject: true,
        requireJti: true,
        nowMs: (options.now?.() ?? new Date()).getTime(),
      });
    } catch (error) {
      if (error instanceof ShopifyTokenError) return request.fail(401, "invalid_session_token");
      throw error;
    }
    const shopDomain = parseShopDomainClaim(claims.shopDomain);
    if (shopDomain === undefined) return request.fail(401, "invalid_session_token");
    const mismatched = (tenantId: string) =>
      request.headerTenant !== undefined && request.headerTenant.toLowerCase() !== tenantId;
    let tenantId: string;
    if (body.tenantId !== undefined) {
      if (mismatched(body.tenantId)) return request.fail(403, "tenant_mismatch");
      if (!(await verifyShopifyTenantConnection(options.pool, body.tenantId, shopDomain))) {
        return request.fail(401, "invalid_session_token");
      }
      tenantId = body.tenantId;
    } else {
      const resolved = await resolveActiveShopifyTenant(options.pool, shopDomain);
      if (resolved === null) return request.fail(401, "invalid_session_token");
      if (mismatched(resolved)) return request.fail(403, "tenant_mismatch");
      tenantId = resolved;
    }
    c.set("shopifyPostPurchaseToken", request.token);
    c.set("shopifyPostPurchaseClaims", claims);
    c.set("authKind", "shopify_session");
    c.set("resolvedTenantId", tenantId);
    await proceed(c, next, body.rawBody, body.parsed);
  };
}

/**
 * Shopify's required CORS answer for checkout and post-purchase extension requests
 * (https://shopify.dev/docs/apps/build/checkout/capabilities#required-cors-headers): extension workers run on
 * origins Shopify may change, so the origin is `*`. Never credentials: the extension sends `credentials: "omit"` and
 * every request is authenticated by its bearer token (or the HMAC signature), not by origin or cookie.
 */
const EXTENSION_CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "Authorization, Content-Type, X-Archway-Tenant-Id",
  "access-control-max-age": "600",
} as const;

/**
 * CORS for the Shopify extension routes. A preflight from any origin is answered 204; every other response (errors,
 * rate limits and auth failures included) carries `Access-Control-Allow-Origin: *`. `Access-Control-Allow-Credentials`
 * is never sent. Mounted only when Shopify extension auth is configured.
 */
export function shopifyExtensionCors(): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method === "OPTIONS") {
      return c.body(null, 204, { ...EXTENSION_CORS_HEADERS, ...NO_STORE });
    }
    await next();
    for (const [name, value] of Object.entries(EXTENSION_CORS_HEADERS)) {
      c.res.headers.set(name, value);
    }
    c.res.headers.delete("access-control-allow-credentials");
  };
}
