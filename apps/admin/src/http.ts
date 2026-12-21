import type { LookupAddress } from "node:dns";
import { isIP, type LookupFunction } from "node:net";
import { MAX_CONFIG_BODY_BYTES } from "@archwayai/convert-config";

const STRICT_ASCII_URL_RE = /^[\x21-\x7e]+$/;
const STRICT_HTTPS_AUTHORITY_RE = /^https:\/\/[^/:@]+(?:\/|$)/;
const STRICT_LOOPBACK_HTTP_RE =
  /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})(?:\/|$)/;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".localdomain",
  ".home.arpa",
] as const;

export interface ResolvedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export type HostResolver = (hostname: string) => Promise<readonly ResolvedAddress[]>;

export type HeaderMap = Headers | Readonly<Record<string, string | string[] | undefined>>;

export const CONFLICTING_ADMIN_CREDENTIAL_HEADERS = [
  "x-archway-s2s-signature",
  "x-archway-s2s-timestamp",
  "x-archway-s2s-nonce",
  "x-archway-signature",
  "x-archway-timestamp",
  "x-archway-storefront-token",
  "x-admin-token",
  "x-api-key",
  "x-shopify-hmac-sha256",
  "x-console-signature",
  "x-hub-signature",
  "x-hub-signature-256",
] as const;

const SECOND_AUTH_SCHEME_RE = /\s(?:bearer|basic|digest|hmac|token)\s/i;

const describeLimit = (limit: number) =>
  limit % (1024 * 1024) === 0
    ? `${limit / (1024 * 1024)} MiB`
    : limit % 1024 === 0
      ? `${limit / 1024} KiB`
      : `${limit} bytes`;

export const tooLarge = (limit = MAX_CONFIG_BODY_BYTES, headers?: HeadersInit) =>
  Response.json(
    { error: `Request body exceeds ${describeLimit(limit)} limit.` },
    { status: 413, ...(headers ? { headers } : {}) },
  );

type Body = { ok: true; value: unknown } | { ok: false; response: Response };

async function readLimitedJson(
  message: Request | Response,
  limit: number,
  headers: HeadersInit | undefined,
): Promise<Body> {
  const rawLength = message.headers.get("content-length");
  if (rawLength !== null) {
    const trimmed = rawLength.trim();
    if (!/^\d+$/.test(trimmed) || Number(trimmed) > limit) {
      await message.body?.cancel().catch(() => {});
      return { ok: false, response: tooLarge(limit, headers) };
    }
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (message.body) {
    const reader = message.body.getReader();
    for (let read = await reader.read(); !read.done; read = await reader.read()) {
      size += read.value.byteLength;
      if (size > limit) {
        await reader.cancel();
        return { ok: false, response: tooLarge(limit, headers) };
      }
      chunks.push(read.value);
    }
  }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(Buffer.concat(chunks))) };
  } catch {
    return {
      ok: false,
      response: Response.json(
        { error: "Enter valid JSON." },
        { status: 400, ...(headers ? { headers } : {}) },
      ),
    };
  }
}

/**
 * Reads an upstream JSON response body of at most `limit` bytes, so neither a declared nor a
 * chunked body can exhaust memory. `headers` are attached to the 400/413 error responses.
 */
export const readJsonBodyWithLimit = (
  response: Response,
  limit = MAX_CONFIG_BODY_BYTES,
  headers?: HeadersInit,
) => readLimitedJson(response, limit, headers);

const MAX_UPSTREAM_ERROR_BYTES = 4096;

/**
 * Whether an upstream 403 carries exactly `store_selection_required`, the only upstream error code
 * the admin passes on. Reads at most 4 KiB of a 403 body and leaves every other body untouched. An
 * unreadable body counts as a plain 403.
 */
