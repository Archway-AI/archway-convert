import { createHmac } from "node:crypto";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type RequestOptions as HttpRequestOptions,
  type Server,
} from "node:http";
import type { AddressInfo } from "node:net";
import { Secret } from "@archwayai/host-kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hasSinkEmail } from "../src/sinks/types.ts";
import {
  PiiViolationError,
  assertZeroPiiPayload,
  createArchwayCampaignsSink,
  createArchwayPixelSink,
  createCompositeEventSink,
  createPinnedLookup,
  createPinnedSinkClient,
  isBlockedAddress,
  isBlockedIPv4,
  isBlockedIPv6,
  resolveDeadlineMs,
  sinkSignatureV2Input,
  verifySinkSignatureV2,
  type ConvertEventSink,
  type ConvertSinkEvent,
  type HttpsRequestFn,
  type PinnedSinkClient,
  type SinkDispatchResult,
} from "../src/sinks/index.ts";

const SECRET_VALUE = "s".repeat(40);
const secret = new Secret(SECRET_VALUE);
const PUBLIC_V4 = { address: "93.184.216.34", family: 4 } as const;
const PUBLIC_V6 = { address: "2606:4700:4700::1111", family: 6 } as const;
const TENANT = "0b6f9f3e-8f1c-4c6e-9a43-0d3b0e1f2a3b";
const AT = "2026-12-17T10:00:00.000Z";

const surveyEvent: ConvertSinkEvent = {
  type: "survey_submitted",
  tenantId: TENANT,
  surveyKey: "post-purchase",
  questionType: "nps",
  selectedOptionKeys: ["friend"],
  orderId: "5551234567890",
  npsScore: 9,
  occurredAtIso: AT,
};
const attributedEvent: ConvertSinkEvent = {
  type: "checkout_experiment_attributed",
  tenantId: TENANT,
  experimentKey: "exp-1",
  variantKey: "offer",
  orderId: "gid://shopify/Order/1",
  revenueCents: 12500,
  currencyCode: "USD",
  occurredAtIso: AT,
};
const viewedEvent: ConvertSinkEvent = {
  type: "checkout_block_viewed",
  tenantId: TENANT,
  surface: "checkout",
  slot: "after_lines",
  blockKey: "upsell",
  occurredAtIso: AT,
};
const promoEvent: ConvertSinkEvent = {
  type: "promo_interacted",
  tenantId: TENANT,
  promoKey: "welcome",
  promoKind: "smartbar",
  action: "lead_relayed",
  occurredAtIso: AT,
};

describe("address classification", () => {
  it.each([
    "0.0.0.0",
    "10.1.2.3",
    "100.64.0.1",
    "100.127.255.255",
    "127.0.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "172.31.255.255",
    "192.88.99.0",
    "192.88.99.1",
    "192.88.99.255",
    "192.168.1.1",
    "224.0.0.1",
    "240.0.0.1",
    "255.255.255.255",
  ])("blocks IPv4 %s", (address) => {
    expect(isBlockedIPv4(address)).toBe(true);
    expect(isBlockedAddress(address)).toBe(true);
  });

  it.each([
    "93.184.216.34",
    "8.8.8.8",
    "172.15.0.1",
    "172.32.0.1",
    "100.63.255.255",
    "1.1.1.1",
    "192.88.98.255",
    "192.88.100.0",
  ])("allows public IPv4 %s", (address) => {
    expect(isBlockedIPv4(address)).toBe(false);
  });

  it.each([
    "::1",
    "::",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:0:127.0.0.1",
    "::ffff:0:0:127.0.0.1",
    "64:ff9b::7f00:1",
    "64:ff9b::8.8.8.8",
    "fe80::1",
    "fc00::1",
    "fd12:3456::1",
    "ff02::1",
    "2001::1",
    "2001:2::1",
    "2001:10::1",
    "2001:1f::1",
    "2001:20::1",
    "2001:2f::1",
    "2001:db8::1",
    "2002::1",
    "3fff::1",
    "3fff:fff::1",
    "1::1",
    "fe80::1%eth0",
  ])("blocks IPv6 %s", (address) => {
    expect(isBlockedIPv6(address)).toBe(true);
  });

  it.each([
    "2606:4700:4700::1111",
    "2a00:1450:4009:81f::200e",
    "2001:4860:4860::8888",
    "2001:30::1",
    "3fff:1000::1",
  ])("allows global unicast IPv6 %s", (address) => {
    expect(isBlockedIPv6(address)).toBe(false);
  });

  it("blocks anything that is not an IP literal", () => {
    expect(isBlockedAddress("example.com")).toBe(true);
    expect(isBlockedAddress("")).toBe(true);
  });
});

