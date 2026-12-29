import { afterEach, describe, expect, it, vi } from "vitest";
import { computeProfileDigest } from "@archwayai/convert-config";
import { crossOrigin, expectedOrigin } from "../src/http";
import { applyEndpoint, loadConfigBaseline, review } from "../src/plan";
import { sample } from "../src/sample";
import { GET as health } from "../src/app/api/health/route";
import { GET as ready } from "../src/app/api/ready/route";
import { POST as plan } from "../src/app/api/config/plan/route";
import { POST as apply } from "../src/app/api/config/apply/route";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const tenantId = "0b5e6f2c-1d1a-4c3e-9f7a-2b8c9d0e1f2a";
const endpoint = "https://config.example.com/v1/config/apply";
const auth = "Bearer user-token";
const digest = "a".repeat(64);
const draft = { profile: sample, expectedVersion: 7, expectedDigest: digest };
const sampleDigest = computeProfileDigest(sample);

function configure() {
  vi.stubEnv("CONVERT_CONFIG_APPLY_URL", endpoint);
  vi.stubEnv("CONVERT_TENANT_ID", tenantId.toUpperCase());
  vi.stubEnv("CONVERT_CONFIG_EXPORT_URL", undefined);
  vi.stubEnv("CONVERT_ADMIN_ORIGIN", undefined);
}

function request(body: unknown, headers: Record<string, string> = {}) {
  return new Request("https://admin.example.com/api/config/apply", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: auth, ...headers },
    body: JSON.stringify(body),
  });
}

function upstream(...responses: (Response | Error)[]) {
  const send = vi.fn<typeof fetch>();
  for (const response of responses) {
    if (response instanceof Error) send.mockRejectedValueOnce(response);
    else send.mockResolvedValueOnce(response);
  }
  vi.stubGlobal("fetch", send);
  return send;
}

it("reports liveness and readiness without tenant data", async () => {
  expect(await health().json()).toEqual({ status: "ok" });
  expect(await ready().json()).toEqual({ status: "ready" });
});

