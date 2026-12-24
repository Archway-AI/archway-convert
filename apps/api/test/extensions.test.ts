import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  ARCHWAY_EXTENSION_HOST,
  ARCHWAY_EXTENSION_SCHEMA_ID,
  exportProfile,
} from "@archwayai/convert-config";
import { Secret } from "@archwayai/convert-host";
import pg from "pg";
import { adminTokenMap } from "../src/admin-auth.ts";
import { createTenantSnapshotCache, type WorkspaceSnapshot } from "../src/cache.ts";
import { ADMIN_ACTOR, ADMIN_TOKEN, createHarness, type Harness } from "./support/harness.ts";

const READ_ONLY_TOKEN = new Secret("ext-read-only-token-0123456789abcdef");
const AGENT_WRITE_TOKEN = new Secret("ext-agent-write-token-0123456789abcd");
const SCOPED_PERSON_TOKEN = new Secret("ext-scoped-person-token-0123456789ab");
const NO_SCOPE_TOKEN = new Secret("ext-no-scope-token-0123456789abcdef0");

const SHA_1 = "1".repeat(64);
const SHA_2 = "2".repeat(64);
const PIN_1 = "a".repeat(40);

function makeRuleset(id = "rs_ext_pack") {
  return {
    id,
    name: "Extension Pack Ruleset",
    version: 1,
    enabled: true,
    maxResults: 2,
    rules: [
      {
        id: "r_1",
        priority: 1,
        match: "all",
        conditions: [{ type: "cart_subtotal", minCents: 1000 }],
        action: { type: "static_variants", variantIds: ["var_pack_1"] },
      },
    ],
  };
}

function makeBlock(key = "blk_ext_pack", rulesetKey = "rs_ext_pack", heading = "Pack Offer") {
  return {
    key,
    surface: "thank_you",
    slot: "thank_you_after_details",
    blockType: "upsell_offer",
    displayOrder: 9,
    enabled: true,
    rulesetKey,
    heading,
    maxItems: 2,
    ctaLabel: "Add pack",
  };
}

function assertAdminHeaders(res: Response, label: string) {
  expect(res.headers.get("cache-control"), `${label} cache-control`).toBe("private, no-store");
  expect(res.headers.get("vary"), `${label} vary`).toContain("Authorization");
  expect(res.headers.get("x-content-type-options"), `${label} nosniff`).toBe("nosniff");
  expect(res.headers.get("referrer-policy"), `${label} referrer-policy`).toBe("no-referrer");
}

