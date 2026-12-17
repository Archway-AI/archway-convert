import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { PromoPlacementSchema } from "@archwayai/convert-config";
import { withTenantTransaction } from "@archwayai/convert-db";
import type { Secret } from "@archwayai/convert-host";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { ApiDeps } from "../app.ts";
import { TenantIdSchema } from "../contract.ts";
import { parseJsonBody } from "../json.ts";
import { isStrongSecret, SIGNATURE_HEADER, signPayload, TIMESTAMP_HEADER } from "../signature.ts";

export const PROMO_LEAD_CONTRACT = "ARCHWAY_CONVERT_LEAD_V1" as const;
export const PROMO_LEAD_TIMEOUT_MS = 5_000;
export const MAX_PROMO_LEAD_BODY_BYTES = 16 * 1024;

const CONTROL_CHARS_RE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const OVERLAY_KEY_RE = /^[a-z_][a-z0-9_.-]{0,127}$/;
const PHONE_RE = /^\+?[0-9][0-9 ()-]{6,22}$/;
const SAFE_SHORT_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const UTM_KEY_RE = /^[a-z0-9_]{1,64}$/;

const noControlChars = (v: string): boolean => !CONTROL_CHARS_RE.test(v);
const isValidPhoneDigits = (v: string): boolean => {
  const digits = v.replace(/\D/g, "").length;
  return digits >= 7 && digits <= 15;
};

const SourceUrlSchema = z
  .string()
  .min(1)
  .max(512)
  .refine((v) => {
    if (!noControlChars(v) || /\s|\\/.test(v)) return false;
    if (v.startsWith("/")) return !v.startsWith("//");
    try {
      const url = new URL(v);
      return url.protocol === "https:" && url.username === "" && url.password === "";
    } catch {
      return false;
    }
  }, "must be an https:// URL or a relative path");

export const PromoLeadCaptureRequestSchema = z
  .strictObject({
    promoKey: z.string().regex(OVERLAY_KEY_RE),
    email: z.string().trim().min(3).max(254).pipe(z.email()).optional(),
    phone: z
      .string()
      .trim()
      .max(24)
      .regex(PHONE_RE)
      .refine((v) => noControlChars(v) && isValidPhoneDigits(v), "invalid phone number")
      .optional(),
    consentGranted: z.literal(true),
    consentTextVersion: z.string().regex(SAFE_SHORT_RE).optional(),
    subjectToken: z
      .string()
      .min(1)
      .max(256)
      .refine((v) => v.trim().length > 0 && noControlChars(v))
      .optional(),
    sourceUrl: SourceUrlSchema.optional(),
    utm: z
      .preprocess(
        (raw, ctx) => {
          if (raw && typeof raw === "object" && !Array.isArray(raw)) {
            const keys = Object.keys(raw);
            if (
              keys.length > 10 ||
              keys.some((k) => k === "prototype" || Object.hasOwn(Object.prototype, k))
            ) {
              ctx.addIssue({
                code: "custom",
                message: "Expected at most 10 utm entries without prototype keys",
              });
            }
          }
          return raw;
        },
        z.record(z.string().regex(UTM_KEY_RE), z.string().max(128).refine(noControlChars)),
      )
      .optional(),
  })
  .superRefine((value, ctx) => {
    if (value.email === undefined && value.phone === undefined) {
      ctx.addIssue({ code: "custom", message: "email or phone is required" });
    }
  });

export type PromoLeadCaptureRequest = z.output<typeof PromoLeadCaptureRequestSchema>;

export interface PromoLeadWebhookTarget {
  readonly url: string;
  readonly secret: Secret;
}

/** Resolves a merchant's `campaignsWebhookSlotRef` to a concrete HTTPS endpoint and HMAC key, or `null`. */
export type PromoLeadTargetResolver = (input: {
  readonly tenantId: string;
  readonly slotRef: string;
}) => Promise<PromoLeadWebhookTarget | null> | PromoLeadWebhookTarget | null;

export interface PinnedHttpsRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export type PinnedHttpsFailure =
  "invalid_url" | "ssrf_blocked" | "dns_failed" | "upstream_status" | "timeout" | "network_error";