it("canonicalizes reordered resources and plans additions, removals and edits", () => {
  const baseline = review({ ...sample, blocks: sample.blocks.toReversed() });
  expect(baseline).toMatchObject({
    valid: true,
    hasChanges: false,
    currentDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  const changed = review({
    ...sample,
    host: { ...sample.host, scopes: ["sample-scope"] },
    landingPages: [{ key: "spring", slug: "spring", title: "Spring", cmsDocumentRef: "spring" }],
  });
  expect(changed).toMatchObject({
    valid: true,
    hasChanges: true,
    summary: { added: 1, updated: 1, removed: sample.landingPages.length },
    currentDigest: baseline.currentDigest,
  });
  expect(changed.desiredDigest).not.toEqual(baseline.currentDigest);
});

it("rejects malformed JSON and invalid profiles without echoing sensitive input", async () => {
  const malformed = new Request(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" },
    body: "{",
  });
  expect((await plan(malformed)).status).toBe(400);
  const rejected = await plan(
    request({ ...sample, host: { ...sample.host, clientId: "user@example.com" } }),
  );
  expect(rejected.status).toBe(422);
  expect(await rejected.text()).not.toContain("user@example.com");
  expect(await (await plan(request(sample))).json()).toMatchObject({
    valid: true,
    hasChanges: false,
  });
});

/** A plan request whose body records whether the route ever pulled from it. */
function untouchedPlan(headers: Record<string, string>) {
  const access = { pulled: false };
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        access.pulled = true;
        controller.enqueue(new TextEncoder().encode(JSON.stringify(sample)));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  const planRequest = new Request("https://admin.example.com/api/config/plan", {
    method: "POST",
    headers,
    body,
    duplex: "half",
  } as RequestInit);
  return { planRequest, access };
}

describe("plan refuses before reading the body", () => {
  const json = { "content-type": "application/json" };

  it("in preview without browser headers or a credential, and for any cross-origin caller", async () => {
    const send = upstream();
    for (const live of [false, true]) {
      if (live) configure();
      for (const headers of [
        { ...json, authorization: auth, origin: "https://evil.example" },
        { ...json, authorization: auth, "sec-fetch-site": "cross-site" },
        { ...json, authorization: auth, "sec-fetch-site": "same-site" },
        { ...json, authorization: auth, origin: "null" },
        ...(live ? [] : [json, { ...json, "sec-fetch-site": "cross-site" }]),
      ]) {
        const { planRequest, access } = untouchedPlan(headers);
        const response = await plan(planRequest);
        expect(response.status, JSON.stringify(headers)).toBe(403);
        expect(await response.json()).toEqual({ error: "Cross-origin request rejected." });
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        expect(access.pulled).toBe(false);
      }
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("with 415 unless the body is application/json", async () => {
    for (const type of [
      undefined,
      "text/plain",
      "application/x-www-form-urlencoded",
      "multipart/form-data; boundary=x",
      "application/jsonx",
    ]) {
      const { planRequest, access } = untouchedPlan({
        "sec-fetch-site": "same-origin",
        ...(type ? { "content-type": type } : {}),
      });
      const response = await plan(planRequest);
      expect(response.status, type).toBe(415);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(access.pulled).toBe(false);
    }
    const { planRequest } = untouchedPlan({
      "content-type": "Application/JSON; charset=utf-8",
      "sec-fetch-site": "same-origin",
    });
    expect((await plan(planRequest)).status).toBe(200);
  });

  it("with 401 for a live gateway call without a bearer token, instead of the sample", async () => {
    configure();
    const send = upstream();
    for (const authorization of [undefined, "", "Basic abc", "Bearer a b"]) {
      const { planRequest, access } = untouchedPlan({
        ...json,
        "sec-fetch-site": "same-origin",
        ...(authorization === undefined ? {} : { authorization }),
      });
      const response = await plan(planRequest);
      expect(response.status, authorization).toBe(401);
      expect(await response.json()).toEqual({ error: "Sign in to review changes." });
      expect(access.pulled).toBe(false);
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("but still plans against the sample in preview for same-origin and gateway callers", async () => {
    const send = upstream();
    for (const headers of [
      { ...json, "sec-fetch-site": "same-origin" },
      { ...json, origin: "https://admin.example.com", "sec-fetch-site": "same-origin" },
      { ...json, authorization: auth },
    ]) {
      const { planRequest, access } = untouchedPlan(headers);
      const response = await plan(planRequest);
      expect(response.status, JSON.stringify(headers)).toBe(200);
      expect(await response.json()).toMatchObject({ valid: true, hasChanges: false });
      expect(access.pulled).toBe(true);
    }
    expect(send).not.toHaveBeenCalled();
  });
});

const at = (headers: Record<string, string> = {}) =>
  new Request("https://admin.example.com/api/config/apply", { method: "POST", headers });

describe("expectedOrigin and crossOrigin", () => {
  it("uses CONVERT_ADMIN_ORIGIN over forwarded headers and fails closed when it is not a web origin", () => {
    const forwarded = at({ "x-forwarded-host": "proxy.example.com", "x-forwarded-proto": "https" });
    vi.stubEnv("CONVERT_ADMIN_ORIGIN", "https://console.example.com/convert");
    expect(expectedOrigin(forwarded)).toBe("https://console.example.com");
    for (const value of ["not a url", "javascript:alert(1)", "data:text/plain,x"]) {
      vi.stubEnv("CONVERT_ADMIN_ORIGIN", value);
      expect(expectedOrigin(forwarded), value).toBeNull();
      expect(crossOrigin(at({ origin: "null" })), value).toBe(true);
    }
  });

  it("fails closed in production without CONVERT_ADMIN_ORIGIN instead of trusting X-Forwarded-Host", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("CONVERT_ADMIN_ORIGIN", undefined);
    const spoofable = {
      origin: "https://evil.example",
      "x-forwarded-host": "evil.example",
      "x-forwarded-proto": "https",
    };
    expect(expectedOrigin(at(spoofable))).toBeNull();
    expect(crossOrigin(at(spoofable))).toBe(true);
    expect(crossOrigin(at({ origin: "https://admin.example.com" }))).toBe(true);
    expect(crossOrigin(at({ "sec-fetch-site": "same-origin" }))).toBe(false);
    vi.stubEnv("CONVERT_ADMIN_ORIGIN", "https://admin.example.com");
    expect(crossOrigin(at({ origin: "https://admin.example.com" }))).toBe(false);
  });

  it("serves the production preview dry-run only when CONVERT_ADMIN_ORIGIN matches the browser Origin", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("CONSOLE_OIDC_ENABLED", undefined);
    vi.stubEnv("CONVERT_CONFIG_EXPORT_URL", undefined);
    vi.stubEnv("CONVERT_CONFIG_APPLY_URL", undefined);
    const preview = "http://127.0.0.1:3197";
    const browser = (profile: unknown = sample) =>
      new Request(`${preview}/api/config/plan`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: preview,
          "sec-fetch-site": "same-origin",
        },
        body: JSON.stringify(profile),
      });
    vi.stubEnv("CONVERT_ADMIN_ORIGIN", undefined);
    const refused = await plan(browser());
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: "Cross-origin request rejected." });
    vi.stubEnv("CONVERT_ADMIN_ORIGIN", preview);
    const missing = await plan(browser({ profile: { promos: [] } }));
    expect(await missing.json()).toEqual({
      error: "The settings file is missing its format version.",
    });
    const accepted = await plan(browser());
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ valid: true, hasChanges: false });
  });

  it("rejects a malformed X-Forwarded-Host or X-Forwarded-Proto outside production", () => {
    for (const headers of [
      { "x-forwarded-host": "admin.example.com, evil.example" },
      { "x-forwarded-host": "admin.example.com/evil" },
      { "x-forwarded-host": "user@admin.example.com" },
      { "x-forwarded-host": "admin example.com" },
      { "x-forwarded-host": "admin.example.com:99999" },
      { "x-forwarded-host": "admin.example.com", "x-forwarded-proto": "https, http" },
      { "x-forwarded-host": "admin.example.com", "x-forwarded-proto": "javascript" },
    ]) {
      expect(expectedOrigin(at(headers)), JSON.stringify(headers)).toBeNull();
      const browser = { ...headers, origin: "https://admin.example.com" };
      expect(crossOrigin(at(browser)), JSON.stringify(headers)).toBe(true);
    }
    expect(expectedOrigin(at({ "x-forwarded-host": "Console.Example.com:8443" }))).toBe(
      "https://console.example.com:8443",
    );
  });

  it("requires a same-origin fetch site, or a cookieless bearer call when the browser sent neither header", () => {
    const allowed = [
      { origin: "https://admin.example.com" },
      { origin: "https://admin.example.com", "sec-fetch-site": "same-origin" },
      { "sec-fetch-site": "same-origin" },
      { "sec-fetch-site": "none" },
      { authorization: auth },
    ];
    const refused = [
      { origin: "https://admin.example.com", "sec-fetch-site": "same-site" },
      { "sec-fetch-site": "same-site" },
      { "sec-fetch-site": "cross-site" },
      { origin: "https://evil.example", authorization: auth },
      {},
      { authorization: "Basic abc" },
      { authorization: "Bearer a b" },
      { authorization: auth, cookie: "session=1" },
      { cookie: "session=1" },
    ];
    for (const headers of allowed)
      expect(crossOrigin(at(headers)), JSON.stringify(headers)).toBe(false);
    for (const headers of refused)
      expect(crossOrigin(at(headers)), JSON.stringify(headers)).toBe(true);
  });
});