export async function isUpstreamStoreSelectionRequired(response: Response): Promise<boolean> {
  if (response.status !== 403) return false;
  try {
    const parsed = await readJsonBodyWithLimit(response, MAX_UPSTREAM_ERROR_BYTES);
    if (!parsed.ok) return false;
    const { value } = parsed;
    return (
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value) &&
      (value as Record<string, unknown>).error === "store_selection_required"
    );
  } catch {
    return false;
  }
}

/**
 * Reads a JSON request body within `limit` bytes, first refusing any media type other than
 * `application/json` with 415 so a form post cannot skip CORS preflight.
 */
export async function readJsonRequest(
  request: Request,
  limit = MAX_CONFIG_BODY_BYTES,
  headers?: HeadersInit,
): Promise<Body> {
  const mediaType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (mediaType === "application/json") return readLimitedJson(request, limit, headers);
  return {
    ok: false,
    response: Response.json(
      { error: "Send the request body as application/json." },
      { status: 415, ...(headers ? { headers } : {}) },
    ),
  };
}

const FORWARDED_HOST = /^(?:\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::\d{1,5})?$/i;

function webOrigin(raw: string) {
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  return url.protocol === "https:" || url.protocol === "http:" ? url.origin : null;
}

/**
 * The origin the browser sees, behind the Archway Console gateway or any reverse proxy, or null
 * when it cannot be trusted. `CONVERT_ADMIN_ORIGIN` always wins. Production never infers it from
 * forwarded headers; elsewhere `x-forwarded-host` must be one bare host[:port] and
 * `x-forwarded-proto` exactly `http` or `https`.
 */
export function expectedOrigin(request: Request): string | null {
  const configured = process.env.CONVERT_ADMIN_ORIGIN;
  if (configured) return webOrigin(configured);
  if (process.env.NODE_ENV === "production") return null;
  const url = new URL(request.url);
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host") ?? url.host;
  const proto = request.headers.get("x-forwarded-proto") ?? url.protocol.slice(0, -1);
  if (!FORWARDED_HOST.test(host) || (proto !== "http" && proto !== "https")) return null;
  return webOrigin(`${proto}://${host}`);
}

/**
 * Whether to refuse a state-changing or credentialed call as cross-origin. `Sec-Fetch-Site` must
 * be `same-origin` or `none` and `Origin` must equal `expectedOrigin` whenever either is sent. A
 * call with neither passes only as a cookieless request carrying one explicit bearer credential.
 */
export function crossOrigin(request: Request) {
  const site = request.headers.get("sec-fetch-site");
  const origin = request.headers.get("origin");
  if (site !== null && site !== "same-origin" && site !== "none") return true;
  if (origin !== null) return origin !== expectedOrigin(request);
  if (site !== null) return false;
  return request.headers.has("cookie") || gatewayAuthorization(request.headers) === null;
}

export const ADMIN_RESPONSE_HEADERS = {
  "cache-control": "private, no-store",
  vary: "Authorization",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
} as const;

function headerIsPresent(headers: HeaderMap, name: string): boolean {
  if (headers instanceof Headers) {
    return headers.has(name);
  }
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target || value === undefined) continue;
    if (typeof value === "string") return true;
    if (Array.isArray(value) && value.length > 0) return true;
  }
  return false;
}

function inspectAuthorizationHeader(headers: HeaderMap): {
  readonly present: boolean;
  readonly duplicate: boolean;
} {
  if (headers instanceof Headers) {
    const val = headers.get("authorization");
    if (val === null) return { present: false, duplicate: false };
    const trimmed = val.trim();
    const duplicate = trimmed.includes(",") || SECOND_AUTH_SCHEME_RE.test(trimmed);
    return { present: trimmed.length > 0, duplicate };
  }
  let count = 0;
  let hasNonEmpty = false;
  let duplicate = false;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== "authorization" || value === undefined) continue;
    if (Array.isArray(value)) {
      if (value.length === 0) continue;
      count += value.length;
      if (value.length > 1) duplicate = true;
      for (const item of value) {
        if (typeof item !== "string") continue;
        const trimmed = item.trim();
        if (trimmed.length > 0) hasNonEmpty = true;
        if (trimmed.includes(",") || SECOND_AUTH_SCHEME_RE.test(trimmed)) duplicate = true;
      }
    } else if (typeof value === "string") {
      count += 1;
      const trimmed = value.trim();
      if (trimmed.length > 0) hasNonEmpty = true;
      if (trimmed.includes(",") || SECOND_AUTH_SCHEME_RE.test(trimmed)) duplicate = true;
    }
  }
  if (count > 1) duplicate = true;
  return { present: hasNonEmpty, duplicate };
}

