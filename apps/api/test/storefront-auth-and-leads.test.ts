import { createHmac } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import { applyProfile } from "@archwayai/convert-config";
import { Secret } from "@archwayai/convert-host";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { submitLeadCapture } from "../../../packages/sdk/dist/core/index.js";
import {
  createPinnedHttpsSender,
  defaultPinnedDispatch,
  isBlockedAddress,
  PinnedDispatchError,
  PROMO_LEAD_CONTRACT,
  PromoLeadCaptureRequestSchema,
  promoLeadsRoutes,
  type PinnedDispatchRequest,
  type PinnedHttpsRequest,
  type PinnedHttpsResult,
  type PromoLeadWebhookTarget,
} from "../src/routes/promo-leads.ts";
import { serveApi, type RunningServer } from "../src/server.ts";
import { verifySignature } from "../src/signature.ts";
import {
  createSignedStorefrontSessionResolver,
  MAX_STOREFRONT_TOKEN_TTL_SECONDS,
  signStorefrontSessionToken,
  STOREFRONT_TOKEN_HEADER,
  verifyStorefrontSessionToken,
} from "../src/storefront-auth.ts";
import { createHarness, loadPilotProfile, type Harness } from "./support/harness.ts";

const SESSION_SECRET = new Secret("storefront-session-secret-for-tests-0123456789");
const WEBHOOK_SECRET = new Secret("campaigns-webhook-secret-for-tests-0123456789");
const WEBHOOK_URL = "https://campaigns.example.com/v1/leads/inbound";
const SLOT_OK = "slot:campaigns/primary";
const SLOT_UNCONFIGURED = "slot:campaigns/unconfigured";
const SLOT_WEAK = "slot:campaigns/weak";

const EMAIL = "lead.capture+w6a@example.com";
const PHONE = "+1 (415) 555-0100";

const overlay = (key: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  key,
  kind: "promo_overlay",
  enabled: true,
  heading: "Unlock 15% Off",
  ctaLabel: "Claim offer",
  triggers: [{ type: "dwell_seconds", minSeconds: 5 }],
  ...extra,
});

const REWARD = { couponCode: "GATED15", label: "15% off your first order", autoApply: true };
const OPEN_REWARD = { couponCode: "OPEN10" };

const leadCapture = (slotRef: string, channels: string[] = ["email"]): Record<string, unknown> => ({
  channels,
  consentRequired: true,
  consentText: "I agree to receive marketing messages.",
  submitLabel: "Subscribe",
  campaignsWebhookSlotRef: slotRef,
});

const offersBody = {
  rulesetId: "rs_cart_gift_wrap",
  context: {
    cart: {
      currencyCode: "USD",
      subtotalCents: 100,
      lines: [{ lineId: "a", productId: "p", variantId: "v", quantity: 1, unitPriceCents: 100 }],
    },
  },
};

function mint(tenantId: string, init: { ttlSeconds?: number; now?: Date } = {}): string {
  return signStorefrontSessionToken(SESSION_SECRET, { tenantId, ...init });
}

function tamper(token: string): string {
  const last = token.at(-1) === "0" ? "1" : "0";
  return `${token.slice(0, -1)}${last}`;
}

const requestWith = (headers: Record<string, string>) => new Request("http://x/", { headers });

function fakeSender(addresses: string[], status = 204) {
  const calls: PinnedDispatchRequest[] = [];
  const send = createPinnedHttpsSender({
    resolveHost: async () =>
      addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })),
    dispatch: async (req) => {
      calls.push(req);
      return { status };
    },
  });
  return { send, calls };
}

const lead = (extra: Record<string, unknown> = {}) => ({
  promoKey: "overlay_welcome",
  email: EMAIL,
  consentGranted: true,
  ...extra,
});

