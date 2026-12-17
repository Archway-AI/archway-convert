import { createHmac, timingSafeEqual } from "node:crypto";
import { isValidUuid } from "@archwayai/convert-db";
import type { Secret } from "@archwayai/convert-host";
import type { ApiDeps } from "./app.ts";
import { isStrongSecret, MIN_SECRET_BYTES } from "./signature.ts";

/**
 * Signed storefront session tokens: `v1.<base64url(canonical JSON claims)>.<hex HMAC-SHA256>`.
 *
 * The server mints a short-lived token bound to one tenant; browser storefronts send it as
 * `Authorization: Bearer <token>` or `X-Archway-Storefront-Token: <token>`. Verification is stateless
 * (no database hit) and the signing key never reaches a client bundle.
 */
export const STOREFRONT_TOKEN_HEADER = "x-archway-storefront-token";
export const MAX_STOREFRONT_TOKEN_TTL_SECONDS = 86_400;
export const DEFAULT_STOREFRONT_TOKEN_TTL_SECONDS = 3_600;
/** Tolerated forward clock skew between the minting host and this verifier. */
export const STOREFRONT_TOKEN_CLOCK_SKEW_SECONDS = 60;

const TOKEN_VERSION = "v1";
const MAX_TOKEN_LENGTH = 2_048;
const MAX_SUBJECT_LENGTH = 256;
const TOKEN_RE = /^v1\.([A-Za-z0-9_-]{1,1900})\.([0-9a-f]{64})$/;
const BEARER_RE = /^Bearer[ \t]+([^\s]+)[ \t]*$/i;
const CONTROL_CHARS_RE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const UTF8 = new TextDecoder("utf-8", { fatal: true });

export interface StorefrontSessionClaims {
  /** Canonical lower-case tenant UUID. */
  readonly tenantId: string;
  /** Issued-at, epoch seconds. */
  readonly iat: number;
  /** Expiry, epoch seconds. */
  readonly exp: number;
  /** Optional opaque visitor/cart subject token. */
  readonly sub?: string | undefined;
}

export type StorefrontTokenFailure = "malformed" | "invalid_signature" | "expired";

export type StorefrontTokenCheck =
  | { readonly ok: true; readonly claims: StorefrontSessionClaims }
  | { readonly ok: false; readonly reason: StorefrontTokenFailure };

export interface SignStorefrontSessionTokenInput {
  readonly tenantId: string;
  readonly ttlSeconds?: number | undefined;
  readonly subjectToken?: string | undefined;
  readonly now?: Date | undefined;
}

function isSafeSubject(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_SUBJECT_LENGTH &&
    value.trim().length > 0 &&
    !CONTROL_CHARS_RE.test(value)
  );
}