function stubResolver(...entries: readonly { address: string; family: 4 | 6 }[]) {
  return vi.fn(() => Promise.resolve(entries));
}

function makeClient(resolve: () => Promise<never[]>) {
  return createPinnedSinkClient({
    sink: "t",
    url: "https://sink.example.com/",
    signingSecret: secret,
    resolve,
    request: neverCalledRequest(),
  });
}

function neverCalledRequest(): HttpsRequestFn {
  return vi.fn(() => {
    throw new Error("request must not be attempted");
  });
}

describe("SSRF guard", () => {
  const rejectedBeforeNetwork: readonly (readonly [string, string, string])[] = [
    ["http url", "http://sink.example.com/ingest", "invalid_url"],
    ["userinfo url", "https://user:pw@sink.example.com/ingest", "invalid_url"],
    ["garbage url", "not a url", "invalid_url"],
    ["loopback v4 literal", "https://127.0.0.1/ingest", "blocked_address"],
    ["metadata literal", "https://169.254.169.254/latest", "blocked_address"],
    ["10/8 literal", "https://10.0.0.5/ingest", "blocked_address"],
    ["cgnat literal", "https://100.64.1.1/ingest", "blocked_address"],
    ["v6 loopback literal", "https://[::1]/ingest", "blocked_address"],
    ["v4-mapped literal", "https://[::ffff:127.0.0.1]/ingest", "blocked_address"],
    ["rfc2765 literal", "https://[::ffff:0:127.0.0.1]/ingest", "blocked_address"],
    ["ula literal", "https://[fd00::1]/ingest", "blocked_address"],
    ["link-local literal", "https://[fe80::1]/ingest", "blocked_address"],
    ["decimal-encoded loopback", "https://2130706433/ingest", "blocked_address"],
  ];

  it.each(rejectedBeforeNetwork)("rejects %s without any network", async (_name, url, reason) => {
    const resolve = stubResolver(PUBLIC_V4);
    const request = neverCalledRequest();
    const client = createPinnedSinkClient({
      sink: "t",
      url,
      signingSecret: secret,
      resolve,
      request,
    });
    await expect(client.postJson({ a: 1 })).resolves.toEqual({ ok: false, sink: "t", reason });
    expect(request).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });

  it.each([
    ["127.0.0.1", 4],
    ["169.254.169.254", 4],
    ["10.0.0.1", 4],
    ["100.64.0.1", 4],
    ["::1", 6],
    ["fd00::1", 6],
    ["fe80::1", 6],
    ["::ffff:127.0.0.1", 6],
    ["::ffff:0:127.0.0.1", 6],
    ["2001:db8::1", 6],
  ] as const)("rejects a hostname that resolves to %s", async (address, family) => {
    const request = neverCalledRequest();
    const client = createPinnedSinkClient({
      sink: "t",
      url: "https://sink.example.com/ingest",
      signingSecret: secret,
      resolve: stubResolver(PUBLIC_V4, { address, family }),
      request,
    });
    await expect(client.postJson({})).resolves.toEqual({
      ok: false,
      sink: "t",
      reason: "blocked_address",
    });
    expect(request).not.toHaveBeenCalled();
  });

  it("classifies DNS failure and empty answers", async () => {
    await expect(makeClient(() => Promise.resolve([])).postJson({})).resolves.toMatchObject({
      reason: "dns_error",
    });
    await expect(
      makeClient(() => Promise.reject(new Error("ENOTFOUND"))).postJson({}),
    ).resolves.toMatchObject({
      ok: false,
      reason: "network_error",
    });
  });

  it("refuses a signing secret shorter than 32 bytes", () => {
    expect(() =>
      createPinnedSinkClient({
        sink: "t",
        url: "https://sink.example.com/",
        signingSecret: new Secret("short"),
      }),
    ).toThrow(/32 bytes/);
  });
});