describe("apply fails closed", () => {
  it("without a trusted endpoint or a valid server-side tenant", async () => {
    const send = upstream();
    vi.stubEnv("CONVERT_CONFIG_APPLY_URL", undefined);
    vi.stubEnv("CONVERT_TENANT_ID", tenantId);
    expect((await apply(request(draft))).status).toBe(503);
    vi.stubEnv("CONVERT_CONFIG_APPLY_URL", endpoint);
    for (const tenant of [undefined, "", "tenant-1", tenantId + "0", `{${tenantId}}`]) {
      vi.stubEnv("CONVERT_TENANT_ID", tenant);
      const response = await apply(request(draft));
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: "Apply is unavailable." });
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("without a single well-formed bearer token", async () => {
    configure();
    const send = upstream();
    for (const authorization of ["", "Bearer ", "Bearer  ", "Bearer a b", "Basic abc", "bearer"]) {
      const response = await apply(request(draft, { authorization }));
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "Sign in to apply changes." });
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("for cross-origin requests with a JSON reason", async () => {
    configure();
    const send = upstream();
    for (const headers of [
      { origin: "https://evil.example" },
      { origin: "https://admin.example.com", "sec-fetch-site": "cross-site" },
      {
        origin: "https://admin.example.com",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "console.example.com",
      },
    ]) {
      const response = await apply(request(draft, headers));
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "Cross-origin request rejected." });
    }
    vi.stubEnv("CONVERT_ADMIN_ORIGIN", "https://console.example.com");
    expect((await apply(request(draft, { origin: "https://admin.example.com" }))).status).toBe(403);
    expect(send).not.toHaveBeenCalled();
  });

  it("for browser payloads outside the allowlist", async () => {
    configure();
    const send = upstream();
    for (const body of [
      null,
      [],
      { ...draft, expectedVersion: undefined },
      { ...draft, expectedVersion: -1 },
      { ...draft, expectedVersion: 1.5 },
      { ...draft, expectedDigest: undefined },
      { ...draft, expectedDigest: "bad" },
      { ...draft, profile: {} },
      { ...draft, dryRun: "yes" },
      { ...draft, force: true },
      { ...draft, force: false },
      { ...draft, actor: "someone@example.com" },
      { ...draft, tenantId },
      { ...draft, extra: 1 },
    ]) {
      const response = await apply(request(body));
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(await response.text()).not.toContain("someone@example.com");
    }
    expect(send).not.toHaveBeenCalled();
  });
});

