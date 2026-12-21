import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withTenantTransaction } from "@archwayai/convert-db";
import { parseConvertProfile, planProfileDiff } from "@archwayai/convert-config";
import { Secret } from "@archwayai/convert-host";
import { adminTokenMap } from "../src/admin-auth.ts";
import {
  ADMIN_ACTOR,
  ADMIN_TOKEN,
  adminSessions,
  createHarness,
  loadPilotProfile,
  type Harness,
} from "./support/harness.ts";

const SCOPED_TOKEN = new Secret("scoped-admin-token-0123456789abcdef");

describe("Config-as-Code HTTP API over the governed apply path", () => {
  let h: Harness;
  let tenantId: string;
  let otherTenantId: string;

  const admin = (
    method: string,
    path: string,
    body?: unknown,
    token: string = ADMIN_TOKEN.reveal(),
  ): Promise<Response> =>
    Promise.resolve(
      h.app.request(path, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );

  const scoped = new Map<string, string>();

  beforeAll(async () => {
    h = await createHarness({
      resolveAdminSession: async (token) =>
        token === SCOPED_TOKEN.reveal()
          ? { actor: "scoped-bot", allowedTenantIds: [...scoped.values()] }
          : adminSessions(token),
    });
    tenantId = await h.provisionTenant("6001", false);
    otherTenantId = await h.provisionTenant("6002", false);
    scoped.set("only", tenantId.toUpperCase());
  });

  afterAll(async () => {
    await h.db.drop();
  });

  it("round-trips export -> plan -> apply -> export and answers 409 on a stale version", async () => {
    const initial = await admin("GET", `/v1/config/export?tenantId=${tenantId}`);
    expect(initial.status).toBe(200);
    const exported = (await initial.json()) as { version: number; digest: string };
    expect(exported.version).toBe(0);

    const profile = loadPilotProfile();
    const plan = await admin("POST", "/v1/config/plan", { tenantId, profile });
    expect(plan.status).toBe(200);
    const planned = (await plan.json()) as {
      currentVersion: number;
      plan: { valid: boolean; hasChanges: boolean };
    };
    expect(planned.currentVersion).toBe(0);
    expect(planned.plan).toMatchObject({ valid: true, hasChanges: true });

    const applied = await admin("PUT", "/v1/config/apply", {
      tenantId,
      profile,
      expectedVersion: 0,
    });
    expect(applied.status).toBe(200);
    expect(await applied.json()).toMatchObject({ applied: true, version: 1, noOp: false });

    const after = await admin("GET", `/v1/config/export?tenantId=${tenantId}`);
    const afterBody = (await after.json()) as {
      version: number;
      digest: string;
      profile: { blocks: unknown[] };
    };
    expect(afterBody.version).toBe(1);
    expect(afterBody.profile.blocks).toHaveLength(7);

    const noOp = await admin("PUT", "/v1/config/apply", {
      tenantId,
      profile: afterBody.profile,
      expectedDigest: afterBody.digest,
    });
    expect(await noOp.json()).toMatchObject({ applied: false, noOp: true, version: 1 });

    const stale = await admin("PUT", "/v1/config/apply", {
      tenantId,
      profile: {
        ...profile,
        surveys: [],
        blocks: (profile["blocks"] as Array<{ blockType: string }>).filter(
          (b) => b.blockType !== "survey_card",
        ),
      },
      expectedVersion: 0,
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({
      error: "conflict",
      actualVersion: 1,
      actualDigest: afterBody.digest,
    });
  });

  it("keeps the receipt and audit log of a large apply free of before and after values", async () => {
    const large = await h.provisionTenant("6003", false);
    const profile = (label: string) => ({
      ...loadPilotProfile(),
      rulesets: [
        ...(loadPilotProfile()["rulesets"] as unknown[]),
        {
          id: "large",
          name: "Large",
          rules: [
            {
              id: "all",
              priority: 1,
              match: "all",
              conditions: [{ type: "cart_subtotal", minCents: 0 }],
              action: {
                type: "static_variants",
                variantIds: Array.from({ length: 5400 }, (_, i) => `${label}-${i}`.padEnd(98, "x")),
              },
            },
          ],
        },
      ],
    });
    const [before, after] = [profile("before"), profile("after")];
    expect(JSON.stringify(after).length).toBeGreaterThan(534 * 1024);
    const parsed = [before, after].map((value) => {
      const result = parseConvertProfile(value);
      if (!result.ok) throw new Error(result.errors.join("\n"));
      return result.value;
    });
    const review = planProfileDiff(parsed[0]!, parsed[1]!);
    expect(review.changes[0]!.fieldChanges).toHaveLength(1);
    expect(JSON.stringify(review).length).toBeGreaterThan(1024 * 1024);

    for (const [body, expectedVersion] of [
      [before, 0],
      [after, 1],
    ] as const) {
      const res = await admin("PUT", "/v1/config/apply", {
        tenantId: large,
        profile: body,
        expectedVersion,
      });
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text.length).toBeLessThan(16 * 1024);
      expect(text).not.toContain("fieldChanges");
      if (body === after)
        expect(JSON.parse(text)).toMatchObject({
          applied: true,
          version: 2,
          plan: {
            changes: [
              { domain: "rulesets", key: "large", action: "update", changedFields: ["rules"] },
            ],
          },
        });
    }
    await withTenantTransaction(h.db.pool, large, async (client) => {
      const audit = await client.query(
        "select summary_json from convert.config_audit_log where to_version = 2",
      );
      expect(audit.rows).toEqual([{ summary_json: review.summary }]);
    });
  });

  it("maps validation errors to 400 and unknown tenants to 404", async () => {
    const invalid = await admin("PUT", "/v1/config/apply", {
      tenantId,
      profile: { schemaVersion: "1.0.0" },
      expectedVersion: 1,
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: "invalid_profile" });

    const secret = await admin("POST", "/v1/config/plan", {
      tenantId,
      profile: {
        ...loadPilotProfile(),
        host: {
          adapter: "shopify",
          deployment: "shopify",
          apiVersion: "2026-10",
          accessToken: "shpat_abcdefghijklmnopqrstuvwxyz012345",
        },
      },
    });
    expect(secret.status).toBe(200);
    expect(JSON.stringify(await secret.json())).not.toContain(
      "shpat_abcdefghijklmnopqrstuvwxyz012345",
    );

    const missing = await admin(
      "GET",
      "/v1/config/export?tenantId=0193f9a2-7c1e-7d4a-8b2c-000000000000",
    );
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "tenant_not_found" });

    const badTenant = await admin("GET", "/v1/config/export?tenantId=nope");
    expect(badTenant.status).toBe(400);
  });

  it("refuses requests without the admin bearer token", async () => {
    for (const token of ["", "wrong-token", `${ADMIN_TOKEN.reveal()}x`]) {
      const res = await admin("GET", `/v1/config/export?tenantId=${tenantId}`, undefined, token);
      expect(res.status).toBe(401);
    }
    const noHeader = await h.app.request(`/v1/config/export?tenantId=${tenantId}`);
    expect(noHeader.status).toBe(401);
    const apply = await h.app.request("/v1/config/apply", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenantId: otherTenantId,
        profile: loadPilotProfile(),
        force: true,
      }),
    });
    expect(apply.status).toBe(401);
    const untouched = await admin("GET", `/v1/config/export?tenantId=${otherTenantId}`);
    expect(((await untouched.json()) as { version: number }).version).toBe(0);
  });

  it("records the authenticated principal as the audit actor and refuses a body actor", async () => {
    const withActor = await admin("PUT", "/v1/config/apply", {
      tenantId,
      profile: loadPilotProfile(),
      actor: "someone-else",
      dryRun: true,
    });
    expect(withActor.status).toBe(400);

    await withTenantTransaction(h.db.pool, tenantId, async (client) => {
      const res = await client.query<{ actor: string }>(
        "select distinct actor from convert.config_audit_log",
      );
      expect(res.rows.map((r) => r.actor)).toEqual([ADMIN_ACTOR]);
    });
  });

  it("scopes a principal to its tenants and accepts their ids in any case", async () => {
    const scopedRequest = (path: string, method = "GET", body?: unknown): Promise<Response> =>
      admin(method, path, body, SCOPED_TOKEN.reveal());
    const own = await scopedRequest(`/v1/config/export?tenantId=${tenantId.toUpperCase()}`);
    expect(own.status).toBe(200);
    expect(((await own.json()) as { tenantId: string }).tenantId).toBe(tenantId);

    const other = await scopedRequest(`/v1/config/export?tenantId=${otherTenantId}`);
    expect(other.status).toBe(403);
    expect(await other.json()).toEqual({ error: "forbidden_tenant" });
    const apply = await scopedRequest("/v1/config/apply", "PUT", {
      tenantId: otherTenantId,
      profile: loadPilotProfile(),
      force: true,
    });
    expect(apply.status).toBe(403);
    const untouched = await admin("GET", `/v1/config/export?tenantId=${otherTenantId}`);
    expect(((await untouched.json()) as { version: number }).version).toBe(0);
  });

  it("answers an oversized config body with a JSON 413", async () => {
    const res = await admin("POST", "/v1/config/plan", {
      tenantId,
      profile: { padding: "x".repeat(1024 * 1024 + 1) },
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "payload_too_large" });
  });

  it("compares admin tokens in full: a prefix or extension of a valid token is refused", async () => {
    const resolve = adminTokenMap([[ADMIN_TOKEN, { actor: ADMIN_ACTOR, allowedTenantIds: "all" }]]);
    expect(resolve(ADMIN_TOKEN.reveal())).toEqual({ actor: ADMIN_ACTOR, allowedTenantIds: "all" });
    expect(resolve(ADMIN_TOKEN.reveal().slice(0, -1))).toBeNull();
    expect(resolve(`${ADMIN_TOKEN.reveal()}x`)).toBeNull();
    expect(resolve("")).toBeNull();
  });
});