function isEpochSeconds(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Fixed key order makes the serialization canonical, so verification can demand byte equality. */
function canonicalClaims(claims: StorefrontSessionClaims): string {
  return JSON.stringify({
    tenantId: claims.tenantId,
    iat: claims.iat,
    exp: claims.exp,
    ...(claims.sub !== undefined ? { sub: claims.sub } : {}),
  });
}

function hmacHex(secret: Secret, signingInput: string): string {
  return createHmac("sha256", secret.reveal()).update(signingInput).digest("hex");
}

function assertStrongSecret(secret: Secret): void {
  if (!isStrongSecret(secret)) {
    throw new Error(`Storefront session secret must be at least ${MIN_SECRET_BYTES} bytes`);
  }
}

export function signStorefrontSessionToken(
  secret: Secret,
  input: SignStorefrontSessionTokenInput,
): string {
  assertStrongSecret(secret);
  if (!isValidUuid(input.tenantId)) {
    throw new Error("Storefront session tenantId must be a canonical UUID");
  }
  const ttl = input.ttlSeconds ?? DEFAULT_STOREFRONT_TOKEN_TTL_SECONDS;
  if (!Number.isSafeInteger(ttl) || ttl <= 0 || ttl > MAX_STOREFRONT_TOKEN_TTL_SECONDS) {
    throw new RangeError(
      `Storefront session ttlSeconds must be an integer in (0, ${MAX_STOREFRONT_TOKEN_TTL_SECONDS}]`,
    );
  }
  if (input.subjectToken !== undefined && !isSafeSubject(input.subjectToken)) {
    throw new Error("Storefront session subjectToken must be non-blank plain text");
  }
  const nowMs = (input.now ?? new Date()).getTime();
  if (!Number.isFinite(nowMs) || nowMs < 0) {
    throw new RangeError("Storefront session now must be a valid Date");
  }
  const iat = Math.floor(nowMs / 1000);
  const payload = Buffer.from(
    canonicalClaims({
      tenantId: input.tenantId.toLowerCase(),
      iat,
      exp: iat + ttl,
      sub: input.subjectToken,
    }),
    "utf8",
  ).toString("base64url");
  const signingInput = `${TOKEN_VERSION}.${payload}`;
  return `${signingInput}.${hmacHex(secret, signingInput)}`;
}

function parseClaims(payload: string): StorefrontSessionClaims | null {
  const bytes = Buffer.from(payload, "base64url");
  // Buffer's base64url decoder is lenient; demand the one canonical encoding.
  if (bytes.toString("base64url") !== payload) return null;
  let json: string;
  let value: unknown;
  try {
    json = UTF8.decode(bytes);
    value = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const { tenantId, iat, exp, sub } = record;
  if (Object.keys(record).some((key) => !["tenantId", "iat", "exp", "sub"].includes(key))) {
    return null;
  }
  if (typeof tenantId !== "string" || !isValidUuid(tenantId) || tenantId !== tenantId.toLowerCase())
    return null;
  if (!isEpochSeconds(iat) || !isEpochSeconds(exp) || exp <= iat) return null;
  if (exp - iat > MAX_STOREFRONT_TOKEN_TTL_SECONDS) return null;
  if (sub !== undefined && (typeof sub !== "string" || !isSafeSubject(sub))) return null;
  const claims: StorefrontSessionClaims = {
    tenantId,
    iat,
    exp,
    ...(sub !== undefined ? { sub } : {}),
  };
  return canonicalClaims(claims) === json ? claims : null;
}

export function verifyStorefrontSessionToken(
  secret: Secret | readonly Secret[],
  token: string,
  now: Date = new Date(),
): StorefrontTokenCheck {
  const keys = Array.isArray(secret) ? secret : [secret];
  if (keys.length === 0 || keys.some((key) => !isStrongSecret(key))) {
    return { ok: false, reason: "invalid_signature" };
  }
  if (typeof token !== "string" || token.length > MAX_TOKEN_LENGTH) {
    return { ok: false, reason: "malformed" };
  }
  const match = TOKEN_RE.exec(token);
  if (!match) return { ok: false, reason: "malformed" };
  const payload = match[1]!;
  const signingInput = `${TOKEN_VERSION}.${payload}`;
  const provided = Buffer.from(match[2]!, "hex");
  let matched = false;
  for (const key of keys) {
    const expected = Buffer.from(hmacHex(key, signingInput), "hex");
    if (expected.length === provided.length && timingSafeEqual(expected, provided)) {
      matched = true;
    }
  }
  if (!matched) {
    return { ok: false, reason: "invalid_signature" };
  }
  const claims = parseClaims(payload);
  if (!claims) return { ok: false, reason: "malformed" };
  const nowSeconds = Math.floor(now.getTime() / 1000);
  if (!Number.isFinite(nowSeconds)) return { ok: false, reason: "expired" };
  // A token minted in the future or already past its expiry is outside its validity window.
  if (claims.iat > nowSeconds + STOREFRONT_TOKEN_CLOCK_SKEW_SECONDS || claims.exp <= nowSeconds) {
    return { ok: false, reason: "expired" };
  }
  return { ok: true, claims };
}

export interface SignedStorefrontSessionResolverOptions {
  readonly secret: Secret;
  /** Optional rotated signing keys still accepted during active token lifetimes. */
  readonly previousSecrets?: readonly Secret[] | undefined;
  readonly now?: (() => Date) | undefined;
}

type StorefrontSessionResolver = NonNullable<ApiDeps["resolveStorefrontSession"]>;

/** Extracts the one token a request presents, or `null` when it presents none or two that disagree. */
function presentedToken(request: Request): string | null {
  const authorization = request.headers.get("authorization");
  const bearer =
    authorization === null ? undefined : (BEARER_RE.exec(authorization)?.[1] ?? undefined);
  if (authorization !== null && bearer === undefined) return null;
  const headerRaw = request.headers.get(STOREFRONT_TOKEN_HEADER);
  const header = headerRaw === null ? undefined : headerRaw.trim();
  if (header !== undefined && header.length === 0) return null;
  if (bearer !== undefined && header !== undefined && bearer !== header) return null;
  return bearer ?? header ?? null;
}

/**
 * An `ApiDeps["resolveStorefrontSession"]` that authenticates signed storefront session tokens without a
 * database round-trip. Fails closed (`null`) on a missing, malformed, forged or expired token, and when the
 * `Authorization` bearer and `X-Archway-Storefront-Token` header both appear but disagree.
 */
export function createSignedStorefrontSessionResolver(
  options: SignedStorefrontSessionResolverOptions,
): StorefrontSessionResolver {
  const keys: readonly Secret[] = [options.secret, ...(options.previousSecrets ?? [])];
  for (const key of keys) assertStrongSecret(key);
  const now = (): Date => options.now?.() ?? new Date();
  return (request: Request): { tenantId: string } | null => {
    const token = presentedToken(request);
    if (token === null) return null;
    const check = verifyStorefrontSessionToken(keys, token, now());
    return check.ok ? { tenantId: check.claims.tenantId } : null;
  };
}