describe("apply forwards the apps/api PUT /v1/config/apply contract", () => {
  it("binds the server tenant, both preconditions and the caller's bearer token", async () => {
    configure();
    const send = upstream(
      Response.json({ applied: true, dryRun: false, noOp: false, version: 8, digest }),
      Response.json({ applied: false, dryRun: true, noOp: false, version: 7, digest }),
    );
    await apply(request(draft, { origin: "https://admin.example.com" }));
    await apply(request({ ...draft, dryRun: true }));
    const [url, init] = send.mock.calls[0]!;
    expect(url).toBe(endpoint);
    expect(init).toMatchObject({
      method: "PUT",
      redirect: "error",
      headers: { authorization: auth, "content-type": "application/json" },
    });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    const forwarded = JSON.parse(String(init?.body));
    expect(Object.keys(forwarded).toSorted()).toEqual([
      "expectedDigest",
      "expectedVersion",
      "profile",
      "tenantId",
    ]);
    expect(forwarded).toMatchObject({ tenantId, expectedVersion: 7, expectedDigest: digest });
    expect(review(forwarded.profile).hasChanges).toBe(false);
    const dryRun = JSON.parse(String(send.mock.calls[1]![1]?.body));
    expect(dryRun).toMatchObject({ tenantId, dryRun: true });
    expect(dryRun).not.toHaveProperty("force");
    expect(dryRun).not.toHaveProperty("actor");
  });

  it("accepts the origin a reverse proxy forwards", async () => {
    configure();
    upstream(Response.json({ applied: true, dryRun: false, noOp: false, version: 8, digest }));
    const response = await apply(
      request(draft, {
        origin: "https://console.example.com",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "console.example.com",
      }),
    );
    expect(response.status).toBe(200);
  });

  it("returns sanitized applied, no-op and dry-run results", async () => {
    configure();
    const summary = { hasChanges: false, summary: { added: 0, updated: 0, removed: 0 } };
    upstream(
      Response.json({
        tenantId,
        applied: true,
        dryRun: false,
        noOp: false,
        version: 8,
        digest,
        internal: "private detail",
      }),
      Response.json({ tenantId, applied: false, dryRun: false, noOp: true, version: 7, digest }),
      Response.json({
        applied: false,
        dryRun: true,
        noOp: true,
        version: 7,
        digest,
        plan: summary,
      }),
    );
    const applied = await apply(request(draft));
    expect(applied.status).toBe(200);
    expect(await applied.json()).toEqual({
      applied: true,
      noOp: false,
      dryRun: false,
      version: 8,
      digest,
    });
    expect(await (await apply(request(draft))).json()).toEqual({
      applied: false,
      noOp: true,
      dryRun: false,
      version: 7,
      digest,
    });
    expect(await (await apply(request({ ...draft, dryRun: true }))).json()).toEqual({
      applied: false,
      noOp: true,
      dryRun: true,
      version: 7,
      digest,
      plan: summary,
    });
  });

  it.each([
    [400, 400, "Profile failed server validation."],
    [401, 401, "Sign in to apply changes."],
    [403, 403, "You do not have permission to modify this tenant."],
    [404, 404, "Tenant not found."],
    [409, 409, "Configuration changed since this draft was loaded. Refresh and review again."],
    [413, 413, "Request body exceeds 1 MiB limit."],
    [422, 502, "Configuration API is unavailable."],
    [500, 502, "Configuration API is unavailable."],
    [503, 502, "Configuration API is unavailable."],
  ])("maps upstream %i to %i without echoing internals", async (status, expected, error) => {
    configure();
    upstream(Response.json({ error: "private detail", actualDigest: digest }, { status }));
    const response = await apply(request(draft));
    expect(response.status).toBe(expected);
    expect(await response.json()).toEqual({ error });
  });

  it("maps network failures, timeouts and malformed success bodies to 502", async () => {
    configure();
    upstream(
      new TypeError("fetch failed: private detail"),
      new DOMException("The operation timed out.", "TimeoutError"),
      new Response("private detail", { status: 200 }),
      Response.json({ applied: "yes", version: 8, digest }),
      Response.json({ applied: true, dryRun: false, noOp: false, version: 8, digest: "bad" }),
    );
    for (let i = 0; i < 5; i++) {
      const response = await apply(request(draft));
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({ error: "Configuration API is unavailable." });
    }
  });
});