describe("signed storefront session tokens", () => {
  const tenantId = "0195f6a8-3c1e-7d2a-9b4f-1a2b3c4d5e6f";

  it("round-trips canonical claims and enforces bounds", () => {
    const now = new Date("2026-12-17T12:00:00Z");
    const token = signStorefrontSessionToken(SESSION_SECRET, {
      tenantId: tenantId.toUpperCase(),
      ttlSeconds: 600,
      subjectToken: "visitor_1",
      now,
    });
    expect(token).toMatch(/^v1\.[A-Za-z0-9_-]+\.[0-9a-f]{64}$/);
    expect(verifyStorefrontSessionToken(SESSION_SECRET, token, now)).toEqual({
      ok: true,
      claims: {
        tenantId,
        iat: now.getTime() / 1000,
        exp: now.getTime() / 1000 + 600,
        sub: "visitor_1",
      },
    });
    // Expired at exactly exp, and refused when minted too far in the future.
    expect(
      verifyStorefrontSessionToken(SESSION_SECRET, token, new Date(now.getTime() + 600_000)),
    ).toEqual({ ok: false, reason: "expired" });
    expect(
      verifyStorefrontSessionToken(SESSION_SECRET, token, new Date(now.getTime() - 61_000)),
    ).toEqual({ ok: false, reason: "expired" });
    expect(
      verifyStorefrontSessionToken(SESSION_SECRET, token, new Date(now.getTime() - 60_000)).ok,
    ).toBe(true);
  });

  it("rejects tampered, foreign-key, and malformed tokens", () => {
    const now = new Date();
    const token = mint(tenantId, { now });
    expect(verifyStorefrontSessionToken(SESSION_SECRET, tamper(token), now)).toEqual({
      ok: false,
      reason: "invalid_signature",
    });
    expect(
      verifyStorefrontSessionToken(new Secret("another-session-secret-0123456789"), token, now),
    ).toEqual({ ok: false, reason: "invalid_signature" });
    for (const bad of [
      "",
      "v1",
      "v1..",
      `v2${token.slice(2)}`,
      `${token}.x`,
      token.toUpperCase(),
    ]) {
      expect(verifyStorefrontSessionToken(SESSION_SECRET, bad, now)).toEqual({
        ok: false,
        reason: "malformed",
      });
    }
  });

  it("refuses to mint with a weak secret, a non-UUID tenant, or an out-of-range TTL", () => {
    expect(() => signStorefrontSessionToken(new Secret("short"), { tenantId })).toThrow();
    expect(() => signStorefrontSessionToken(SESSION_SECRET, { tenantId: "not-a-uuid" })).toThrow();
    for (const ttlSeconds of [0, -1, MAX_STOREFRONT_TOKEN_TTL_SECONDS + 1, 1.5]) {
      expect(() => signStorefrontSessionToken(SESSION_SECRET, { tenantId, ttlSeconds })).toThrow(
        RangeError,
      );
    }
    expect(() =>
      signStorefrontSessionToken(SESSION_SECRET, { tenantId, subjectToken: "a\u0000b" }),
    ).toThrow();
    expect(() => createSignedStorefrontSessionResolver({ secret: new Secret("short") })).toThrow();
  });

  it("supports rotated storefront signing keys via previousSecrets and rejects weak rotated keys", () => {
    const previous = new Secret("previous-storefront-session-secret-0123456789");
    const foreign = new Secret("foreign-storefront-session-secret-0123456789");
    const now = new Date("2026-12-17T12:00:00Z");
    const oldToken = signStorefrontSessionToken(previous, { tenantId, now });
    const newToken = signStorefrontSessionToken(SESSION_SECRET, { tenantId, now });
    const badToken = signStorefrontSessionToken(foreign, { tenantId, now });

    expect(verifyStorefrontSessionToken([SESSION_SECRET, previous], oldToken, now).ok).toBe(true);
    expect(verifyStorefrontSessionToken([SESSION_SECRET, previous], newToken, now).ok).toBe(true);
    expect(verifyStorefrontSessionToken([SESSION_SECRET, previous], badToken, now)).toEqual({
      ok: false,
      reason: "invalid_signature",
    });

    const resolve = createSignedStorefrontSessionResolver({
      secret: SESSION_SECRET,
      previousSecrets: [previous],
      now: () => now,
    });
    expect(resolve(requestWith({ authorization: `Bearer ${oldToken}` }))).toEqual({ tenantId });
    expect(resolve(requestWith({ authorization: `Bearer ${newToken}` }))).toEqual({ tenantId });
    expect(resolve(requestWith({ authorization: `Bearer ${badToken}` }))).toBeNull();
    expect(() =>
      createSignedStorefrontSessionResolver({
        secret: SESSION_SECRET,
        previousSecrets: [new Secret("short")],
      }),
    ).toThrow();
    expect(() =>
      signStorefrontSessionToken(SESSION_SECRET, { tenantId, now: new Date(-1000) }),
    ).toThrow(RangeError);
  });

  it("resolver fails closed when the bearer and storefront-token header disagree", () => {
    const resolve = createSignedStorefrontSessionResolver({ secret: SESSION_SECRET });
    const token = mint(tenantId);
    const other = mint("0195f6a8-3c1e-7d2a-9b4f-000000000000");
    expect(resolve(requestWith({ authorization: `Bearer ${token}` }))).toEqual({ tenantId });
    expect(resolve(requestWith({ [STOREFRONT_TOKEN_HEADER]: token }))).toEqual({ tenantId });
    expect(
      resolve(requestWith({ authorization: `Bearer ${token}`, [STOREFRONT_TOKEN_HEADER]: token })),
    ).toEqual({ tenantId });
    expect(
      resolve(requestWith({ authorization: `Bearer ${token}`, [STOREFRONT_TOKEN_HEADER]: other })),
    ).toBeNull();
    expect(resolve(requestWith({}))).toBeNull();
    expect(resolve(requestWith({ authorization: `Basic ${token}` }))).toBeNull();
  });
});

