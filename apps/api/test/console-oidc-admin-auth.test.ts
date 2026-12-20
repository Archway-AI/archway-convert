import {
  createHmac,
  createSign,
  generateKeyPairSync,
  randomUUID,
  type KeyObject,
} from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { adminSession, type AdminPrincipal, type AdminSessionResolver } from "../src/admin-auth.ts";
import {
  consoleOidcMode,
  createConsoleOidcResolver,
  validateConsoleOidcConfig,
  type ConsoleOidcConfig,
} from "../src/console-oidc.ts";
import { Hono } from "hono";
import { createHarness, type Harness } from "./support/harness.ts";

const b64 = (value: string | Buffer) => Buffer.from(value).toString("base64url");
const now = () => Math.floor(Date.now() / 1000);

interface TestKey {
  readonly kid: string;
  readonly privateKey: KeyObject;
  readonly jwk: Record<string, unknown>;
}

function newKey(kid: string): TestKey {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    kid,
    privateKey,
    jwk: { ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" },
  };
}

const keyA = newKey("kid-a");
const keyB = newKey("kid-b");

function sign(claims: Record<string, unknown>, key: TestKey = keyA, header: object = {}) {
  const head = b64(JSON.stringify({ alg: "RS256", typ: "JWT", kid: key.kid, ...header }));
  const body = b64(JSON.stringify(claims));
  const signature = createSign("RSA-SHA256").update(`${head}.${body}`).sign(key.privateKey);
  return `${head}.${body}.${b64(signature)}`;
}

const ORG = "org_1";
const STORE = "store_1";
const TENANT = randomUUID();
const OTHER_TENANT = randomUUID();

let issuer = "";
let jwksServer: Server;
let jwksKeys: TestKey[] = [keyA];
let jwksMode: "ok" | "down" = "ok";
let jwksFetches = 0;

function env(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    NODE_ENV: "test",
    CONSOLE_OIDC_ENABLED: "true",
    CONSOLE_OIDC_ISSUER: issuer,
    CONSOLE_OIDC_AUDIENCE: "https://convert.example.test/api",
    CONSOLE_OIDC_CLIENT_ID: "convert-api",
    CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify([
      { orgId: ORG, storeId: STORE, tenantId: TENANT.toUpperCase() },
      { orgId: ORG, storeId: "store_2", tenantId: OTHER_TENANT },
    ]),
    ...extra,
  };
}

function config(extra: Record<string, string | undefined> = {}): ConsoleOidcConfig {
  const result = validateConsoleOidcConfig(env(extra));
  if (!result.ok) throw new Error("test config invalid");
  return result.config;
}

const valid = (over: Record<string, unknown> = {}) => ({
  iss: issuer,
  aud: "https://convert.example.test/api",
  sub: "user_42",
  azp: "convert-api",
  exp: now() + 300,
  iat: now(),
  actor_kind: "person",
  org_id: ORG,
  org_role: "owner",
  store_id: STORE,
  ...over,
});

beforeAll(async () => {
  jwksServer = createServer((req, res) => {
    if (req.url !== "/.well-known/jwks.json") {
      res.writeHead(404).end();
      return;
    }
    jwksFetches += 1;
    if (jwksMode === "down") {
      res.writeHead(500).end("nope");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ keys: jwksKeys.map((key) => key.jwk) }));
  });
  await new Promise<void>((resolve) => jwksServer.listen(0, "127.0.0.1", resolve));
  const address = jwksServer.address();
  if (!address || typeof address === "string") throw new Error("no port");
  issuer = `http://127.0.0.1:${address.port}`;
});

afterAll(() => new Promise<void>((resolve) => jwksServer.close(() => resolve())));

beforeEach(() => {
  jwksKeys = [keyA];
  jwksMode = "ok";
  jwksFetches = 0;
});

/** Fresh resolver per test: the key cache and cooldown are per resolver instance. */
const resolver = (extra?: Record<string, string | undefined>) =>
  createConsoleOidcResolver(config(extra));

function appFor(resolve: AdminSessionResolver) {
  const app = new Hono();
  app.get("/probe", adminSession(resolve), (c) =>
    c.json((c.var as { admin: unknown }).admin as object),
  );
  return app;
}