/**
 * Rejects requests presenting duplicate `Authorization` headers or both an `Authorization` header
 * and S2S HMAC / alternate credential headers with `401 dual_credentials_rejected`.
 */
export function rejectDualCredentials(
  headers: HeaderMap,
  conflictingHeaders: readonly string[] = CONFLICTING_ADMIN_CREDENTIAL_HEADERS,
):
  | { readonly ok: true }
  | { readonly ok: false; readonly status: 401; readonly error: "dual_credentials_rejected" } {
  const auth = inspectAuthorizationHeader(headers);
  if (auth.duplicate) {
    return { ok: false, status: 401, error: "dual_credentials_rejected" };
  }
  if (!auth.present) return { ok: true };
  if (conflictingHeaders.some((name) => headerIsPresent(headers, name))) {
    return { ok: false, status: 401, error: "dual_credentials_rejected" };
  }
  return { ok: true };
}

/** The user-scoped token the gateway attached, if it is exactly one bearer credential with no conflicting credentials. */
export function gatewayAuthorization(headers: Headers) {
  if (!rejectDualCredentials(headers).ok) return null;
  const value = headers.get("authorization");
  return value && /^Bearer [^\s,]+$/.test(value) ? value : null;
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const DIGEST = /^[a-f0-9]{64}$/;
/** Matches the Convert API's `KeySchema`. */
export const SLUG = /^[a-z0-9][a-z0-9_-]{0,127}$/;

function parseIpv4Octets(ip: string): readonly [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isBlockedIpv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip);
  if (!octets) return true;
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 RFC 1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / IMDS
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC 1918
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 6to4 relay
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // multicast (224.0.0.0/4) + reserved/broadcast (240.0.0.0/4)
  return false;
}

function parseIpv6Side(side: string): number[] | null {
  if (side === "") return [];
  const tokens = side.split(":");
  const out: number[] = [];
  for (const token of tokens) {
    if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
    out.push(Number.parseInt(token, 16));
  }
  return out;
}

