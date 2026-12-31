import { randomUUID } from "node:crypto";
import { withTenantTransaction } from "@archwayai/convert-db";
import { assignExperimentBucket } from "@archwayai/convert-rules-engine";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createConvertApiClient,
  evaluatePromoCountdown,
  evaluatePromoOverlay,
  evaluateSmartBar,
} from "../../../packages/sdk/dist/core/index.js";
import { MAX_SIGNED_BODY_BYTES } from "../src/app.ts";
import { serveApi, type RunningServer } from "../src/server.ts";
import {
  ADMIN_TOKEN,
  createHarness,
  loadPilotProfile,
  SUBJECT_KEY,
  type Harness,
} from "./support/harness.ts";

const EXP_KEY = "exp_promo_overlay_v1";

function findSubjectToken(tenantId: string, variantKey: "control" | "overlay_v1"): string {
  for (let i = 0; i < 1000; i++) {
    const token = `visitor_promo_${variantKey}_${i}`;
    const assignment = assignExperimentBucket({
      tenantSecret: SUBJECT_KEY.reveal(),
      tenantId,
      subjectToken: token,
      experiment: {
        experimentId: EXP_KEY,
        status: "running",
        variants: [
          { variantKey: "control", weight: 50, isHoldout: true },
          { variantKey: "overlay_v1", weight: 50, isHoldout: false },
        ],
      },
    });
    if (assignment.assigned && assignment.variantKey === variantKey) return token;
  }
  throw new Error(`No token landed in ${variantKey}`);
}

