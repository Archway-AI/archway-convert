import { createHmac, timingSafeEqual } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import type { ClientRequest, IncomingMessage } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { scanForSecretsOrPii } from "@archwayai/convert-config";
import {
  createLocalJWKSet,
  errors,
  jwtVerify,
  type JSONWebKeySet,
  type JWSHeaderParameters,
  type JWTPayload,
  type JWTVerifyGetKey,
} from "jose";
import { CONSOLE_SIGN_IN_ERROR_HEADER } from "@archwayai/console-kit/sign-in";
import {
  buildSignInStartPath,
  clearSessionCookie,
  consoleSessionCookieName,
  createConvertSignIn,
  hasConsoleSessionCookie,
  keptReturnPath,
  namedStore,
  ownWindowResponse,
  readConsoleSessionAccessToken,
  resolveBrowserSignInConfig,
  SIGN_IN_START_PATH,
  signInDisabledResponse,
  signInUnavailableResponse,
  storeRefusedResponse,
  type ConsoleBrowserSignInConfig,
  type ConsoleBrowserSignInResolution,
  type ConsoleSignInRuntimeOptions,
} from "./console-sign-in";
import { parseShopifyApiKey } from "./chrome";
import {
  CONFLICTING_ADMIN_CREDENTIAL_HEADERS,
  createPinnedLookup,
  crossOrigin,
  gatewayAuthorization,
  isBlockedIpAddress,
  parseStrictCanonicalEndpointUrl,
  readJsonBodyWithLimit,
  rejectDualCredentials,
  UUID,
  type HeaderMap,
  type HostResolver,
  type ResolvedAddress,
} from "./http";

export {
  CONFLICTING_ADMIN_CREDENTIAL_HEADERS,
  rejectDualCredentials,
  type HeaderMap,
  type HostResolver,
  type ResolvedAddress,
};

const IDENTIFIER = /^[A-Za-z0-9._:-]{1,128}$/;
const SUBJECT = /^[A-Za-z0-9._:-]{1,120}$/;
const BEARER = /^Bearer ([^\s,]+)$/;
const MAX_TOKEN_CHARS = 8192;
const MAX_STORE_BINDINGS = 10_000;
const CLOCK_TOLERANCE_SECONDS = 30;
export const MIN_TOKEN_TTL_SECONDS = 60;
export const DEFAULT_MAX_TOKEN_TTL_SECONDS = 3_600;
const JWKS_TIMEOUT_MS = 5000;
const JWKS_MAX_BYTES = 256 * 1024;
const JWKS_REFRESH_COOLDOWN_MS = 30_000;
const JWKS_MAX_AGE_MS = 10 * 60_000;
const ALLOWED_JWT_HEADER_KEYS = new Set(["alg", "kid", "typ"]);
const ALLOWED_JWT_TYPES = new Set(["jwt", "at+jwt", "application/jwt", "application/at+jwt"]);
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

export const STATIC_ADMIN_SECRET_KEYS = [
  "CONVERT_ADMIN_TOKEN",
  "CONVERT_ADMIN_ACTOR",
  "CONVERT_ADMIN_TENANT_IDS",
  "CONVERT_ADMIN_TOKENS_JSON",
] as const;

function isOperatorRole(value: unknown): value is "owner" | "admin" {
  return value === "owner" || value === "admin";
}

function canonicalStoreKeyPart(storeId: string): string {
  return UUID.test(storeId) ? storeId.toLowerCase() : storeId;
}

type Env = Record<string, string | undefined>;

export type ConsoleOidcConfig = {
  readonly issuer: string;
  readonly audience: string;
  readonly clientId: string;
  readonly jwksUrl?: string | undefined;
  readonly allowLoopbackHttp?: boolean | undefined;
  readonly maxTokenTtlSeconds?: number | undefined;
  /** `${orgId}\0${canonicalStoreId}` to lower-cased tenant UUID. */
  readonly bindings: ReadonlyMap<string, string>;
};

export type ConsoleOidcConfigResult =
  | { readonly ok: true; readonly config: ConsoleOidcConfig }
  | { readonly ok: false; readonly error: string };

export type ConsoleAdminPrincipal = {
  readonly kind?: "console";
  /** Zero-PII audit actor formatted as `console:<sub>`. */
  readonly actor: string;
  readonly subject: string;
  readonly orgId: string;
  readonly storeId: string;
  readonly orgRole: "owner" | "admin";
  readonly tenantId: string;
  /** The verified `Bearer <jwt>` header, the only credential forwarded downstream. */
  readonly authorization: string;
};

/**
 * A staff member in the embedded Shopify Admin. The shop's tenant is resolved by apps/api from the verified token, so
 * this side never holds a tenant id; callers learn it from the API's answer.
 */
export type ShopifyAdminPrincipal = {
  readonly kind: "shopify";
  /** Zero-PII audit actor formatted as `shopify:<sub>`. */
  readonly actor: string;
  readonly subject: string;
  readonly shopDomain: string;
  /** The verified `Bearer <session token>` header, the only credential forwarded downstream. */
  readonly authorization: string;
  readonly tenantId?: undefined;
};

export type AdminPrincipal = ConsoleAdminPrincipal | ShopifyAdminPrincipal;

export const isShopifyPrincipal = (
  principal: AdminPrincipal | null | undefined,
): principal is ShopifyAdminPrincipal => principal?.kind === "shopify";

export type AdminAuthorization =
  | { readonly kind: "disabled" }
  | { readonly kind: "granted"; readonly principal: AdminPrincipal }
  | { readonly kind: "denied"; readonly status: 401 | 403 | 503; readonly error: string };

export type AdminAuthOptions = {
  readonly env?: Env;
  readonly jwks?: JWTVerifyGetKey;
  /** Replaces the JWKS transport in tests. When omitted, `https:` issuers use DNS-pinned `https.request`. */
  readonly fetchJwks?: typeof fetch;
  /** DNS resolver for the pinned JWKS client. Defaults to `dns.lookup(all)`. Ignored with `fetchJwks`. */
  readonly resolveHost?: HostResolver;
};