describe("archway.extension.v1 HTTP API (/v1/extensions)", () => {
  let h: Harness;
  let tenantA: string;
  let tenantB: string;
  const scopedTenantIds: string[] = [];
  const snapshotCache = createTenantSnapshotCache<WorkspaceSnapshot>();
  const invalidateSpy = vi.spyOn(snapshotCache, "invalidateTenant");
  const reconcileCalls: Array<{
    tenantId: string;
    version: number;
    dryRun: boolean;
    noOp: boolean;
  }> = [];

  const req = (
    method: string,
    path: string,
    body?: unknown,
    token: Secret | null = ADMIN_TOKEN,
    extraHeaders: Record<string, string> = {},
  ) =>
    Promise.resolve(
      h.app.request(path, {
        method,
        headers: {
          ...(token === null ? {} : { authorization: `Bearer ${token.reveal()}` }),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...extraHeaders,
        },
        ...(body === undefined
          ? {}
          : { body: typeof body === "string" ? body : JSON.stringify(body) }),
      }),
    );

  beforeAll(async () => {
    const baseSessions = adminTokenMap([
      [ADMIN_TOKEN, { actor: ADMIN_ACTOR, allowedTenantIds: "all", actorKind: "person" }],
      [
        READ_ONLY_TOKEN,
        {
          actor: "person:reader",
          allowedTenantIds: "all",
          actorKind: "person",
          scopes: ["config:read"],
        },
      ],
      [
        AGENT_WRITE_TOKEN,
        {
          actor: "agent:installer-bot",
          allowedTenantIds: "all",
          actorKind: "agent",
          scopes: ["config:read", "config:write"],
        },
      ],
      [
        NO_SCOPE_TOKEN,
        {
          actor: "person:empty",
          allowedTenantIds: "all",
          actorKind: "person",
          scopes: [],
        },
      ],
    ]);

    h = await createHarness({
      snapshotCache,
      shadowMode: true,
      reconcileFunctions: async (input) => {
        reconcileCalls.push({
          tenantId: input.tenantId,
          version: input.version,
          dryRun: input.dryRun,
          noOp: input.noOp,
        });
        return { dryRun: input.dryRun, version: input.version };
      },
      resolveAdminSession: async (token) => {
        if (token === SCOPED_PERSON_TOKEN.reveal()) {
          return {
            actor: "person:tenant-a-owner",
            allowedTenantIds: [...scopedTenantIds],
            actorKind: "person",
            scopes: ["config:read", "config:write"],
          };
        }
        return baseSessions(token);
      },
    });

    tenantA = await h.provisionTenant("8801", true);
    tenantB = await h.provisionTenant("8802", false);
    scopedTenantIds.push(tenantA);
  });

  afterAll(async () => {
    await h.db.drop();
  });

  it("enforces adminSession auth, config:read/config:write scopes, person-only mutations, tenant isolation, and bodyLimit", async () => {
    // 1. Unauthenticated requests fail with 401 on every endpoint (including bare GET /v1/extensions).
    for (const [method, path] of [
      ["GET", `/v1/extensions?tenantId=${tenantA}`],
      ["POST", "/v1/extensions/inspect"],
      ["POST", "/v1/extensions/apply"],
      ["POST", "/v1/extensions/uninstall"],
    ] as const) {
      const res = await req(method, path, method === "POST" ? {} : undefined, null);
      expect(res.status, `${method} ${path}`).toBe(401);
      assertAdminHeaders(res, `${method} ${path} 401`);
    }

    // 2. Missing config:read fails 403 on GET and /inspect.
    const noReadList = await req(
      "GET",
      `/v1/extensions?tenantId=${tenantA}`,
      undefined,
      NO_SCOPE_TOKEN,
    );
    expect(noReadList.status).toBe(403);
    expect(await noReadList.json()).toEqual({
      error: "insufficient_scope",
      required: "config:read",
    });
    assertAdminHeaders(noReadList, "GET no-scope 403");

    const noReadInspect = await req(
      "POST",
      "/v1/extensions/inspect",
      {
        tenantId: tenantA,
        appSlug: "pack_one",
        version: "1.0.0",
        manifestSha256: SHA_1,
        extension: { configFragments: [] },
      },
      NO_SCOPE_TOKEN,
    );
    expect(noReadInspect.status).toBe(403);
    expect(await noReadInspect.json()).toEqual({
      error: "insufficient_scope",
      required: "config:read",
    });

    // 3. Missing config:write fails 403 on /apply and /uninstall.
    const readOnlyApply = await req(
      "POST",
      "/v1/extensions/apply",
      {
        tenantId: tenantA,
        appSlug: "pack_one",
        version: "1.0.0",
        manifestSha256: SHA_1,
        extension: { configFragments: [] },
      },
      READ_ONLY_TOKEN,
    );
    expect(readOnlyApply.status).toBe(403);
    expect(await readOnlyApply.json()).toEqual({
      error: "insufficient_scope",
      required: "config:write",
    });

    const readOnlyUninstall = await req(
      "POST",
      "/v1/extensions/uninstall",
      { tenantId: tenantA, appSlug: "pack_one" },
      READ_ONLY_TOKEN,
    );
    expect(readOnlyUninstall.status).toBe(403);
    expect(await readOnlyUninstall.json()).toEqual({
      error: "insufficient_scope",
      required: "config:write",
    });

    // 4. Agent principal can read/inspect with config:read, but MUST be rejected 403 on /apply and /uninstall!
    const agentList = await req(
      "GET",
      `/v1/extensions?tenantId=${tenantA}`,
      undefined,
      AGENT_WRITE_TOKEN,
    );
    expect(agentList.status).toBe(200);
    assertAdminHeaders(agentList, "agent GET 200");

    const agentInspect = await req(
      "POST",
      "/v1/extensions/inspect",
      {
        tenantId: tenantA,
        appSlug: "pack_one",
        version: "1.0.0",
        manifestSha256: SHA_1,
        extension: { configFragments: [] },
      },
      AGENT_WRITE_TOKEN,
    );
    expect(agentInspect.status).toBe(200);

    const agentApply = await req(
      "POST",
      "/v1/extensions/apply",
      {
        tenantId: tenantA,
        appSlug: "pack_one",
        version: "1.0.0",
        manifestSha256: SHA_1,
        extension: { configFragments: [] },
      },
      AGENT_WRITE_TOKEN,
    );
    expect(agentApply.status).toBe(403);
    expect(await agentApply.json()).toMatchObject({
      ok: false,
      error: "forbidden_agent_mutation",
    });
    assertAdminHeaders(agentApply, "agent apply 403");

    const agentUninstall = await req(
      "POST",
      "/v1/extensions/uninstall",
      { tenantId: tenantA, appSlug: "pack_one" },
      AGENT_WRITE_TOKEN,
    );
    expect(agentUninstall.status).toBe(403);
    expect(await agentUninstall.json()).toMatchObject({
      ok: false,
      error: "forbidden_agent_mutation",
    });

    // 5. Single-tenant scoped principal can omit tenantId, and gets 403 for another tenant.
    const defaultTenantList = await req("GET", "/v1/extensions", undefined, SCOPED_PERSON_TOKEN);
    expect(defaultTenantList.status).toBe(200);
    expect(await defaultTenantList.json()).toMatchObject({
      ok: true,
      schema: ARCHWAY_EXTENSION_SCHEMA_ID,
      host: ARCHWAY_EXTENSION_HOST,
      tenantId: tenantA,
      extensions: [],
    });

    const crossTenantList = await req(
      "GET",
      `/v1/extensions?tenantId=${tenantB}`,
      undefined,
      SCOPED_PERSON_TOKEN,
    );
    expect(crossTenantList.status).toBe(403);
    expect(await crossTenantList.json()).toEqual({ error: "forbidden_tenant" });

    // Multi-tenant principal omitting tenantId gets 400 tenant_required.
    const missingTenant = await req("GET", "/v1/extensions", undefined, ADMIN_TOKEN);
    expect(missingTenant.status).toBe(400);
    expect(await missingTenant.json()).toMatchObject({ error: "tenant_required" });

    // 6. Oversized payload gets 413 with admin security headers.
    const oversized = await req(
      "POST",
      "/v1/extensions/inspect",
      JSON.stringify({ padding: "x".repeat(1024 * 1024 + 1) }),
      ADMIN_TOKEN,
    );
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toEqual({ error: "payload_too_large" });
    assertAdminHeaders(oversized, "oversized 413");

    // 7. Strict Zod request validation returns 400 invalid_request for bad slugs, hashes, or extra keys.
    for (const badBody of [
      {
        tenantId: tenantA,
        appSlug: "INVALID_UPPER",
        version: "1.0.0",
        manifestSha256: SHA_1,
        extension: {},
      },
      {
        tenantId: tenantA,
        appSlug: "good_slug",
        version: "1.0.0",
        manifestSha256: "short",
        extension: {},
      },
      {
        tenantId: tenantA,
        appSlug: "good_slug",
        version: "1.0.0",
        manifestSha256: SHA_1,
        extension: {},
        unexpectedField: true,
      },
    ]) {
      const badRes = await req("POST", "/v1/extensions/inspect", badBody, ADMIN_TOKEN);
      expect(badRes.status).toBe(400);
      expect(await badRes.json()).toMatchObject({ error: "invalid_request" });
    }
  });

  it("runs full inspect -> apply (shadow-fenced reconcile + NOTIFY) -> upgrade -> uninstall lifecycle over HTTP", async () => {
    invalidateSpy.mockClear();
    reconcileCalls.length = 0;

    // Listen for PostgreSQL convert_snapshot_changed NOTIFY during apply.
    const listener = new pg.Client({ connectionString: h.db.connectionString });
    await listener.connect();
    const notifiedTenants: string[] = [];
    listener.on("notification", (msg) => {
      if (msg.channel === "convert_snapshot_changed" && msg.payload) {
        notifiedTenants.push(msg.payload);
      }
    });
    await listener.query("listen convert_snapshot_changed");

    try {
      const payloadV1 = {
        appSlug: "bundle_pack",
        version: "1.0.0",
        pinnedSha: PIN_1,
        manifestSha256: SHA_1,
        extension: {
          required: true,
          configFragments: [
            {
              path: "convert/pack.json",
              content: {
                rulesets: [makeRuleset("rs_pack_v1")],
                blocks: [makeBlock("blk_pack_v1", "rs_pack_v1", "Bundle Offer v1")],
              },
            },
          ],
        },
      };

      // Inspect using single-tenant scoped person (omitting tenantId).
      const inspectRes = await req(
        "POST",
        "/v1/extensions/inspect",
        payloadV1,
        SCOPED_PERSON_TOKEN,
      );
      expect(inspectRes.status).toBe(200);
      assertAdminHeaders(inspectRes, "inspect 200");
      const inspectBody = (await inspectRes.json()) as {
        installable: boolean;
        requiresReconsent: boolean;
        planHash: string;
        diff: { added: string[]; updated: string[]; removed: string[]; unchanged: string[] };
      };
      expect(inspectBody.installable).toBe(true);
      expect(inspectBody.requiresReconsent).toBe(false);
      expect(inspectBody.planHash).toMatch(/^[0-9a-f]{64}$/);
      expect(inspectBody.diff.added).toEqual(["block:blk_pack_v1", "ruleset:rs_pack_v1"]);

      // Apply with mismatched expectedPlanHash -> 409 PLAN_HASH_MISMATCH.
      const mismatchRes = await req(
        "POST",
        "/v1/extensions/apply",
        { ...payloadV1, expectedPlanHash: "f".repeat(64) },
        SCOPED_PERSON_TOKEN,
      );
      expect(mismatchRes.status).toBe(409);
      expect(await mismatchRes.json()).toMatchObject({
        ok: false,
        error: "PLAN_HASH_MISMATCH",
      });

      // Apply with matching expectedPlanHash -> 200, shadow-fenced reconcileFunctions (dryRun: true), cache invalidated, NOTIFY emitted.
      const applyRes = await req(
        "POST",
        "/v1/extensions/apply",
        { ...payloadV1, expectedPlanHash: inspectBody.planHash },
        SCOPED_PERSON_TOKEN,
      );
      expect(applyRes.status).toBe(200);
      assertAdminHeaders(applyRes, "apply 200");
      const applyBody = (await applyRes.json()) as {
        ok: true;
        applied: boolean;
        configVersion: number;
        installedBy: string;
        functionSync: { dryRun: boolean; version: number };
      };
      expect(applyBody).toMatchObject({
        ok: true,
        schema: ARCHWAY_EXTENSION_SCHEMA_ID,
        host: ARCHWAY_EXTENSION_HOST,
        tenantId: tenantA,
        appSlug: "bundle_pack",
        applied: true,
        installedBy: "person:tenant-a-owner",
        functionSync: { dryRun: true },
      });
      expect(reconcileCalls).toHaveLength(1);
      expect(reconcileCalls[0]?.dryRun).toBe(true);
      expect(invalidateSpy).toHaveBeenCalledWith(tenantA);

      // Wait briefly for LISTEN/NOTIFY delivery from PG18.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(notifiedTenants).toContain(tenantA);

      // GET /v1/extensions lists bundle_pack on tenantA, while tenantB stays empty.
      const listA = await req("GET", "/v1/extensions", undefined, SCOPED_PERSON_TOKEN);
      expect(listA.status).toBe(200);
      const listABody = (await listA.json()) as {
        ok: true;
        schema: string;
        host: string;
        extensions: Array<{ appSlug: string; version: string }>;
      };
      expect(listABody.schema).toBe(ARCHWAY_EXTENSION_SCHEMA_ID);
      expect(listABody.host).toBe(ARCHWAY_EXTENSION_HOST);
      expect(listABody.extensions.map((e) => [e.appSlug, e.version])).toEqual([
        ["bundle_pack", "1.0.0"],
      ]);

      const listB = await req("GET", `/v1/extensions?tenantId=${tenantB}`, undefined, ADMIN_TOKEN);
      expect(listB.status).toBe(200);
      expect(((await listB.json()) as { extensions: unknown[] }).extensions).toEqual([]);

      // Merchant-owned block from pilot profile is preserved intact.
      const pilotBlockKey = (await exportProfile(h.db.pool, tenantA)).profile.blocks.find(
        (b) => b.key !== "blk_pack_v1",
      )!.key;

      // Attempting to inspect/apply a fragment colliding with the merchant's pilot block:
      const collidePayload = {
        appSlug: "colliding_app",
        version: "1.0.0",
        manifestSha256: SHA_2,
        extension: {
          configFragments: [
            {
              path: "conflict.json",
              content: {
                rulesets: [makeRuleset("rs_collide")],
                blocks: [makeBlock(pilotBlockKey, "rs_collide", "Attempted overwrite")],
              },
            },
          ],
        },
      };
      const collideInspect = await req(
        "POST",
        "/v1/extensions/inspect",
        collidePayload,
        SCOPED_PERSON_TOKEN,
      );
      expect(collideInspect.status).toBe(200);
      expect(await collideInspect.json()).toMatchObject({
        installable: false,
        blockers: [
          expect.objectContaining({
            code: "RESOURCE_KEY_CONFLICT",
            resource: `block:${pilotBlockKey}`,
            owner: "merchant",
          }),
        ],
      });

      const collideApply = await req(
        "POST",
        "/v1/extensions/apply",
        collidePayload,
        SCOPED_PERSON_TOKEN,
      );
      expect(collideApply.status).toBe(409);
      expect(await collideApply.json()).toMatchObject({
        ok: false,
        error: "RESOURCE_KEY_CONFLICT",
      });

      // Invalid fragment / PCI violation returns 422.
      const pciRes = await req(
        "POST",
        "/v1/extensions/inspect",
        {
          appSlug: "bad_pci_app",
          version: "1.0.0",
          manifestSha256: SHA_2,
          extension: {
            configFragments: [
              {
                path: "pci.json",
                content: {
                  blocks: [
                    {
                      key: "blk_bad_pci",
                      surface: "checkout",
                      slot: "checkout_after_items",
                      blockType: "smart_cart_addon",
                      displayOrder: 1,
                      enabled: true,
                      rulesetKey: "rs_pack_v1",
                      heading: "Illegal",
                      ctaLabel: "Add",
                    },
                  ],
                },
              },
            ],
          },
        },
        SCOPED_PERSON_TOKEN,
      );
      expect(pciRes.status).toBe(422);
      expect(await pciRes.json()).toMatchObject({
        ok: false,
        error: "INVALID_FRAGMENT",
      });

      // Upgrade bundle_pack to 1.1.0 (updates blk_pack_v1, adds blk_pack_v2, keeps rs_pack_v1).
      const payloadV2 = {
        appSlug: "bundle_pack",
        version: "1.1.0",
        pinnedSha: PIN_1,
        manifestSha256: SHA_2,
        extension: {
          configFragments: [
            {
              path: "convert/pack.json",
              content: {
                rulesets: [makeRuleset("rs_pack_v1")],
                blocks: [
                  makeBlock("blk_pack_v1", "rs_pack_v1", "Bundle Offer v1.1"),
                  makeBlock("blk_pack_v2", "rs_pack_v1", "Second Offer"),
                ],
              },
            },
          ],
        },
      };
      const inspectV2 = await req("POST", "/v1/extensions/inspect", payloadV2, SCOPED_PERSON_TOKEN);
      expect(inspectV2.status).toBe(200);
      const inspectV2Body = (await inspectV2.json()) as {
        requiresReconsent: boolean;
        planHash: string;
        diff: { added: string[]; updated: string[]; removed: string[]; unchanged: string[] };
      };
      expect(inspectV2Body.requiresReconsent).toBe(true);
      expect(inspectV2Body.diff).toEqual({
        added: ["block:blk_pack_v2"],
        updated: ["block:blk_pack_v1"],
        removed: [],
        unchanged: ["ruleset:rs_pack_v1"],
      });

      const applyV2 = await req(
        "POST",
        "/v1/extensions/apply",
        { ...payloadV2, expectedPlanHash: inspectV2Body.planHash },
        SCOPED_PERSON_TOKEN,
      );
      expect(applyV2.status).toBe(200);
      expect(await applyV2.json()).toMatchObject({ ok: true, applied: true, version: "1.1.0" });

      // Uninstall bundle_pack -> removes only bundle_pack keys, leaves merchant pilot blocks intact.
      const uninstall1 = await req(
        "POST",
        "/v1/extensions/uninstall",
        { appSlug: "bundle_pack" },
        SCOPED_PERSON_TOKEN,
      );
      expect(uninstall1.status).toBe(200);
      assertAdminHeaders(uninstall1, "uninstall 200");
      expect(await uninstall1.json()).toMatchObject({
        ok: true,
        schema: ARCHWAY_EXTENSION_SCHEMA_ID,
        host: ARCHWAY_EXTENSION_HOST,
        appSlug: "bundle_pack",
        uninstalled: true,
        removed: {
          blocks: 2,
          rulesets: 1,
          promoPlacements: 0,
          surveyQuestions: 0,
          landingPages: 0,
        },
      });

      const afterUninstall = await exportProfile(h.db.pool, tenantA);
      expect(afterUninstall.profile.blocks.map((b) => b.key)).toContain(pilotBlockKey);
      expect(afterUninstall.profile.blocks.map((b) => b.key)).not.toContain("blk_pack_v1");
      expect(afterUninstall.profile.blocks.map((b) => b.key)).not.toContain("blk_pack_v2");
      expect(afterUninstall.profile.rulesets.map((r) => r.id)).not.toContain("rs_pack_v1");

      // Second uninstall is idempotent.
      const uninstall2 = await req(
        "POST",
        "/v1/extensions/uninstall",
        { appSlug: "bundle_pack" },
        SCOPED_PERSON_TOKEN,
      );
      expect(uninstall2.status).toBe(200);
      expect(await uninstall2.json()).toEqual({
        ok: true,
        schema: ARCHWAY_EXTENSION_SCHEMA_ID,
        host: ARCHWAY_EXTENSION_HOST,
        tenantId: tenantA,
        appSlug: "bundle_pack",
        uninstalled: false,
        removed: {},
      });
    } finally {
      await listener.end();
    }
  });
});
