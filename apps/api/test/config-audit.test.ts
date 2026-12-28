import { applyProfile, exportProfile } from "@archwayai/convert-config";
import { withTenantTransaction } from "@archwayai/convert-db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { makeSampleProfile } from "../../../packages/config/test/support/fixtures.ts";
import {
  ADMIN_ACTOR,
  ADMIN_TOKEN,
  adminSessions,
  createHarness,
  loadPilotProfile,
  type Harness,
} from "./support/harness.ts";

const SCOPED = "scoped-admin-token-0123456789abcdef";
const EMAIL = "jane.shopper@example.com";
const DIGEST = "a".repeat(64);

interface Entry {
  readonly auditId: string;
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly profileDigest: string;
  readonly actor: string;
  readonly appliedAt: string;
  readonly summary: Record<string, unknown>;
}

const versions = (list: Entry[]) => list.map((entry) => entry.toVersion);

describe("GET /v1/config/audit", () => {
  let h: Harness;
  let tenantId: string;
  let shops = 0;
  const allowed: string[] = [];

  const call = (method: string, path: string, token: string | null, body?: unknown) =>
    Promise.resolve(
      h.app.request(path, {
        method,
        headers: {
          "content-type": "application/json",
          ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const audit = (query: string, token: string | null = ADMIN_TOKEN.reveal()) =>
    call("GET", `/v1/config/audit${query}`, token);
  const entries = async (query = `?tenantId=${tenantId}`, token?: string) => {
    const response = await audit(query, token);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { tenantId: string; entries: Entry[] };
    expect(body.tenantId).toBe(tenantId);
    return body.entries;
  };
  const insert = (
    summary: unknown,
    {
      actor = "operator",
      digest = DIGEST,
      at = "2026-12-01T00:00:00Z",
      version = 1,
      tenant = tenantId,
    } = {},
  ) =>
    withTenantTransaction(h.db.pool, tenant, (client) =>
      client.query(
        `insert into convert.config_audit_log
           (workspace_id, from_version, to_version, profile_digest, actor, summary_json, applied_at)
         values ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
        [tenant, version - 1, version, digest, actor, JSON.stringify(summary), at],
      ),
    );

  beforeAll(async () => {
    h = await createHarness({
      resolveAdminSession: async (token) =>
        token === SCOPED
          ? { actor: "scoped-bot", allowedTenantIds: [...allowed] }
          : adminSessions(token),
    });
  });
  beforeEach(async () => {
    tenantId = await h.provisionTenant(`audit-${++shops}`, false);
    allowed.splice(0, allowed.length, tenantId);
  });
  afterAll(async () => {
    await h.db.drop();
  });

  it("answers 401 without a credential and never allows caching", async () => {
    const response = await audit(`?tenantId=${tenantId}`, null);
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const ok = await audit(`?tenantId=${tenantId}`);
    expect(ok.headers.get("cache-control")).toContain("no-store");
  });

  it("keeps one store's rows from another store's principal", async () => {
    const other = await h.provisionTenant(`audit-${++shops}`, false);
    await insert({ added: 9, updated: 0, removed: 0 }, { tenant: other });
    const denied = await audit(`?tenantId=${other}`, SCOPED);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: "forbidden_tenant" });
    // Same table, own tenant: the other store's row never appears.
    expect(await entries(`?tenantId=${tenantId}`, SCOPED)).toEqual([]);
  });

  it("defaults to the only store a principal administers and otherwise asks for one", async () => {
    await insert({ added: 1, updated: 0, removed: 0 });
    expect(await entries("", SCOPED)).toHaveLength(1);
    expect((await audit("")).status).toBe(400);
    expect((await audit("?tenantId=not-a-uuid")).status).toBe(400);
  });

  it.each(["0", "51", "abc", "-1", "", "1.5", "05", "%201", "1e1"])(
    "refuses limit=%s",
    async (limit) => {
      const response = await audit(`?tenantId=${tenantId}&limit=${limit}`);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: "invalid_request" });
    },
  );

  it("lists newest first, up to the limit", async () => {
    for (let version = 1; version <= 22; version++)
      await insert(
        { added: 0, updated: version, removed: 0 },
        { version, at: `2026-12-${String(version).padStart(2, "0")}T00:00:00Z` },
      );
    expect(versions(await entries())).toEqual(Array.from({ length: 20 }, (_, i) => 22 - i));
    expect(versions(await entries(`?tenantId=${tenantId}&limit=2`))).toEqual([22, 21]);
    expect(await entries(`?tenantId=${tenantId}&limit=50`)).toHaveLength(22);
  });

  it("returns an empty list for a store that never published", async () => {
    expect(await entries()).toEqual([]);
  });

  it("records a real publish through PUT /v1/config/apply", async () => {
    const applied = await call("PUT", "/v1/config/apply", ADMIN_TOKEN.reveal(), {
      tenantId,
      profile: loadPilotProfile(),
      expectedVersion: 0,
    });
    expect(applied.status).toBe(200);
    const receipt = (await applied.json()) as {
      digest: string;
      plan: { summary: { added: number; updated: number; removed: number } };
    };
    const { added, updated, removed } = receipt.plan.summary;
    const [entry, ...rest] = await entries();
    expect(rest).toEqual([]);
    expect(entry).toEqual({
      auditId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      fromVersion: 0,
      toVersion: 1,
      profileDigest: receipt.digest,
      actor: ADMIN_ACTOR,
      appliedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
      summary: { kind: "config_apply", added, updated, removed },
    });
    expect(added).toBeGreaterThan(0);
  });

  it("records a real promotion through POST /v1/experiments/promote-winner", async () => {
    await applyProfile(h.db.pool, tenantId, makeSampleProfile(), { actor: "setup", force: true });
    const promoted = await call("POST", "/v1/experiments/promote-winner", ADMIN_TOKEN.reveal(), {
      tenantId,
      experimentKey: "exp_ty_monetize",
      winnerVariantKey: "upsell_v1",
      force: true,
    });
    expect(promoted.status).toBe(200);
    const current = await exportProfile(h.db.pool, tenantId);
    const [entry, first] = await entries();
    expect(entry).toMatchObject({
      fromVersion: 1,
      toVersion: 2,
      profileDigest: current.digest,
      actor: ADMIN_ACTOR,
    });
    // Lift statistics stored with the promotion stay out of the log.
    expect(entry!.summary).toEqual({
      kind: "promote_winner",
      experimentKey: "exp_ty_monetize",
      winnerVariantKey: "upsell_v1",
      force: true,
      days: expect.any(Number),
    });
    expect(first).toMatchObject({ toVersion: 1, summary: { kind: "config_apply" } });
  });

  it("names redacted and unrecognized summaries without passing their contents on", async () => {
    await insert({ redacted: true }, { actor: "redacted", digest: "redacted", version: 1 });
    await insert({ action: "something_new", note: "internal" }, { version: 2 });
    await insert({ added: "1", updated: 0, removed: 0 }, { version: 3 });
    await insert({ action: "promote_winner", experimentKey: "UPPER CASE" }, { version: 4 });
    await insert(["added"], { version: 5 });
    const list = await entries();
    expect(list.map(({ toVersion, summary }) => [toVersion, summary])).toEqual([
      [5, { kind: "unknown" }],
      [4, { kind: "unknown" }],
      [3, { kind: "unknown" }],
      [2, { kind: "unknown" }],
      [1, { kind: "redacted" }],
    ]);
    expect(list.at(-1)).toMatchObject({ actor: "redacted", profileDigest: "redacted" });
  });

  it("never echoes a secret or PII", async () => {
    await insert({ added: 1, updated: 0, removed: 0 }, { actor: EMAIL });
    const [entry] = await entries();
    expect(entry).toMatchObject({ actor: "redacted", summary: { kind: "config_apply", added: 1 } });
    // A finding outside the actor and summary withholds the whole list.
    await insert({ added: 1, updated: 0, removed: 0 }, { digest: EMAIL });
    const response = await audit(`?tenantId=${tenantId}`);
    expect(response.status).toBe(422);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ error: "unsafe_audit_output", findings: 1 });
    expect(text).not.toContain("jane");
  });
});