/** The slice of `https.request` the pinned client uses; injectable so tests need no sockets. */
export type HttpsTransport = (
  options: RequestOptions,
  onResponse: (response: IncomingMessage) => void,
) => ClientRequest;

/** `off` keeps every existing path; `on` enforces OIDC; `invalid` is a malformed flag and fails closed. */
export function consoleOidcMode(env: Env = process.env): "off" | "on" | "invalid" {
  const flag = Object.prototype.hasOwnProperty.call(env, "CONSOLE_OIDC_ENABLED")
    ? env.CONSOLE_OIDC_ENABLED
    : undefined;
  if (flag === undefined || flag === "" || flag === "false") return "off";
  return flag === "true" ? "on" : "invalid";
}

/** `off` keeps every existing path; `on` accepts embedded Shopify Admin session tokens; `invalid` fails closed. */
export function shopifyAdminAuthMode(env: Env = process.env): "off" | "on" | "invalid" {
  const flag = Object.prototype.hasOwnProperty.call(env, "CONVERT_SHOPIFY_ADMIN_AUTH_ENABLED")
    ? env.CONVERT_SHOPIFY_ADMIN_AUTH_ENABLED
    : undefined;
  if (flag === undefined || flag === "" || flag === "false") return "off";
  return flag === "true" ? "on" : "invalid";
}

/** Whether any operator sign-in (Console OIDC or Shopify Admin) is on, and `invalid` when either flag is malformed. */
export function adminAuthMode(env: Env = process.env): "off" | "on" | "invalid" {
  const oidc = consoleOidcMode(env);
  const shopify = shopifyAdminAuthMode(env);
  if (oidc === "invalid" || shopify === "invalid") return "invalid";
  if (consoleBrowserSignInMode(env) === "invalid") return "invalid";
  return oidc === "on" || shopify === "on" ? "on" : "off";
}

/**
 * `off` when `CONVERT_SIGN_IN_COOKIE_KEYS` is unset/empty; `on` when Console OIDC, origin, and
 * cookie keys are all valid; `invalid` when keys are set with malformed or incomplete settings.
 */
export function consoleBrowserSignInMode(env: Env = process.env): "off" | "on" | "invalid" {
  const oidcMode = consoleOidcMode(env);
  const oidc = oidcMode === "on" ? validateConsoleOidcConfig(env) : null;
  const resolved = resolveBrowserSignInConfig(oidc?.ok ? oidc.config : null, env);
  return resolved.kind;
}

export function validateConsoleBrowserSignIn(
  env: Env = process.env,
): ConsoleBrowserSignInResolution {
  const oidcMode = consoleOidcMode(env);
  const oidc = oidcMode === "on" ? validateConsoleOidcConfig(env) : null;
  return resolveBrowserSignInConfig(oidc?.ok ? oidc.config : null, env);
}

function hasActiveStaticAdminSecret(env: Env): boolean {
  for (const key of STATIC_ADMIN_SECRET_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(env, key)) continue;
    const val = env[key];
    if (typeof val === "string" && val.trim().length > 0) return true;
  }
  return false;
}

const deny = (status: 401 | 403 | 503, error: string): AdminAuthorization => ({
  kind: "denied",
  status,
  error,
});
const unconfigured = () => deny(503, "console_oidc_unconfigured");
const shopifyUnconfigured = () => deny(503, "shopify_admin_auth_unconfigured");

function loopbackAllowed(env: Env) {
  if (env.NODE_ENV === "production") return false;
  return env.NODE_ENV === "test" || env.CONSOLE_OIDC_ALLOW_LOOPBACK_HTTP === "true";
}

function parseBindings(raw: string | undefined) {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > MAX_STORE_BINDINGS) {
    return null;
  }
  const bindings = new Map<string, string>();
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const { orgId, storeId, tenantId, ...extra } = entry as Record<string, unknown>;
    if (
      Object.keys(extra).length > 0 ||
      typeof orgId !== "string" ||
      typeof storeId !== "string" ||
      typeof tenantId !== "string" ||
      !IDENTIFIER.test(orgId) ||
      !IDENTIFIER.test(storeId) ||
      !UUID.test(tenantId)
    )
      return null;
    const key = `${orgId}\0${canonicalStoreKeyPart(storeId)}`;
    if (bindings.has(key)) return null;
    bindings.set(key, tenantId.toLowerCase());
  }
  return bindings;
}

function parseMaxTokenTtlSeconds(raw: string | undefined): number | null {
  if (raw === undefined || raw === "") return DEFAULT_MAX_TOKEN_TTL_SECONDS;
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < MIN_TOKEN_TTL_SECONDS ||
    parsed > DEFAULT_MAX_TOKEN_TTL_SECONDS
  ) {
    return null;
  }
  return parsed;
}

export function validateConsoleOidcConfig(env: Env = process.env): ConsoleOidcConfigResult {
  const bad = { ok: false, error: "console_oidc_unconfigured" } as const;
  if (hasActiveStaticAdminSecret(env)) {
    return bad;
  }

  const allowLoopbackHttp = loopbackAllowed(env);

  const issuerValue = env.CONSOLE_OIDC_ISSUER;
  const issuer = parseStrictCanonicalEndpointUrl(issuerValue, { allowLoopbackHttp });
  if (!issuer || !issuerValue || issuer.origin !== issuerValue) return bad;

  const audienceValue = env.CONSOLE_OIDC_AUDIENCE;
  const audience = parseStrictCanonicalEndpointUrl(audienceValue, { allowLoopbackHttp });
  if (!audience || !audienceValue) return bad;
  const canonicalAudience =
    audience.pathname === "/" ? audience.origin : audience.origin + audience.pathname;
  if (
    audienceValue !== canonicalAudience ||
    audience.pathname.includes("//") ||
    (audience.pathname !== "/" && audience.pathname.endsWith("/"))
  )
    return bad;

  const clientId = env.CONSOLE_OIDC_CLIENT_ID;
  if (typeof clientId !== "string" || !IDENTIFIER.test(clientId)) return bad;

  let jwksUrl: string | undefined;
  const rawJwksUrl = env.CONSOLE_OIDC_JWKS_URL;
  if (rawJwksUrl !== undefined && rawJwksUrl !== "") {
    const parsedJwks = parseStrictCanonicalEndpointUrl(rawJwksUrl, { allowLoopbackHttp });
    if (!parsedJwks || parsedJwks.origin !== issuer.origin) return bad;
    jwksUrl = parsedJwks.href;
  }

  const maxTokenTtlSeconds = parseMaxTokenTtlSeconds(env.CONSOLE_OIDC_MAX_TOKEN_TTL_SECONDS);
  if (maxTokenTtlSeconds === null) return bad;

  const bindings = parseBindings(env.CONSOLE_OIDC_STORE_BINDINGS_JSON);
  if (!bindings) return bad;
  return {
    ok: true,
    config: {
      issuer: issuerValue,
      audience: audienceValue,
      clientId,
      ...(jwksUrl !== undefined ? { jwksUrl } : {}),
      ...(allowLoopbackHttp ? { allowLoopbackHttp: true } : {}),
      maxTokenTtlSeconds,
      bindings,
    },
  };
}