export type PinnedHttpsResult =
  | { readonly ok: true; readonly status: number }
  | { readonly ok: false; readonly reason: PinnedHttpsFailure; readonly status?: number };

/** Delivers one signed lead over HTTPS. Never throws; never follows redirects. */
export type PinnedHttpsSender = (request: PinnedHttpsRequest) => Promise<PinnedHttpsResult>;

export interface ResolvedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export type HostResolver = (hostname: string) => Promise<readonly ResolvedAddress[]>;

export interface PinnedDispatchRequest {
  readonly url: URL;
  /** The verified public IP the socket must connect to. */
  readonly address: string;
  readonly family: 4 | 6;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

/** Sends one request to a pre-verified address and reports the response status. Rejects on network failure. */
export type PinnedDispatch = (
  request: PinnedDispatchRequest,
) => Promise<{ readonly status: number }>;

// ---------------------------------------------------------------------------------------------
// SSRF guard
// ---------------------------------------------------------------------------------------------

// Separate lists: BlockList matches IPv4 addresses against IPv4-compatible IPv6 rules such as `::/96`.
const BLOCKED_V4 = new BlockList();
const GLOBAL_UNICAST_V6 = new BlockList();
const BLOCKED_GLOBAL_V6 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], // "this" network / unspecified
  ["10.0.0.0", 8], // RFC 1918
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local / cloud metadata
  ["172.16.0.0", 12], // RFC 1918
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // RFC 1918
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved + broadcast
] as const) {
  BLOCKED_V4.addSubnet(network, prefix, "ipv4");
}
// For IPv6, allow only IANA Global Unicast (2000::/3) minus non-global allocations inside 2000::/3.
// This automatically rejects ::1, ::, ::ffff:0:0/96, RFC 2765 ::ffff:0:0:0/96, NAT64, ULA, link-local, SRv6, and multicast.
GLOBAL_UNICAST_V6.addSubnet("2000::", 3, "ipv6");
for (const [network, prefix] of [
  ["2001::", 32], // Teredo
  ["2001:2::", 48], // benchmarking (RFC 5180)
  ["2001:10::", 28], // ORCHID (RFC 4843)
  ["2001:20::", 28], // ORCHIDv2 (RFC 7343)
  ["2001:db8::", 32], // documentation (RFC 3849)
  ["2002::", 16], // 6to4 (can embed private IPv4)
  ["3fff::", 20], // documentation (RFC 9637)
] as const) {
  BLOCKED_GLOBAL_V6.addSubnet(network, prefix, "ipv6");
}

/** True when an IP literal is anything but a globally routable unicast address. Non-IPs are blocked. */
export function isBlockedAddress(address: string): boolean {
  if (address.includes("%")) return true;
  const family = isIP(address);
  if (family === 4) return BLOCKED_V4.check(address, "ipv4");
  if (family === 6) {
    const lower = address.toLowerCase();
    // Mapped/compatible forms written in dotted notation (`::ffff:127.0.0.1`) are always refused.
    if (lower.includes(".")) return true;
    return !GLOBAL_UNICAST_V6.check(lower, "ipv6") || BLOCKED_GLOBAL_V6.check(lower, "ipv6");
  }
  return true;
}

function bareHostname(url: URL): string {
  const host = url.hostname;
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

/** Parses and statically vets an outbound lead URL; returns `null` when it can never be sent. */
export function parseLeadTargetUrl(raw: string): URL | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2_048) return null;
  if (CONTROL_CHARS_RE.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return null;
  const host = bareHostname(url).toLowerCase().replace(/\.+$/, "");
  if (host.length === 0) return null;
  if (host === "localhost" || host.endsWith(".localhost")) return null;
  if (isIP(host) !== 0 && isBlockedAddress(host)) return null;
  url.hash = "";
  return url;
}

const defaultResolveHost: HostResolver = async (hostname) => {
  const records = await dnsLookup(hostname, { all: true, verbatim: true });
  return records.flatMap((record) =>
    record.family === 4 || record.family === 6
      ? [{ address: record.address, family: record.family }]
      : [],
  );
};

