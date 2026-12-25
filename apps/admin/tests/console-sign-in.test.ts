import { createHash, generateKeyPairSync, randomBytes, sign as signBytes } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  adminAuthMode,
  authorizeAdminRequest,
  consoleBrowserSignInMode,
  handleConsoleSignInCallback,
  handleConsoleSignInStart,
  handleConsoleSignOut,
  needsShopifyClientHydration,
  resolveServerPageAuthorization,
  namedStoreRedirect,
} from "../src/auth";
import {
  consoleSessionCookieName,
  hasConsoleSessionCookie,
  parseSignInCookieKeys,
} from "../src/console-sign-in";
import { proxy } from "../src/proxy";

const ISSUER = "https://console.example.test";
const ADMIN_ORIGIN = "https://convert.example.test";
const AUDIENCE = "https://convert.example.test";
const CLIENT_ID = "archway-convert";
const TENANT_ID = "11111111-1111-4111-8111-111111111111";
const KEY_1 = randomBytes(32).toString("base64");
const KEY_2 = randomBytes(32).toString("base64");

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const publicJwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", use: "sig", alg: "RS256" };
const jwksFetch: typeof fetch = async () => Response.json({ keys: [publicJwk] });

function mintAccessToken(claims: Record<string, unknown> = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: "k1", typ: "at+jwt" })).toString(
    "base64url",
  );
  const payload = Buffer.from(
    JSON.stringify({
      iss: ISSUER,
      sub: "user_1",
      aud: AUDIENCE,
      azp: CLIENT_ID,
      iat: now,
      exp: now + 900,
      jti: "jti_1",
      actor_kind: "person",
      org_id: "org_1",
      org_role: "owner",
      store_id: "store_1",
      ...claims,
    }),
  ).toString("base64url");
  const sig = signBytes("RSA-SHA256", Buffer.from(`${header}.${payload}`), privateKey).toString(
    "base64url",
  );
  return `${header}.${payload}.${sig}`;
}

function baseEnv(
  overrides: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  return {
    NODE_ENV: "production",
    CONSOLE_OIDC_ENABLED: "true",
    CONSOLE_OIDC_ISSUER: ISSUER,
    CONSOLE_OIDC_AUDIENCE: AUDIENCE,
    CONSOLE_OIDC_CLIENT_ID: CLIENT_ID,
    CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify([
      { orgId: "org_1", storeId: "store_1", tenantId: TENANT_ID },
    ]),
    CONVERT_ADMIN_ORIGIN: ADMIN_ORIGIN,
    CONVERT_SIGN_IN_COOKIE_KEYS: KEY_1,
    ...overrides,
  };
}

function cookiePair(setCookieHeader: string): string {
  return setCookieHeader.split(";")[0]!;
}