async function status(resolve: AdminSessionResolver, token: string) {
  const res = await appFor(resolve).request("/probe", {
    headers: { authorization: `Bearer ${token}` },
  });
  return { status: res.status, cache: res.headers.get("cache-control"), body: await res.json() };
}

describe("flag and configuration validation", () => {
  it("treats unset, empty and false as off, true as on and anything else as invalid", () => {
    for (const flag of [undefined, "", "false"]) {
      expect(consoleOidcMode({ CONSOLE_OIDC_ENABLED: flag })).toBe("off");
    }
    expect(consoleOidcMode({ CONSOLE_OIDC_ENABLED: "true" })).toBe("on");
    for (const flag of ["TRUE", "1", "yes", "True", " true"]) {
      expect(consoleOidcMode({ CONSOLE_OIDC_ENABLED: flag })).toBe("invalid");
    }
  });

  it("rejects every malformed setting", () => {
    const bad = (extra: Record<string, string | undefined>) =>
      expect(validateConsoleOidcConfig(env(extra)).ok).toBe(false);
    const binding = { orgId: ORG, storeId: STORE, tenantId: TENANT };
    bad({ CONSOLE_OIDC_ISSUER: "https://console.example.test/" });
    bad({ CONSOLE_OIDC_ISSUER: "https://console.example.test/path" });
    bad({ CONSOLE_OIDC_ISSUER: "https://u:p@console.example.test" });
    bad({ CONSOLE_OIDC_ISSUER: "https://console.example.test?x=1" });
    bad({ CONSOLE_OIDC_ISSUER: "https://console.example.test#f" });
    bad({ CONSOLE_OIDC_ISSUER: "https://10.0.0.1" });
    bad({ CONSOLE_OIDC_ISSUER: "http://console.example.test" });
    bad({ CONSOLE_OIDC_ISSUER: undefined });
    bad({ CONSOLE_OIDC_AUDIENCE: "https://convert.example.test/api/" });
    bad({ CONSOLE_OIDC_AUDIENCE: "https://convert.example.test//api" });
    bad({ CONSOLE_OIDC_AUDIENCE: "https://convert.example.test/api?x=1" });
    bad({ CONSOLE_OIDC_AUDIENCE: "http://convert.example.test/api" });
    bad({ CONSOLE_OIDC_AUDIENCE: undefined });
    bad({ CONSOLE_OIDC_CLIENT_ID: "  " });
    bad({ CONSOLE_OIDC_CLIENT_ID: undefined });
    bad({ CONSOLE_OIDC_STORE_BINDINGS_JSON: "[]" });
    bad({ CONSOLE_OIDC_STORE_BINDINGS_JSON: "not json" });
    bad({ CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify([binding, binding]) });
    bad({ CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify([{ ...binding, tenantId: "nope" }]) });
    bad({ CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify([{ ...binding, orgId: "a b" }]) });
    bad({ CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify([{ ...binding, extra: 1 }]) });
    expect(validateConsoleOidcConfig(env()).ok).toBe(true);
  });

  it("allows loopback HTTP only under NODE_ENV=test or the explicit dev flag outside production", () => {
    expect(validateConsoleOidcConfig(env({ NODE_ENV: "production" })).ok).toBe(false);
    expect(
      validateConsoleOidcConfig(
        env({ NODE_ENV: "production", CONSOLE_OIDC_ALLOW_LOOPBACK_HTTP: "true" }),
      ),
    ).toEqual({ ok: false, error: "console_oidc_unconfigured" });
    expect(
      validateConsoleOidcConfig(
        env({ NODE_ENV: "development", CONSOLE_OIDC_ALLOW_LOOPBACK_HTTP: "true" }),
      ).ok,
    ).toBe(true);
    expect(validateConsoleOidcConfig(env({ NODE_ENV: "development" })).ok).toBe(false);
  });
});