class DeadlineExceeded extends Error {}

/**
 * Transport failure from the pinned dispatcher. `retryable` is true ONLY when the failure happened strictly
 * before the TCP connection was established, so no request bytes can have reached the target.
 */
export class PinnedDispatchError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = "PinnedDispatchError";
    this.retryable = retryable;
  }
}

/** Real transport: `node:https` with the socket pinned to `address` while SNI and `Host` stay on the URL host. */
export const defaultPinnedDispatch: PinnedDispatch = (request) =>
  new Promise((resolve, reject) => {
    const host = bareHostname(request.url);
    const sniHost = host.replace(/\.+$/, "");
    let timedOut = false;
    let connected = false;
    // Defer via process.nextTick so synchronous connect(2) failures (e.g. ENETUNREACH on IPv4-only
    // containers) never throw out of tls.connect before req.on("error") is attached.
    const pinnedLookup: LookupFunction = (_hostname, options, callback) => {
      process.nextTick(() => {
        if (options.all) {
          callback(null, [{ address: request.address, family: request.family }]);
        } else {
          callback(null, request.address, request.family);
        }
      });
    };
    const req = httpsRequest({
      protocol: "https:",
      host,
      port: request.url.port === "" ? 443 : Number(request.url.port),
      path: `${request.url.pathname}${request.url.search}`,
      method: "POST",
      agent: false,
      rejectUnauthorized: true,
      lookup: pinnedLookup,
      family: request.family,
      ...(isIP(sniHost) === 0 && sniHost.length > 0 ? { servername: sniHost } : {}),
      timeout: request.timeoutMs,
      signal: request.signal,
      headers: {
        ...request.headers,
        host: request.url.host,
        "content-length": String(Buffer.byteLength(request.body, "utf8")),
      },
    });
    req.on("socket", (socket) => {
      // `connecting` is still false before tls.connect starts dialing (the pinned lookup is deferred), so
      // only a socket that is neither pending nor connecting counts as already connected.
      if (!socket.connecting && !socket.pending) {
        connected = true;
        return;
      }
      for (const event of ["connect", "secureConnect"] as const) {
        socket.once(event, () => {
          connected = true;
        });
      }
    });
    req.on("response", (res) => {
      const status = res.statusCode ?? 0;
      // The body is never read: redirects are not followed and nothing upstream is echoed.
      res.destroy();
      resolve({ status });
    });
    req.on("timeout", () => {
      timedOut = true;
      req.destroy(new DeadlineExceeded("timeout"));
    });
    req.on("error", (err) => {
      if (
        timedOut ||
        request.signal.aborted ||
        err instanceof DeadlineExceeded ||
        err.name === "AbortError"
      ) {
        reject(new DeadlineExceeded("timeout"));
        return;
      }
      reject(new PinnedDispatchError("network_error", !connected));
    });
    req.end(request.body);
  });

export interface PinnedHttpsSenderOptions {
  readonly resolveHost?: HostResolver | undefined;
  readonly dispatch?: PinnedDispatch | undefined;
  readonly timeoutMs?: number | undefined;
}

/**
 * The SSRF-guarded lead transport: `https:` only, every resolved A/AAAA record must be public, the socket is
 * pinned to verified addresses (no DNS rebinding between check and connect), `3xx` is a failure, and the whole
 * exchange is bounded by a hard timeout.
 */