describe("storefront token binding (M-8)", () => {
  const tenantId = "0195f6a8-3c1e-7d2a-9b4f-1a2b3c4d5e6f";
  const resolve = createSignedStorefrontSessionResolver({ secret: SESSION_SECRET });

  it("accepts only an exact `Bearer <token>` with one ASCII space", () => {
    const token = mint(tenantId);
    expect(resolve(requestWith({ authorization: `Bearer ${token}` }))).toEqual({ tenantId });
    for (const authorization of [
      `bearer ${token}`,
      `BEARER ${token}`,
      `Bearer  ${token}`,
      `Bearer\t${token}`,
      `Bearer ${token}\u00a0`,
    ]) {
      expect(resolve(requestWith({ authorization })), authorization).toBeNull();
    }
  });

  it("refuses a bearer that arrives alongside an HMAC signature header", () => {
    const token = mint(tenantId);
    expect(
      resolve(
        requestWith({
          authorization: `Bearer ${token}`,
          "x-archway-signature": `v1=${"0".repeat(64)}`,
        }),
      ),
    ).toBeNull();
  });

  it("exposes the verified `sub` as the session subject", () => {
    const token = signStorefrontSessionToken(SESSION_SECRET, {
      tenantId,
      subjectToken: "cart-123",
    });
    expect(resolve(requestWith({ authorization: `Bearer ${token}` }))).toEqual({
      tenantId,
      subject: "cart-123",
    });
  });

  it("accepts a storefront scope or purpose and refuses any other audience", () => {
    const now = new Date();
    const scoped = signStorefrontSessionToken(SESSION_SECRET, { tenantId, scoped: true, now });
    const check = verifyStorefrontSessionToken(SESSION_SECRET, scoped, now);
    expect(check).toMatchObject({ ok: true, claims: { scope: "storefront" } });
    const forge = (claims: Record<string, unknown>) => {
      const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
      const input = `v1.${payload}`;
      return `${input}.${createHmac("sha256", SESSION_SECRET.reveal()).update(input).digest("hex")}`;
    };
    const iat = Math.floor(now.getTime() / 1000);
    const base = { tenantId, iat, exp: iat + 60 };
    expect(
      verifyStorefrontSessionToken(SESSION_SECRET, forge({ ...base, purpose: "storefront" }), now)
        .ok,
    ).toBe(true);
    for (const claims of [
      { ...base, scope: "admin" },
      { ...base, purpose: "post_purchase" },
      { ...base, scope: ["storefront"] },
    ]) {
      expect(verifyStorefrontSessionToken(SESSION_SECRET, forge(claims), now)).toEqual({
        ok: false,
        reason: "malformed",
      });
    }
  });
});

describe("PromoLeadCaptureRequestSchema", () => {
  it("requires explicit consent and at least one channel", () => {
    const ok = { promoKey: "overlay_welcome", email: ` ${EMAIL} `, consentGranted: true };
    expect(PromoLeadCaptureRequestSchema.parse(ok).email).toBe(EMAIL);
    expect(PromoLeadCaptureRequestSchema.safeParse({ ...ok, consentGranted: false }).success).toBe(
      false,
    );
    expect(
      PromoLeadCaptureRequestSchema.safeParse({ promoKey: "overlay_welcome", consentGranted: true })
        .success,
    ).toBe(false);
    expect(PromoLeadCaptureRequestSchema.safeParse({ ...ok, extra: 1 }).success).toBe(false);
    expect(PromoLeadCaptureRequestSchema.safeParse({ ...ok, email: "nope" }).success).toBe(false);
    expect(
      PromoLeadCaptureRequestSchema.safeParse({ ...ok, sourceUrl: "http://shop.example.com/" })
        .success,
    ).toBe(false);
    expect(
      PromoLeadCaptureRequestSchema.safeParse({ ...ok, sourceUrl: "//evil.example" }).success,
    ).toBe(false);
    const utm = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`k${i}`, "v"]));
    expect(PromoLeadCaptureRequestSchema.safeParse({ ...ok, utm }).success).toBe(false);
    expect(
      PromoLeadCaptureRequestSchema.safeParse({ ...ok, email: undefined, phone: PHONE }).success,
    ).toBe(true);
    // Valid promo_overlay keys may include dots and leading underscores (matching PromoPlacementSchema).
    expect(
      PromoLeadCaptureRequestSchema.safeParse({ ...ok, promoKey: "_overlay.welcome.v1" }).success,
    ).toBe(true);
    // Phone rejects embedded control/newline chars and non-phone punctuation-only strings.
    for (const badPhone of ["1\r\n\t0000000", "1------", "12345", "+12345678901234567"]) {
      expect(
        PromoLeadCaptureRequestSchema.safeParse({ ...ok, email: undefined, phone: badPhone })
          .success,
        badPhone,
      ).toBe(false);
    }
    // UTM rejects prototype keys.
    for (const key of ["constructor", "prototype"]) {
      expect(
        PromoLeadCaptureRequestSchema.safeParse({ ...ok, utm: { [key]: "bad" } }).success,
        key,
      ).toBe(false);
    }
    expect(
      PromoLeadCaptureRequestSchema.safeParse({
        ...ok,
        utm: JSON.parse('{"__proto__":"bad"}') as Record<string, string>,
      }).success,
    ).toBe(false);
  });
});

async function sendWithFirstFailure(failure: () => Error, request: PinnedHttpsRequest) {
  const tried: string[] = [];
  const send = createPinnedHttpsSender({
    resolveHost: async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "93.184.216.35", family: 4 },
    ],
    dispatch: async (req) => {
      tried.push(req.address);
      if (req.address === "93.184.216.34") throw failure();
      return { status: 204 };
    },
  });
  return { result: await send(request), tried };
}

