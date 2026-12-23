import { describe, expect, it, vi } from "vitest";
import {
  attachReviewProofToOffers,
  createReviewsProofClient,
  sanitizeReviewSnippet,
  type ReviewSummary,
} from "../src/reviews-client.ts";

const BASE = "https://reviews.archway.example";

interface Call {
  readonly url: string;
  readonly init: RequestInit;
  readonly productIds: readonly string[];
}

function summaryFor(productId: string, overrides: Partial<ReviewSummary> = {}) {
  return { productId, averageRating: 4.8, reviewCount: 42, ...overrides };
}

function fakeFetch(respond: (ids: readonly string[]) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const impl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const productIds = (JSON.parse(String(init?.body)) as { productIds: string[] }).productIds;
    calls.push({ url: String(input), init: init ?? {}, productIds });
    return respond(productIds);
  });
  return { impl: impl as unknown as typeof fetch, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const allFound = (ids: readonly string[]) => json({ summaries: ids.map((id) => summaryFor(id)) });

describe("createReviewsProofClient", () => {
  it("posts one batch with the tenant header, no credentials and no redirects", async () => {
    const { impl, calls } = fakeFetch(allFound);
    const client = createReviewsProofClient({ apiBaseUrl: BASE, tenantId: "t_1", fetchImpl: impl });
    const result = await client.getSummaries(["p1", "p2", "p1"]);
    expect(Object.keys(result).toSorted()).toEqual(["p1", "p2"]);
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.url).toBe(`${BASE}/v1/widgets/summary`);
    expect(call?.productIds).toEqual(["p1", "p2"]);
    expect(call?.init).toMatchObject({ method: "POST", redirect: "error", credentials: "omit" });
    expect((call?.init.headers as Record<string, string> | undefined)?.["x-tenant-id"]).toBe("t_1");
  });

  it("splits 120 products into batches of at most 50", async () => {
    const { impl, calls } = fakeFetch(allFound);
    const client = createReviewsProofClient({ apiBaseUrl: BASE, tenantId: "t", fetchImpl: impl });
    const ids = Array.from({ length: 120 }, (_, i) => `p${i}`);
    const result = await client.getSummaries(ids);
    expect(Object.keys(result)).toHaveLength(120);
    expect(calls.map((call) => call.productIds.length)).toEqual([50, 50, 20]);
  });

  it("serves repeat lookups from the cache, including products with no reviews", async () => {
    let now = 1_000;
    const { impl, calls } = fakeFetch((ids) =>
      json({ summaries: ids.filter((id) => id !== "none").map((id) => summaryFor(id)) }),
    );
    const client = createReviewsProofClient({
      apiBaseUrl: BASE,
      tenantId: "t",
      fetchImpl: impl,
      cacheTtlMs: 60_000,
      nowMs: () => now,
    });
    await client.getSummaries(["p1", "none"]);
    const again = await client.getSummaries(["p1", "none"]);
    expect(Object.keys(again)).toEqual(["p1"]);
    expect(calls).toHaveLength(1);
    expect(client.stats()).toMatchObject({ cacheHits: 2, cacheMisses: 2, requests: 1 });

    await client.getSummaries(["p1", "p3"]);
    expect(calls[1]?.productIds).toEqual(["p3"]);

    now += 60_001;
    await client.getSummaries(["p1"]);
    expect(calls[2]?.productIds).toEqual(["p1"]);
  });

  it("evicts the least recently used entry once the cache is full", async () => {
    const { impl, calls } = fakeFetch(allFound);
    const client = createReviewsProofClient({
      apiBaseUrl: BASE,
      tenantId: "t",
      fetchImpl: impl,
      maxCacheEntries: 2,
    });
    await client.getSummaries(["a", "b"]);
    await client.getSummaries(["a"]);
    await client.getSummaries(["c"]);
    expect(client.stats().cacheEntries).toBe(2);
    await client.getSummaries(["a", "b"]);
    expect(calls.at(-1)?.productIds).toEqual(["b"]);
  });

  it("fails open within the 150 ms deadline when the reviews app hangs", async () => {
    const hang: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    const client = createReviewsProofClient({ apiBaseUrl: BASE, tenantId: "t", fetchImpl: hang });
    const started = performance.now();
    await expect(client.getSummaries(["p1"])).resolves.toEqual({});
    const elapsed = performance.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(140);
    expect(elapsed).toBeLessThan(250);
    expect(client.stats()).toMatchObject({ failures: 1, failuresByReason: { timeout: 1 } });
  });

  it("still returns on time when fetch ignores the abort signal", async () => {
    const deaf: typeof fetch = () => new Promise<Response>(() => undefined);
    const client = createReviewsProofClient({
      apiBaseUrl: BASE,
      tenantId: "t",
      fetchImpl: deaf,
      timeoutMs: 10_000,
    });
    const started = performance.now();
    await expect(client.getSummaries(["p1"])).resolves.toEqual({});
    expect(performance.now() - started).toBeLessThan(250);
  });

  it.each([
    ["HTTP 500", () => new Response("boom", { status: 500 }), "http_error"],
    ["HTTP 302", () => new Response(null, { status: 302 }), "http_error"],
    ["malformed JSON", () => new Response("{not json", { status: 200 }), "malformed_response"],
    [
      "a rating above 5",
      () => json({ summaries: [summaryFor("p1", { averageRating: 5.5 })] }),
      "malformed_response",
    ],
    [
      "a negative review count",
      () => json({ summaries: [summaryFor("p1", { reviewCount: -1 })] }),
      "malformed_response",
    ],
    ["a bare array", () => json([summaryFor("p1")]), "malformed_response"],
    [
      "a network error",
      () => {
        throw new TypeError("fetch failed");
      },
      "network_error",
    ],
  ] as const)("returns {} and counts a failure for %s", async (_name, respond, reason) => {
    const { impl } = fakeFetch(respond);
    const client = createReviewsProofClient({ apiBaseUrl: BASE, tenantId: "t", fetchImpl: impl });
    await expect(client.getSummaries(["p1"])).resolves.toEqual({});
    expect(client.stats().failures).toBe(1);
    expect(client.stats().failuresByReason[reason]).toBe(1);
    expect(client.stats().cacheEntries).toBe(0);
  });

  it("keeps successful batches when another batch fails", async () => {
    const { impl } = fakeFetch((ids) =>
      ids.includes("p0") ? allFound(ids) : new Response("down", { status: 503 }),
    );
    const client = createReviewsProofClient({ apiBaseUrl: BASE, tenantId: "t", fetchImpl: impl });
    const ids = Array.from({ length: 60 }, (_, i) => `p${i}`);
    const result = await client.getSummaries(ids);
    expect(Object.keys(result)).toHaveLength(50);
    expect(client.stats().failuresByReason.http_error).toBe(1);
  });

  it("returns the 50 summaries of a finished batch when the next batch times out", async () => {
    const impl: typeof fetch = (_input, init) => {
      const ids = (JSON.parse(String(init?.body)) as { productIds: string[] }).productIds;
      if (ids.length === 50) {
        return Promise.resolve(allFound(ids));
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    };
    const client = createReviewsProofClient({
      apiBaseUrl: BASE,
      tenantId: "t",
      fetchImpl: impl,
      timeoutMs: 50,
    });
    const ids = Array.from({ length: 51 }, (_, i) => `p${i}`);
    const result = await client.getSummaries(ids);
    expect(Object.keys(result)).toHaveLength(50);
    expect(result.p50).toBeUndefined();
    expect(client.stats()).toMatchObject({
      failures: 1,
      failuresByReason: { timeout: 1 },
      cacheEntries: 50,
    });
    const again = await client.getSummaries(ids.slice(0, 50));
    expect(Object.keys(again)).toHaveLength(50);
    expect(client.stats().requests).toBe(2);
  });

  it("never lets a timed-out batch that resolves late overwrite a fresher cached summary", async () => {
    let releaseStale: ((response: Response) => void) | undefined;
    let call = 0;
    const impl: typeof fetch = (_input, init) => {
      call += 1;
      const ids = (JSON.parse(String(init?.body)) as { productIds: string[] }).productIds;
      if (ids.length === 50) {
        return Promise.resolve(allFound(ids));
      }
      if (call === 2) {
        // Batch 2 of the first lookup hangs past the deadline and ignores its abort signal.
        return new Promise<Response>((resolve) => {
          releaseStale = resolve;
        });
      }
      return Promise.resolve(
        json({ summaries: ids.map((id) => summaryFor(id, { reviewCount: 42 })) }),
      );
    };
    const client = createReviewsProofClient({
      apiBaseUrl: BASE,
      tenantId: "t",
      fetchImpl: impl,
      timeoutMs: 50,
    });
    const ids = Array.from({ length: 51 }, (_, i) => `p${i}`);
    const first = await client.getSummaries(ids);
    expect(Object.keys(first)).toHaveLength(50);
    expect(first.p50).toBeUndefined();

    const fresh = await client.getSummaries(["p50"]);
    expect(fresh.p50?.reviewCount).toBe(42);

    releaseStale?.(json({ summaries: [summaryFor("p50", { reviewCount: 1 })] }));
    await new Promise((resolve) => setTimeout(resolve, 10));

    const cachedAgain = await client.getSummaries(["p50"]);
    expect(cachedAgain.p50?.reviewCount).toBe(42);
    expect(client.stats()).toMatchObject({ failures: 1, failuresByReason: { timeout: 1 } });
    expect(client.stats().requests).toBe(3);
  });

  it("ignores summaries for products it did not ask about", async () => {
    const { impl } = fakeFetch(() => json({ summaries: [summaryFor("p1"), summaryFor("other")] }));
    const client = createReviewsProofClient({ apiBaseUrl: BASE, tenantId: "t", fetchImpl: impl });
    expect(Object.keys(await client.getSummaries(["p1"]))).toEqual(["p1"]);
  });

  it("strips HTML, scripts and control characters from snippets", async () => {
    const { impl } = fakeFetch(() =>
      json({
        summaries: [
          summaryFor("xss", {
            verifiedSnippet:
              'Great <b>fit</b>!<script>alert("x")</script><img src=x onerror=alert(1)>\u0000\u202e Love it &amp; more',
          }),
          summaryFor("empty", { verifiedSnippet: "<p>   </p>" }),
        ],
      }),
    );
    const client = createReviewsProofClient({ apiBaseUrl: BASE, tenantId: "t", fetchImpl: impl });
    const result = await client.getSummaries(["xss", "empty"]);
    expect(result["xss"]?.verifiedSnippet).toBe("Great fit ! Love it & more");
    expect(result["empty"]).toEqual(summaryFor("empty"));
  });

  it("refuses non-public or non-HTTPS base URLs and never calls fetch", async () => {
    const { impl, calls } = fakeFetch(allFound);
    for (const apiBaseUrl of [
      "http://reviews.archway.example",
      "https://localhost",
      "https://10.0.0.5",
      "https://169.254.169.254",
      "https://[::1]",
      "https://user:pass@reviews.archway.example",
      "https://intranet",
      "not a url",
    ]) {
      const client = createReviewsProofClient({ apiBaseUrl, tenantId: "t", fetchImpl: impl });
      expect(client.enabled, apiBaseUrl).toBe(false);
      expect(client.stats().disabledReason).toBe("invalid_api_base_url");
      await expect(client.getSummaries(["p1"])).resolves.toEqual({});
    }
    expect(calls).toHaveLength(0);
  });

  it("allows loopback HTTP only behind the explicit test flag", async () => {
    const { impl, calls } = fakeFetch(allFound);
    const client = createReviewsProofClient({
      apiBaseUrl: "http://127.0.0.1:4100/reviews",
      tenantId: "t",
      fetchImpl: impl,
      allowInsecureLoopbackForTests: true,
    });
    expect(client.enabled).toBe(true);
    await client.getSummaries(["p1"]);
    expect(calls[0]?.url).toBe("http://127.0.0.1:4100/reviews/v1/widgets/summary");
  });

  it("disables itself for a bad tenant id and skips invalid product ids", async () => {
    const { impl, calls } = fakeFetch(allFound);
    expect(
      createReviewsProofClient({ apiBaseUrl: BASE, tenantId: "t\n1", fetchImpl: impl }).stats()
        .disabledReason,
    ).toBe("invalid_tenant_id");
    const client = createReviewsProofClient({ apiBaseUrl: BASE, tenantId: "t", fetchImpl: impl });
    await client.getSummaries(["", " p", "p\u0000", "ok"]);
    expect(calls[0]?.productIds).toEqual(["ok"]);
    await expect(client.getSummaries(null as unknown as string[])).resolves.toEqual({});
  });
});

describe("sanitizeReviewSnippet", () => {
  it("cuts long text to 140 characters with an ellipsis", () => {
    const snippet = sanitizeReviewSnippet("a".repeat(500));
    expect(Array.from(snippet ?? "")).toHaveLength(140);
    expect(snippet?.endsWith("\u2026")).toBe(true);
  });

  it("drops encoded markup instead of decoding it", () => {
    expect(sanitizeReviewSnippet("&lt;script&gt;hi&lt;/script&gt;")).toBe("script hi /script");
    expect(sanitizeReviewSnippet(42)).toBeUndefined();
  });
});

describe("attachReviewProofToOffers", () => {
  const offers = [
    { productId: "good", variantId: "v1" },
    { productId: "low", variantId: "v2" },
    { productId: "few", variantId: "v3" },
    { productId: "missing", variantId: "v4" },
  ];
  const summaries = {
    good: summaryFor("good", { averageRating: 4.9, reviewCount: 128, verifiedSnippet: "Lovely" }),
    low: summaryFor("low", { averageRating: 3.9, reviewCount: 500 }),
    few: summaryFor("few", { averageRating: 5, reviewCount: 2 }),
  };

  it("attaches proof only above the default 4.0 rating and 1 review", () => {
    const result = attachReviewProofToOffers(offers, summaries);
    expect(result[0]).toEqual({
      productId: "good",
      variantId: "v1",
      reviewProof: { rating: 4.9, reviewCount: 128, verifiedSnippet: "Lovely" },
    });
    expect(result[1]).toBe(offers[1]);
    expect(result[2]?.reviewProof).toEqual({ rating: 5, reviewCount: 2 });
    expect(result[3]).toBe(offers[3]);
  });

  it("honours custom thresholds", () => {
    const result = attachReviewProofToOffers(offers, summaries, {
      minReviewCount: 10,
      minRating: 3.5,
    });
    expect(result.map((offer) => offer.reviewProof !== undefined)).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });

  it("does not read inherited keys from the summary map", () => {
    const result = attachReviewProofToOffers([{ productId: "toString" }], summaries);
    expect(result[0]?.reviewProof).toBeUndefined();
  });
});