describe("apply responses are private and upstream reads are bounded", () => {
  const noStore = "private, no-store";

  it("marks success, upstream failures and local denials private, no-store", async () => {
    configure();
    upstream(
      Response.json({ applied: true, dryRun: false, noOp: false, version: 8, digest }),
      Response.json({ error: "x" }, { status: 409 }),
      new TypeError("fetch failed"),
    );
    for (const expected of [200, 409, 502]) {
      const response = await apply(request(draft));
      expect(response.status).toBe(expected);
      expect(response.headers.get("cache-control")).toBe(noStore);
    }
    const invalid = await apply(request({ nope: true }));
    expect(invalid.status).toBe(400);
    expect(invalid.headers.get("cache-control")).toBe(noStore);
    const unauthenticated = await apply(
      new Request("https://admin.example.com/api/config/apply", {
        method: "POST",
        body: JSON.stringify(draft),
      }),
    );
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get("cache-control")).toBe(noStore);
  });

  it("returns 502 for an oversized declared or streamed upstream body, cancelling the read", async () => {
    configure();
    const cancelled = vi.fn();
    const declared = new Response(new ReadableStream<Uint8Array>({ cancel: cancelled }), {
      status: 200,
      headers: { "content-length": String(1_048_576 + 1) },
    });
    const chunk = new TextEncoder().encode(" ".repeat(64 * 1024));
    let pulls = 0;
    const streamedCancel = vi.fn();
    const oversized = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls++;
          controller.enqueue(chunk);
        },
        cancel: streamedCancel,
      }),
      { status: 200 },
    );
    upstream(declared, oversized, new Response("{not json", { status: 200 }));
    for (let i = 0; i < 3; i++) {
      const response = await apply(request(draft));
      expect(response.status).toBe(502);
      expect(response.headers.get("cache-control")).toBe(noStore);
      expect(await response.json()).toEqual({ error: "Configuration API is unavailable." });
    }
    expect(cancelled).toHaveBeenCalled();
    expect(streamedCancel).toHaveBeenCalled();
    expect(pulls).toBeLessThan(40);
  });
});