export function createPinnedHttpsSender(options: PinnedHttpsSenderOptions = {}): PinnedHttpsSender {
  const resolveHost = options.resolveHost ?? defaultResolveHost;
  const dispatch = options.dispatch ?? defaultPinnedDispatch;
  const rawTimeout = options.timeoutMs ?? PROMO_LEAD_TIMEOUT_MS;
  const timeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.min(rawTimeout, PROMO_LEAD_TIMEOUT_MS)
      : PROMO_LEAD_TIMEOUT_MS;

  return async (request) => {
    const url = parseLeadTargetUrl(request.url);
    if (!url) return { ok: false, reason: "invalid_url" };
    const deadline = performance.now() + timeoutMs;
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new DeadlineExceeded());
        controller.abort();
      }, timeoutMs);
    });
    const attempt = async (): Promise<PinnedHttpsResult> => {
      const host = bareHostname(url);
      let addresses: readonly ResolvedAddress[];
      if (isIP(host) !== 0) {
        addresses = [{ address: host, family: isIP(host) === 6 ? 6 : 4 }];
      } else {
        try {
          addresses = await resolveHost(host);
        } catch {
          return { ok: false, reason: "dns_failed" };
        }
      }
      if (addresses.length === 0) return { ok: false, reason: "dns_failed" };
      if (addresses.some((record) => isBlockedAddress(record.address))) {
        return { ok: false, reason: "ssrf_blocked" };
      }
      for (const pinned of addresses) {
        const remaining = deadline - performance.now();
        if (controller.signal.aborted || remaining <= 0) return { ok: false, reason: "timeout" };
        try {
          const { status } = await dispatch({
            url,
            address: pinned.address,
            family: pinned.family,
            headers: request.headers,
            body: request.body,
            timeoutMs: Math.ceil(remaining),
            signal: controller.signal,
          });
          return status >= 200 && status < 300
            ? { ok: true, status }
            : { ok: false, reason: "upstream_status", status };
        } catch (error) {
          if (
            controller.signal.aborted ||
            error instanceof DeadlineExceeded ||
            (error instanceof Error && error.name === "AbortError")
          ) {
            return { ok: false, reason: "timeout" };
          }
          // Only a failure strictly before TCP connect may fall through to the next pre-verified public
          // address (e.g. IPv4 fallback when IPv6 is unreachable). After connect the POST may have been
          // delivered, so never retry it.
          if (!(error instanceof PinnedDispatchError && error.retryable)) {
            return { ok: false, reason: "network_error" };
          }
        }
      }
      return { ok: false, reason: "network_error" };
    };
    try {
      return await Promise.race([attempt(), expired]);
    } catch (error) {
      return { ok: false, reason: error instanceof DeadlineExceeded ? "timeout" : "network_error" };
    } finally {
      clearTimeout(timer);
    }
  };
}

// ---------------------------------------------------------------------------------------------
// Route
// ---------------------------------------------------------------------------------------------

export interface PromoLeadsDeps {
  readonly pool: ApiDeps["pool"];
  readonly resolveStorefrontSession?: ApiDeps["resolveStorefrontSession"];
  /** Maps `leadCapture.campaignsWebhookSlotRef` to the merchant's campaigns/ESP endpoint and signing key. */
  readonly resolveLeadWebhookTarget?: PromoLeadTargetResolver | undefined;
  /** Defaults to `createPinnedHttpsSender()`. */
  readonly sendLead?: PinnedHttpsSender | undefined;
  readonly now?: (() => Date) | undefined;
}

interface PlacementRow {
  readonly key: string;
  readonly kind: string;
  readonly enabled: boolean;
  readonly config_json: Record<string, unknown>;
}

const NO_STORE = { "cache-control": "private, no-store" } as const;