describe("SSRF-guarded pinned HTTPS sender", () => {
  const request: PinnedHttpsRequest = { url: WEBHOOK_URL, headers: {}, body: "{}" };
  const privateIps = [
    "127.0.0.1",
    "169.254.169.254",
    "10.0.0.1",
    "172.16.5.4",
    "192.168.1.1",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "::1",
    "::",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "ff02::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:8.8.8.8",
    "::ffff:0:127.0.0.1",
    "::ffff:0:7f00:1",
    "2001:2::1",
    "2001:10::1",
    "2001:20::1",
    "3fff::1",
    "5f00::1",
    "fe00::1",
  ];

  it("classifies private, reserved, and mapped addresses as blocked", () => {
    for (const ip of privateIps) expect(isBlockedAddress(ip), ip).toBe(true);
    for (const ip of ["93.184.216.34", "8.8.8.8", "2606:4700:4700::1111"]) {
      expect(isBlockedAddress(ip), ip).toBe(false);
    }
    expect(isBlockedAddress("fe80::1%en0")).toBe(true);
    expect(isBlockedAddress("not-an-ip")).toBe(true);
  });

  it("refuses non-https, credentialed, localhost, and private IP-literal URLs without dispatching", async () => {
    const { send, calls } = fakeSender(["93.184.216.34"]);
    for (const url of [
      "http://campaigns.example.com/hook",
      "ftp://campaigns.example.com/hook",
      "https://user:pass@campaigns.example.com/hook",
      "https://localhost/hook",
      "https://127.0.0.1/hook",
      "https://169.254.169.254/latest/meta-data",
      "https://10.0.0.1/hook",
      "https://100.64.0.1/hook",
      "https://[::1]/hook",
      "https://[fc00::1]/hook",
      "https://[::ffff:127.0.0.1]/hook",
      "https://[::ffff:0:127.0.0.1]/hook",
      "https://0177.0.0.1/hook",
      "https://0x7f000001/hook",
      "https://2130706433/hook",
      "https://localhost../hook",
      "https://sub.localhost/hook",
      "not a url",
    ]) {
      expect(await send({ ...request, url }), url).toEqual({ ok: false, reason: "invalid_url" });
    }
    expect(calls).toHaveLength(0);
  });

  it("refuses hostnames resolving to ANY private address (DNS rebinding guard)", async () => {
    for (const ip of privateIps) {
      const { send, calls } = fakeSender([ip]);
      expect(await send(request), ip).toEqual({ ok: false, reason: "ssrf_blocked" });
      expect(calls).toHaveLength(0);
    }
    const mixed = fakeSender(["93.184.216.34", "10.0.0.1"]);
    expect(await mixed.send(request)).toEqual({ ok: false, reason: "ssrf_blocked" });
    expect(mixed.calls).toHaveLength(0);
    const empty = fakeSender([]);
    expect(await empty.send(request)).toEqual({ ok: false, reason: "dns_failed" });
  });

  it("pins the socket to the verified public address and keeps the URL host for SNI/Host", async () => {
    const { send, calls } = fakeSender(["93.184.216.34", "93.184.216.35"]);
    expect(await send(request)).toEqual({ ok: true, status: 204 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.address).toBe("93.184.216.34");
    expect(calls[0]!.family).toBe(4);
    expect(calls[0]!.url.hostname).toBe("campaigns.example.com");
    expect(calls[0]!.timeoutMs).toBeLessThanOrEqual(5_000);
  });

  it("treats 3xx redirects and non-2xx as upstream failures and never follows them", async () => {
    for (const status of [301, 302, 307, 308, 400, 500]) {
      const { send, calls } = fakeSender(["93.184.216.34"], status);
      expect(await send(request)).toEqual({ ok: false, reason: "upstream_status", status });
      expect(calls).toHaveLength(1);
    }
  });

  it("does not start a delivery when DNS finishes after the deadline", async () => {
    type DnsResult = { address: string; family: 4 }[];
    let finishLookup!: (records: DnsResult) => void;
    const dns = new Promise<DnsResult>((resolve) => {
      finishLookup = resolve;
    });
    let calls = 0;
    const send = createPinnedHttpsSender({
      resolveHost: () => dns,
      dispatch: async () => {
        calls++;
        return { status: 204 };
      },
      timeoutMs: 10,
    });
    expect(await send(request)).toEqual({ ok: false, reason: "timeout" });
    finishLookup([{ address: "93.184.216.34", family: 4 }]);
    await dns;
    expect(calls).toBe(0);
  });

  it("aborts an in-flight dispatch at the hard timeout", async () => {
    const signals: AbortSignal[] = [];
    const send = createPinnedHttpsSender({
      resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
      dispatch: ({ signal }) => {
        signals.push(signal);
        return new Promise(() => {});
      },
      timeoutMs: 50,
    });
    expect(await send(request)).toEqual({ ok: false, reason: "timeout" });
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
  });

  it("falls back to the next verified public address on network failure without crashing on sync connect errors", async () => {
    const tried: string[] = [];
    const send = createPinnedHttpsSender({
      resolveHost: async () => [
        { address: "2606:4700:4700::1111", family: 6 },
        { address: "93.184.216.34", family: 4 },
      ],
      dispatch: async (req) => {
        tried.push(req.address);
        if (req.family === 6) throw new PinnedDispatchError("network_error", true);
        return { status: 204 };
      },
    });
    expect(await send(request)).toEqual({ ok: true, status: 204 });
    expect(tried).toEqual(["2606:4700:4700::1111", "93.184.216.34"]);

    // Deferred pinnedLookup prevents unhandled EventEmitter crashes on synchronous connect(2) failures
    // (for example, unreachable IPv6 or mismatched address/family).
    await expect(
      defaultPinnedDispatch({
        url: new URL("https://leads.unresolvable.invalid/hook"),
        address: "127.0.0.1",
        family: 6,
        headers: { "content-type": "application/json" },
        body: "{}",
        timeoutMs: 500,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("network_error");
  });

  it("classifies socket idle timeout inside defaultPinnedDispatch as timeout", async () => {
    const sockets = new Set<Socket>();
    const server: Server = createServer((socket) => {
      sockets.add(socket);
      // Accept TCP connection and stall silently to trigger socket idle timeout.
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    try {
      const send = createPinnedHttpsSender({
        resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
        dispatch: (req) =>
          defaultPinnedDispatch({
            ...req,
            url: new URL(`https://leads.unresolvable.invalid:${address.port}/hook`),
            address: "127.0.0.1",
            family: 4,
            timeoutMs: 40,
          }),
        timeoutMs: 1_000,
      });
      expect(await send(request)).toEqual({ ok: false, reason: "timeout" });
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("falls through a real pre-connect failure to the second address and reaches the real target with SNI", async () => {
    const hellos: Buffer[] = [];
    const sockets = new Set<Socket>();
    const server: Server = createServer((socket) => {
      sockets.add(socket);
      socket.once("data", (chunk) => {
        hellos.push(chunk);
        socket.destroy();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    const tried: string[] = [];
    try {
      const send = createPinnedHttpsSender({
        resolveHost: async () => [
          { address: "93.184.216.34", family: 6 },
          { address: "93.184.216.35", family: 4 },
        ],
        // Public addresses are rewritten to loopback for the real transport; #1 has a mismatched family so
        // it fails strictly before any TCP connection exists.
        dispatch: (req) => {
          tried.push(req.address);
          return defaultPinnedDispatch({
            ...req,
            url: new URL(`https://leads.unresolvable.invalid:${address.port}/hook`),
            address: "127.0.0.1",
          });
        },
        timeoutMs: 3_000,
      });
      // Second address connects, then the server drops the TLS handshake: a post-connect failure.
      expect(await send(request)).toEqual({ ok: false, reason: "network_error" });
      expect(tried).toEqual(["93.184.216.34", "93.184.216.35"]);
      expect(hellos).toHaveLength(1);
      expect(hellos[0]!.includes(Buffer.from("leads.unresolvable.invalid"))).toBe(true);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("never retries the next address after a real post-connect failure", async () => {
    let connections = 0;
    const sockets = new Set<Socket>();
    const server: Server = createServer((socket) => {
      connections++;
      sockets.add(socket);
      socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    const tried: string[] = [];
    try {
      const send = createPinnedHttpsSender({
        resolveHost: async () => [
          { address: "93.184.216.34", family: 4 },
          { address: "93.184.216.35", family: 4 },
        ],
        dispatch: (req) => {
          tried.push(req.address);
          return defaultPinnedDispatch({
            ...req,
            url: new URL(`https://leads.unresolvable.invalid:${address.port}/hook`),
            address: "127.0.0.1",
          });
        },
        timeoutMs: 3_000,
      });
      expect(await send(request)).toEqual({ ok: false, reason: "network_error" });
      expect(tried).toEqual(["93.184.216.34"]);
      expect(connections).toBe(1);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("only retries PinnedDispatchError failures flagged retryable", async () => {
    expect(
      await sendWithFirstFailure(() => new PinnedDispatchError("network_error", true), request),
    ).toEqual({
      result: { ok: true, status: 204 },
      tried: ["93.184.216.34", "93.184.216.35"],
    });
    for (const failure of [
      () => new PinnedDispatchError("network_error", false),
      () => new Error("network_error"),
    ]) {
      expect(await sendWithFirstFailure(failure, request)).toEqual({
        result: { ok: false, reason: "network_error" },
        tried: ["93.184.216.34"],
      });
    }
  });

  it("default transport connects to the pinned IP while sending the URL hostname as SNI", async () => {
    let hello: Buffer | null = null;
    const sockets = new Set<Socket>();
    const server: Server = createServer((socket) => {
      sockets.add(socket);
      socket.once("data", (chunk) => {
        hello = chunk;
        socket.destroy();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    try {
      await expect(
        defaultPinnedDispatch({
          url: new URL(`https://leads.unresolvable.invalid:${address.port}/hook`),
          address: "127.0.0.1",
          family: 4,
          headers: { "content-type": "application/json" },
          body: "{}",
          timeoutMs: 2_000,
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow();
      expect(hello).not.toBeNull();
      expect(hello!.includes(Buffer.from("leads.unresolvable.invalid"))).toBe(true);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("storefront session auth + POST /v1/promos/leads on PG18 FORCE RLS", () => {
  let h: Harness;
  let server: RunningServer;
  let origin: string;
  let tenantA: string;
  let tenantB: string;
  let pausedTenant: string;
  const sent: PinnedHttpsRequest[] = [];
  let nextResult: PinnedHttpsResult = { ok: true, status: 202 };
  const targets = new Map<string, PromoLeadWebhookTarget>([
    [SLOT_OK, { url: WEBHOOK_URL, secret: WEBHOOK_SECRET }],
    [SLOT_WEAK, { url: WEBHOOK_URL, secret: new Secret("weak") }],
  ]);
  const resolver = createSignedStorefrontSessionResolver({ secret: SESSION_SECRET });

  async function applyPromos(tenantId: string, promoPlacements: unknown[]): Promise<void> {
    await applyProfile(
      h.db.pool,
      tenantId,
      { ...loadPilotProfile(), promoPlacements },
      { expectedVersion: 0, actor: "test-operator" },
    );
  }

  function post(path: string, headers: Record<string, string>, body: unknown): Promise<Response> {
    return fetch(`${origin}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  }

  beforeAll(async () => {
    h = await createHarness({
      resolveStorefrontSession: resolver,
      resolveLeadWebhookTarget: ({ slotRef }) => targets.get(slotRef) ?? null,
      sendLead: async (req) => {
        sent.push(req);
        return nextResult;
      },
    });
    server = await serveApi(h.app, { hostname: "127.0.0.1", port: 0 });
    origin = `http://127.0.0.1:${server.port}`;

    tenantA = await h.provisionTenant("96101", false);
    tenantB = await h.provisionTenant("96102", false);
    pausedTenant = await h.provisionTenant("96103", false);

    await applyPromos(tenantA, [
      overlay("overlay_welcome", { leadCapture: leadCapture(SLOT_OK) }),
      overlay("_overlay.welcome.v1", { leadCapture: leadCapture(SLOT_OK) }),
      overlay("overlay_sms", { leadCapture: leadCapture(SLOT_OK, ["email", "sms"]) }),
      overlay("overlay_unconfigured", { leadCapture: leadCapture(SLOT_UNCONFIGURED) }),
      overlay("overlay_weak", { leadCapture: leadCapture(SLOT_WEAK) }),
      overlay("overlay_disabled", { enabled: false, leadCapture: leadCapture(SLOT_OK) }),
      overlay("overlay_no_capture"),
      overlay("overlay_reward", { leadCapture: leadCapture(SLOT_OK), incentive: REWARD }),
      overlay("overlay_open_reward", { incentive: OPEN_REWARD }),
      {
        key: "bar_free_ship",
        kind: "promo_bar",
        enabled: true,
        ctaLabel: "Shop",
        messages: ["Hi"],
      },
    ]);
    await applyPromos(tenantB, [
      overlay("overlay_tenant_b", { leadCapture: leadCapture(SLOT_OK) }),
    ]);
    await applyPromos(pausedTenant, [
      overlay("overlay_welcome", { leadCapture: leadCapture(SLOT_OK) }),
    ]);
    await h.db.pool.query("update convert.tenants set status = 'paused' where workspace_id = $1", [
      pausedTenant,
    ]);
  });

  afterAll(async () => {
    await server.close();
    await h.db.drop();
  });

  beforeEach(() => {
    sent.length = 0;
    nextResult = { ok: true, status: 202 };
  });

  const endpoints = [
    { path: "/v1/offers", body: offersBody, ok: 200 },
    { path: "/v1/promos", body: {}, ok: 200 },
    { path: "/v1/promos/leads", body: lead(), ok: 202 },
  ] as const;

  for (const endpoint of endpoints) {
    it(`authenticates ${endpoint.path} with signed storefront tokens and fails closed`, async () => {
      const token = mint(tenantA);
      const bearer = await post(endpoint.path, { authorization: `Bearer ${token}` }, endpoint.body);
      expect(bearer.status).toBe(endpoint.ok);
      const header = await post(
        endpoint.path,
        { [STOREFRONT_TOKEN_HEADER]: token, "x-tenant-id": tenantA },
        endpoint.body,
      );
      expect(header.status).toBe(endpoint.ok);

      const expired = mint(tenantA, { ttlSeconds: 60, now: new Date(Date.now() - 3_600_000) });
      const cases: Array<[Record<string, string>, number]> = [
        [{}, 401],
        [{ authorization: `Bearer ${expired}` }, 401],
        [{ authorization: `Bearer ${tamper(token)}` }, 401],
        [{ [STOREFRONT_TOKEN_HEADER]: tamper(token) }, 401],
        [{ authorization: `Bearer ${token}`, [STOREFRONT_TOKEN_HEADER]: mint(tenantB) }, 401],
        [{ authorization: `Bearer ${token}`, "x-tenant-id": tenantB }, 403],
        [{ authorization: `Bearer ${token}`, "x-archway-tenant-id": tenantB }, 403],
      ];
      for (const [headers, status] of cases) {
        const res = await post(endpoint.path, headers, endpoint.body);
        expect(res.status, JSON.stringify(Object.keys(headers))).toBe(status);
      }
    });
  }

  it("withholds a lead-gated coupon from POST /v1/promos and delivers it after a relayed lead", async () => {
    const auth = { authorization: `Bearer ${mint(tenantA)}`, "x-archway-tenant-id": tenantA };
    const promos = await post("/v1/promos", auth, {});
    expect(promos.status).toBe(200);
    const text = await promos.text();
    expect(text).not.toContain("GATED15");
    const byKey = new Map(
      (JSON.parse(text) as { promos: { config: Record<string, unknown> }[] }).promos.map((p) => [
        p.config["key"],
        p.config,
      ]),
    );
    expect(byKey.get("overlay_reward")).toMatchObject({ leadCapture: expect.any(Object) });
    expect(byKey.get("overlay_reward")).not.toHaveProperty("incentive");
    expect(byKey.get("overlay_open_reward")).toMatchObject({ incentive: OPEN_REWARD });

    nextResult = { ok: false, reason: "upstream_status", status: 500 } as PinnedHttpsResult;
    const failed = await post("/v1/promos/leads", auth, lead({ promoKey: "overlay_reward" }));
    expect(failed.status).toBe(502);
    expect(await failed.text()).not.toContain("GATED15");

    nextResult = { ok: true, status: 202 };
    const accepted = await post("/v1/promos/leads", auth, lead({ promoKey: "overlay_reward" }));
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toEqual({
      accepted: true,
      promoKey: "overlay_reward",
      incentive: REWARD,
    });
    expect(sent).toHaveLength(2);
    expect(sent[1]!.body).not.toContain("GATED15");

    // The response is what @archwayai/convert-sdk's submitLeadCapture reveals as the reward.
    const reward = await submitLeadCapture(
      {
        channels: ["email"],
        consentRequired: true,
        consentText: "I agree to receive marketing messages.",
      },
      {
        tenantId: tenantA,
        overlayKey: "overlay_reward",
        channel: "email",
        email: EMAIL,
        pagePath: "/",
        consentGranted: true,
        onLeadCaptured: async () => {
          const res = await post("/v1/promos/leads", auth, lead({ promoKey: "overlay_reward" }));
          return (await res.json()) as { incentive?: typeof REWARD };
        },
      },
    );
    expect(reward).toEqual({ ok: true, incentive: REWARD });
  });

  it("relays a consented lead as a signed ARCHWAY_CONVERT_LEAD_V1 webhook and stores no PII", async () => {
    const before = Date.now();
    const res = await post(
      "/v1/promos/leads",
      { authorization: `Bearer ${mint(tenantA)}`, "x-archway-tenant-id": tenantA },
      lead({
        promoKey: "overlay_sms",
        phone: PHONE,
        consentTextVersion: "2026-12.v1",
        subjectToken: "visitor_abc",
        sourceUrl: "/collections/new?ref=overlay",
        utm: { utm_source: "newsletter", utm_campaign: "winter" },
      }),
    );
    expect(res.status).toBe(202);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ accepted: true, promoKey: "overlay_sms" });
    expect(text).not.toContain(EMAIL);
    expect(text).not.toContain("555");

    expect(sent).toHaveLength(1);
    const out = sent[0]!;
    expect(out.url).toBe(WEBHOOK_URL);
    expect(out.headers["content-type"]).toBe("application/json");
    expect(
      verifySignature({
        secret: WEBHOOK_SECRET,
        rawBody: out.body,
        signature: out.headers["x-archway-signature"],
        timestamp: out.headers["x-archway-timestamp"],
        now: new Date(),
      }),
    ).toEqual({ ok: true, version: "v1" });
    expect(
      verifySignature({
        secret: SESSION_SECRET,
        rawBody: out.body,
        signature: out.headers["x-archway-signature"],
        timestamp: out.headers["x-archway-timestamp"],
        now: new Date(),
      }).ok,
    ).toBe(false);
    const payload = JSON.parse(out.body) as Record<string, unknown>;
    expect(payload).toEqual({
      contract: PROMO_LEAD_CONTRACT,
      tenantId: tenantA,
      promoKey: "overlay_sms",
      occurredAt: expect.any(String),
      lead: { email: EMAIL, phone: PHONE },
      consent: { granted: true, textVersion: "2026-12.v1" },
      sourceUrl: "/collections/new?ref=overlay",
      utm: { utm_source: "newsletter", utm_campaign: "winter" },
    });
    expect(Date.parse(payload["occurredAt"] as string)).toBeGreaterThanOrEqual(before - 1_000);
    // The slot ref and the storefront token never travel to the sink.
    expect(out.body).not.toContain("slot:");
    expect(out.body).not.toContain("visitor_abc");

    // Zero PII at rest: no convert.* row mentions the lead's email or phone.
    const tables = await h.db.pool.query<{ tablename: string }>(
      "select tablename from pg_tables where schemaname = 'convert'",
    );
    expect(tables.rows.length).toBeGreaterThan(0);
    let totalRowsScanned = 0;
    for (const { tablename } of tables.rows) {
      const rows = await h.db.pool.query<{ row: string }>(
        `select t::text as row from convert.${JSON.stringify(tablename)} t`,
      );
      totalRowsScanned += rows.rows.length;
      for (const { row } of rows.rows) {
        expect(row.toLowerCase(), tablename).not.toContain(EMAIL.toLowerCase());
        expect(row.replace(/\D/g, ""), tablename).not.toContain("4155550100");
      }
    }
    expect(totalRowsScanned).toBeGreaterThan(0);

    // Dotted / leading-underscore overlay keys accepted by PromoPlacementSchema also relay cleanly.
    const dotted = await post(
      "/v1/promos/leads",
      { authorization: `Bearer ${mint(tenantA)}` },
      lead({ promoKey: "_overlay.welcome.v1" }),
    );
    expect(dotted.status).toBe(202);

    // Bodies over 16 KiB fail closed with 413 without hitting the sink.
    const oversize = await h.app.request("/v1/promos/leads", {
      method: "POST",
      headers: {
        authorization: `Bearer ${mint(tenantA)}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(lead({ sourceUrl: "/" + "a".repeat(20_000) })),
    });
    expect(oversize.status).toBe(413);
    expect(await oversize.json()).toEqual({ error: "payload_too_large" });
  });

  it("rejects missing consent, missing channels, and malformed bodies with 400", async () => {
    const auth = { authorization: `Bearer ${mint(tenantA)}` };
    for (const body of [
      lead({ consentGranted: false }),
      lead({ consentGranted: "true" }),
      { promoKey: "overlay_welcome", consentGranted: true },
      lead({ email: "not-an-email" }),
      lead({ phone: "call me maybe" }),
      lead({ promoKey: "Bad Key" }),
      lead({ unexpected: true }),
      "{not json",
      "",
    ]) {
      const res = await post("/v1/promos/leads", auth, body);
      expect(res.status).toBe(400);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({ error: "invalid_request" });
      expect(text).not.toContain(EMAIL);
    }
    expect(sent).toHaveLength(0);
  });

  it("returns 404 for paused tenants, disabled, non-overlay, capture-less, foreign, or channel-mismatched promos", async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      [pausedTenant, lead()],
      [tenantA, lead({ promoKey: "overlay_disabled" })],
      [tenantA, lead({ promoKey: "overlay_no_capture" })],
      [tenantA, lead({ promoKey: "bar_free_ship" })],
      [tenantA, lead({ promoKey: "overlay_tenant_b" })],
      [tenantA, lead({ promoKey: "overlay_missing" })],
      [tenantA, lead({ phone: PHONE })],
    ];
    for (const [tenantId, body] of cases) {
      const res = await post(
        "/v1/promos/leads",
        { authorization: `Bearer ${mint(tenantId)}` },
        body,
      );
      expect(res.status, JSON.stringify(body["promoKey"])).toBe(404);
      expect(await res.json()).toEqual({ error: "promo_not_found" });
    }
    // Tenant B's own promo resolves under its own session.
    const own = await post(
      "/v1/promos/leads",
      { authorization: `Bearer ${mint(tenantB)}` },
      lead({ promoKey: "overlay_tenant_b" }),
    );
    expect(own.status).toBe(202);
    expect(sent).toHaveLength(1);
  });

  it("returns 503 when the lead sink is unconfigured or keyed with a weak secret", async () => {
    for (const promoKey of ["overlay_unconfigured", "overlay_weak"]) {
      const res = await post(
        "/v1/promos/leads",
        { authorization: `Bearer ${mint(tenantA)}` },
        lead({ promoKey }),
      );
      expect(res.status).toBe(503);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      expect(await res.json()).toEqual({ error: "lead_sink_unavailable" });
    }
    const noResolver = promoLeadsRoutes({ pool: h.db.pool, resolveStorefrontSession: resolver });
    const res = await noResolver.request("/leads", {
      method: "POST",
      headers: { authorization: `Bearer ${mint(tenantA)}`, "content-type": "application/json" },
      body: JSON.stringify(lead()),
    });
    expect(res.status).toBe(503);
    expect(sent).toHaveLength(0);
  });

  it("returns 502 without echoing PII when the sink fails, redirects, times out, or is SSRF-blocked", async () => {
    const failures: PinnedHttpsResult[] = [
      { ok: false, reason: "upstream_status", status: 500 },
      { ok: false, reason: "upstream_status", status: 302 },
      { ok: false, reason: "timeout" },
      { ok: false, reason: "ssrf_blocked" },
    ];
    for (const failure of failures) {
      nextResult = failure;
      const res = await post(
        "/v1/promos/leads",
        { authorization: `Bearer ${mint(tenantA)}` },
        lead(),
      );
      expect(res.status).toBe(502);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({ error: "lead_sink_failed" });
      expect(text).not.toContain(EMAIL);
    }

    // The default pinned sender refuses a private sink end to end, before any socket opens.
    for (const url of ["http://campaigns.example.com/hook", "https://169.254.169.254/latest"]) {
      const guarded = promoLeadsRoutes({
        pool: h.db.pool,
        resolveStorefrontSession: resolver,
        resolveLeadWebhookTarget: () => ({ url, secret: WEBHOOK_SECRET }),
      });
      const res = await guarded.request("/leads", {
        method: "POST",
        headers: { authorization: `Bearer ${mint(tenantA)}`, "content-type": "application/json" },
        body: JSON.stringify(lead()),
      });
      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({ error: "lead_sink_failed" });
    }
  });

  it("fails closed with 401 when no storefront session resolver is configured", async () => {
    const unauthenticated = promoLeadsRoutes({ pool: h.db.pool });
    const res = await unauthenticated.request("/leads", {
      method: "POST",
      headers: { authorization: `Bearer ${mint(tenantA)}`, "content-type": "application/json" },
      body: JSON.stringify(lead()),
    });
    expect(res.status).toBe(401);
  });
});