function expandIpv6Groups(raw: string): readonly number[] | null {
  let input = raw.toLowerCase();
  const lastColon = input.lastIndexOf(":");
  if (lastColon !== -1 && input.includes(".")) {
    const v4Part = input.slice(lastColon + 1);
    const octets = parseIpv4Octets(v4Part);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    input = `${input.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = input.split("::");
  if (halves.length > 2) return null;
  const left = parseIpv6Side(halves[0] ?? "");
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseIpv6Side(halves[1] ?? "");
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array.from({ length: missing }, () => 0), ...right];
}

/**
 * Returns `true` for every non-public-unicast IPv4 or IPv6 address (loopback, RFC 1918,
 * link-local/IMDS, CGNAT, ULA, IPv4-mapped/SIIT IPv6, NAT64, Teredo, 6to4, multicast,
 * documentation, zoned/scoped addresses, or malformed inputs).
 */
export function isBlockedIpAddress(rawIp: string): boolean {
  if (typeof rawIp !== "string" || rawIp.length === 0 || rawIp.trim() !== rawIp) {
    return true;
  }
  if (rawIp.includes("%")) {
    return true;
  }
  let candidate = rawIp;
  if (rawIp.startsWith("[") || rawIp.endsWith("]")) {
    if (!rawIp.startsWith("[") || !rawIp.endsWith("]")) return true;
    const inner = rawIp.slice(1, -1);
    if (isIP(inner) !== 6) return true;
    candidate = inner;
  }
  const kind = isIP(candidate);
  if (kind === 4) return isBlockedIpv4(candidate);
  if (kind !== 6) return true;

  const groups = expandIpv6Groups(candidate);
  if (!groups || groups.length !== 8) return true;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const v4FromLow32 = `${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`;

  // IPv4-mapped IPv6 (::ffff:0:0/96)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isBlockedIpv4(v4FromLow32);
  }
  // Well-known NAT64 prefix (64:ff9b::/96)
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isBlockedIpv4(v4FromLow32);
  }
  // Strict Global Unicast allowlist (2000::/3)
  if ((g0 & 0xe000) !== 0x2000) {
    return true;
  }
  // IETF Protocol Assignments 2001:0000::/23 (Teredo 2001::/32, benchmarking 2001:2::/48, etc.)
  if (g0 === 0x2001 && (g1 & 0xfe00) === 0x0000) return true;
  if (g0 === 0x2001 && g1 === 0x0db8) return true; // 2001:db8::/32 documentation
  if (g0 === 0x2002) return true; // 2002::/16 6to4
  if (g0 === 0x3fff && (g1 & 0xf000) === 0x0000) return true; // 3fff::/20 RFC 9637 documentation
  return false;
}

/**
 * Defense in depth against SSRF: reject single-label internal hosts, `.localhost`/`.internal`/
 * `.local`/`.localdomain`/`.home.arpa`, punycode/invalid DNS labels, and all non-global IPv4/IPv6 literals.
 */
export function privateHost(hostname: string) {
  if (typeof hostname !== "string" || hostname.length === 0 || hostname.trim() !== hostname) {
    return true;
  }
  const lower = hostname.toLowerCase();
  if (lower.startsWith("[") || lower.endsWith("]")) {
    if (!lower.startsWith("[") || !lower.endsWith("]")) return true;
    return isBlockedIpAddress(lower);
  }
  const normalized = lower.replace(/\.+$/, "");
  if (
    !normalized ||
    normalized.startsWith(".") ||
    normalized.includes("..") ||
    normalized.includes("%")
  ) {
    return true;
  }
  if (
    normalized === "localhost" ||
    BLOCKED_HOST_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
  ) {
    return true;
  }
  if (isIP(normalized) !== 0) {
    return isBlockedIpAddress(normalized);
  }
  if (normalized.includes(":")) return true;
  const labels = normalized.split(".");
  if (labels.length < 2) return true;
  for (const label of labels) {
    if (label.startsWith("xn--") || !DNS_LABEL_RE.test(label)) return true;
  }
  return false;
}

function hasWhatwgDotSegment(rawUrl: string): boolean {
  const schemeIdx = rawUrl.indexOf("://");
  if (schemeIdx === -1) return true;
  const pathStart = rawUrl.indexOf("/", schemeIdx + 3);
  if (pathStart === -1) return false;
  return rawUrl
    .slice(pathStart)
    .split("/")
    .some((seg) => {
      const lower = seg.toLowerCase();
      return (
        lower === "." ||
        lower === ".." ||
        lower === "%2e" ||
        lower === ".%2e" ||
        lower === "%2e." ||
        lower === "%2e%2e"
      );
    });
}

/**
 * Strictly parses a canonical lowercase ASCII HTTPS URL (or explicitly opted-in loopback HTTP URL
 * with a non-zero-padded port for local dev/tests). Rejects dot-segments, `//`, explicit `:443`,
 * query/fragment/userinfo, single-label internal hosts, `.internal`/`.local`/`.localdomain`/`.home.arpa`,
 * punycode `xn--`, and non-global IP literals.
 */
export function parseStrictCanonicalEndpointUrl(
  rawUrl: string | undefined,
  options: { readonly allowLoopbackHttp?: boolean; readonly maxLength?: number } = {},
): URL | null {
  const maxLength = options.maxLength ?? 512;
  const allowLoopbackHttp = options.allowLoopbackHttp === true;
  if (
    typeof rawUrl !== "string" ||
    !rawUrl ||
    rawUrl.length > maxLength ||
    !STRICT_ASCII_URL_RE.test(rawUrl) ||
    rawUrl.includes("\\") ||
    rawUrl.includes("?") ||
    rawUrl.includes("#") ||
    hasWhatwgDotSegment(rawUrl)
  ) {
    return null;
  }
  const isHttps = STRICT_HTTPS_AUTHORITY_RE.test(rawUrl);
  const loopbackMatch = allowLoopbackHttp ? STRICT_LOOPBACK_HTTP_RE.exec(rawUrl) : null;
  if (!isHttps && !loopbackMatch) return null;
  if (loopbackMatch) {
    const portNum = Number(loopbackMatch[1]);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65_535) return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (parsed.pathname.includes("//")) return null;
  const canonical = rawUrl.endsWith("/") || parsed.pathname !== "/" ? parsed.href : parsed.origin;
  if (rawUrl !== canonical) return null;

  if (isHttps) {
    if (parsed.protocol !== "https:" || parsed.port !== "") return null;
    const bareHost = parsed.hostname.replace(/^\[|\]$/g, "");
    if (
      !bareHost ||
      bareHost.startsWith(".") ||
      bareHost.endsWith(".") ||
      bareHost.includes("..")
    ) {
      return null;
    }
    return privateHost(parsed.hostname) ? null : parsed;
  }
  if (parsed.protocol !== "http:" || parsed.port === "") return null;
  return parsed;
}

function normalizeLookupFamily(family: unknown): 4 | 6 | undefined {
  if (family === 4 || family === "IPv4") return 4;
  if (family === 6 || family === "IPv6") return 6;
  return undefined;
}

/**
 * Builds a Node `https.request` `lookup` callback pinned to pre-validated IP addresses,
 * eliminating DNS rebinding between validation and connect.
 */
export function createPinnedLookup(addresses: readonly ResolvedAddress[]): LookupFunction {
  if (addresses.length === 0) {
    throw new Error("createPinnedLookup requires at least one resolved address");
  }
  const pinned: LookupAddress[] = addresses.map((entry) => {
    if (
      typeof entry.address !== "string" ||
      (entry.family !== 4 && entry.family !== 6) ||
      isIP(entry.address) !== entry.family
    ) {
      throw new Error(
        "createPinnedLookup received an address with invalid syntax or mismatched family",
      );
    }
    return {
      address: entry.address,
      family: entry.family,
    };
  });
  return ((_hostname, options, callback) => {
    const cb = typeof options === "function" ? options : callback;
    const opts = typeof options === "object" && options !== null ? options : undefined;
    const wantAll = opts?.all === true;
    const familyFilter = normalizeLookupFamily(
      typeof options === "number" || typeof options === "string" ? options : opts?.family,
    );
    const candidates =
      familyFilter !== undefined ? pinned.filter((entry) => entry.family === familyFilter) : pinned;
    process.nextTick(() => {
      if (candidates.length === 0) {
        const err = Object.assign(new Error("No pinned address matches requested IP family"), {
          code: "ENOTFOUND",
        });
        if (wantAll) {
          (cb as (e: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void)(err, []);
        } else {
          (cb as (e: NodeJS.ErrnoException | null, address: string, family: number) => void)(
            err,
            "",
            0,
          );
        }
        return;
      }
      if (wantAll) {
        (cb as (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void)(
          null,
          candidates.map((entry) => ({ address: entry.address, family: entry.family })),
        );
        return;
      }
      const first = candidates[0]!;
      (cb as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(
        null,
        first.address,
        first.family,
      );
    });
  }) as LookupFunction;
}

export function trustedEndpoint(value: string | undefined) {
  if (!value || !URL.canParse(value)) return null;
  const url = new URL(value);
  const trusted =
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    !privateHost(url.hostname);
  return trusted ? url.href : null;
}