/** Mounted under `/v1/promos`: `POST /v1/promos/leads`. Lead PII is relayed, never stored, logged, or echoed. */
export function promoLeadsRoutes(deps: PromoLeadsDeps) {
  const app = new Hono();
  const sendLead = deps.sendLead ?? createPinnedHttpsSender();
  const now = (): Date => deps.now?.() ?? new Date();

  app.post(
    "/leads",
    bodyLimit({
      maxSize: MAX_PROMO_LEAD_BODY_BYTES,
      onError: (c) => c.json({ error: "payload_too_large" }, 413, NO_STORE),
    }),
    async (c) => {
      // Fail closed unless an explicit storefront session resolver authenticates the caller.
      if (!deps.resolveStorefrontSession) return c.json({ error: "unauthorized" }, 401, NO_STORE);
      const headers = [c.req.header("x-tenant-id"), c.req.header("x-archway-tenant-id")].filter(
        (id): id is string => id !== undefined,
      );
      const session = await deps.resolveStorefrontSession(c.req.raw);
      const tenant = TenantIdSchema.safeParse(session?.tenantId);
      if (!tenant.success) return c.json({ error: "unauthorized" }, 401, NO_STORE);
      const tenantId = tenant.data;
      if (headers.some((id) => id.toLowerCase() !== tenantId)) {
        return c.json({ error: "forbidden" }, 403, NO_STORE);
      }

      const raw = parseJsonBody(await c.req.text());
      const parsed = PromoLeadCaptureRequestSchema.safeParse(raw.ok ? raw.value : null);
      // Zod issues can quote input values; never echo them.
      if (!parsed.success) return c.json({ error: "invalid_request" }, 400, NO_STORE);
      const lead = parsed.data;

      const row = await withTenantTransaction(
        deps.pool,
        tenantId,
        async (client) => {
          const res = await client.query<PlacementRow>(
            `select p.key, p.kind, p.enabled, p.config_json
             from convert.promo_placements p
             join convert.tenants t using (tenant_id)
             where p.tenant_id = $1
               and t.status = 'active'
               and p.key = $2
               and p.kind = 'promo_overlay'
               and p.enabled
             limit 1`,
            [tenantId, lead.promoKey],
          );
          return res.rows[0] ?? null;
        },
        { readOnly: true, statementTimeoutMs: 1000 },
      );
      const placement = row
        ? PromoPlacementSchema.safeParse({
            ...row.config_json,
            key: row.key,
            kind: row.kind,
            enabled: row.enabled,
          })
        : null;
      const capture =
        placement?.success && placement.data.kind === "promo_overlay" && placement.data.enabled
          ? placement.data.leadCapture
          : undefined;
      const slotRef = capture?.campaignsWebhookSlotRef;
      const channelsAllowed =
        capture !== undefined &&
        (lead.email === undefined || capture.channels.includes("email")) &&
        (lead.phone === undefined || capture.channels.includes("sms"));
      if (!capture || slotRef === undefined || !channelsAllowed) {
        return c.json({ error: "promo_not_found" }, 404, NO_STORE);
      }

      let target: PromoLeadWebhookTarget | null = null;
      try {
        target = deps.resolveLeadWebhookTarget
          ? await deps.resolveLeadWebhookTarget({ tenantId, slotRef })
          : null;
      } catch {
        target = null;
      }
      if (
        !target ||
        typeof target.url !== "string" ||
        !target.secret ||
        typeof target.secret.reveal !== "function" ||
        !isStrongSecret(target.secret)
      ) {
        return c.json({ error: "lead_sink_unavailable" }, 503, NO_STORE);
      }

      const occurredAt = now();
      const body = JSON.stringify({
        contract: PROMO_LEAD_CONTRACT,
        tenantId,
        promoKey: lead.promoKey,
        occurredAt: occurredAt.toISOString(),
        lead: {
          ...(lead.email !== undefined ? { email: lead.email } : {}),
          ...(lead.phone !== undefined ? { phone: lead.phone } : {}),
        },
        consent: {
          granted: true,
          ...(lead.consentTextVersion !== undefined
            ? { textVersion: lead.consentTextVersion }
            : {}),
        },
        ...(lead.sourceUrl !== undefined ? { sourceUrl: lead.sourceUrl } : {}),
        ...(lead.utm !== undefined ? { utm: lead.utm } : {}),
      });
      const timestamp = String(Math.floor(occurredAt.getTime() / 1000));

      let result: PinnedHttpsResult;
      try {
        result = await sendLead({
          url: target.url,
          headers: {
            "content-type": "application/json",
            "user-agent": "archway-convert-lead-relay/1",
            [TIMESTAMP_HEADER]: timestamp,
            [SIGNATURE_HEADER]: signPayload(target.secret, body, timestamp),
          },
          body,
        });
      } catch {
        result = { ok: false, reason: "network_error" };
      }
      if (!result.ok) return c.json({ error: "lead_sink_failed" }, 502, NO_STORE);
      return c.json({ accepted: true, promoKey: lead.promoKey }, 202, NO_STORE);
    },
  );
  return app;
}