function streamed(path: string, counter: { pulls: number }) {
  const chunk = new TextEncoder().encode("x".repeat(64 * 1024));
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      counter.pulls++;
      controller.enqueue(chunk);
    },
  });
  return new Request("https://admin.example.com" + path, {
    method: "POST",
    headers: { authorization: auth, "content-type": "application/json" },
    body,
    duplex: "half",
  } as RequestInit);
}

describe("config routes cap request bodies at 1 MiB", () => {
  const limit = 1024 * 1024;
  const oversized = JSON.stringify({ padding: "x".repeat(limit) });

  for (const [name, route, path] of [
    ["plan", plan, "/api/config/plan"],
    ["apply", apply, "/api/config/apply"],
  ] as const) {
    it(`rejects oversized ${name} bodies with and without Content-Length`, async () => {
      configure();
      const send = upstream();
      const headers = { authorization: auth, "content-type": "application/json" };
      const declared = new Request("https://admin.example.com" + path, {
        method: "POST",
        headers: { ...headers, "content-length": String(limit + 1) },
        body: "{}",
      });
      const undeclared = new Request("https://admin.example.com" + path, {
        method: "POST",
        headers,
        body: oversized,
      });
      const counter = { pulls: 0 };
      for (const req of [declared, undeclared, streamed(path, counter)]) {
        const response = await route(req);
        expect(response.status).toBe(413);
        expect(await response.json()).toEqual({ error: "Request body exceeds 1 MiB limit." });
      }
      expect(counter.pulls).toBeLessThanOrEqual(limit / (64 * 1024) + 2);
      expect(send).not.toHaveBeenCalled();
    });
  }
});

describe("applyEndpoint", () => {
  it("accepts only public HTTPS endpoints without credentials, query or fragment", () => {
    for (const url of [
      "http://config.example.com/apply",
      "https://user:pass@config.example.com/apply",
      "https://config.example.com/apply?tenantId=x",
      "https://config.example.com/apply#x",
      "https://localhost/apply",
      "https://api.localhost/apply",
      "https://127.0.0.1/apply",
      "https://127.1/apply",
      "https://0x7f000001/apply",
      "https://[::1]/apply",
      "https://[::]/apply",
      "https://[::ffff:127.0.0.1]/apply",
      "https://169.254.169.254/latest",
      "https://[fe80::1]/apply",
      "https://[fd00::1]/apply",
      "https://10.0.0.8/apply",
      "https://172.16.0.1/apply",
      "https://172.31.255.255/apply",
      "https://192.168.1.10/apply",
      "https://0.0.0.0/apply",
      "not a url",
    ]) {
      vi.stubEnv("CONVERT_CONFIG_APPLY_URL", url);
      expect(applyEndpoint(), url).toBeNull();
    }
    for (const url of [endpoint, "https://172.32.0.1/apply", "https://8.8.8.8/apply"]) {
      vi.stubEnv("CONVERT_CONFIG_APPLY_URL", url);
      expect(applyEndpoint(), url).toBe(url);
    }
  });
});

