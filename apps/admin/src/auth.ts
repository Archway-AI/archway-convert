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

export type AdminPrincipal = {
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

/**
 * Authorizes a bearer credential supplied as a string (server loaders and route handlers alike).
 * `requestedTenantId` may only narrow the verified binding, never widen it.
 */
export async function authorizeAdminAuthorization(
  authorization: string | null,
  options: AdminAuthOptions & { readonly requestedTenantId?: string | null } = {},
): Promise<AdminAuthorization> {
  const env = options.env ?? process.env;
  const mode = consoleOidcMode(env);
  if (mode === "off") return { kind: "disabled" };
  if (mode === "invalid") return unconfigured();
  const config = validateConsoleOidcConfig(env);
  if (!config.ok) return unconfigured();
  const result = await verify(authorization, config.config, options);
  if (
    result.kind === "granted" &&
    options.requestedTenantId !== undefined &&
    options.requestedTenantId !== null &&
    options.requestedTenantId.toLowerCase() !== result.principal.tenantId
  )
    return deny(403, "tenant_mismatch");
  return result;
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
 * enforces Console OIDC when enabled, rejects cross-origin calls, and applies `?tenantId=` narrowing.
 */
export async function authorizeAdminRequest(
  request: Request,
  options: AdminAuthOptions = {},
): Promise<AdminAuthorization> {
  const env = options.env ?? process.env;
  const mode = consoleOidcMode(env);
  if (mode === "invalid" || (mode === "on" && !validateConsoleOidcConfig(env).ok)) {
    return unconfigured();
  }
  const dual = rejectDualCredentials(request.headers);
  if (!dual.ok) return deny(dual.status, dual.error);
  if (mode === "off") return { kind: "disabled" };
  const authorization = gatewayAuthorization(request.headers);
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