describe("pinned lookup", () => {
  it("defers its callback so a synchronous connect failure cannot beat the error listener", () => {
    const lookup = createPinnedLookup([PUBLIC_V4]);
    let called = false;
    lookup("sink.example.com", {}, () => {
      called = true;
    });
    expect(called).toBe(false);
    return new Promise<void>((done) => {
      process.nextTick(() => {
        expect(called).toBe(true);
        done();
      });
    });
  });

  it("offers every verified address with all:true so an IPv4-only host can fall back from AAAA", async () => {
    const lookup = createPinnedLookup([PUBLIC_V6, PUBLIC_V4]);
    const all = await new Promise<unknown>((resolve) => {
      lookup("h", { all: true }, (_error, addresses) => {
        resolve(addresses);
      });
    });
    expect(all).toEqual([
      { address: PUBLIC_V6.address, family: 6 },
      { address: PUBLIC_V4.address, family: 4 },
    ]);
    const v4Only = await new Promise<unknown>((resolve) => {
      lookup("h", { all: true, family: 4 }, (_error, addresses) => {
        resolve(addresses);
      });
    });
    expect(v4Only).toEqual([{ address: PUBLIC_V4.address, family: 4 }]);
    const single = await new Promise<unknown[]>((resolve) => {
      lookup("h", {}, (error, address, family) => {
        resolve([error, address, family]);
      });
    });
    expect(single).toEqual([null, PUBLIC_V6.address, 6]);
  });

  it("errors, instead of resolving elsewhere, when no verified address matches", async () => {
    const lookup = createPinnedLookup([PUBLIC_V4]);
    const error = await new Promise<unknown>((resolve) => {
      lookup("h", { family: 6 }, (failure) => {
        resolve(failure);
      });
    });
    expect(error).toBeInstanceOf(Error);
  });
});

interface Capture {
  readonly headers: IncomingMessage["headers"];
  readonly body: string;
  readonly url: string | undefined;
}

let server: Server | undefined;

afterEach(async () => {
  const current = server;
  server = undefined;
  if (current !== undefined) {
    current.closeAllConnections();
    await new Promise<void>((resolve) => current.close(() => resolve()));
  }
});

async function startServer(
  handler: (
    req: IncomingMessage,
    body: string,
    respond: (status: number, headers?: Record<string, string>) => void,
  ) => void,
): Promise<{ port: number; captures: Capture[] }> {
  const captures: Capture[] = [];
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      captures.push({ headers: req.headers, body, url: req.url });
      handler(req, body, (status, headers) => {
        res.writeHead(status, headers);
        res.end("upstream body that must never be buffered");
      });
    });
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as AddressInfo).port, captures };
}

/** Real sockets to a local plain-HTTP server, while the client still drives lookup, headers and the abort signal. */
function adapterTo(port: number, seen?: { lookupResult?: unknown }): HttpsRequestFn {
  return (options, callback) => {
    options.lookup?.(String(options.host), { all: true }, (_error, addresses) => {
      if (seen !== undefined) {
        seen.lookupResult = addresses;
      }
    });
    const requestOptions: HttpRequestOptions = {
      host: "127.0.0.1",
      port,
      path: options.path ?? "/",
      method: options.method ?? "POST",
      agent: false,
    };
    if (options.headers !== undefined) {
      requestOptions.headers = options.headers;
    }
    if (options.signal !== undefined && options.signal !== null) {
      requestOptions.signal = options.signal;
    }
    return httpRequest(requestOptions, callback);
  };
}

function clientFor(
  port: number,
  extra: { timeoutMs?: number; nowMs?: () => number; seen?: { lookupResult?: unknown } } = {},
): PinnedSinkClient {
  return createPinnedSinkClient({
    sink: "t",
    url: "https://sink.example.com./ingest?x=1",
    signingSecret: secret,
    resolve: stubResolver(PUBLIC_V6, PUBLIC_V4),
    request: adapterTo(port, extra.seen),
    ...(extra.timeoutMs === undefined ? {} : { timeoutMs: extra.timeoutMs }),
    ...(extra.nowMs === undefined ? {} : { nowMs: extra.nowMs }),
  });
}