describe("loadConfigBaseline", () => {
  const live = { tenantId, version: 7, digest, profile: sample };

  it("uses the sample profile in preview without calling the API", async () => {
    const send = upstream();
    vi.stubEnv("CONVERT_CONFIG_APPLY_URL", undefined);
    expect(await loadConfigBaseline(auth)).toMatchObject({
      source: "sample",
      version: 1,
      digest: sampleDigest,
      applyEnabled: false,
    });
    configure();
    expect(await loadConfigBaseline(null)).toMatchObject({
      source: "unavailable",
      status: 401,
      applyEnabled: false,
    });
    expect(await loadConfigBaseline("Bearer a b")).toMatchObject({ source: "unavailable" });
    expect(send).not.toHaveBeenCalled();
  });

  it("loads the live version, digest and profile with the caller's token", async () => {
    configure();
    const send = upstream(Response.json(live));
    const inbound = new Request("https://admin.example.com/api/config/baseline");
    const baseline = await loadConfigBaseline(auth, inbound);
    expect(baseline).toMatchObject({ source: "live", version: 7, digest, applyEnabled: true });
    expect("profile" in baseline && baseline.profile).toEqual(sample);
    const [url, init] = send.mock.calls[0]!;
    expect(url).toBe(`https://config.example.com/v1/config/export?tenantId=${tenantId}`);
    expect(init).toMatchObject({
      method: "GET",
      redirect: "error",
      headers: { authorization: auth },
    });
    expect(init?.signal).toBe(inbound.signal);
  });

  it("prefers an explicit export URL", async () => {
    configure();
    vi.stubEnv("CONVERT_CONFIG_EXPORT_URL", "https://export.example.com/v1/config/export");
    const send = upstream(Response.json(live));
    await loadConfigBaseline(auth);
    expect(send.mock.calls[0]![0]).toBe(
      `https://export.example.com/v1/config/export?tenantId=${tenantId}`,
    );
  });

  it("withholds the profile when the export fails", async () => {
    configure();
    upstream(
      new TypeError("fetch failed"),
      new Response("nope", { status: 401 }),
      Response.json({ ...live, digest: "bad" }),
      Response.json({ ...live, profile: {} }),
      Response.json({ ...live, tenantId: undefined }),
      Response.json({ ...live, tenantId: 7 }),
      Response.json({ ...live, tenantId: "7d1a3b1e-4c53-4b0a-9d0e-0b1f7a0c9a11" }),
    );
    for (let i = 0; i < 7; i++)
      expect(await loadConfigBaseline(auth)).toMatchObject({
        source: "unavailable",
        status: i === 1 ? 401 : 502,
        applyEnabled: false,
      });
  });
});

it("plans against the live baseline when the gateway token is present", async () => {
  configure();
  const changed = {
    ...sample,
    landingPages: sample.landingPages.map((page) => ({ ...page, enabled: false })),
  };
  const send = upstream(Response.json({ tenantId, version: 7, digest, profile: changed }));
  const response = await plan(request(sample));
  expect(await response.json()).toMatchObject({ valid: true, hasChanges: true });
  expect(send.mock.calls[0]![1]).toMatchObject({ headers: { authorization: auth } });
});

it("does not show sample settings for a partially configured live source", async () => {
  configure();
  vi.stubEnv("CONVERT_TENANT_ID", undefined);
  expect(await loadConfigBaseline(auth)).toMatchObject({ source: "unavailable", status: 502 });
});