export type ShopifyAdminAuthConfig = {
  /** The Shopify app client id the session token audience must equal. */
  readonly apiKey: string;
  readonly apiSecret: string;
};

export type ShopifyAdminAuthConfigResult =
  | { readonly ok: true; readonly config: ShopifyAdminAuthConfig }
  | { readonly ok: false; readonly error: "shopify_admin_auth_unconfigured" };

const MIN_SHOPIFY_SECRET_BYTES = 16;
const MIN_PROD_SHOPIFY_SECRET_BYTES = 32;

export function validateShopifyAdminAuthConfig(
  env: Env = process.env,
): ShopifyAdminAuthConfigResult {
  const bad = { ok: false, error: "shopify_admin_auth_unconfigured" } as const;
  if (hasActiveStaticAdminSecret(env)) return bad;
  const apiKey = parseShopifyApiKey(env.CONVERT_SHOPIFY_API_KEY);
  if (apiKey === undefined) return bad;
  const apiSecret = env.CONVERT_SHOPIFY_API_SECRET;
  const floor =
    env.NODE_ENV === "production" ? MIN_PROD_SHOPIFY_SECRET_BYTES : MIN_SHOPIFY_SECRET_BYTES;
  if (
    typeof apiSecret !== "string" ||
    /\s/.test(apiSecret) ||
    Buffer.byteLength(apiSecret, "utf8") < floor
  ) {
    return bad;
  }
  return { ok: true, config: { apiKey, apiSecret } };
}

const SHOPIFY_SESSION_MAX_TTL_SECONDS = 600;
const SHOPIFY_SESSION_SKEW_SECONDS = 10;
const MAX_JTI_CHARS = 128;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const MYSHOPIFY_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/;
const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });

export type VerifiedShopifyAdminSession = {
  readonly shopDomain: string;
  readonly subject: string;
  readonly jti: string;
};

function decodeJwtJson(segment: string): Record<string, unknown> | null {
  if (!BASE64URL.test(segment)) return null;
  const bytes = Buffer.from(segment, "base64url");
  if (bytes.toString("base64url") !== segment) return null;
  try {
    const value: unknown = JSON.parse(STRICT_UTF8.decode(bytes));
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const isSeconds = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function isJti(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_JTI_CHARS) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  return true;
}

/** `https://<shop>.myshopify.com` with an optional trailing `/` and nothing else, or `undefined`. */
function parseShopifyAdminDestination(dest: unknown): string | undefined {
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
    !MYSHOPIFY_HOST.test(url.hostname)
  ) {
    return undefined;
  }
  return url.hostname;
}

/**
 * Verifies a Shopify App Bridge session token minted for the embedded Admin: HS256 under the app secret, `aud` equal
 * to the app client id, `dest` exactly `https://<shop>.myshopify.com`, `iss` exactly `https://<shop>/admin`, a safe
 * staff `sub`, a `jti`, and a lifetime of at most ten minutes. Checkout and customer account tokens, which carry no
 * Admin `iss`, never pass. Returns `null` on any defect without saying which.
 */
export function verifyShopifyAdminSessionToken(
  token: string,
  config: ShopifyAdminAuthConfig,
  nowMs: number = Date.now(),
): VerifiedShopifyAdminSession | null {
  if (token.length === 0 || token.length > MAX_TOKEN_CHARS) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || !parts.every((part) => BASE64URL.test(part))) return null;
  const [head, body, mac] = parts as [string, string, string];
  const received = Buffer.from(mac, "base64url");
  const expected = createHmac("sha256", config.apiSecret).update(`${head}.${body}`).digest();
  if (
    received.toString("base64url") !== mac ||
    received.length !== expected.length ||
    !timingSafeEqual(received, expected)
  ) {
    return null;
  }
  const header = decodeJwtJson(head);
  const claims = decodeJwtJson(body);
  if (!header || !claims) return null;
  if (
    header.alg !== "HS256" ||
    (header.typ !== undefined && header.typ !== "JWT") ||
    header.crit !== undefined
  ) {
    return null;
  }
  const { aud, dest, iss, sub, jti, exp, nbf, iat } = claims;
  if (typeof aud !== "string" || aud !== config.apiKey) return null;
  const shopDomain = parseShopifyAdminDestination(dest);
  if (shopDomain === undefined || iss !== `https://${shopDomain}/admin`) return null;
  if (
    typeof sub !== "string" ||
    !SUBJECT.test(sub) ||
    scanForSecretsOrPii({ actor: `shopify:${sub}` }).length > 0
  ) {
    return null;
  }
  if (!isJti(jti)) return null;
  const now = Math.floor(nowMs / 1000);
  const skew = SHOPIFY_SESSION_SKEW_SECONDS;
  if (
    !isSeconds(exp) ||
    !isSeconds(nbf) ||
    !isSeconds(iat) ||
    now >= exp + skew ||
    now + skew < nbf ||
    iat > now + skew ||
    exp <= iat ||
    exp - iat > SHOPIFY_SESSION_MAX_TTL_SECONDS
  ) {
    return null;
  }
  return { shopDomain, subject: sub, jti };
}