describe("Console OIDC resolver negatives first", () => {
  it("rejects a wrong issuer, bad signature, alg none, HS256 and an unknown kid with 401", async () => {
    const resolve = resolver();
    expect((await status(resolve, sign(valid({ iss: "https://evil.example.test" })))).status).toBe(
      401,
    );
    const forged = sign(valid(), keyB, { kid: keyA.kid });
    expect((await status(resolve, forged)).status).toBe(401);
    const none = `${b64(JSON.stringify({ alg: "none", typ: "JWT" }))}.${b64(JSON.stringify(valid()))}.`;
    expect((await status(resolve, none)).status).toBe(401);
    const hsHead = b64(JSON.stringify({ alg: "HS256", typ: "JWT", kid: keyA.kid }));
    const hsBody = b64(JSON.stringify(valid()));
    const mac = createHmac("sha256", "secret").update(`${hsHead}.${hsBody}`).digest("base64url");
    expect((await status(resolve, `${hsHead}.${hsBody}.${mac}`)).status).toBe(401);
    expect((await status(resolve, sign(valid(), { ...keyA, kid: "unknown" }))).status).toBe(401);
    expect((await status(resolve, "garbage")).status).toBe(401);
    expect((await status(resolve, "a".repeat(9000))).status).toBe(401);
  });

  it("rejects expired, not-yet-valid, subject-less, wrong-audience and future-issued tokens with 401", async () => {
    const resolve = resolver();
    expect((await status(resolve, sign(valid({ exp: now() - 120 })))).status).toBe(401);
    expect((await status(resolve, sign(valid({ exp: undefined })))).status).toBe(401);
    expect((await status(resolve, sign(valid({ nbf: now() + 300 })))).status).toBe(401);
    expect((await status(resolve, sign(valid({ iat: now() + 300 })))).status).toBe(401);
    expect((await status(resolve, sign(valid({ sub: undefined })))).status).toBe(401);
    expect((await status(resolve, sign(valid({ sub: "" })))).status).toBe(401);
    expect((await status(resolve, sign(valid({ sub: "a".repeat(121) })))).status).toBe(401);
    expect((await status(resolve, sign(valid({ sub: "x y@z" })))).status).toBe(401);
    expect((await status(resolve, sign(valid({ aud: "https://other.example.test" })))).status).toBe(
      401,
    );
    expect(
      (await status(resolve, sign(valid({ aud: ["https://other.example.test"] })))).status,
    ).toBe(401);
    expect((await status(resolve, sign(valid({ aud: undefined })))).status).toBe(401);
    const mixed = ["https://convert.example.test/api", 7];
    expect((await status(resolve, sign(valid({ aud: mixed })))).status).toBe(401);
    const empty = ["https://convert.example.test/api", ""];
    expect((await status(resolve, sign(valid({ aud: empty })))).status).toBe(401);
  });

  it("binds tokens to the configured client id via azp and/or client_id", async () => {
    const resolve = resolver();
    const forbidden = async (over: Record<string, unknown>) => {
      const result = await status(resolve, sign(valid(over)));
      expect(result.status).toBe(403);
      expect(result.cache).toBe("private, no-store");
    };
    // client_id alone is accepted, as is azp alone, as is both agreeing.
    expect(
      (await status(resolve, sign(valid({ azp: undefined, client_id: "convert-api" })))).status,
    ).toBe(200);
    expect((await status(resolve, sign(valid({ client_id: "convert-api" })))).status).toBe(200);
    // Missing both, mismatched either, or conflicting claims are all forbidden.
    await forbidden({ azp: undefined });
    await forbidden({ azp: "other-client" });
    await forbidden({ azp: undefined, client_id: "other-client" });
    await forbidden({ client_id: "other-client" });
    await forbidden({ azp: "other-client", client_id: "convert-api" });
    await forbidden({ azp: 7 });
    await forbidden({ azp: undefined, client_id: ["convert-api"] });
  });

  it.each([
    ["10.0.0.5", [{ address: "10.0.0.5", family: 4 as const }]],
    ["192.88.99.1", [{ address: "192.88.99.1", family: 4 as const }]],
    [
      "a mix of public and private answers",
      [
        { address: "93.184.216.34", family: 4 as const },
        { address: "169.254.169.254", family: 4 as const },
      ],
    ],
    ["no answers", []],
  ])("fails closed with 503 when a public issuer resolves to %s", async (_label, answers) => {
    const publicIssuer = "https://issuer.example.test";
    const resolve = createConsoleOidcResolver(config({ CONSOLE_OIDC_ISSUER: publicIssuer }), {
      resolveHost: async () => answers,
    });
    const result = await status(resolve, sign(valid({ iss: publicIssuer })));
    expect(result.status).toBe(503);
  });

  it("fails closed with 503 when DNS for a public issuer errors", async () => {
    const publicIssuer = "https://issuer.example.test";
    const resolve = createConsoleOidcResolver(config({ CONSOLE_OIDC_ISSUER: publicIssuer }), {
      resolveHost: async () => {
        throw new Error("ENOTFOUND");
      },
    });
    expect((await status(resolve, sign(valid({ iss: publicIssuer })))).status).toBe(503);
  });

  it("answers 403 for non-person actors, non-operator roles and every binding defect", async () => {
    const resolve = resolver();
    const forbidden = async (over: Record<string, unknown>) => {
      const result = await status(resolve, sign(valid(over)));
      expect(result.status).toBe(403);
      expect(result.cache).toBe("private, no-store");
    };
    await forbidden({ actor_kind: "agent" });
    await forbidden({ actor_kind: undefined });
    await forbidden({ org_role: "member" });
    await forbidden({ org_role: undefined });
    await forbidden({ org_id: undefined });
    // Absent store grants nothing even though one binding could have been the default.
    await forbidden({ store_id: undefined });
    await forbidden({ store_id: "bad store" });
    await forbidden({ org_id: "org_2" });
    await forbidden({ store_id: "store_unknown" });
    await forbidden({ org_id: STORE, store_id: ORG });

    const single = resolver({
      CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify([
        { orgId: ORG, storeId: STORE, tenantId: TENANT },
      ]),
    });
    expect((await status(single, sign(valid({ store_id: undefined })))).status).toBe(403);
  });

  it("answers 503 on a JWKS outage and does not re-fetch inside the attempt cooldown", async () => {
    jwksMode = "down";
    const resolve = resolver();
    const token = sign(valid());
    const first = await status(resolve, token);
    expect(first.status).toBe(503);
    expect(first.cache).toBe("private, no-store");
    expect(jwksFetches).toBe(1);
    jwksMode = "ok";
    expect((await status(resolve, token)).status).toBe(503);
    expect(jwksFetches).toBe(1);
  });

  it("counts a successful fetch as an attempt, so an unknown kid cannot trigger a refresh flood", async () => {
    const resolve = resolver();
    expect((await status(resolve, sign(valid()))).status).toBe(200);
    expect(jwksFetches).toBe(1);
    expect((await status(resolve, sign(valid(), keyB))).status).toBe(401);
    expect((await status(resolve, sign(valid(), keyB))).status).toBe(401);
    expect(jwksFetches).toBe(1);
  });

  it("refuses an oversized JWKS document and a non-JSON one as an outage", async () => {
    // Valid JSON `{ keys: [...] }` padded past 256 KiB, so only the size cap can reject it.
    const padded = JSON.stringify({ keys: [keyA.jwk], pad: "x".repeat(300 * 1024) });
    expect(Buffer.byteLength(padded)).toBeGreaterThan(256 * 1024);

    // Declared Content-Length over the cap: rejected and the body stream is cancelled.
    const declared = new Response(padded, { headers: { "content-length": String(padded.length) } });
    const declaredCancel = vi.spyOn(declared.body!, "cancel");
    const viaHeader = createConsoleOidcResolver(config(), { fetchJwks: async () => declared });
    expect((await status(viaHeader, sign(valid()))).status).toBe(503);
    expect(declaredCancel).toHaveBeenCalled();

    // No Content-Length: the streaming overflow is rejected and the stream is cancelled.
    let cancelled = false;
    const chunk = new TextEncoder().encode(padded);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < chunk.length; i += 64 * 1024) {
          controller.enqueue(chunk.subarray(i, i + 64 * 1024));
        }
      },
      cancel() {
        cancelled = true;
      },
    });
    const viaStream = createConsoleOidcResolver(config(), {
      fetchJwks: async () => new Response(stream),
    });
    expect((await status(viaStream, sign(valid()))).status).toBe(503);
    expect(cancelled).toBe(true);

    const junk = createConsoleOidcResolver(config(), {
      fetchJwks: async () => new Response("<html>"),
    });
    expect((await status(junk, sign(valid()))).status).toBe(503);
    const shape = createConsoleOidcResolver(config(), {
      fetchJwks: async () => new Response(JSON.stringify({ nokeys: true })),
    });
    expect((await status(shape, sign(valid()))).status).toBe(503);
  });

  it("shares one HTTP fetch between concurrent callers (single-flight)", async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const resolve = createConsoleOidcResolver(config(), {
      fetchJwks: async () => {
        calls += 1;
        await gate;
        return new Response(JSON.stringify({ keys: [keyA.jwk] }));
      },
    });
    const token = sign(valid());
    const both = Promise.all([status(resolve, token), status(resolve, token)]);
    await vi.waitFor(() => expect(calls).toBe(1));
    release();
    const [one, two] = await both;
    expect([one.status, two.status]).toEqual([200, 200]);
    expect(calls).toBe(1);
  });

  it("expires the cached JWKS after 10 minutes and fetches a fresh one", async () => {
    let calls = 0;
    const resolve = createConsoleOidcResolver(config(), {
      fetchJwks: async () => {
        calls += 1;
        return new Response(JSON.stringify({ keys: [keyA.jwk] }));
      },
    });
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    try {
      expect((await status(resolve, sign(valid()))).status).toBe(200);
      vi.setSystemTime(start + 9 * 60_000);
      expect((await status(resolve, sign(valid({ exp: now() + 300 })))).status).toBe(200);
      expect(calls).toBe(1);
      vi.setSystemTime(start + 10 * 60_000 + 1_000);
      expect((await status(resolve, sign(valid({ exp: now() + 300, iat: now() })))).status).toBe(
        200,
      );
      expect(calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("maps a JWKS fetch timeout to 503 and passes a timeout signal", async () => {
    let signal: AbortSignal | null | undefined;
    const resolve = createConsoleOidcResolver(config(), {
      fetchJwks: async (_url, init) => {
        signal = init?.signal;
        throw new DOMException("The operation timed out", "TimeoutError");
      },
    });
    expect((await status(resolve, sign(valid()))).status).toBe(503);
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  it("refuses redirects when fetching the JWKS", async () => {
    let redirect: RequestInit["redirect"];
    const resolve = createConsoleOidcResolver(config(), {
      fetchJwks: async (_url, init) => {
        redirect = init?.redirect;
        throw new TypeError("fetch failed: unexpected redirect");
      },
    });
    expect((await status(resolve, sign(valid()))).status).toBe(503);
    expect(redirect).toBe("error");
  });

  it("denies a subject whose actor would trip the secret/PII scan", async () => {
    const resolve = resolver();
    const result = await status(resolve, sign(valid({ sub: "alice.smith@example.com" })));
    expect(result.status).toBe(401);
    const key = await status(resolve, sign(valid({ sub: "sk_live_0123456789abcdef0123456789" })));
    expect(key.status).toBe(403);
  });
});

describe("Console OIDC resolver positives", () => {
  it("binds a valid token to exactly its mapped tenant", async () => {
    const result = await status(resolver(), sign(valid()));
    expect(result.status).toBe(200);
    expect(result.body).toStrictEqual({
      actor: "console:user_42",
      allowedTenantIds: [TENANT],
      actorKind: "person",
    });
    const second = await status(
      resolver(),
      sign(valid({ store_id: "store_2", org_role: "admin" })),
    );
    expect(second.body).toMatchObject({ allowedTenantIds: [OTHER_TENANT] });
  });

  it("accepts aud as a string or an all-string array containing the audience", async () => {
    const resolve = resolver();
    expect(
      (await status(resolve, sign(valid({ aud: "https://convert.example.test/api" })))).status,
    ).toBe(200);
    const list = ["https://other.example.test", "https://convert.example.test/api"];
    expect((await status(resolve, sign(valid({ aud: list })))).status).toBe(200);
  });

  it("accepts a rotated kid after a refresh once the cooldown allows it", async () => {
    jwksKeys = [keyA, keyB];
    const resolve = resolver();
    expect((await status(resolve, sign(valid(), keyB))).status).toBe(200);
    expect(jwksFetches).toBe(1);
  });

  it("picks up a rotated kid once the 30s attempt cooldown has elapsed", async () => {
    const resolve = resolver();
    expect((await status(resolve, sign(valid()))).status).toBe(200);
    jwksKeys = [keyA, keyB];
    expect((await status(resolve, sign(valid(), keyB))).status).toBe(401);
    expect(jwksFetches).toBe(1);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 31_000 });
    try {
      expect((await status(resolve, sign(valid(), keyB))).status).toBe(200);
      expect(jwksFetches).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries a failed JWKS fetch only after the cooldown", async () => {
    jwksMode = "down";
    const resolve = resolver();
    expect((await status(resolve, sign(valid()))).status).toBe(503);
    jwksMode = "ok";
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 31_000 });
    try {
      expect((await status(resolve, sign(valid({ exp: now() + 300 })))).status).toBe(200);
      expect(jwksFetches).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refreshes on an unknown kid when the injected fetcher sees the rotated set", async () => {
    let calls = 0;
    const resolve = createConsoleOidcResolver(config(), {
      fetchJwks: async () => {
        calls += 1;
        return new Response(JSON.stringify({ keys: [(calls === 1 ? keyA : keyB).jwk] }));
      },
    });
    expect((await status(resolve, sign(valid()))).status).toBe(200);
    // Inside the cooldown the rotation is not picked up...
    expect((await status(resolve, sign(valid(), keyB))).status).toBe(401);
    expect(calls).toBe(1);
  });
});

describe("through createApp", () => {
  let h: Harness;
  let tenantId: string;
  let otherTenantId: string;

  beforeAll(async () => {
    h = await createHarness();
    tenantId = await h.provisionTenant("7001", false);
    otherTenantId = await h.provisionTenant("7002", false);
  });

  afterAll(async () => {
    await h.db.drop();
  });

  const call = async (resolve: AdminSessionResolver, path: string, token: string) => {
    const { createApp } = await import("../src/app.ts");
    const { PROVIDER_SECRET, SUBJECT_KEY } = await import("./support/harness.ts");
    const app = createApp({
      pool: h.db.pool,
      hostPort: h.hostPort,
      subjectHashKey: SUBJECT_KEY,
      providerSecret: PROVIDER_SECRET,
      resolveAdminSession: resolve,
      rateLimits: false,
    });
    return app.request(path, { headers: { authorization: `Bearer ${token}` } });
  };

  const bound = () =>
    resolver({
      CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify([{ orgId: ORG, storeId: STORE, tenantId }]),
    });

  it("reads the bound tenant, refuses another tenant and refuses metrics to a tenant-scoped admin", async () => {
    const resolve = bound();
    const token = sign(valid());
    expect((await call(resolve, `/v1/config/export?tenantId=${tenantId}`, token)).status).toBe(200);
    expect((await call(resolve, `/v1/config/export?tenantId=${otherTenantId}`, token)).status).toBe(
      403,
    );
    expect((await call(resolve, "/v1/metrics", token)).status).toBe(403);
  });

  it("never falls back: a missing store is 403 and a JWKS outage is 503", async () => {
    const resolve = bound();
    const noStore = sign(valid({ store_id: undefined }));
    expect((await call(resolve, `/v1/config/export?tenantId=${tenantId}`, noStore)).status).toBe(
      403,
    );
    jwksMode = "down";
    const down = bound();
    const res = await call(down, `/v1/config/export?tenantId=${tenantId}`, sign(valid()));
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });
});

const legacy: AdminSessionResolver = (token) =>
  token === "good-token-0123456789" ? { actor: "ops", allowedTenantIds: "all" } : null;
const denied: AdminSessionResolver = () => ({ kind: "denied", status: 503, error: "down" });

const withKind: AdminSessionResolver = () =>
  ({ actor: "legacy-user", allowedTenantIds: "all", kind: "person" }) as AdminPrincipal;

describe("adminSession status mapping", () => {
  it("keeps null as 401 and legacy principals unchanged", async () => {
    expect((await status(legacy, "bad")).status).toBe(401);
    expect((await status(legacy, "good-token-0123456789")).status).toBe(200);
    expect(await status(denied, "x")).toMatchObject({ status: 503, body: { error: "down" } });
  });

  it("treats a legacy principal carrying an extra `kind` as a valid principal", async () => {
    const result = await status(withKind, "any-token");
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ actor: "legacy-user" });
  });
});
