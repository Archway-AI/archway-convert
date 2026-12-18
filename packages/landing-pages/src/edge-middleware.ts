export interface EdgeTargeting {
  utm?: Readonly<Record<string, readonly string[]>> | undefined;
  countries?: readonly string[] | undefined;
  devices?: readonly ("mobile" | "tablet" | "desktop")[] | undefined;
  referrerHosts?: readonly string[] | undefined;
}

export interface EdgeVariant {
  variantKey: string;
  weight: number;
  rewritePathname: string;
  isHoldout?: boolean | undefined;
}

interface Experiment {
  experimentKey: string;
  canonicalVariantKey: string;
  variants: readonly EdgeVariant[];
  rewritePathname?: never;
}

export type EdgeRoute = {
  pathname: string;
  pageKey: string;
  targeting?: EdgeTargeting | undefined;
} & (
  | Experiment
  | {
      rewritePathname: string;
      experimentKey?: never;
      canonicalVariantKey?: never;
      variants?: never;
    }
);

export interface EdgeExposure {
  experimentKey: string;
  variantKey: string;
  isHoldout: boolean;
  /** Unix seconds */
  issuedAt: number;
}

export interface EdgeTenantIdentity {
  tenantSecret: string;
  tenantId: string;
}

export interface EdgeMiddlewareOptions extends EdgeTenantIdentity {
  routes: readonly EdgeRoute[];
  cookieName?: string | undefined;
  cookieDomain?: string | undefined;
  maxAgeSeconds?: number | undefined;
  allowQaPin?: boolean | undefined;
  qaPreviewSecret?: string | undefined;
  /** Pin trusted platform geo header to prevent cross-platform header spoofing (e.g. `"cf-ipcountry"`). */
  countryHeader?: string | undefined;
  timeoutMs?: number | undefined;
  fetchRemoteDecision?:
    | ((
        request: Request,
        signal: AbortSignal,
        route: EdgeRoute,
        subjectToken: string,
      ) => Promise<{ variantKey: string } | null>)
    | undefined;
  onExposure?: ((exposure: EdgeExposure) => void) | undefined;
}

interface DecisionFields {
  responseHeaders: Headers;
  qaPinned: boolean;
  failOpen: boolean;
  bucket?: number | undefined;
  variantKey?: string | undefined;
  signedExposureHandoff?: string | undefined;
}
export type EdgeDecision = DecisionFields &
  ({ action: "pass" } | { action: "rewrite"; rewritePathname: string });

const encoder = new TextEncoder();
const keyPattern = /^[a-zA-Z0-9_.-]+$/;

function validateField(value: string) {
  if (!value.trim() || value.includes("\0")) throw new Error("Invalid HMAC field");
}

type HmacKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