function verifyShopify(
  authorization: string | null,
  config: ShopifyAdminAuthConfig,
): AdminAuthorization {
  const token = authorization?.match(BEARER)?.[1];
  const verified = token ? verifyShopifyAdminSessionToken(token, config) : null;
  if (!token || !verified) return deny(401, "unauthorized");
  return {
    kind: "granted",
    principal: {
      kind: "shopify",
      actor: `shopify:${verified.subject}`,
      subject: verified.subject,
      shopDomain: verified.shopDomain,
      authorization: `Bearer ${token}`,
    },
  };
}

/** The JWT header `alg` of a `Bearer` credential, read without trusting anything else in the token. */
function bearerAlgorithm(authorization: string | null): unknown {
  const token = authorization?.match(BEARER)?.[1];
  if (!token || token.length > MAX_TOKEN_CHARS) return undefined;
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  return decodeJwtJson(parts[0]!)?.alg;
}

class JwksUnavailableError extends Error {}

const defaultResolveHost: HostResolver = async (hostname) => {
  const records = await dnsLookup(hostname, { all: true, verbatim: true });
  return records.flatMap((record) =>
    record.family === 4 || record.family === 6
      ? [{ address: record.address, family: record.family } as const]
      : [],
  );
};

function resolveWithin(
  resolveHost: HostResolver,
  host: string,
  signal: AbortSignal | undefined,
): Promise<readonly ResolvedAddress[]> {
  if (!signal) return resolveHost(host);
  if (signal.aborted) return Promise.reject(new JwksUnavailableError());
  return new Promise((resolve, reject) => {
    const onAbort = (): void => reject(new JwksUnavailableError());
    signal.addEventListener("abort", onAbort, { once: true });
    resolveHost(host)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * DNS-pinned HTTPS `fetch` replacement for public JWKS endpoints. Resolves DNS once, requires
 * every resolved address to be global unicast with a matching IP family, pins `https.request`
 * `lookup` to those addresses (eliminating DNS rebinding), refuses redirects, enforces TLS
 * verification and SNI, and tears down both request and response on `>= 300` or oversized bodies.
 */
export function pinnedJwksFetch(
  resolveHost: HostResolver = defaultResolveHost,
  transport: HttpsTransport = httpsRequest,
): typeof fetch {
  return async (input, init) => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = parseStrictCanonicalEndpointUrl(rawUrl, {
      maxLength: 1024,
      allowLoopbackHttp: false,
    });
    if (!url || url.protocol !== "https:") {
      throw new JwksUnavailableError("Invalid HTTPS JWKS URL");
    }
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const literal = isIP(host);
    const addresses: readonly ResolvedAddress[] =
      literal === 4 || literal === 6
        ? [{ address: host, family: literal }]
        : await resolveWithin(resolveHost, host, signal);
    if (
      signal?.aborted ||
      addresses.length === 0 ||
      addresses.some(
        (entry) =>
          (entry.family !== 4 && entry.family !== 6) ||
          isIP(entry.address) !== entry.family ||
          isBlockedIpAddress(entry.address),
      )
    ) {
      throw new JwksUnavailableError("Blocked or empty JWKS address");
    }
    return new Promise<Response>((resolve, reject) => {
      const req = transport(
        {
          method: "GET",
          protocol: "https:",
          host,
          port: 443,
          path: url.pathname,
          agent: false,
          rejectUnauthorized: true,
          ...(literal === 0 ? { servername: host } : {}),
          lookup: createPinnedLookup(addresses),
          ...(signal ? { signal } : {}),
          headers: { accept: "application/json", "user-agent": "archway-convert-admin" },
        },
        (res) => {
          const teardown = (): void => {
            res.on("error", () => {});
            res.destroy();
            req.destroy();
          };
          if (signal?.aborted) {
            teardown();
            reject(new JwksUnavailableError("Aborted"));
            return;
          }
          const status = res.statusCode ?? 0;
          if (status < 200 || status > 599 || NULL_BODY_STATUSES.has(status)) {
            teardown();
            resolve(new Response(null, { status: status >= 200 && status <= 599 ? status : 502 }));
            return;
          }
          const headers = new Headers();
          const rawContentType = res.headers["content-type"];
          if (typeof rawContentType === "string") {
            headers.set("content-type", rawContentType);
          }
          const rawContentLength = res.headers["content-length"];
          if (rawContentLength !== undefined) {
            const trimmed =
              typeof rawContentLength === "string" ? rawContentLength.trim() : undefined;
            if (!trimmed || !/^\d+$/.test(trimmed) || Number(trimmed) > JWKS_MAX_BYTES) {
              teardown();
              resolve(new Response(null, { status: 413, headers }));
              return;
            }
            headers.set("content-length", trimmed);
          }
          if (status >= 300) {
            teardown();
            resolve(new Response(null, { status, headers }));
            return;
          }
          if (signal && !res.destroyed) {
            const onAbort = (): void => {
              teardown();
            };
            const cleanup = (): void => {
              signal.removeEventListener("abort", onAbort);
            };
            signal.addEventListener("abort", onAbort, { once: true });
            res.once("close", cleanup);
            res.once("end", cleanup);
          }
          resolve(
            new Response(Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>, {
              status,
              headers,
            }),
          );
        },
      );
      req.on("error", reject);
      req.end();
    });
  };
}

function defaultJwksFetch(
  jwksUrl: URL,
  allowLoopbackHttp: boolean,
  resolveHost: HostResolver | undefined,
): typeof fetch {
  if (jwksUrl.protocol === "https:") {
    return pinnedJwksFetch(resolveHost ?? defaultResolveHost);
  }
  if (!allowLoopbackHttp) {
    throw new JwksUnavailableError("Non-HTTPS JWKS URL requires explicit allowLoopbackHttp");
  }
  return fetch;
}

type JwksEntry = { set: JWTVerifyGetKey; fetchedAt: number };
const jwksCache = new Map<string, JwksEntry>();
const jwksInflight = new Map<string, Promise<JwksEntry>>();
const jwksAttempts = new Map<string, number>();

/** Clears cached issuer keys (tests and key-compromise recovery). */
export function resetConsoleOidcKeyCache() {
  jwksCache.clear();
  jwksInflight.clear();
  jwksAttempts.clear();
}

async function fetchJwks(jwksEndpoint: string, doFetch: typeof fetch): Promise<JwksEntry> {
  try {
    const response = await doFetch(jwksEndpoint, {
      method: "GET",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(JWKS_TIMEOUT_MS),
      headers: { accept: "application/json" },
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new JwksUnavailableError();
    }
    const parsed = await readJsonBodyWithLimit(response, JWKS_MAX_BYTES);
    if (!parsed.ok) throw new JwksUnavailableError();
    const document = parsed.value as { keys?: unknown } | null;
    if (!document || !Array.isArray(document.keys)) throw new JwksUnavailableError();
    return { set: createLocalJWKSet(document as JSONWebKeySet), fetchedAt: Date.now() };
  } catch {
    throw new JwksUnavailableError();
  }
}

function refresh(jwksEndpoint: string, doFetch: typeof fetch): Promise<JwksEntry> {
  const pending = jwksInflight.get(jwksEndpoint);
  if (pending) return pending;
  jwksAttempts.set(jwksEndpoint, Date.now());
  const inflight = fetchJwks(jwksEndpoint, doFetch)
    .then((entry) => {
      jwksCache.set(jwksEndpoint, entry);
      return entry;
    })
    .finally(() => jwksInflight.delete(jwksEndpoint));
  jwksInflight.set(jwksEndpoint, inflight);
  return inflight;
}

function refreshAllowed(jwksEndpoint: string) {
  if (jwksInflight.has(jwksEndpoint)) return true;
  const last = jwksAttempts.get(jwksEndpoint);
  return last === undefined || Date.now() - last >= JWKS_REFRESH_COOLDOWN_MS;
}

function remoteKeys(
  jwksUrl: URL,
  allowLoopbackHttp: boolean,
  options: AdminAuthOptions,
): JWTVerifyGetKey {
  const jwksEndpoint = jwksUrl.href;
  const hasCustomTransport = options.fetchJwks !== undefined || options.resolveHost !== undefined;
  const doFetch =
    options.fetchJwks ?? defaultJwksFetch(jwksUrl, allowLoopbackHttp, options.resolveHost);
  if (hasCustomTransport) {
    return async (header, token) => {
      const entry = await fetchJwks(jwksEndpoint, doFetch);
      return entry.set(header, token);
    };
  }
  return async (header, token) => {
    let entry = jwksCache.get(jwksEndpoint);
    if (!entry || Date.now() - entry.fetchedAt > JWKS_MAX_AGE_MS) {
      if (!refreshAllowed(jwksEndpoint)) throw new JwksUnavailableError();
      entry = await refresh(jwksEndpoint, doFetch);
    }
    try {
      return await entry.set(header, token);
    } catch (error) {
      if (error instanceof errors.JWKSNoMatchingKey && refreshAllowed(jwksEndpoint))
        return (await refresh(jwksEndpoint, doFetch)).set(header, token);
      throw error;
    }
  };
}

function hasSafeProtectedHeader(header: JWSHeaderParameters): boolean {
  if (!Object.keys(header).every((k) => ALLOWED_JWT_HEADER_KEYS.has(k))) return false;
  if (header.alg !== "RS256") return false;
  if (
    typeof header.kid !== "string" ||
    !header.kid.trim() ||
    header.kid.trim() !== header.kid ||
    header.kid.length > 256
  ) {
    return false;
  }
  if (
    header.typ !== undefined &&
    (typeof header.typ !== "string" || !ALLOWED_JWT_TYPES.has(header.typ.toLowerCase()))
  ) {
    return false;
  }
  return true;
}

/**
 * Binds the token to this Console client. At least one of `azp` / `client_id` must be present, and every
 * present one must be a string equal to the configured client id.
 */
function clientBound(payload: JWTPayload, clientId: string): boolean {
  const claims = [payload.azp, payload.client_id].filter((value) => value !== undefined);
  return (
    claims.length > 0 && claims.every((value) => typeof value === "string" && value === clientId)
  );
}

function bind(
  payload: JWTPayload,
  config: ConsoleOidcConfig,
  authorization: string,
): AdminAuthorization {
  if (typeof payload.sub !== "string" || !SUBJECT.test(payload.sub)) {
    return deny(401, "unauthorized");
  }
  if (payload.store_ids !== undefined) return deny(403, "forbidden");
  if (!clientBound(payload, config.clientId)) return deny(403, "forbidden");
  if (payload.actor_kind !== "person") return deny(403, "forbidden");
  const {
    org_id: orgId,
    org_role: orgRole,
    store_id: rawStoreId,
    store_role: rawStoreRole,
    commerce_org_id: rawCommerceOrgId,
  } = payload;
  if (typeof orgId !== "string" || !IDENTIFIER.test(orgId)) return deny(403, "forbidden");
  if (!isOperatorRole(orgRole)) return deny(403, "forbidden");
  // A per-store demotion overrides `org_role`, so any store role below operator is refused.
  if (rawStoreRole !== undefined && !isOperatorRole(rawStoreRole)) return deny(403, "forbidden");
  if (
    rawCommerceOrgId !== undefined &&
    (typeof rawCommerceOrgId !== "string" || !UUID.test(rawCommerceOrgId))
  ) {
    return deny(403, "forbidden");
  }
  if (rawStoreId === undefined) {
    return rawStoreRole !== undefined
      ? deny(403, "forbidden")
      : deny(403, "store_selection_required");
  }
  if (typeof rawStoreId !== "string" || !IDENTIFIER.test(rawStoreId)) return deny(403, "forbidden");
  const storeId = canonicalStoreKeyPart(rawStoreId);
  const tenantId = config.bindings.get(`${orgId}\0${storeId}`);
  if (!tenantId) return deny(403, "forbidden");
  const actor = `console:${payload.sub}`;
  if (scanForSecretsOrPii({ actor }).length > 0) return deny(403, "forbidden");
  return {
    kind: "granted",
    principal: {
      actor,
      subject: payload.sub,
      orgId,
      storeId,
      orgRole,
      tenantId,
      authorization,
    },
  };
}

async function verify(
  authorization: string | null,
  config: ConsoleOidcConfig,
  options: AdminAuthOptions,
): Promise<AdminAuthorization> {
  const token = authorization?.match(BEARER)?.[1];
  if (!authorization || !token || token.length > MAX_TOKEN_CHARS) return deny(401, "unauthorized");
  const allowLoopbackHttp = config.allowLoopbackHttp === true;
  const jwksEndpoint = config.jwksUrl ?? `${config.issuer}/.well-known/jwks.json`;
  const parsedJwksUrl = parseStrictCanonicalEndpointUrl(jwksEndpoint, {
    maxLength: 1024,
    allowLoopbackHttp,
  });
  if (!parsedJwksUrl) return deny(503, "console_oidc_unconfigured");
  const maxTokenTtlSeconds = config.maxTokenTtlSeconds ?? DEFAULT_MAX_TOKEN_TTL_SECONDS;
  try {
    const { payload, protectedHeader } = await jwtVerify(
      token,
      options.jwks ?? remoteKeys(parsedJwksUrl, allowLoopbackHttp, options),
      {
        algorithms: ["RS256"],
        issuer: config.issuer,
        audience: config.audience,
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
        requiredClaims: ["exp", "iat"],
      },
    );
    if (!hasSafeProtectedHeader(protectedHeader)) return deny(401, "unauthorized");
    const now = Date.now() / 1000;
    const { exp, iat, nbf, aud, jti } = payload;
    if (
      !Number.isFinite(now) ||
      typeof exp !== "number" ||
      !Number.isSafeInteger(exp) ||
      exp <= now - CLOCK_TOLERANCE_SECONDS ||
      exp - now > maxTokenTtlSeconds + CLOCK_TOLERANCE_SECONDS ||
      typeof iat !== "number" ||
      !Number.isSafeInteger(iat) ||
      iat > now + CLOCK_TOLERANCE_SECONDS ||
      exp <= iat ||
      exp - iat > maxTokenTtlSeconds ||
      (nbf !== undefined &&
        (typeof nbf !== "number" ||
          !Number.isSafeInteger(nbf) ||
          nbf > now + CLOCK_TOLERANCE_SECONDS ||
          exp <= nbf ||
          exp - nbf > maxTokenTtlSeconds)) ||
      (jti !== undefined && (typeof jti !== "string" || !IDENTIFIER.test(jti)))
    ) {
      return deny(401, "unauthorized");
    }
    if (
      Array.isArray(aud)
        ? aud.length === 0 ||
          !aud.every((v): v is string => typeof v === "string" && v.length > 0) ||
          !aud.includes(config.audience)
        : aud !== config.audience
    )
      return deny(401, "unauthorized");
    return bind(payload, config, authorization);
  } catch (error) {
    return error instanceof JwksUnavailableError
      ? deny(503, "console_oidc_unavailable")
      : deny(401, "unauthorized");
  }
}

type AdminAuthModes =
  | { readonly kind: "disabled" }
  | { readonly kind: "denied"; readonly denial: AdminAuthorization }
  | {
      readonly kind: "enabled";
      readonly oidc?: ConsoleOidcConfig | undefined;
      readonly shopify?: ShopifyAdminAuthConfig | undefined;
      readonly browserSignIn?: ConsoleBrowserSignInConfig | undefined;
    };

/** The enabled operator sign-in paths and their settings, or the 503 that a malformed one fails closed with. */
function adminAuthModes(env: Env): AdminAuthModes {
  const oidcMode = consoleOidcMode(env);
  const shopifyMode = shopifyAdminAuthMode(env);
  if (oidcMode === "invalid") return { kind: "denied", denial: unconfigured() };
  if (shopifyMode === "invalid") return { kind: "denied", denial: shopifyUnconfigured() };
  let oidc: ConsoleOidcConfig | undefined;
  if (oidcMode === "on") {
    const result = validateConsoleOidcConfig(env);
    if (!result.ok) return { kind: "denied", denial: unconfigured() };
    oidc = result.config;
  }
  const browser = resolveBrowserSignInConfig(oidc ?? null, env);
  if (browser.kind === "invalid") return { kind: "denied", denial: unconfigured() };
  if (oidcMode === "off" && shopifyMode === "off") return { kind: "disabled" };
  let shopify: ShopifyAdminAuthConfig | undefined;
  if (shopifyMode === "on") {
    const result = validateShopifyAdminAuthConfig(env);
    if (!result.ok) return { kind: "denied", denial: shopifyUnconfigured() };
    shopify = result.config;
  }
  return {
    kind: "enabled",
    oidc,
    shopify,
    ...(browser.kind === "on" ? { browserSignIn: browser.config } : {}),
  };
}

/**
 * Authorizes a bearer credential supplied as a string (server loaders and route handlers alike).
 * With both Console OIDC and Shopify Admin sign-in on, the JWT header `alg` picks exactly one verifier
 * (`RS256` Console, `HS256` Shopify) with no fallback. `requestedTenantId` may only narrow a Console
 * binding; for a Shopify session it must be a UUID, and apps/api enforces that it is the shop's tenant.
 */
export async function authorizeAdminAuthorization(
  authorization: string | null,
  options: AdminAuthOptions & { readonly requestedTenantId?: string | null } = {},
): Promise<AdminAuthorization> {
  const modes = adminAuthModes(options.env ?? process.env);
  if (modes.kind === "disabled") return { kind: "disabled" };
  if (modes.kind === "denied") return modes.denial;
  const { oidc, shopify } = modes;
  let result: AdminAuthorization;
  if (oidc && shopify) {
    const alg = bearerAlgorithm(authorization);
    result =
      alg === "RS256"
        ? await verify(authorization, oidc, options)
        : alg === "HS256"
          ? verifyShopify(authorization, shopify)
          : deny(401, "unauthorized");
  } else if (shopify) {
    result = verifyShopify(authorization, shopify);
  } else {
    result = await verify(authorization, oidc!, options);
  }
  const requested = options.requestedTenantId;
  if (result.kind !== "granted" || requested === undefined || requested === null) return result;
  const narrowed = isShopifyPrincipal(result.principal)
    ? UUID.test(requested)
    : requested.toLowerCase() === result.principal.tenantId;
  return narrowed ? result : deny(403, "tenant_mismatch");
}

/**
 * True for a top-level document load inside Shopify Admin: Shopify Admin sign-in is on and the browser sent no
 * `Authorization` header (it never does on navigation) and no standalone Console sign-in session cookie.
 */
export function needsShopifyClientHydration(
  requestHeaders: Headers,
  env: Env = process.env,
): boolean {
  if (shopifyAdminAuthMode(env) !== "on" || requestHeaders.has("authorization")) return false;
  const browser = validateConsoleBrowserSignIn(env);
  if (
    browser.kind === "on" &&
    hasConsoleSessionCookie(requestHeaders, browser.config.oidc.clientId, browser.config.secure)
  ) {
    return false;
  }
  return true;
}

export type ServerPageAuthResolution =
  | { readonly kind: "authorized"; readonly authorization: string | null }
  | { readonly kind: "redirect"; readonly location: string }
  | { readonly kind: "denied"; readonly status: 401 | 503; readonly error: string };

/**
 * Resolves the bearer credential for a Server Component page load: keeps explicit gateway bearer
 * headers, rejects dual credentials (header + Console session cookie), opens the sealed Console
 * session cookie when standalone browser sign-in is enabled, or signals a redirect to `/auth/start`.
 */
export async function resolveServerPageAuthorization(
  requestHeaders: Headers,
  returnTo: string,
  options: AdminAuthOptions & { readonly fetch?: typeof fetch; readonly nowMs?: () => number } = {},
): Promise<ServerPageAuthResolution> {
  const env = options.env ?? process.env;
  const browser = validateConsoleBrowserSignIn(env);
  if (browser.kind === "invalid") {
    return { kind: "denied", status: 503, error: "console_oidc_unconfigured" };
  }
  const dual = rejectDualCredentials(requestHeaders);
  if (!dual.ok) return { kind: "denied", status: dual.status, error: dual.error };
  if (requestHeaders.has("authorization")) {
    if (
      browser.kind === "on" &&
      hasConsoleSessionCookie(requestHeaders, browser.config.oidc.clientId, browser.config.secure)
    ) {
      return { kind: "denied", status: 401, error: "dual_credentials_rejected" };
    }
    return { kind: "authorized", authorization: gatewayAuthorization(requestHeaders) };
  }
  if (browser.kind === "on") {
    const token = await readConsoleSessionAccessToken(requestHeaders, browser.config, {
      env,
      fetch: options.fetch,
      fetchJwks: options.fetchJwks,
      resolveHost: options.resolveHost,
      nowMs: options.nowMs,
    });
    if (token) return { kind: "authorized", authorization: token };
    return { kind: "redirect", location: buildSignInStartPath(returnTo, env) };
  }
  return { kind: "authorized", authorization: null };
}

/** The longest page address that goes to Console and back with the sign-in. */
const MAX_PAGE_LENGTH = 1_000;

/** Path and query on Convert's own origin. They are set apart from it, so that "//host" stays a path. */
function onOrigin(origin: string, address: URL): URL {
  const own = new URL(origin);
  own.pathname = address.pathname;
  own.search = address.search;
  return own;
}

/**
 * Where a page whose address names a store goes before it is drawn: to the sign-in for that store, or
 * to the same page without the names when the session is already for it. A store left in the address
 * would sign in again after "Sign out", and take the session back from a store opened since in another
 * tab. `null` lets the page open. `page` is the path and query without the base path.
 */
export async function namedStoreRedirect(
  request: Request,
  page: string,
  options: ConsoleSignInRuntimeOptions = {},
): Promise<string | null> {
  const store = namedStore(new URL(request.url));
  if (!store || request.headers.has("authorization")) return null;
  const env = options.env ?? process.env;
  const browser = validateConsoleBrowserSignIn(env);
  if (browser.kind !== "on") return null;
  const session = await createConvertSignIn(browser.config, options).read(request);
  if (session?.principal.storeId?.toLowerCase() === store) {
    const address = new URL(request.url);
    address.searchParams.delete("org_id");
    address.searchParams.delete("store_id");
    return onOrigin(browser.config.adminOrigin, address).href;
  }
  // The sign-in goes home in place of an address that it will not carry, and the store would be lost.
  const carried =
    page.length <= MAX_PAGE_LENGTH && keptReturnPath(page, browser.config.adminOrigin) !== null;
  const returnTo = carried ? page : `/?store_id=${store}`;
  return `${browser.config.adminOrigin}${buildSignInStartPath(returnTo, env)}`;
}

/**
 * The answer to a frame whose address names a store that the session is not for: no sign-in runs in a
 * frame. `null` lets the frame draw. The session is then for the store, or Console sign-in is not what
 * opens the page, as with Shopify and with a bearer token.
 */
export async function framedStoreResponse(
  request: Request,
  page: string,
  options: ConsoleSignInRuntimeOptions = {},
): Promise<Response | null> {
  if (needsShopifyClientHydration(request.headers, options.env ?? process.env)) return null;
  const target = await namedStoreRedirect(request, page, options);
  // The other redirect only drops the names from an address that the session is already for.
  if (!target || !new URL(target).pathname.endsWith(SIGN_IN_START_PATH)) return null;
  const address = new URL(request.url);
  // In its own window Convert draws its own menu.
  address.searchParams.delete("embedded");
  return ownWindowResponse(onOrigin(new URL(target).origin, address).href);
}

export async function handleConsoleSignInStart(
  request: Request,
  options: ConsoleSignInRuntimeOptions = {},
): Promise<Response> {
  const resolved = validateConsoleBrowserSignIn(options.env ?? process.env);
  if (resolved.kind === "off") return signInDisabledResponse();
  if (resolved.kind === "invalid") return signInUnavailableResponse();
  // The kit sends Console the `store_id` of this request. Only the page to return to may name it, and
  // only when the sign-in goes back there: the callback has nothing else to hold the answer against.
  const address = new URL(request.url);
  address.searchParams.delete("store_id");
  const origin = resolved.config.adminOrigin;
  const returnTo = keptReturnPath(address.searchParams.get("returnTo"), origin);
  const store = returnTo === null ? null : namedStore(new URL(returnTo, origin));
  if (store) address.searchParams.set("store_id", store);
  return createConvertSignIn(resolved.config, options).start(new Request(address, request));
}

/** Console errors that say it is busy and nothing about the person. */
const BUSY_ERRORS = new Set(["server_error", "temporarily_unavailable"]);
/** The refusals after which nobody stays in the store they came from. */
const ENDING_REFUSALS = new Set(["console_refused", "store_selection_required", "token_refused"]);

/** The page that a refused callback was for. Only the kit's page says it, as its first link. */
async function refusedAddress(answer: Response, origin: string): Promise<URL | null> {
  const href = /<a href="([^"]*)"/.exec(await answer.clone().text())?.[1]?.replace(/&amp;/g, "&");
  return href && URL.canParse(href, origin) ? new URL(href, origin) : null;
}

export async function handleConsoleSignInCallback(
  request: Request,
  options: ConsoleSignInRuntimeOptions = {},
): Promise<Response> {
  const resolved = validateConsoleBrowserSignIn(options.env ?? process.env);
  if (resolved.kind === "off") return signInDisabledResponse();
  if (resolved.kind === "invalid") return signInUnavailableResponse();
  const { config } = resolved;
  const signIn = createConvertSignIn(config, options);
  const answer = await signIn.callback(request);
  const refusal = answer.headers.get(CONSOLE_SIGN_IN_ERROR_HEADER);
  if (refusal === "store_selection_required") {
    const asked = await refusedAddress(answer, config.adminOrigin);
    // A sign-in that named no store gets the kit's own page.
    if (asked && namedStore(asked)) return storeRefusedResponse(config, answer, asked);
  }
  const busy = BUSY_ERRORS.has(new URL(request.url).searchParams.get("error") ?? "");
  if (refusal && ENDING_REFUSALS.has(refusal) && !busy) {
    answer.headers.append("set-cookie", clearSessionCookie(config));
    return answer;
  }
  const location = answer.headers.get("location");
  const address = location ? new URL(location) : null;
  const asked = address ? namedStore(address) : null;
  if (!asked) return answer;
  // Console must answer with the store that was asked for, and no other.
  const name = consoleSessionCookieName(config.oidc.clientId, config.secure);
  const cookie = answer.headers.getSetCookie().find((entry) => entry.startsWith(`${name}=`));
  const session = cookie
    ? await signIn.read(
        new Request(config.adminOrigin, { headers: { cookie: cookie.split(";")[0]! } }),
      )
    : null;
  return session?.principal.storeId?.toLowerCase() === asked
    ? answer
    : storeRefusedResponse(config, answer, address!);
}

export async function handleConsoleSignOut(
  request: Request,
  options: ConsoleSignInRuntimeOptions = {},
): Promise<Response> {
  const resolved = validateConsoleBrowserSignIn(options.env ?? process.env);
  if (resolved.kind === "off") return signInDisabledResponse();
  if (resolved.kind === "invalid") return signInUnavailableResponse();
  return createConvertSignIn(resolved.config, options).signOut(request);
}

/**
 * The `?tenantId=` a request narrows to, lower-cased, or `undefined` when it names none. For a Shopify
 * session `authorizeAdminRequest` has already refused anything but a UUID.
 */
export function requestedTenantId(request: Request | undefined): string | undefined {
  const value = request ? new URL(request.url).searchParams.get("tenantId") : null;
  return value ? value.toLowerCase() : undefined;
}

/**
 * Whether a gateway-mode request names a store other than the configured one. A present but empty
 * `?tenantId=`, or no configured tenant to compare with, counts as a mismatch.
 */
export function gatewayTenantMismatch(request: Request): boolean {
  const requested = new URL(request.url).searchParams.get("tenantId");
  if (requested === null) return false;
  return !requested || requested.toLowerCase() !== process.env.CONVERT_TENANT_ID?.toLowerCase();
}

/**
 * Authorizes a request: rejects dual credentials in all modes (including gateway/pilot mode),
 * enforces Console OIDC and Shopify Admin sign-in when enabled, rejects cross-origin calls, and
 * applies `?tenantId=` narrowing.
 */
export async function authorizeAdminRequest(
  request: Request,
  options: AdminAuthOptions & { readonly nowMs?: () => number } = {},
): Promise<AdminAuthorization> {
  const env = options.env ?? process.env;
  const modes = adminAuthModes(env);
  if (modes.kind === "denied") return modes.denial;
  const dual = rejectDualCredentials(request.headers);
  if (!dual.ok) return deny(dual.status, dual.error);
  if (modes.kind === "disabled") return { kind: "disabled" };
  const browser = modes.browserSignIn;
  if (
    browser &&
    request.headers.has("authorization") &&
    hasConsoleSessionCookie(request.headers, browser.oidc.clientId, browser.secure)
  ) {
    return deny(401, "dual_credentials_rejected");
  }
  let authorization = gatewayAuthorization(request.headers);
  if (!authorization && browser) {
    if (crossOrigin(request)) return deny(403, "cross_origin");
    authorization = await readConsoleSessionAccessToken(request, browser, {
      env,
      fetchJwks: options.fetchJwks,
      resolveHost: options.resolveHost,
      nowMs: options.nowMs,
    });
  }
  if (!authorization) return deny(401, "unauthorized");
  if (crossOrigin(request)) return deny(403, "cross_origin");
  const query = new URL(request.url).searchParams;
  return authorizeAdminAuthorization(authorization, {
    ...options,
    requestedTenantId: query.has("tenantId") ? query.get("tenantId") || "" : null,
  });
}

export const authorizeAdminToken = (token: string, options: AdminAuthOptions = {}) =>
  authorizeAdminAuthorization(`Bearer ${token}`, options);