describe("POST /v1/promos (storefront Promo Kit delivery & projection on PG18 FORCE RLS)", () => {
  let h: Harness;
  let server: RunningServer;
  let origin: string;
  let tenantA: string;
  let tenantB: string;
  let pausedTenant: string;
  const carts = new Map<string, { token: string; currencyCode: string; subtotalCents: number }>();

  beforeAll(async () => {
    h = await createHarness({
      resolveStorefrontSession: (req) => {
        const auth = req.headers.get("authorization");
        if (auth === "Bearer unavailable") throw new Error("storefront unavailable");
        if (auth?.startsWith("Bearer subject:")) {
          const [tenantId, subject] = auth.slice("Bearer subject:".length).split("/");
          return { tenantId: tenantId!, subject: subject! };
        }
        if (!auth?.startsWith("Bearer storefront:")) return null;
        return { tenantId: auth.slice("Bearer storefront:".length), promoCart: carts.get(auth) };
      },
    });
    server = await serveApi(h.app, { hostname: "127.0.0.1", port: 0 });
    origin = `http://127.0.0.1:${server.port}`;

    tenantA = await h.provisionTenant("88101", false);
    tenantB = await h.provisionTenant("88102", false);
    pausedTenant = await h.provisionTenant("88103", false);

    const pilot = loadPilotProfile();
    const profileA = {
      ...pilot,
      experiments: [
        ...(pilot["experiments"] as Array<Record<string, unknown>>),
        {
          key: EXP_KEY,
          name: "Promo Overlay Split",
          surface: "landing_page",
          slot: "promo_overlay_slot",
          status: "running",
          variants: [
            { variantKey: "control", weight: 50, isHoldout: true },
            { variantKey: "overlay_v1", weight: 50, isHoldout: false },
          ],
        },
      ],
      promoPlacements: [
        {
          key: "bar_free_ship",
          kind: "promo_bar",
          enabled: true,
          messages: ["Add {remaining} for free shipping"],
          completedMessage: "Free shipping unlocked!",
          freeShippingThresholdCents: 6500,
          currencyCode: "USD",
          locale: "en-US",
          dismissible: true,
          ctaLabel: "Shop bestsellers",
          ctaHref: "/collections/bestsellers",
          targeting: { countries: ["US"] },
          countdown: {
            mode: "fixed",
            endsAtIso: "2027-06-01T00:00:00Z",
            message: "Summer promo live",
            onExpire: "hide",
          },
        },
        {
          key: "bar_disabled",
          kind: "promo_bar",
          enabled: false,
          messages: ["Should never return"],
        },
        {
          key: "overlay_welcome",
          kind: "promo_overlay",
          enabled: true,
          experimentKey: EXP_KEY,
          heading: "Unlock 15% Off",
          body: "Join our list for 15% off your first order.",
          badge: "15% OFF",
          triggers: [{ type: "cart_value", minCents: 3000 }],
          targeting: { countries: ["US"] },
          leadCapture: {
            channels: ["email"],
            consentRequired: true,
            consentText: "I agree to receive marketing emails.",
            submitLabel: "Claim 15% off",
            privacyPolicyHref: "/privacy",
            campaignsWebhookSlotRef: "doppler:synth-tenant/prod:CAMPAIGNS_WEBHOOK_URL",
          },
          incentive: {
            couponCode: "WELCOME15",
            label: "15% off first order",
            autoApply: true,
          },
        },
      ],
    };

    const applyA = await fetch(`${origin}/v1/config/apply`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${ADMIN_TOKEN.reveal()}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ tenantId: tenantA, profile: profileA, expectedVersion: 0 }),
    });
    expect(applyA.status).toBe(200);

    const profileB = {
      ...pilot,
      promoPlacements: [
        {
          key: "bar_tenant_b",
          kind: "promo_bar",
          enabled: true,
          messages: ["Tenant B Promo"],
        },
      ],
    };
    const applyB = await fetch(`${origin}/v1/config/apply`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${ADMIN_TOKEN.reveal()}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ tenantId: tenantB, profile: profileB, expectedVersion: 0 }),
    });
    expect(applyB.status).toBe(200);

    const applyPaused = await fetch(`${origin}/v1/config/apply`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${ADMIN_TOKEN.reveal()}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ tenantId: pausedTenant, profile: profileB, expectedVersion: 0 }),
    });
    expect(applyPaused.status).toBe(200);
    await h.db.pool.query("update convert.tenants set status = 'paused' where workspace_id = $1", [
      pausedTenant,
    ]);
  });

  afterAll(async () => {
    await server.close();
    await h.db.drop();
  });

  it("delivers SDK-ready promos over HTTP, strips webhook slot refs, resolves experiments, and renders completedMessage", async () => {
    const treatmentToken = findSubjectToken(tenantA, "overlay_v1");
    const holdoutToken = findSubjectToken(tenantA, "control");

    // Raw HTTP wire check: never leaks campaignsWebhookSlotRef and sets private, no-store.
    const rawRes = await fetch(`${origin}/v1/promos`, {
      method: "POST",
      headers: {
        authorization: `Bearer storefront:${tenantA}`,
        "x-tenant-id": tenantA,
        "content-type": "application/json",
      },
      body: JSON.stringify({ subjectToken: treatmentToken }),
    });
    expect(rawRes.status).toBe(200);
    expect(rawRes.headers.get("cache-control")).toBe("private, no-store");
    const rawText = await rawRes.text();
    expect(rawText).not.toContain("campaignsWebhookSlotRef");
    expect(rawText).not.toContain("doppler:");
    // A lead-gated coupon is revealed only after a relayed lead submission.
    expect(rawText).not.toContain("WELCOME15");
    expect(rawText).not.toContain("bar_disabled");
    expect(rawText).not.toContain("bar_tenant_b");

    // End-to-end through @archwayai/convert-sdk createConvertApiClient.fetchPromos() -> evaluateSmartBar/Overlay/Countdown
    const sdkClient = createConvertApiClient({
      baseUrl: origin,
      tenantId: tenantA,
      headers: { authorization: `Bearer storefront:${tenantA}` },
    });

    const treatmentPromos = await sdkClient.fetchPromos({ subjectToken: treatmentToken });
    expect(treatmentPromos.map((p) => p.config.key)).toEqual(["bar_free_ship", "overlay_welcome"]);

    const bar = treatmentPromos[0]!;
    expect(bar.kind).toBe("promo_bar");
    if (bar.kind === "promo_bar") {
      const belowThreshold = evaluateSmartBar(bar.config, {
        context: { pathname: "/cart", countryCode: "US" },
        cart: {
          currencyCode: "USD",
          subtotalCents: 3500,
          lines: [
            { lineId: "l1", productId: "p1", variantId: "v1", quantity: 1, unitPriceCents: 3500 },
          ],
        },
      });
      expect(belowThreshold).toMatchObject({
        visible: true,
        unlocked: false,
        remainingCents: 3000,
        message: "Add $30.00 for free shipping",
      });
      const unlocked = evaluateSmartBar(bar.config, {
        context: { pathname: "/cart", countryCode: "US" },
        cart: {
          currencyCode: "USD",
          subtotalCents: 8000,
          lines: [
            { lineId: "l1", productId: "p1", variantId: "v1", quantity: 2, unitPriceCents: 4000 },
          ],
        },
      });
      expect(unlocked).toMatchObject({
        visible: true,
        unlocked: true,
        remainingCents: 0,
        message: "Free shipping unlocked!",
      });
      expect(bar.countdown?.mode).toBe("fixed");
      if (bar.countdown?.mode === "fixed") {
        expect(evaluatePromoCountdown(bar.countdown, Date.UTC(2027, 4, 31, 0, 0, 0))).toMatchObject(
          {
            visible: true,
            expired: false,
            days: 1,
            message: "Summer promo live",
          },
        );
      }
    }

    const overlay = treatmentPromos[1]!;
    expect(overlay.kind).toBe("promo_overlay");
    if (overlay.kind === "promo_overlay") {
      expect(overlay.config.experiment).toEqual({
        experimentId: EXP_KEY,
        variantKey: "overlay_v1",
      });
      expect(overlay.config.leadCapture).not.toHaveProperty("campaignsWebhookSlotRef");
      const evalOverlay = evaluatePromoOverlay(overlay.config, {
        context: { pathname: "/cart", countryCode: "US" },
        nowMs: Date.UTC(2026, 11, 17, 16, 0, 0),
        cartValueCents: 4500,
      });
      expect(evalOverlay).toMatchObject({
        eligible: true,
        triggered: true,
        experiment: { experimentId: EXP_KEY, variantKey: "overlay_v1" },
      });
    }

    // Holdout subject must not receive the experiment-gated overlay.
    const holdoutPromos = await sdkClient.fetchPromos({ subjectToken: holdoutToken });
    expect(holdoutPromos.map((p) => p.config.key)).toEqual(["bar_free_ship"]);

    // Missing subjectToken suppresses running experiment-gated promos (never bypasses holdout).
    const anonymousPromos = await sdkClient.fetchPromos();
    expect(anonymousPromos.map((p) => p.config.key)).toEqual(["bar_free_ship"]);

    // A verified session subject outranks the subject the body names.
    const bySubject = (subject: string, body: Record<string, unknown>) =>
      fetch(`${origin}/v1/promos`, {
        method: "POST",
        headers: {
          authorization: `Bearer subject:${tenantA}/${subject}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      }).then(
        async (res) => ((await res.json()) as { promos: { config: { key: string } }[] }).promos,
      );
    expect(
      (await bySubject(holdoutToken, { subjectToken: treatmentToken })).map((p) => p.config.key),
    ).toEqual(["bar_free_ship"]);
    expect((await bySubject(treatmentToken, {})).map((p) => p.config.key)).toEqual([
      "bar_free_ship",
      "overlay_welcome",
    ]);

    // Kind filter returns only matching kind.
    const overlaysOnly = await sdkClient.fetchPromos({
      subjectToken: treatmentToken,
      kind: "promo_overlay",
    });
    expect(overlaysOnly.map((p) => p.config.key)).toEqual(["overlay_welcome"]);
  });

  it.each(["/v1/promos", "/v1/promos/impression"])("keeps %s errors private", async (path) => {
    for (const [authorization, body, status] of [
      ["", "{}", 401],
      ["Bearer unavailable", "{}", 500],
      ["", "x".repeat(MAX_SIGNED_BODY_BYTES + 1), 413],
      [`Bearer storefront:${tenantA}`, "{", path.endsWith("/impression") ? 403 : 400],
    ] as const) {
      const response = await h.app.request(path, {
        method: "POST",
        headers: { authorization },
        body,
      });
      expect(response.status).toBe(status);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
    }
  });

  it("lets a profile writer lock the placement while an impression waits on the tenant", async () => {
    const authorization = "Bearer storefront:" + tenantA;
    carts.set(authorization, {
      token: findSubjectToken(tenantA, "control"),
      currencyCode: "USD",
      subtotalCents: 0,
    });
    try {
      const { impression } = await withTenantTransaction(h.db.pool, tenantA, async (writer) => {
        await writer.query("select 1 from convert.tenants where workspace_id=$1 for update", [
          tenantA,
        ]);
        const waiting = h.app.request("/v1/promos/impression", {
          method: "POST",
          headers: { authorization },
          body: JSON.stringify({
            key: "overlay_welcome",
            experimentId: EXP_KEY,
            variantKey: "overlay_v1",
          }),
        });
        const blocked = await vi.waitFor(
          async () => {
            const result = await writer.query<{ pid: number }>(
              "select pid from pg_locks where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))",
            );
            expect(result.rowCount).toBe(1);
            return result.rows[0]!.pid;
          },
          { interval: 5, timeout: 1000 },
        );
        const premature = await writer.query(
          `select relation::regclass from pg_locks where pid=$1 and mode='RowShareLock'
           and relation in ('convert.promo_placements'::regclass, 'convert.experiments'::regclass)`,
          [blocked],
        );
        expect(premature.rows).toEqual([]);
        const placement = await writer.query(
          "select 1 from convert.promo_placements where workspace_id=$1 and key='overlay_welcome' for update nowait",
          [tenantA],
        );
        expect(placement.rowCount).toBe(1);
        return { impression: waiting };
      });
      expect((await impression).status).toBe(409);
    } finally {
      carts.delete(authorization);
    }
  });

  it("counts a visible treatment once for the authorized cart, rejecting stale and mismatched claims", async () => {
    const auth = "Bearer storefront:" + tenantA;
    const claim = { key: "overlay_welcome", experimentId: EXP_KEY, variantKey: "overlay_v1" };
    const post = (authorization = auth, body: unknown = claim, tenant = tenantA) =>
      h.app.request("/v1/promos/impression", {
        method: "POST",
        headers: { authorization, "x-tenant-id": tenant, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await post("")).status).toBe(401);
    expect((await post()).status).toBe(403);
    const cart = {
      token: findSubjectToken(tenantA, "overlay_v1"),
      currencyCode: "USD",
      subtotalCents: 0,
    };
    carts.set(auth, { ...cart, currencyCode: "ZZZ" });
    const unknown = await post();
    expect(unknown.status).toBe(403);
    expect(await unknown.json()).toEqual({ error: "cart_required" });
    carts.set(auth, { ...cart, token: findSubjectToken(tenantA, "control") });
    expect((await post()).status).toBe(409);
    carts.set(auth, cart);
    expect((await post(auth, claim, tenantB)).status).toBe(403);
    expect((await post(auth, { ...claim, cartToken: "wrong" })).status).toBe(400);
    expect((await post(auth, { ...claim, variantKey: "control" })).status).toBe(409);
    expect((await post(auth, { ...claim, experimentId: "other" })).status).toBe(409);
    expect((await post(auth, { ...claim, key: "bar_disabled" })).status).toBe(409);
    // A concurrent writer holds another experiment open for the entire request pair.
    const responses = await withTenantTransaction(h.db.pool, tenantA, async (writer) => {
      await writer.query(
        `insert into convert.experiment_exposures
           (workspace_id, experiment_key, variant_key, subject_token_hash, slot, currency_code)
         values ($1, 'other_experiment', 'control', 'other_subject', 'top', 'USD')`,
        [tenantA],
      );
      return Promise.all([post(), post()]);
    });
    expect(responses.map((r) => r.status)).toEqual([200, 200]);
    for (const response of responses)
      expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await Promise.all(responses.map((r) => r.json()))).toEqual(
      expect.arrayContaining([{ recorded: true }, { recorded: false }]),
    );
    await withTenantTransaction(h.db.pool, tenantA, async (client) => {
      const rows = await client.query(
        'select experiment_key, variant_key, is_holdout from convert.experiment_exposures order by experiment_key collate "C"',
      );
      expect(rows.rows).toEqual([
        { experiment_key: EXP_KEY, variant_key: "overlay_v1", is_holdout: false },
        { experiment_key: "other_experiment", variant_key: "control", is_holdout: false },
      ]);
    });
    carts.clear();
  });

  it("enforces storefront auth, tenant isolation, paused fail-open, input validation, and SQL PII defense", async () => {
    const post = (headers: Record<string, string>, payload?: unknown, raw?: string) =>
      h.app.request("/v1/promos", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        ...(raw !== undefined
          ? { body: raw }
          : payload !== undefined
            ? { body: JSON.stringify(payload) }
            : {}),
      });

    // Unauthenticated & mismatched tenant headers fail closed.
    expect((await post({})).status).toBe(401);
    expect((await post({ "x-tenant-id": tenantA })).status).toBe(401);
    expect(
      (
        await post({
          authorization: `Bearer storefront:${tenantA}`,
          "x-archway-tenant-id": tenantB,
        })
      ).status,
    ).toBe(403);

    // Oversized & malformed bodies rejected.
    const authHeaders = {
      authorization: `Bearer storefront:${tenantA}`,
      "x-tenant-id": tenantA,
    };
    expect((await post(authHeaders, "x".repeat(MAX_SIGNED_BODY_BYTES))).status).toBe(413);
    expect((await post(authHeaders, { unknown: true })).status).toBe(400);
    expect((await post(authHeaders, { subjectToken: "bad\u0000tok" })).status).toBe(400);
    expect((await post(authHeaders, { kind: "popup" })).status).toBe(400);
    expect((await post(authHeaders, undefined, "{")).status).toBe(400);

    // Empty body is valid.
    expect((await post(authHeaders, undefined, "")).status).toBe(200);

    // Tenant B sees only its own promo (PG18 FORCE RLS isolation).
    const resB = await post({ authorization: `Bearer storefront:${tenantB}` }, {});
    expect(resB.status).toBe(200);
    expect(await resB.json()).toEqual({
      promos: [
        {
          kind: "promo_bar",
          config: { key: "bar_tenant_b", enabled: true, messages: ["Tenant B Promo"] },
        },
      ],
    });

    // Paused & nonexistent tenants fail open with empty list.
    for (const id of [pausedTenant, randomUUID()]) {
      const res = await post({ authorization: `Bearer storefront:${id}` }, {});
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ promos: [] });
    }

    // Fail closed with 401 when resolveStorefrontSession is not configured.
    const unconfigured = await createHarness();
    try {
      const res = await unconfigured.app.request("/v1/promos", {
        method: "POST",
        headers: { "x-tenant-id": tenantA },
      });
      expect(res.status).toBe(401);
    } finally {
      await unconfigured.db.drop();
    }

    // Defense in depth: tampered SQL row containing PII is dropped before reaching storefront.
    await withTenantTransaction(h.db.pool, tenantB, async (client) => {
      await client.query(
        `insert into convert.promo_placements (workspace_id, key, kind, enabled, config_json)
         values ($1, 'bar_tampered', 'promo_bar', true, $2::jsonb)`,
        [
          tenantB,
          JSON.stringify({
            key: "bar_tampered",
            kind: "promo_bar",
            enabled: true,
            messages: ["Contact admin@example.com for code"],
          }),
        ],
      );
    });
    const afterTamper = await post({ authorization: `Bearer storefront:${tenantB}` }, {});
    expect(afterTamper.status).toBe(200);
    expect(JSON.stringify(await afterTamper.json())).not.toContain("admin@example.com");
  });

  it("forwards promo style, rotationSeconds, teaserLabel, and twoStepCapture while enforcing secret/PII scanning", async () => {
    const styledTenant = await h.provisionTenant("88109", false);
    const pilot = loadPilotProfile();
    const styledProfile = {
      ...pilot,
      promoPlacements: [
        {
          key: "bar_styled_rot",
          kind: "promo_bar",
          enabled: true,
          messages: ["Free shipping over $50", "New seasonal drop live"],
          rotationSeconds: 8,
          style: {
            bgColor: "#1c1917",
            textColor: "#ffffff",
            accentColor: "#d97706",
            accentTextColor: "#111111",
            borderRadiusPx: 6,
            imageUrl: "https://cdn.shopify.com/s/files/1/bar.png",
          },
        },
        {
          key: "overlay_styled_two_step",
          kind: "promo_overlay",
          enabled: true,
          heading: "Unlock 15% Off",
          teaserLabel: "Get 15% off",
          twoStepCapture: true,
          triggers: [{ type: "exit_intent" }],
          style: {
            bgColor: "#fafaf9",
            textColor: "#1c1917",
            accentColor: "#0f766e",
            accentTextColor: "#ffffff",
            borderRadiusPx: 14,
            imageUrl: "https://cdn.shopify.com/s/files/1/overlay.jpg",
          },
          leadCapture: {
            channels: ["email", "sms"],
            consentRequired: true,
            consentText: "I agree to email and SMS marketing.",
            submitLabel: "Continue",
          },
        },
      ],
    };

    const applyRes = await fetch(`${origin}/v1/config/apply`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${ADMIN_TOKEN.reveal()}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ tenantId: styledTenant, profile: styledProfile, expectedVersion: 0 }),
    });
    expect(applyRes.status).toBe(200);

    const sdkClient = createConvertApiClient({
      baseUrl: origin,
      tenantId: styledTenant,
      headers: { authorization: `Bearer storefront:${styledTenant}` },
    });
    const promos = await sdkClient.fetchPromos();
    expect(promos).toEqual([
      {
        kind: "promo_bar",
        config: expect.objectContaining({
          key: "bar_styled_rot",
          rotationSeconds: 8,
          style: {
            bgColor: "#1c1917",
            textColor: "#ffffff",
            accentColor: "#d97706",
            accentTextColor: "#111111",
            borderRadiusPx: 6,
            imageUrl: "https://cdn.shopify.com/s/files/1/bar.png",
          },
        }),
      },
      {
        kind: "promo_overlay",
        config: expect.objectContaining({
          key: "overlay_styled_two_step",
          teaserLabel: "Get 15% off",
          twoStepCapture: true,
          style: {
            bgColor: "#fafaf9",
            textColor: "#1c1917",
            accentColor: "#0f766e",
            accentTextColor: "#ffffff",
            borderRadiusPx: 14,
            imageUrl: "https://cdn.shopify.com/s/files/1/overlay.jpg",
          },
        }),
      },
    ]);

    // Tampered SQL row with PII in teaserLabel is dropped by preparePromoBase's scanForSecretsOrPii check.
    const { projectPromoPlacement } = await import("../src/routes/promos.ts");
    expect(
      projectPromoPlacement(
        {
          key: "overlay_pii_teaser",
          kind: "promo_overlay",
          enabled: true,
          heading: "Hello",
          teaserLabel: "Email ceo@example.com",
          triggers: [{ type: "exit_intent" }],
        },
        {
          tenantId: styledTenant,
          tenantSecret: SUBJECT_KEY.reveal(),
          experiments: new Map(),
        },
      ),
    ).toBeNull();
  });
});