async function completeSignIn(
  env: Record<string, string | undefined>,
  returnTo = "/promos",
): Promise<{ readonly sessionCookie: string; readonly token: string; readonly location: string }> {
  const startUrl = `${ADMIN_ORIGIN}/auth/start?returnTo=${encodeURIComponent(returnTo)}`;
  const startRes = await handleConsoleSignInStart(new Request(startUrl), { env });
  expect(startRes.status).toBe(302);
  const authorizeUrl = new URL(startRes.headers.get("location")!);
  expect(authorizeUrl.origin).toBe(ISSUER);
  expect(authorizeUrl.pathname).toBe("/api/auth/oauth2/authorize");
  expect(authorizeUrl.searchParams.get("scope")).toBe("profile");
  expect(authorizeUrl.searchParams.get("resource")).toBe(AUDIENCE);
  expect(authorizeUrl.searchParams.get("code_challenge_method")).toBe("S256");
  expect(authorizeUrl.searchParams.get("store_id")).toBeNull();

  const state = authorizeUrl.searchParams.get("state")!;
  const challenge = authorizeUrl.searchParams.get("code_challenge")!;
  const pendingCookie = cookiePair(startRes.headers.getSetCookie()[0]!);

  const token = mintAccessToken();
  const tokenFetch: typeof fetch = async (input, init) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    expect(url.href).toBe(`${ISSUER}/api/auth/oauth2/token`);
    const params = new URLSearchParams(String(init?.body ?? ""));
    expect(params.get("grant_type")).toBe("authorization_code");
    expect(params.get("code")).toBe("auth_code_1");
    expect(params.get("redirect_uri")).toBe(`${ADMIN_ORIGIN}/auth/callback`);
    const verifier = params.get("code_verifier")!;
    expect(createHash("sha256").update(verifier).digest("base64url")).toBe(challenge);
    return Response.json({ access_token: token, token_type: "Bearer", expires_in: 900 });
  };

  const callbackUrl = `${ADMIN_ORIGIN}/auth/callback?code=auth_code_1&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(ISSUER)}`;
  const callbackRes = await handleConsoleSignInCallback(
    new Request(callbackUrl, { headers: { cookie: pendingCookie } }),
    { env, fetch: tokenFetch, fetchJwks: jwksFetch },
  );
  expect(callbackRes.status).toBe(302);
  const setCookies = callbackRes.headers.getSetCookie();
  const sessionName = consoleSessionCookieName(CLIENT_ID, true);
  const sessionHeader = setCookies.find((c) => c.startsWith(`${sessionName}=`));
  expect(sessionHeader).toBeDefined();
  expect(sessionHeader).toContain("HttpOnly");
  expect(sessionHeader).toContain("Secure");
  expect(sessionHeader).toContain("SameSite=Lax");
  return {
    sessionCookie: cookiePair(sessionHeader!),
    token,
    location: callbackRes.headers.get("location")!,
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("standalone browser Console OIDC PKCE sign-in", () => {
  it("completes PKCE S256 sign-in and authenticates subsequent same-origin requests and server pages", async () => {
    const env = baseEnv();
    expect(consoleBrowserSignInMode(env)).toBe("on");
    const { sessionCookie, token, location } = await completeSignIn(env, "/promos");
    expect(location).toBe(`${ADMIN_ORIGIN}/promos`);

    // Same-origin API request authenticates via the sealed session cookie.
    const apiReq = new Request(`${ADMIN_ORIGIN}/api/console/frame`, {
      method: "GET",
      headers: { cookie: sessionCookie, "sec-fetch-site": "same-origin" },
    });
    const auth = await authorizeAdminRequest(apiReq, { env, fetchJwks: jwksFetch });
    expect(auth.kind).toBe("granted");
    if (auth.kind === "granted") {
      expect(auth.principal.authorization).toBe(`Bearer ${token}`);
      expect(auth.principal.tenantId).toBe(TENANT_ID);
    }

    // Server Component load resolves the session cookie without redirecting.
    const pageAuth = await resolveServerPageAuthorization(
      new Headers({ cookie: sessionCookie }),
      "/promos",
      { env, fetchJwks: jwksFetch },
    );
    expect(pageAuth).toEqual({ kind: "authorized", authorization: `Bearer ${token}` });

    // Unauthenticated Server Component load redirects to /auth/start with returnTo.
    const anonPage = await resolveServerPageAuthorization(new Headers(), "/promos", {
      env,
      fetchJwks: jwksFetch,
    });
    expect(anonPage).toEqual({
      kind: "redirect",
      location: "/auth/start?returnTo=%2Fpromos",
    });
  });

  it("rotates cookie keys seamlessly (newKey,oldKey opens oldKey sessions)", async () => {
    const { sessionCookie, token } = await completeSignIn(
      baseEnv({ CONVERT_SIGN_IN_COOKIE_KEYS: KEY_1 }),
    );
    const rotatedEnv = baseEnv({ CONVERT_SIGN_IN_COOKIE_KEYS: `${KEY_2},${KEY_1}` });
    const req = new Request(`${ADMIN_ORIGIN}/api/analytics/overview`, {
      headers: { cookie: sessionCookie, "sec-fetch-site": "same-origin" },
    });
    const auth = await authorizeAdminRequest(req, { env: rotatedEnv, fetchJwks: jwksFetch });
    expect(auth.kind).toBe("granted");
    if (auth.kind === "granted") expect(auth.principal.authorization).toBe(`Bearer ${token}`);

    // Dropping the old key invalidates cookies sealed with it.
    const droppedEnv = baseEnv({ CONVERT_SIGN_IN_COOKIE_KEYS: KEY_2 });
    const denied = await authorizeAdminRequest(req, { env: droppedEnv, fetchJwks: jwksFetch });
    expect(denied).toEqual({ kind: "denied", status: 401, error: "unauthorized" });
  });

  it("rejects dual credentials when both Authorization header and Console session cookie are sent", async () => {
    const env = baseEnv();
    const { sessionCookie, token } = await completeSignIn(env);
    const req = new Request(`${ADMIN_ORIGIN}/api/config/apply`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        cookie: sessionCookie,
        origin: ADMIN_ORIGIN,
        "sec-fetch-site": "same-origin",
      },
    });
    expect(await authorizeAdminRequest(req, { env, fetchJwks: jwksFetch })).toEqual({
      kind: "denied",
      status: 401,
      error: "dual_credentials_rejected",
    });
    expect(
      await resolveServerPageAuthorization(
        new Headers({ authorization: `Bearer ${token}`, cookie: sessionCookie }),
        "/",
        { env, fetchJwks: jwksFetch },
      ),
    ).toEqual({ kind: "denied", status: 401, error: "dual_credentials_rejected" });
  });

  it("refuses cross-origin and missing-metadata cookie requests fail-closed", async () => {
    const env = baseEnv();
    const { sessionCookie } = await completeSignIn(env);
    for (const headers of [
      { cookie: sessionCookie, "sec-fetch-site": "cross-site", origin: "https://evil.example" },
      { cookie: sessionCookie, origin: "https://evil.example" },
      { cookie: sessionCookie },
    ]) {
      const req = new Request(`${ADMIN_ORIGIN}/api/config/apply`, { method: "POST", headers });
      expect(await authorizeAdminRequest(req, { env, fetchJwks: jwksFetch })).toEqual({
        kind: "denied",
        status: 403,
        error: "cross_origin",
      });
    }
  });

  it("clears cookies on same-origin POST /auth/sign-out and refuses cross-origin sign-out", async () => {
    const env = baseEnv();
    const { sessionCookie } = await completeSignIn(env);
    const forged = await handleConsoleSignOut(
      new Request(`${ADMIN_ORIGIN}/auth/sign-out`, {
        method: "POST",
        headers: {
          cookie: sessionCookie,
          origin: "https://evil.example",
          "sec-fetch-site": "cross-site",
        },
      }),
      { env },
    );
    expect(forged.status).toBe(403);

    const ok = await handleConsoleSignOut(
      new Request(`${ADMIN_ORIGIN}/auth/sign-out`, {
        method: "POST",
        headers: { cookie: sessionCookie, origin: ADMIN_ORIGIN, "sec-fetch-site": "same-origin" },
      }),
      { env },
    );
    expect(ok.status).toBe(200);
    const sessionName = consoleSessionCookieName(CLIENT_ID, true);
    const cleared = ok.headers.getSetCookie().find((c) => c.startsWith(`${sessionName}=;`));
    expect(cleared).toContain("Max-Age=0");
  });

  it("fails closed with 503 when CONVERT_SIGN_IN_COOKIE_KEYS is set with invalid or incomplete config", async () => {
    expect(parseSignInCookieKeys("short")).toBeNull();
    expect(parseSignInCookieKeys(`${KEY_1},`)).toBeNull();
    for (const badEnv of [
      baseEnv({ CONVERT_SIGN_IN_COOKIE_KEYS: "not-valid-base64" }),
      baseEnv({ CONVERT_ADMIN_ORIGIN: "" }),
      baseEnv({ CONVERT_ADMIN_ORIGIN: "http://127.0.0.1:3000" }),
      baseEnv({ CONSOLE_OIDC_ENABLED: "false" }),
    ]) {
      expect(consoleBrowserSignInMode(badEnv)).toBe("invalid");
      expect(adminAuthMode(badEnv)).toBe("invalid");
      expect(
        (await handleConsoleSignInStart(new Request(`${ADMIN_ORIGIN}/auth/start`), { env: badEnv }))
          .status,
      ).toBe(503);
      expect(
        await authorizeAdminRequest(new Request(`${ADMIN_ORIGIN}/api/console/frame`), {
          env: badEnv,
        }),
      ).toEqual({ kind: "denied", status: 503, error: "console_oidc_unconfigured" });
    }
  });

  it("keeps /auth/* disabled (404) and Vary: Authorization unchanged when cookie keys are unset", async () => {
    const offEnv = baseEnv({ CONVERT_SIGN_IN_COOKIE_KEYS: "" });
    expect(consoleBrowserSignInMode(offEnv)).toBe("off");
    expect(
      (await handleConsoleSignInStart(new Request(`${ADMIN_ORIGIN}/auth/start`), { env: offEnv }))
        .status,
    ).toBe(404);
    expect(
      (
        await handleConsoleSignInCallback(new Request(`${ADMIN_ORIGIN}/auth/callback`), {
          env: offEnv,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await handleConsoleSignOut(
          new Request(`${ADMIN_ORIGIN}/auth/sign-out`, { method: "POST" }),
          { env: offEnv },
        )
      ).status,
    ).toBe(404);

    vi.stubEnv("CONVERT_SIGN_IN_COOKIE_KEYS", "");
    expect((await proxy(new NextRequest("http://127.0.0.1/"))).headers.get("vary")).toBe(
      "Authorization",
    );
    vi.stubEnv("CONVERT_SIGN_IN_COOKIE_KEYS", KEY_1);
    expect((await proxy(new NextRequest("http://127.0.0.1/"))).headers.get("vary")).toBe(
      "Authorization, Cookie",
    );
  });

  it("ignores U+00A0 cookie name spoofing and bypasses Shopify hydration when a Console session cookie is present", async () => {
    const env = baseEnv({
      CONVERT_SHOPIFY_ADMIN_AUTH_ENABLED: "true",
      CONVERT_SHOPIFY_API_KEY: "0123456789abcdef0123456789abcdef",
      CONVERT_SHOPIFY_API_SECRET: "a".repeat(32),
    });
    const name = consoleSessionCookieName(CLIENT_ID, true);
    expect(
      hasConsoleSessionCookie(new Headers({ cookie: `\u00a0${name}=spoof` }), CLIENT_ID, true),
    ).toBe(false);
    expect(needsShopifyClientHydration(new Headers(), env)).toBe(true);
    expect(needsShopifyClientHydration(new Headers({ cookie: `${name}=sealed` }), env)).toBe(false);
  });
});

describe("when Console opens Convert for a store", () => {
  const STORE_A = "6f2c3b1a-1111-4222-8333-aaaaaaaaaaaa";
  const STORE_B = "6f2c3b1a-1111-4222-8333-bbbbbbbbbbbb";
  const env = baseEnv({
    CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify([
      { orgId: "org_1", storeId: STORE_A, tenantId: TENANT_ID },
      { orgId: "org_1", storeId: STORE_B, tenantId: "22222222-2222-4222-8222-222222222222" },
    ]),
  });
  const sessionName = consoleSessionCookieName(CLIENT_ID, true);

  function stubProduction(overrides: Record<string, string | undefined> = {}) {
    for (const [name, value] of Object.entries({ ...env, ...overrides })) vi.stubEnv(name, value!);
  }

  /** Where the proxy sends a visit, or null when the page is drawn. */
  async function sentTo(path: string, init?: ConstructorParameters<typeof NextRequest>[1]) {
    const response = await proxy(new NextRequest(ADMIN_ORIGIN + path, init));
    return response.headers.get("location");
  }

  /** Follows a sign-in start through Console, which answers with a token with these claims. */
  async function signInThrough(startUrl: string, claims: Record<string, unknown>, settings = env) {
    const iss = settings["CONSOLE_OIDC_ISSUER"]!;
    const started = await handleConsoleSignInStart(new Request(startUrl), { env: settings });
    const authorize = new URL(started.headers.get("location")!);
    const state = authorize.searchParams.get("state")!;
    const answer = await handleConsoleSignInCallback(
      new Request(
        `${ADMIN_ORIGIN}/auth/callback?code=c&state=${state}&iss=${encodeURIComponent(iss)}`,
        { headers: { cookie: cookiePair(started.headers.getSetCookie()[0]!) } },
      ),
      {
        env: settings,
        fetch: async () => Response.json({ access_token: mintAccessToken({ iss, ...claims }) }),
        fetchJwks: jwksFetch,
      },
    );
    const set = answer.headers.getSetCookie().filter((c) => c.startsWith(`${sessionName}=`));
    return { asked: authorize.searchParams.get("store_id"), answer, set };
  }

  const startFor = (path: string) =>
    `${ADMIN_ORIGIN}/auth/start?returnTo=${encodeURIComponent(path)}`;

  it("starts the sign-in before a page whose address names a store", async () => {
    stubProduction();
    const page = `/blocks?org_id=org_1&store_id=${STORE_A}`;
    expect(await sentTo(page)).toBe(startFor(page));
  });

  it("draws the page for any other request", async () => {
    stubProduction();
    const named = `?store_id=${STORE_A}`;
    for (const path of [
      "/blocks",
      "/blocks?store_id=store_1",
      `/blocks${named}&store_id=${STORE_B}`,
      `/api/analytics/overview${named}`,
      `/auth/callback${named}`,
    ]) {
      expect(await sentTo(path), path).toBeNull();
    }
    expect(await sentTo(`/${named}`, { headers: { authorization: "Bearer a.b.c" } })).toBeNull();
    expect(await sentTo(`/${named}`, { method: "POST" })).toBeNull();
    vi.stubEnv("CONVERT_SIGN_IN_COOKIE_KEYS", "");
    expect(await sentTo(`/${named}`)).toBeNull();
  });

  it("asks Console for that store, then drops the names or signs in for another store", async () => {
    const page = `/blocks?store_id=${STORE_A.toUpperCase()}`;
    const { asked, answer, set } = await signInThrough(startFor(page), { store_id: STORE_A });
    expect(asked).toBe(STORE_A);
    expect(answer.status).toBe(302);
    expect(answer.headers.get("location")).toBe(ADMIN_ORIGIN + page);

    const visit = (path: string) =>
      namedStoreRedirect(
        new Request(ADMIN_ORIGIN + path, { headers: { cookie: cookiePair(set[0]!) } }),
        path,
        { env, fetchJwks: jwksFetch },
      );
    expect(await visit(page)).toBe(`${ADMIN_ORIGIN}/blocks`);
    expect(await visit(`/?org_id=org_1&store_id=${STORE_A}&days=7`)).toBe(
      `${ADMIN_ORIGIN}/?days=7`,
    );
    expect(await visit(`//other.test/x?store_id=${STORE_A}`)).toBe(`${ADMIN_ORIGIN}//other.test/x`);
    expect(await visit(`/?store_id=${STORE_B}`)).toBe(startFor(`/?store_id=${STORE_B}`));
    const long = `/config?store_id=${STORE_B}&q=${"x".repeat(1_100)}`;
    expect(await visit(long)).toBe(startFor(`/?store_id=${STORE_B}`));
  });

  it.each([
    `/rulesets?store_id=${STORE_A}&q=a\\b`,
    `/a%2Fb?store_id=${STORE_A}`,
    `//x?store_id=${STORE_A}`,
  ])("still asks Console for the store when the sign-in cannot carry %s whole", async (page) => {
    stubProduction();
    expect(await sentTo(page)).toBe(startFor(`/?store_id=${STORE_A}`));
  });

  it("keeps the base path in both redirects", async () => {
    const based = baseEnv({
      CONSOLE_OIDC_STORE_BINDINGS_JSON: env["CONSOLE_OIDC_STORE_BINDINGS_JSON"]!,
      CONVERT_ADMIN_BASE_PATH: "/convert",
    });
    const { set } = await signInThrough(startFor(`/?store_id=${STORE_A}`), { store_id: STORE_A });
    const visit = (store: string) => {
      const request = new NextRequest(`${ADMIN_ORIGIN}/convert/rulesets?store_id=${store}`, {
        headers: { cookie: cookiePair(set[0]!) },
        nextConfig: { basePath: "/convert" },
      });
      return namedStoreRedirect(request, request.nextUrl.pathname + request.nextUrl.search, {
        env: based,
        fetchJwks: jwksFetch,
      });
    };
    expect(await visit(STORE_A)).toBe(`${ADMIN_ORIGIN}/convert/rulesets`);
    expect(await visit(STORE_B)).toBe(
      `${ADMIN_ORIGIN}/convert/auth/start?returnTo=${encodeURIComponent(`/convert/rulesets?store_id=${STORE_B}`)}`,
    );
  });

  it.each([
    ["another store", { store_id: STORE_B }],
    ["no store", { store_id: undefined }],
  ])("refuses a token for %s and keeps no session", async (_, claims) => {
    const { answer, set } = await signInThrough(startFor(`/?store_id=${STORE_A}`), claims);
    expect(answer.status).toBe(403);
    expect(answer.headers.get("location")).toBeNull();
    expect(set).toEqual([expect.stringMatching(/=; .*Max-Age=0$/)]);
    const html = await answer.text();
    expect(html).toContain("<h1>Console did not open this store</h1>");
    expect(html).toContain("Convert must be on for the store, and you must be an owner or admin.");
    expect(html).toContain(`href="${ISSUER}/stores"`);
    expect(html).toContain(`<a href="${ADMIN_ORIGIN}/?store_id=${STORE_A}">Try again</a>`);
  });

  it("speaks of no store when the sign-in named none, and offers to try again", async () => {
    const { asked, answer, set } = await signInThrough(startFor("/blocks"), {
      store_id: undefined,
    });
    expect(asked).toBeNull();
    expect(answer.status).toBe(403);
    expect(set).toEqual([expect.stringMatching(/=; .*Max-Age=0$/)]);
    const html = await answer.text();
    expect(html).not.toContain("this store");
    expect(html).toContain(`<a href="${ADMIN_ORIGIN}/blocks">Try again</a>`);
  });

  it("asks for a store only when the sign-in goes back to a page that names it", async () => {
    const asked = async (query: string) => {
      const request = new Request(`${ADMIN_ORIGIN}/auth/start?${query}`);
      const started = await handleConsoleSignInStart(request, { env });
      return new URL(started.headers.get("location")!).searchParams.get("store_id");
    };
    const back = (path: string) => `returnTo=${encodeURIComponent(path)}`;
    // A store beside the start address is no page's store.
    expect(await asked(`store_id=${STORE_B}`)).toBeNull();
    expect(await asked(`${back("/promos")}&store_id=${STORE_B}`)).toBeNull();
    expect(await asked(`${back(`/?store_id=${STORE_A}`)}&store_id=${STORE_B}`)).toBe(STORE_A);

    // The kit goes home in place of these, where nothing would check the store.
    for (const replaced of [
      `https://evil.example/?store_id=${STORE_B}`,
      `//evil.example/?store_id=${STORE_B}`,
      `/a%2fb?store_id=${STORE_B}`,
      `/a\\b?store_id=${STORE_B}`,
      `/?q=${"x".repeat(1_024)}&store_id=${STORE_B}`,
    ]) {
      const signedIn = await signInThrough(startFor(replaced), { store_id: STORE_A });
      expect([signedIn.asked, signedIn.answer.headers.get("location")], replaced).toEqual([
        null,
        `${ADMIN_ORIGIN}/`,
      ]);
    }
  });

  it.each([
    ["server_error", 0],
    ["temporarily_unavailable", 0],
    ["access_denied", 1],
  ])("on %s from Console clears the earlier session %i times", async (error, cleared) => {
    const started = await handleConsoleSignInStart(new Request(startFor(`/?store_id=${STORE_B}`)), {
      env,
    });
    const state = new URL(started.headers.get("location")!).searchParams.get("state");
    const answer = await handleConsoleSignInCallback(
      new Request(
        `${ADMIN_ORIGIN}/auth/callback?error=${error}&state=${state}&iss=${encodeURIComponent(ISSUER)}`,
        { headers: { cookie: cookiePair(started.headers.getSetCookie()[0]!) } },
      ),
      { env },
    );
    expect(answer.status).toBe(403);
    const session = answer.headers.getSetCookie().filter((c) => c.startsWith(`${sessionName}=`));
    expect(session).toHaveLength(cleared);
  });

  it.each([
    [429, 0],
    [408, 0],
    [425, 0],
    [400, 1],
  ])("on %i for the token clears the earlier session %i times", async (status, cleared) => {
    const started = await handleConsoleSignInStart(new Request(startFor(`/?store_id=${STORE_B}`)), {
      env,
    });
    const state = new URL(started.headers.get("location")!).searchParams.get("state");
    const answer = await handleConsoleSignInCallback(
      new Request(
        `${ADMIN_ORIGIN}/auth/callback?code=c&state=${state}&iss=${encodeURIComponent(ISSUER)}`,
        { headers: { cookie: cookiePair(started.headers.getSetCookie()[0]!) } },
      ),
      { env, fetch: async () => Response.json({ error: "refused" }, { status }) },
    );
    expect(answer.status).toBe(cleared ? 403 : 503);
    const session = answer.headers.getSetCookie().filter((c) => c.startsWith(`${sessionName}=`));
    expect(session).toHaveLength(cleared);
  });

  describe("whatever else the address says", () => {
    const HOST = "https://host.example.test";
    const variants = [
      ["?embedded=1", "&embedded=1", {}],
      ["?shop=", "&shop=demo.myshopify.com", {}],
      ["CONVERT_ADMIN_EMBEDDED", "", { CONVERT_ADMIN_EMBEDDED: "1" }],
    ] as const;

    /** A session for store A that the proxy can verify itself: it reads the keys over loopback http. */
    async function signedInForA(overrides: Record<string, string> = {}) {
      // Plain http keys are refused in production, so these cases run as a test server does.
      const local = {
        ...env,
        NODE_ENV: "test",
        CONSOLE_OIDC_ISSUER: "http://127.0.0.1:9",
        CONSOLE_OIDC_ALLOW_LOOPBACK_HTTP: "true",
        CONVERT_ADMIN_FRAME_ANCESTORS: HOST,
        ...overrides,
      };
      stubProduction(local);
      vi.stubGlobal("fetch", jwksFetch);
      const page = startFor(`/?store_id=${STORE_A}`);
      const { set } = await signInThrough(page, { store_id: STORE_A }, local);
      return cookiePair(set[0]!);
    }
    const visit = (path: string, headers: Record<string, string>) =>
      proxy(new NextRequest(ADMIN_ORIGIN + path, { headers }));

    it.each(variants)("opens the named store in its own window with %s", async (_, extra, set) => {
      const cookie = await signedInForA(set);
      const other = `/?store_id=${STORE_B}${extra}`;
      expect(await sentTo(other, { headers: { cookie } })).toBe(startFor(other));
      expect(await sentTo(`/?store_id=${STORE_A}${extra}`, { headers: { cookie } })).toBe(
        `${ADMIN_ORIGIN}/${extra.replace("&", "?")}`,
      );
    });

    it.each(variants)("draws no other store in a frame with %s", async (_, extra, set) => {
      const headers = { cookie: await signedInForA(set), "sec-fetch-dest": "iframe" };
      const response = await visit(`/blocks?store_id=${STORE_B}${extra}`, headers);
      expect(response.headers.get("location")).toBeNull();
      expect(response.headers.get("x-middleware-next")).toBeNull();
      expect(response.headers.get("content-security-policy")).toContain(`frame-ancestors ${HOST}`);
      const html = await response.text();
      const [, href] = /<a href="([^"]+)" target="_blank"[^>]*>Open Convert in its own/.exec(html)!;
      const kept = extra === "&embedded=1" ? "" : extra;
      expect(href!.replace(/&amp;/g, "&")).toBe(
        `${ADMIN_ORIGIN}/blocks?store_id=${STORE_B}${kept}`,
      );
      expect(html).not.toContain("org_1");

      const same = await visit(`/blocks?store_id=${STORE_A}${extra}`, headers);
      expect(same.headers.get("x-middleware-next")).toBe("1");
    });

    it("leaves a frame that Shopify or a bearer token opens as it was", async () => {
      stubProduction();
      const page = `/?store_id=${STORE_B}&embedded=1&shop=demo.myshopify.com`;
      const drawn = async (headers: Record<string, string>) =>
        (await visit(page, { "sec-fetch-dest": "iframe", ...headers })).headers.get(
          "x-middleware-next",
        );
      // Nobody is signed in and Shopify sign-in is off, so Console sign-in would open this.
      expect(await drawn({})).toBeNull();
      expect(await drawn({ authorization: "Bearer a.b.c" })).toBe("1");
      vi.stubEnv("CONVERT_SHOPIFY_ADMIN_AUTH_ENABLED", "true");
      expect(await drawn({})).toBe("1");
    });
  });

  it("drops the earlier session when Convert does not accept the answer", async () => {
    const { answer, set } = await signInThrough(startFor(`/?store_id=${STORE_A}`), {
      store_id: STORE_A,
      org_role: "member",
    });
    expect(answer.status).toBe(403);
    expect(set).toEqual([expect.stringMatching(/=; .*Max-Age=0$/)]);
  });
});