async function importHmacKey(secret: string): Promise<HmacKey> {
  validateField(secret);
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

function hmacWithKey(key: HmacKey, fields: string[]): Promise<ArrayBuffer>;
function hmacWithKey(key: HmacKey, fields: string[], signature: string): Promise<boolean>;
async function hmacWithKey(key: HmacKey, fields: string[], signature?: string) {
  fields.forEach(validateField);
  const message = encoder.encode(fields.join("\0"));
  if (signature !== undefined) {
    if (!/^[a-f0-9]{64}$/.test(signature)) return false;
    const bytes = Uint8Array.from(signature.match(/../g)!, (pair) => Number.parseInt(pair, 16));
    return crypto.subtle.verify("HMAC", key, bytes, message);
  }
  return crypto.subtle.sign("HMAC", key, message);
}

function hmac(secret: string, fields: string[]): Promise<ArrayBuffer>;
function hmac(secret: string, fields: string[], signature: string): Promise<boolean>;
async function hmac(secret: string, fields: string[], signature?: string) {
  const key = await importHmacKey(secret);
  return signature !== undefined ? hmacWithKey(key, fields, signature) : hmacWithKey(key, fields);
}

function hex(bytes: ArrayBuffer) {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function signQaPreview(secret: string, tenantId: string, pin: string) {
  return hex(await hmac(secret, ["qa", tenantId, pin]));
}

function exposureFrame(tenantId: string, subjectToken: string, payload: string) {
  return ["landing-exposure-v1", tenantId, subjectToken, payload];
}

const HANDOFF_CLOCK_SKEW_SECONDS = 60;
export const DEFAULT_EXPOSURE_HANDOFF_MAX_AGE_SECONDS = 86_400;

export interface VerifyExposureHandoffOptions {
  /** Handoffs older than this (or dated in the future) are rejected. Defaults to 24 hours. */
  readonly maxAgeSeconds?: number;
  /** Epoch milliseconds; defaults to `Date.now()`. */
  readonly now?: () => number;
}

export async function verifyExposureHandoff(
  token: string,
  identity: EdgeTenantIdentity & { subjectToken: string },
  options: VerifyExposureHandoffOptions = {},
): Promise<EdgeExposure | null> {
  const maxAgeSeconds = options.maxAgeSeconds ?? DEFAULT_EXPOSURE_HANDOFF_MAX_AGE_SECONDS;
  if (!Number.isFinite(maxAgeSeconds) || maxAgeSeconds < 0) {
    throw new RangeError("maxAgeSeconds must be a finite number >= 0");
  }
  validateField(identity.tenantSecret);
  validateField(identity.tenantId);
  // Untrusted cookie/subject values return null instead of throwing an uncaught 500.
  if (!identity.subjectToken.trim() || identity.subjectToken.includes("\0")) return null;
  const [experimentKey, variantKey, flag, time, signature, ...rest] = token.split("~");
  if (
    !experimentKey ||
    !variantKey ||
    !keyPattern.test(experimentKey) ||
    !keyPattern.test(variantKey) ||
    !time ||
    !/^\d+$/.test(time) ||
    !signature ||
    rest.length ||
    (flag !== "0" && flag !== "1") ||
    !Number.isSafeInteger(Number(time))
  )
    return null;
  // Reject a stale or future-dated handoff before spending an HMAC; a small skew allowance covers clock drift.
  const nowMs = options.now?.() ?? Date.now();
  if (!Number.isFinite(nowMs)) return null;
  const ageSeconds = nowMs / 1000 - Number(time);
  if (ageSeconds > maxAgeSeconds || ageSeconds < -HANDOFF_CLOCK_SKEW_SECONDS) return null;
  const payload = token.slice(0, token.lastIndexOf("~"));
  if (
    !(await hmac(
      identity.tenantSecret,
      exposureFrame(identity.tenantId, identity.subjectToken, payload),
      signature,
    ))
  )
    return null;
  return { experimentKey, variantKey, isHoldout: flag === "1", issuedAt: Number(time) };
}

function matches(target: EdgeTargeting, url: URL, headers: Headers, countryHeader?: string) {
  for (const [name, allowed] of Object.entries(target.utm ?? {})) {
    const value = url.searchParams.get("utm_" + name);
    if (allowed.length && (!value || !allowed.includes(value))) return false;
  }
  const country = countryHeader
    ? headers.get(countryHeader)?.trim()
    : headers.get("x-vercel-ip-country")?.trim() || headers.get("cf-ipcountry")?.trim();
  if (
    target.countries?.length &&
    // An absent or blank caller country never satisfies a configured country list.
    (!country || !target.countries.some((code) => code.toUpperCase() === country.toUpperCase()))
  )
    return false;
  if (target.devices?.length) {
    const ua = headers.get("user-agent");
    if (!ua) return false;
    // Linear O(N), order-independent device classification (no ReDoS lookahead).
    const device =
      /ipad|tablet/i.test(ua) || (/android/i.test(ua) && !/mobile/i.test(ua))
        ? "tablet"
        : /mobile|iphone/i.test(ua)
          ? "mobile"
          : "desktop";
    if (!target.devices.includes(device)) return false;
  }
  if (target.referrerHosts?.length) {
    const ref = headers.get("referer");
    if (!ref || !URL.canParse(ref)) return false;
    const source = new URL(ref);
    if (
      !["http:", "https:"].includes(source.protocol) ||
      !target.referrerHosts.some((host) => host.toLowerCase() === source.hostname)
    )
      return false;
  }
  return true;
}

function validatePath(path: string) {
  if (
    !/^\/(?!\/)/.test(path) ||
    /[?#\\\s]/.test(path) ||
    path.includes("//") ||
    new URL(path, "https://example.org").pathname !== path
  )
    throw new Error("Expected a normalized absolute pathname");
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    throw new Error("Expected a normalized absolute pathname");
  }
  if (
    decoded.includes("//") ||
    decoded.includes("\\") ||
    /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(decoded) ||
    decoded.split("/").some((segment) => segment === "." || segment === "..")
  )
    throw new Error("Expected a normalized absolute pathname");
}

function validateRoute(route: EdgeRoute) {
  validatePath(route.pathname);
  if (!keyPattern.test(route.pageKey)) throw new Error("Invalid page key");
  const hasRewrite = "rewritePathname" in route && route.rewritePathname !== undefined;
  const hasVariants = "variants" in route && route.variants !== undefined;
  if (hasRewrite && hasVariants)
    throw new Error("Edge route cannot define both rewritePathname and experiment variants");
  if (hasRewrite) return validatePath(route.rewritePathname);
  const keys = new Set<string>();
  let total = 0;
  for (const variant of route.variants) {
    validatePath(variant.rewritePathname);
    if (
      !keyPattern.test(variant.variantKey) ||
      keys.has(variant.variantKey) ||
      !Number.isInteger(variant.weight) ||
      variant.weight < 0
    )
      throw new Error("Invalid experiment variant");
    keys.add(variant.variantKey);
    total += variant.weight;
  }
  if (
    !keyPattern.test(route.experimentKey) ||
    total !== 100 ||
    !keys.has(route.canonicalVariantKey)
  )
    throw new Error("Invalid edge experiment");
}

function pass(failOpen = false): EdgeDecision {
  return { action: "pass", failOpen, qaPinned: false, responseHeaders: new Headers() };
}

async function remoteDecision(
  fetchDecision: NonNullable<EdgeMiddlewareOptions["fetchRemoteDecision"]>,
  timeout: number,
  request: Request,
  route: EdgeRoute,
  subject: string,
) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error("Remote decision timed out"));
      controller.abort();
    }, timeout);
  });
  try {
    return await Promise.race([
      deadline,
      fetchDecision(request, controller.signal, route, subject),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function previewVariant(
  cfg: { allowQaPin: boolean; getQaKey: (() => Promise<HmacKey>) | undefined; tenantId: string },
  { experimentKey, variants }: Experiment,
  url: URL,
) {
  const pin = url.searchParams.get("experiment");
  if (!pin) return undefined;
  const variant = variants.find((v) => pin === experimentKey + ":" + v.variantKey);
  if (!variant || cfg.allowQaPin) return variant;
  const signature = url.searchParams.get("qaSignature");
  if (!signature || !cfg.getQaKey) return undefined;
  return (await hmacWithKey(await cfg.getQaKey(), ["qa", cfg.tenantId, pin], signature))
    ? variant
    : undefined;
}

async function assignLocal(
  tenantKey: HmacKey,
  tenantId: string,
  { experimentKey, variants }: Experiment,
  subject: string,
) {
  const digest = await hmacWithKey(tenantKey, ["bucket", tenantId, experimentKey, subject]);
  const bucket = Number(new DataView(digest).getBigUint64(0, false) % 100n);
  let cursor = 0;
  for (const variant of variants) {
    cursor += variant.weight;
    if (bucket < cursor) return { bucket, variant };
  }
  throw new Error("Invalid bucket allocation");
}

export function createConvertEdgeMiddleware(options: EdgeMiddlewareOptions) {
  const {
    tenantId,
    tenantSecret,
    cookieName = "__ac_vid",
    cookieDomain,
    maxAgeSeconds,
    allowQaPin = false,
    qaPreviewSecret,
    countryHeader,
    timeoutMs = 800,
    fetchRemoteDecision,
    onExposure,
  } = options;
  validateField(tenantId);
  validateField(tenantSecret);
  if (qaPreviewSecret !== undefined) validateField(qaPreviewSecret);
  if (allowQaPin && qaPreviewSecret !== undefined) {
    throw new Error("Cannot combine unsigned allowQaPin with qaPreviewSecret");
  }
  if (
    !keyPattern.test(cookieName) ||
    (cookieDomain !== undefined && !/^\.?[a-z0-9-]+(?:\.[a-z0-9-]+)*$/i.test(cookieDomain)) ||
    (maxAgeSeconds !== undefined && (!Number.isSafeInteger(maxAgeSeconds) || maxAgeSeconds < 1))
  )
    throw new Error("Invalid visitor cookie configuration");
  if (Number.isNaN(timeoutMs)) throw new Error("Invalid decision timeout");
  // Snapshot validated routes so post-init mutation of options cannot bypass validation or desync secrets.
  const routes: readonly EdgeRoute[] = options.routes.map((route) => {
    validateRoute(route);
    return "variants" in route && route.variants !== undefined
      ? { ...route, variants: route.variants.map((v) => ({ ...v })) }
      : { ...route };
  });
  const nonCanonicalPaths = new Set<string>();
  for (const route of routes) {
    if ("variants" in route && route.variants !== undefined) {
      for (const variant of route.variants) {
        if (variant.variantKey !== route.canonicalVariantKey)
          nonCanonicalPaths.add(variant.rewritePathname);
      }
    }
  }
  const timeout = Math.max(1, Math.min(800, timeoutMs));
  // Lazily cache imported Web Crypto HMAC keys across edge requests.
  let tenantKeyPromise: Promise<HmacKey> | undefined;
  const getTenantKey = () => (tenantKeyPromise ??= importHmacKey(tenantSecret));
  let qaKeyPromise: Promise<HmacKey> | undefined;
  const getQaKey =
    qaPreviewSecret !== undefined
      ? () => (qaKeyPromise ??= importHmacKey(qaPreviewSecret))
      : undefined;
  const varyHeader = countryHeader
    ? `Cookie, ${countryHeader}, User-Agent, Referer`
    : "Cookie, X-Vercel-IP-Country, CF-IPCountry, User-Agent, Referer";

  return async (request: Request): Promise<EdgeDecision> => {
    if (request.method !== "GET" && request.method !== "HEAD") return pass();
    const url = new URL(request.url);
    const route = routes.find(
      (candidate) =>
        candidate.pathname === url.pathname &&
        matches(candidate.targeting ?? {}, url, request.headers, countryHeader),
    );
    if (!route || request.method === "HEAD") {
      const decision = pass();
      if (!route) {
        const trimmedPath =
          url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : url.pathname;
        if (nonCanonicalPaths.has(url.pathname) || nonCanonicalPaths.has(trimmedPath))
          decision.responseHeaders.set("x-robots-tag", "noindex");
      }
      return decision;
    }
    const responseHeaders = new Headers({
      "x-convert-page-key": route.pageKey,
      "cache-control": "private, no-store",
      vary: varyHeader,
    });
    const base = { action: "rewrite", responseHeaders, qaPinned: false, failOpen: false } as const;
    if ("rewritePathname" in route && route.rewritePathname !== undefined)
      return { ...base, rewritePathname: route.rewritePathname };

    const { experimentKey, variants } = route;
    const preview = await previewVariant({ allowQaPin, getQaKey, tenantId }, route, url);
    const qaPinned = preview !== undefined;
    const prefix = cookieName + "=";
    const existing = request.headers
      .get("cookie")
      ?.split(";")
      .map((v) => v.trim())
      .find((v) => v.startsWith(prefix))
      ?.slice(prefix.length);
    const subject = existing && /^[\w.-]{1,256}$/.test(existing) ? existing : crypto.randomUUID();
    let selected = preview;
    let bucket: number | undefined;
    if (!selected && fetchRemoteDecision) {
      try {
        const remote = await remoteDecision(fetchRemoteDecision, timeout, request, route, subject);
        if (remote !== null) {
          selected = variants.find((v) => v.variantKey === remote.variantKey);
          if (!selected) return pass(true);
        }
      } catch {
        return pass(true);
      }
    }
    const tenantKey = await getTenantKey();
    if (!selected) {
      const local = await assignLocal(tenantKey, tenantId, route, subject);
      selected = local.variant;
      bucket = local.bucket;
    }
    const { variantKey, rewritePathname, isHoldout = false } = selected;
    responseHeaders.set("x-convert-variant", variantKey);
    responseHeaders.set("x-convert-experiment", experimentKey);
    if (qaPinned || variantKey !== route.canonicalVariantKey)
      responseHeaders.set("x-robots-tag", "noindex");
    const decision = {
      ...base,
      rewritePathname,
      variantKey,
      qaPinned,
      ...(bucket !== undefined && { bucket }),
    };
    if (qaPinned) return decision;
    if (existing !== subject) {
      responseHeaders.set(
        "set-cookie",
        prefix +
          subject +
          "; Path=/; HttpOnly; SameSite=Lax; Secure" +
          (cookieDomain ? "; Domain=" + cookieDomain : "") +
          (maxAgeSeconds ? "; Max-Age=" + maxAgeSeconds : ""),
      );
    }
    const issuedAt = Math.floor(Date.now() / 1000);
    const payload = [experimentKey, variantKey, Number(isHoldout), issuedAt].join("~");
    const signedExposureHandoff =
      payload + "~" + hex(await hmacWithKey(tenantKey, exposureFrame(tenantId, subject, payload)));
    responseHeaders.set("x-convert-exposure", signedExposureHandoff);
    try {
      onExposure?.({ experimentKey, variantKey, isHoldout, issuedAt });
    } catch {
      // Telemetry callbacks must never fail an edge render.
    }
    return { ...decision, signedExposureHandoff };
  };
}

export function toEdgeResponseHeaders(decision: EdgeDecision): Headers {
  return new Headers(decision.responseHeaders);
}

export function createNextEdgeMiddleware(options: EdgeMiddlewareOptions) {
  const decide = createConvertEdgeMiddleware(options);
  return async (
    request: Request,
  ): Promise<{ rewriteUrl: URL | null; headers: Headers; cookies: string[] }> => {
    const decision = await decide(request);
    const headers = toEdgeResponseHeaders(decision);
    const cookie = headers.get("set-cookie");
    headers.delete("set-cookie");
    let rewriteUrl: URL | null = null;
    if (decision.action === "rewrite") {
      rewriteUrl = new URL(request.url);
      rewriteUrl.pathname = decision.rewritePathname;
    }
    return { rewriteUrl, headers, cookies: cookie ? [cookie] : [] };
  };
}