describe("pinned client over real sockets", () => {
  it("signs `<ts>.<body>` with HMAC-SHA256 and pins verified addresses into lookup", async () => {
    const { port, captures } = await startServer((_req, _body, respond) => {
      respond(202);
    });
    const seen: { lookupResult?: unknown } = {};
    const client = clientFor(port, { nowMs: () => 1_800_000_000_999, seen });
    const result = await client.postJson({ hello: "world", n: 1 });
    expect(result).toEqual({ ok: true, sink: "t", status: 202 });
    const [capture] = captures;
    expect(capture?.url).toBe("/ingest?x=1");
    expect(capture?.body).toBe(JSON.stringify({ hello: "world", n: 1 }));
    expect(capture?.headers["x-archway-timestamp"]).toBe("1800000000");
    const expected = createHmac("sha256", SECRET_VALUE)
      .update(`1800000000.${capture?.body ?? ""}`)
      .digest("hex");
    expect(capture?.headers["x-archway-signature"]).toBe(`sha256=${expected}`);
    expect(capture?.headers["content-type"]).toBe("application/json");
    expect(seen.lookupResult).toEqual([
      { address: PUBLIC_V6.address, family: 6 },
      { address: PUBLIC_V4.address, family: 4 },
    ]);
    expect(JSON.stringify(result)).not.toContain(SECRET_VALUE);
  });

  it("passes the sink's TLS server name without trailing dots", async () => {
    const { port } = await startServer((_req, _body, respond) => {
      respond(200);
    });
    const options: unknown[] = [];
    const base = adapterTo(port);
    const client = createPinnedSinkClient({
      sink: "t",
      url: "https://sink.example.com../ingest",
      signingSecret: secret,
      resolve: stubResolver(PUBLIC_V4),
      request: (opts, cb) => {
        options.push(opts);
        return base(opts, cb);
      },
    });
    await client.postJson({});
    expect(options[0]).toMatchObject({
      servername: "sink.example.com",
      agent: false,
      rejectUnauthorized: true,
      method: "POST",
    });
  });

  it.each([301, 302, 307, 308])("never follows a %i redirect", async (status) => {
    const { port, captures } = await startServer((_req, _body, respond) => {
      respond(status, { location: "https://169.254.169.254/latest" });
    });
    await expect(clientFor(port).postJson({})).resolves.toEqual({
      ok: false,
      sink: "t",
      reason: "redirect_rejected",
      status,
    });
    expect(captures).toHaveLength(1);
  });

  it("reports upstream errors with their status", async () => {
    const { port } = await startServer((_req, _body, respond) => {
      respond(503);
    });
    await expect(clientFor(port).postJson({})).resolves.toEqual({
      ok: false,
      sink: "t",
      reason: "http_error",
      status: 503,
    });
  });

  it("aborts an in-flight request at the deadline and classifies it as timeout", async () => {
    const { port } = await startServer(() => {
      // Never respond.
    });
    const started = Date.now();
    const result = await clientFor(port, { timeoutMs: 60 }).postJson({});
    expect(result).toEqual({ ok: false, sink: "t", reason: "timeout" });
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it("does not dispatch after the deadline expired during DNS", async () => {
    const request = neverCalledRequest();
    const client = createPinnedSinkClient({
      sink: "t",
      url: "https://sink.example.com/",
      signingSecret: secret,
      timeoutMs: 20,
      resolve: () => new Promise((resolve) => setTimeout(() => resolve([PUBLIC_V4]), 120)),
      request,
    });
    await expect(client.postJson({})).resolves.toEqual({ ok: false, sink: "t", reason: "timeout" });
    expect(request).not.toHaveBeenCalled();
  });

  it("returns network_error rather than throwing when the transport throws synchronously", async () => {
    const client = createPinnedSinkClient({
      sink: "t",
      url: "https://sink.example.com/",
      signingSecret: secret,
      resolve: stubResolver(PUBLIC_V4),
      request: () => {
        throw Object.assign(new Error("connect ENETUNREACH"), { code: "ENETUNREACH" });
      },
    });
    await expect(client.postJson({})).resolves.toEqual({
      ok: false,
      sink: "t",
      reason: "network_error",
    });
  });

  it("returns network_error for an unserialisable payload", async () => {
    const { port } = await startServer((_req, _body, respond) => {
      respond(200);
    });
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    await expect(clientFor(port).postJson(cyclic)).resolves.toMatchObject({ ok: false });
  });

  it("clamps the deadline to the 5000 ms cap and defaults to 2000 ms", () => {
    expect(resolveDeadlineMs(undefined)).toBe(2000);
    expect(resolveDeadlineMs(0)).toBe(2000);
    expect(resolveDeadlineMs(Number.NaN)).toBe(2000);
    expect(resolveDeadlineMs(100)).toBe(100);
    expect(resolveDeadlineMs(60_000)).toBe(5000);
  });
});

describe("zero-PII guard", () => {
  it("accepts identifier-only payloads, including long numeric order ids and ISO timestamps", () => {
    for (const event of [surveyEvent, attributedEvent, viewedEvent, promoEvent]) {
      expect(() => {
        assertZeroPiiPayload(event);
      }).not.toThrow();
    }
  });

  it.each([
    ["email value", { note: "reach me at jane.doe@example.com" }],
    ["international phone", { note: "+1 415 555 0132" }],
    ["formatted national phone", { note: "(415) 555-0132" }],
    ["dashed phone", { note: "415-555-0132" }],
    ["email key", { email: "x" }],
    ["phone key", { Phone: "x" }],
    ["firstName key", { first_name: "x" }],
    ["firstName camel key", { firstName: "x" }],
    ["lastName key", { lastName: "x" }],
    ["address key", { shippingAddress: "x" }],
    ["freeText key", { freeText: "x" }],
    ["rawToken key", { rawToken: "x" }],
    ["secret key", { secret: "x" }],
    ["nested key", { a: { b: [{ customerEmail: "x" }] } }],
    ["nested value", { a: ["ok", { b: "bob@example.org" }] }],
  ])("rejects %s", (_name, payload) => {
    expect(() => {
      assertZeroPiiPayload(payload);
    }).toThrow(PiiViolationError);
  });

  it("never echoes the offending value", () => {
    try {
      assertZeroPiiPayload({ note: "jane.doe@example.com" });
      expect.unreachable();
    } catch (error) {
      expect(String((error as Error).message)).not.toContain("jane");
    }
  });
});

function recordingClient(result: SinkDispatchResult = { ok: true, sink: "x", status: 202 }) {
  const posts: unknown[] = [];
  const client: PinnedSinkClient = {
    sink: "x",
    postJson(payload) {
      posts.push(payload);
      return Promise.resolve(result);
    },
  };
  return { client, posts };
}

describe("archway-pixel sink", () => {
  it("maps every event to the ingest envelope", async () => {
    const { client, posts } = recordingClient();
    const sink = createArchwayPixelSink({ client });
    expect(sink.name).toBe("archway-pixel");
    await sink.dispatch(attributedEvent);
    await sink.dispatch(viewedEvent);
    expect(posts[0]).toEqual({
      schemaVersion: "1.0.0",
      source: "archway-convert",
      eventName: "convert.checkout_experiment_attributed",
      tenantId: TENANT,
      occurredAtIso: AT,
      properties: {
        experimentKey: "exp-1",
        variantKey: "offer",
        orderId: "gid://shopify/Order/1",
        revenueCents: 12500,
        currencyCode: "USD",
      },
    });
    expect(posts[1]).toMatchObject({
      eventName: "convert.checkout_block_viewed",
      properties: { surface: "checkout", slot: "after_lines", blockKey: "upsell" },
    });
    expect(posts[1]).not.toHaveProperty("properties.experimentKey");
  });

  it("refuses PII smuggled past the types before dispatch", async () => {
    const { client, posts } = recordingClient();
    const sink = createArchwayPixelSink({ client });
    const smuggled = { ...surveyEvent, selectedOptionKeys: ["jane@example.com"] };
    await expect(sink.dispatch(smuggled)).resolves.toEqual({
      ok: false,
      sink: "archway-pixel",
      reason: "pii_rejected",
    });
    const extraKey = { ...surveyEvent, email: "x" } as unknown as ConvertSinkEvent;
    await expect(sink.dispatch(extraKey)).resolves.toMatchObject({ reason: "pii_rejected" });
    expect(posts).toHaveLength(0);
  });

  it("fails open when the client throws", async () => {
    const sink = createArchwayPixelSink({
      client: {
        sink: "x",
        postJson() {
          throw new Error("boom");
        },
      },
    });
    await expect(sink.dispatch(promoEvent)).resolves.toEqual({
      ok: false,
      sink: "archway-pixel",
      reason: "sink_error",
    });
  });

  it("builds its own guarded client from a url and signing secret", async () => {
    const sink = createArchwayPixelSink({
      url: "http://pixel.example.com/ingest",
      signingSecret: secret,
    });
    await expect(sink.dispatch(promoEvent)).resolves.toEqual({
      ok: false,
      sink: "archway-pixel",
      reason: "invalid_url",
    });
  });
});

describe("archway-campaigns sink", () => {
  it("forwards survey, attribution and promo cohort signals", async () => {
    const { client, posts } = recordingClient();
    const sink = createArchwayCampaignsSink({ client });
    expect(sink.name).toBe("archway-campaigns");
    for (const event of [surveyEvent, attributedEvent, promoEvent]) {
      await expect(sink.dispatch(event)).resolves.toMatchObject({ ok: true });
    }
    expect(posts[0]).toEqual({
      schemaVersion: "1.0.0",
      source: "archway-convert",
      signalType: "survey_submitted",
      tenantId: TENANT,
      occurredAtIso: AT,
      cohort: {
        surveyKey: "post-purchase",
        questionType: "nps",
        selectedOptionKeys: ["friend"],
        orderId: "5551234567890",
        npsScore: 9,
      },
    });
    expect(posts[2]).toMatchObject({
      signalType: "promo_interacted",
      cohort: { promoKey: "welcome", action: "lead_relayed" },
    });
  });

  it("skips block views by default and forwards them when opted in", async () => {
    const off = recordingClient();
    await expect(
      createArchwayCampaignsSink({ client: off.client }).dispatch(viewedEvent),
    ).resolves.toEqual({
      ok: false,
      sink: "archway-campaigns",
      reason: "skipped_by_policy",
    });
    expect(off.posts).toHaveLength(0);
    const on = recordingClient();
    await createArchwayCampaignsSink({ client: on.client, includeBlockViews: true }).dispatch(
      viewedEvent,
    );
    expect(on.posts).toHaveLength(1);
  });

  it("enforces zero PII", async () => {
    const { client, posts } = recordingClient();
    const sink = createArchwayCampaignsSink({ client });
    const smuggled = { ...promoEvent, promoKey: "call +1 415 555 0132" };
    await expect(sink.dispatch(smuggled)).resolves.toMatchObject({ reason: "pii_rejected" });
    expect(posts).toHaveLength(0);
  });
});

const ok = (name: string): ConvertEventSink => ({
  name,
  dispatch: () => Promise.resolve({ ok: true, sink: name, status: 202 }),
});

describe("composite sink", () => {
  it("isolates a throwing, rejecting and hung sink from healthy siblings and the caller", async () => {
    const throwing: ConvertEventSink = {
      name: "throws",
      dispatch() {
        throw new Error("sync boom");
      },
    };
    const rejecting: ConvertEventSink = {
      name: "rejects",
      dispatch: () => Promise.reject(new Error("async boom")),
    };
    const hung: ConvertEventSink = { name: "hung", dispatch: () => new Promise(() => undefined) };
    const composite = createCompositeEventSink([throwing, ok("good"), rejecting, hung], {
      perSinkTimeoutMs: 40,
    });
    const results = await composite.dispatchAll(promoEvent);
    expect(results).toEqual([
      { ok: false, sink: "throws", reason: "sink_error" },
      { ok: true, sink: "good", status: 202 },
      { ok: false, sink: "rejects", reason: "sink_error" },
      { ok: false, sink: "hung", reason: "timeout" },
    ]);
    await expect(composite.dispatch(promoEvent)).resolves.toEqual({
      ok: true,
      sink: "good",
      status: 202,
    });
  });

  it("reports no acceptance without throwing when every sink fails or none exist", async () => {
    const failing: ConvertEventSink = {
      name: "f",
      dispatch: () => Promise.resolve({ ok: false, sink: "f", reason: "timeout" }),
    };
    await expect(createCompositeEventSink([failing]).dispatch(promoEvent)).resolves.toEqual({
      ok: false,
      sink: "composite",
      reason: "no_sink_accepted",
    });
    await expect(createCompositeEventSink([]).dispatch(promoEvent)).resolves.toMatchObject({
      ok: false,
    });
  });

  it("fans a real event to pixel and campaigns with one sink down", async () => {
    const pixel = recordingClient();
    const down = createArchwayCampaignsSink({
      client: {
        sink: "archway-campaigns",
        postJson: () =>
          Promise.resolve({ ok: false, sink: "archway-campaigns", reason: "timeout" }),
      },
    });
    const composite = createCompositeEventSink([
      createArchwayPixelSink({ client: pixel.client }),
      down,
    ]);
    const results = await composite.dispatchAll(surveyEvent);
    expect(results.map((r) => r.ok)).toEqual([true, false]);
    expect(pixel.posts).toHaveLength(1);
  });

  it("rejects undeclared fields, SSNs, compact parenthesized phone numbers, custom toJSON, and post-validation mutation", async () => {
    const pixel = recordingClient();
    const campaigns = recordingClient();
    const pixelSink = createArchwayPixelSink({ client: pixel.client });
    const campaignsSink = createArchwayCampaignsSink({ client: campaigns.client });

    // 1. Undeclared runtime properties (e.g. customerName / free-text answer) rejected with pii_rejected.
    const extraField = {
      ...surveyEvent,
      customerName: "Jane Doe",
      answer: "123 Main Street",
    } as unknown as typeof surveyEvent;
    expect(await pixelSink.dispatch(extraField)).toEqual({
      ok: false,
      sink: "archway-pixel",
      reason: "pii_rejected",
    });
    expect(await campaignsSink.dispatch(extraField)).toEqual({
      ok: false,
      sink: "archway-campaigns",
      reason: "pii_rejected",
    });

    // 2. SSN pattern rejected even in declared option keys.
    expect(
      await pixelSink.dispatch({ ...surveyEvent, selectedOptionKeys: ["123-45-6789"] }),
    ).toEqual({ ok: false, sink: "archway-pixel", reason: "pii_rejected" });

    // 3. Compact parenthesized phone format `(415)555-0132` rejected without breaking bare Shopify order IDs.
    expect(await pixelSink.dispatch({ ...promoEvent, promoKey: "(415)555-0132" })).toEqual({
      ok: false,
      sink: "archway-pixel",
      reason: "pii_rejected",
    });
    expect(await pixelSink.dispatch({ ...surveyEvent, orderId: "5928374610293" })).toMatchObject({
      ok: true,
    });

    // 4. Custom toJSON returning undeclared PII is caught before dispatch.
    const sneaky = {
      ...promoEvent,
      toJSON() {
        return { ...promoEvent, customerName: "Leaked Name" };
      },
    } as unknown as typeof promoEvent;
    expect(await pixelSink.dispatch(sneaky)).toEqual({
      ok: false,
      sink: "archway-pixel",
      reason: "pii_rejected",
    });

    // 5. Mutating caller arrays after dispatch begins cannot alter the detached envelope sent to transport.
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const captured: unknown[] = [];
    const slowSink = createArchwayPixelSink({
      client: {
        sink: "archway-pixel",
        async postJson(payload) {
          await gate;
          captured.push(JSON.parse(JSON.stringify(payload)));
          return { ok: true, sink: "archway-pixel", status: 202 };
        },
      },
    });
    const mutableKeys = ["instagram"];
    const pending = slowSink.dispatch({ ...surveyEvent, selectedOptionKeys: mutableKeys });
    mutableKeys.push("secret@example.com");
    release();
    expect(await pending).toEqual({ ok: true, sink: "archway-pixel", status: 202 });
    expect(captured).toHaveLength(1);
    expect(JSON.stringify(captured[0])).not.toContain("secret@example.com");
    expect(JSON.stringify(captured[0])).toContain("instagram");
  });
});

describe("assertZeroPiiPayload linear-time email scan", () => {
  it("rejects oversized strings before regex work, in < 50 ms", () => {
    for (const payload of [
      "a".repeat(1_000_000),
      Array.from({ length: 60 }, () => "a".repeat(4096)),
    ]) {
      const start = performance.now();
      try {
        assertZeroPiiPayload({ note: payload });
      } catch {
        /* oversized strings throw */
      }
      expect(performance.now() - start).toBeLessThan(50);
    }
    expect(() => assertZeroPiiPayload({ note: "a".repeat(9000) })).toThrow(PiiViolationError);
  });

  it("still catches emails identically", () => {
    expect(hasSinkEmail("reach me at jane@example.com please")).toBe(true);
    expect(hasSinkEmail("a@b.c")).toBe(true);
    expect(hasSinkEmail("a@b")).toBe(false);
    expect(hasSinkEmail("@b.c")).toBe(false);
    expect(hasSinkEmail("a@.")).toBe(false);
    expect(() => assertZeroPiiPayload({ note: "jane@example.com" })).toThrow(PiiViolationError);
  });

  it("is linear on adversarial inputs", () => {
    for (const text of ["a@".repeat(4000), `x@${"a".repeat(8000)}`, "@".repeat(8000)]) {
      const start = performance.now();
      hasSinkEmail(text);
      expect(performance.now() - start).toBeLessThan(50);
    }
  });
});

describe("L-4: sink address parsing, secrets and per-delivery signatures", () => {
  it.each(["012.0.0.1", "010.0.0.1", "00.0.0.1", "127.0.0.01", "08.8.8.8", "1.2.3.0001"])(
    "fails closed on the zero-padded octet %s",
    (address) => {
      expect(isBlockedIPv4(address)).toBe(true);
      expect(isBlockedAddress(address)).toBe(true);
    },
  );

  it("still allows a public address with a single zero octet", () => {
    expect(isBlockedIPv4("93.184.0.34")).toBe(false);
  });

  it.each([" ".repeat(32), `  short${" ".repeat(25)}`, `\t\n${"x".repeat(31)}\r\n`])(
    "refuses a signing secret that is under 32 bytes once trimmed (%j)",
    (padded) => {
      expect(() =>
        createPinnedSinkClient({
          sink: "t",
          url: "https://sink.example.com/",
          signingSecret: new Secret(padded),
        }),
      ).toThrow(/32 bytes/);
    },
  );

  it("sends a fresh nonce and a target-bound v2 signature with every delivery", async () => {
    const { port, captures } = await startServer((_req, _body, respond) => {
      respond(202);
    });
    const url = "https://sink.example.com./ingest?x=1";
    const nowMs = 1_800_000_000_999;
    const client = createPinnedSinkClient({
      sink: "t",
      url,
      signingSecret: secret,
      resolve: stubResolver(PUBLIC_V4),
      request: adapterTo(port),
      nowMs: () => nowMs,
    });
    await client.postJson({ n: 1 });
    await client.postJson({ n: 1 });
    expect(captures).toHaveLength(2);
    const nonces = captures.map((c) => c.headers["x-archway-nonce"]);
    for (const nonce of nonces) expect(nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(new Set(nonces).size).toBe(2);
    for (const capture of captures) {
      const headers = capture.headers;
      const timestamp = String(headers["x-archway-timestamp"]);
      const nonce = String(headers["x-archway-nonce"]);
      const v1 = createHmac("sha256", SECRET_VALUE)
        .update(`${timestamp}.${capture.body}`)
        .digest("hex");
      expect(headers["x-archway-signature"]).toBe(`sha256=${v1}`);
      const v2 = createHmac("sha256", SECRET_VALUE)
        .update(
          `POST\nhttps://sink.example.com./ingest?x=1\n${timestamp}\n${nonce}\n${capture.body}`,
        )
        .digest("hex");
      expect(headers["x-archway-signature-v2"]).toBe(`v2=${v2}`);
      const signed = {
        url,
        timestamp,
        nonce,
        body: capture.body,
        signature: String(headers["x-archway-signature-v2"]),
      };
      expect(verifySinkSignatureV2(secret, signed, nowMs)).toBe(true);
      expect(verifySinkSignatureV2(SECRET_VALUE, signed, nowMs)).toBe(true);
    }
  });

  it("uses an injected nonce and refuses one that is not 32 hex characters", async () => {
    const { port, captures } = await startServer((_req, _body, respond) => {
      respond(200);
    });
    const make = (nonce: string) =>
      createPinnedSinkClient({
        sink: "t",
        url: "https://sink.example.com/hook",
        signingSecret: secret,
        resolve: stubResolver(PUBLIC_V4),
        request: adapterTo(port),
        nonce: () => nonce,
      });
    await expect(make("ab".repeat(16)).postJson({})).resolves.toMatchObject({ ok: true });
    expect(captures[0]?.headers["x-archway-nonce"]).toBe("ab".repeat(16));
    await expect(make("not\na-nonce").postJson({})).resolves.toEqual({
      ok: false,
      sink: "t",
      reason: "invalid_nonce",
    });
    expect(captures).toHaveLength(1);
  });

  it("rejects a v2 signature replayed against another URL, nonce, timestamp, body or secret", () => {
    const nowMs = 1_800_000_000_000;
    const base = {
      url: "https://sink.example.com/hook?tenant=a",
      timestamp: "1800000000",
      nonce: "0f".repeat(16),
      body: '{"n":1}',
    };
    const signature = `v2=${createHmac("sha256", SECRET_VALUE)
      .update(sinkSignatureV2Input(new URL(base.url), base.timestamp, base.nonce, base.body))
      .digest("hex")}`;
    expect(verifySinkSignatureV2(secret, { ...base, signature }, nowMs)).toBe(true);
    for (const tampered of [
      { url: "https://sink.example.com/hook?tenant=b" },
      { url: "https://other.example.com/hook?tenant=a" },
      { url: "https://sink.example.com/other?tenant=a" },
      { nonce: "1f".repeat(16) },
      { nonce: "short" },
      { timestamp: "1800000001" },
      { body: '{"n":2}' },
      { url: "not a url" },
    ]) {
      expect(
        verifySinkSignatureV2(secret, { ...base, ...tampered, signature }, nowMs),
        JSON.stringify(tampered),
      ).toBe(false);
    }
    expect(verifySinkSignatureV2(new Secret("t".repeat(40)), { ...base, signature }, nowMs)).toBe(
      false,
    );
    expect(verifySinkSignatureV2(secret, { ...base, signature: signature.slice(3) }, nowMs)).toBe(
      false,
    );
    expect(verifySinkSignatureV2(secret, { ...base, signature }, nowMs + 301_000)).toBe(false);
  });
});
