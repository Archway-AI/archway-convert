import {
  applyProfile,
  exportConfigV1,
  exportProfile,
  parseConvertProfile,
  toConvertConfigV1,
  type ConvertProfile,
} from "@archwayai/convert-config";
import { withTenantTransaction } from "@archwayai/convert-db";
import { Secret } from "@archwayai/convert-host";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeSampleProfile } from "../../../packages/config/test/support/fixtures.ts";
import { adminTokenMap } from "../src/admin-auth.ts";
import { mintHumanApprovalToken, type ApprovalSubject } from "../src/approval.ts";
import { UNTRUSTED_DATA_NOTICE } from "../src/routes/mcp.ts";
import { ADMIN_TOKEN, createHarness, type Harness } from "./support/harness.ts";

const APPROVAL_KEY = new Secret("approval-signing-key-for-tests-0123456789");
const AGENT = new Secret("agent-token-for-wave-s2-tests-0123456789");
const READ_ONLY_AGENT = new Secret("read-only-agent-token-wave-s2-0123456789");
const SCOPED_PERSON = new Secret("scoped-person-token-wave-s2-0123456789ab");
const NO_READ = new Secret("promote-only-token-wave-s2-0123456789abcd");
const AGENT_ACTOR = "agent:claude";
const PERSON_ACTOR = "person:alice";
const ALLOWED_ORIGIN = "https://console.archway.example";

type Row = Record<string, unknown>;
interface ToolResult {
  readonly isError: boolean;
  readonly structuredContent: Row;
  readonly content: Array<{ type: string; text: string; annotations?: Row }>;
  readonly _meta?: Row;
}

let h: Harness;
let tenantA: string;
let tenantB: string;
const guardrails = { minExposuresPerArm: 1, minConversionsPerArm: 0 };

function profile(shop: string): ConvertProfile {
  const base = makeSampleProfile();
  return {
    ...base,
    host: { ...base.host, shopDomain: `s2-${shop}.myshopify.com` },
    experiments: base.experiments.map((e) => ({ ...e, guardrails })),
    promoPlacements: [
      { key: "free_ship_bar", kind: "promo_bar", messages: ["Free shipping over $50"] },
    ],
  } as ConvertProfile;
}

const request = (
  method: string,
  path: string,
  body: unknown,
  token: Secret,
  headers: Record<string, string> = {},
) =>
  Promise.resolve(
    h.app.request(path, {
      method,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token.reveal()}`,
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );

let rpcId = 0;
async function tool(name: string, args: Row, token: Secret = AGENT): Promise<ToolResult> {
  const res = await request(
    "POST",
    "/v1/mcp",
    { jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } },
    token,
  );
  const body = (await res.json()) as { result?: ToolResult; error?: unknown };
  expect(body.result, JSON.stringify(body)).toBeDefined();
  return body.result!;
}

const approve = (
  tenantId: string,
  subject: ApprovalSubject,
  approvedBy = PERSON_ACTOR,
  now?: Date,
) =>
  mintHumanApprovalToken(APPROVAL_KEY, {
    approvedBy,
    tenantId,
    ...subject,
    ...(now ? { now } : {}),
  });

async function reviewedChange(tenantId: string, message: string) {
  const { config } = (await exportConfigV1(h.db.pool, tenantId)) as unknown as {
    config: Row & { content_sha256: string; resources: Row & { promo_placements: Row[] } };
  };
  const { content_sha256: _stale, ...edited } = config;
  const next = {
    ...edited,
    resources: {
      ...edited.resources,
      promo_placements: config.resources.promo_placements.map((p) =>
        p.key === "free_ship_bar" ? { ...p, messages: [message] } : p,
      ),
    },
  };
  const diff = await tool("convert_config_diff", { tenant_id: tenantId, config: next });
  expect(diff.isError, JSON.stringify(diff.structuredContent)).toBe(false);
  const { base_revision, plan_hash } = diff.structuredContent as {
    base_revision: string;
    plan_hash: string;
  };
  return { next, base_revision, plan_hash };
}

async function seedExposures(
  tenantId: string,
  variant: string,
  count: number,
  conversions: number,
) {
  await withTenantTransaction(h.db.pool, tenantId, (client) =>
    client.query(
      `insert into convert.experiment_exposures
         (workspace_id, experiment_key, variant_key, is_holdout, subject_token_hash, slot, converted_at, exposed_at)
       select $1, 'exp_ty_monetize', $2, $2 = 'control', $2 || 'seed' || i, 'thank_you_after_details',
              case when i <= $3 then now() end, now()
       from generate_series(1, $4::int) i`,
      [tenantId, variant, conversions, count],
    ),
  );
}

beforeAll(async () => {
  h = await createHarness({
    approvalSigningKey: APPROVAL_KEY,
    mcpAllowedOrigins: [ALLOWED_ORIGIN],
    resolveAdminSession: adminTokenMap([
      [ADMIN_TOKEN, { actor: "ops-bot", allowedTenantIds: "all" }],
      [AGENT, { actor: AGENT_ACTOR, allowedTenantIds: "all", actorKind: "agent" }],
      [
        READ_ONLY_AGENT,
        {
          actor: "agent:reader",
          allowedTenantIds: "all",
          actorKind: "agent",
          scopes: ["config:read"],
        },
      ],
      [
        SCOPED_PERSON,
        {
          actor: PERSON_ACTOR,
          allowedTenantIds: "all",
          actorKind: "person",
          scopes: ["config:read", "config:write", "experiments:promote"],
        },
      ],
      [
        NO_READ,
        { actor: "person:promoter", allowedTenantIds: "all", scopes: ["experiments:promote"] },
      ],
    ]),
  });
  tenantA = await h.provisionTenant("9201", false);
  tenantB = await h.provisionTenant("9202", false);
  for (const tenantId of [tenantA, tenantB]) {
    await applyProfile(h.db.pool, tenantId, profile(tenantId), { actor: "seed", force: true });
  }
});

afterAll(async () => h.db.drop());

describe("H-2: agents can never self-approve a write", () => {
  it("refuses a confirmed live MCP config apply without a person's warrant, and a self-minted one", async () => {
    const { next, base_revision, plan_hash } = await reviewedChange(
      tenantA,
      "Free shipping over $60",
    );
    const live = {
      tenant_id: tenantA,
      config: next,
      dry_run: false,
      confirm: true,
      expected_revision: base_revision,
      plan_hash,
      idempotency_key: "s2-agent-apply-1",
    };
    expect((await tool("convert_config_apply", live)).structuredContent).toEqual({
      error: "human_approval_required",
      reason: "missing",
    });
    const self = approve(
      tenantA,
      {
        action: "config_apply",
        binding: { expectedRevision: base_revision, planHash: plan_hash, prune: false },
      },
      AGENT_ACTOR,
    );
    expect(
      (await tool("convert_config_apply", { ...live, approval_token: self })).structuredContent,
    ).toEqual({ error: "human_approval_required", reason: "self_approval" });
    const before = await exportConfigV1(h.db.pool, tenantA);
    expect(before.revision).toBe(base_revision);
  });

  it("accepts a person's warrant once, then refuses its replay and any mismatch or expiry", async () => {
    const { next, base_revision, plan_hash } = await reviewedChange(
      tenantA,
      "Free shipping over $65",
    );
    const binding = { expectedRevision: base_revision, planHash: plan_hash, prune: false };
    const live = {
      tenant_id: tenantA,
      config: next,
      dry_run: false,
      confirm: true,
      expected_revision: base_revision,
      plan_hash,
      idempotency_key: "s2-agent-apply-2",
    };
    const wrong: Array<[string, string]> = [
      [
        "plan_hash",
        approve(tenantA, {
          action: "config_apply",
          binding: { ...binding, planHash: `sha256:${"0".repeat(64)}` },
        }),
      ],
      ["prune", approve(tenantA, { action: "config_apply", binding: { ...binding, prune: true } })],
      ["tenant_id", approve(tenantB, { action: "config_apply", binding })],
    ];
    for (const [label, token] of wrong) {
      expect(
        (await tool("convert_config_apply", { ...live, approval_token: token })).structuredContent,
        label,
      ).toEqual({ error: "human_approval_required", reason: "mismatch" });
    }
    const expired = approve(
      tenantA,
      { action: "config_apply", binding },
      PERSON_ACTOR,
      new Date(Date.now() - 901_000),
    );
    expect(
      (await tool("convert_config_apply", { ...live, approval_token: expired })).structuredContent,
    ).toMatchObject({ error: "human_approval_required" });
    const token = approve(tenantA, { action: "config_apply", binding });
    const applied = await tool("convert_config_apply", { ...live, approval_token: token });
    expect(applied.isError, JSON.stringify(applied.structuredContent)).toBe(false);
    expect(applied.structuredContent).toMatchObject({ dry_run: false, applied: true });
    expect(
      (await tool("convert_config_apply", { ...live, approval_token: token })).structuredContent,
    ).toEqual({ error: "human_approval_required", reason: "replayed" });
  });

  it("gates POST /v1/config/apply on the X-Archway-Approval-Token header", async () => {
    const { next, base_revision, plan_hash } = await reviewedChange(
      tenantA,
      "Free shipping over $70",
    );
    const body = {
      tenantId: tenantA,
      config: next,
      dry_run: false,
      expected_revision: base_revision,
      plan_hash,
      idempotency_key: "s2-http-apply-1",
    };
    const refused = await request("POST", "/v1/config/apply", body, AGENT);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: "human_approval_required", reason: "missing" });
    const self = approve(
      tenantA,
      {
        action: "config_apply",
        binding: { expectedRevision: base_revision, planHash: plan_hash, prune: false },
      },
      " Agent:Claude ",
    );
    const selfApproved = await request("POST", "/v1/config/apply", body, AGENT, {
      "x-archway-approval-token": self,
    });
    expect(await selfApproved.json()).toEqual({
      error: "human_approval_required",
      reason: "self_approval",
    });
    const dry = await request("POST", "/v1/config/apply", { ...body, dry_run: true }, AGENT);
    expect(dry.status).toBe(200);
    const token = approve(tenantA, {
      action: "config_apply",
      binding: { expectedRevision: base_revision, planHash: plan_hash, prune: false },
    });
    const ok = await request("POST", "/v1/config/apply", body, AGENT, {
      "x-archway-approval-token": token,
    });
    expect(ok.status, await ok.clone().text()).toBe(200);
    expect(await ok.json()).toMatchObject({ applied: true, dry_run: false });
  });

  it("refuses force and unwarranted live PUT /v1/config/apply by an agent, then honors a warrant", async () => {
    const current = await exportProfile(h.db.pool, tenantB);
    const desired = {
      ...current.profile,
      promoPlacements: [
        { key: "free_ship_bar", kind: "promo_bar", messages: ["Free shipping over $55"] },
      ],
    };
    const forced = await request(
      "PUT",
      "/v1/config/apply",
      { tenantId: tenantB, profile: desired, force: true },
      AGENT,
    );
    expect(forced.status).toBe(403);
    expect(await forced.json()).toEqual({ error: "forbidden_agent_force" });
    const unwarranted = await request(
      "PUT",
      "/v1/config/apply",
      {
        tenantId: tenantB,
        profile: desired,
        expectedVersion: current.version,
      },
      AGENT,
    );
    expect(unwarranted.status).toBe(403);
    expect(await unwarranted.json()).toMatchObject({ error: "human_approval_required" });
    const scopedForce = await request(
      "PUT",
      "/v1/config/apply",
      { tenantId: tenantB, profile: desired, force: true },
      SCOPED_PERSON,
    );
    expect(await scopedForce.json()).toEqual({
      error: "insufficient_scope",
      required: "breakglass:force",
    });

    const diff = await request(
      "POST",
      "/v1/config/diff",
      {
        tenantId: tenantB,
        config: (() => {
          const parsed = parseConvertProfile(desired);
          if (!parsed.ok) throw new Error(parsed.errors.join("; "));
          return toConvertConfigV1(parsed.value);
        })(),
        prune: true,
      },
      SCOPED_PERSON,
    );
    const plan = (await diff.json()) as { base_revision: string; plan_hash: string };
    expect(diff.status, JSON.stringify(plan)).toBe(200);
    const token = approve(tenantB, {
      action: "config_apply",
      binding: { expectedRevision: plan.base_revision, planHash: plan.plan_hash, prune: true },
    });
    const ok = await request(
      "PUT",
      "/v1/config/apply",
      {
        tenantId: tenantB,
        profile: desired,
        expectedVersion: current.version,
      },
      AGENT,
      { "x-archway-approval-token": token },
    );
    expect(ok.status, await ok.clone().text()).toBe(200);
    expect(await ok.json()).toMatchObject({ applied: true, version: current.version + 1 });
  });

  it("refuses agent force and unwarranted promotion on HTTP and MCP, then promotes with a warrant", async () => {
    await seedExposures(tenantB, "control", 200, 20);
    await seedExposures(tenantB, "upsell_v1", 800, 560);
    const { version } = await exportProfile(h.db.pool, tenantB);
    const body = {
      tenantId: tenantB,
      experimentKey: "exp_ty_monetize",
      winnerVariantKey: "upsell_v1",
      expectedVersion: version,
    };
    const forced = await request(
      "POST",
      "/v1/experiments/promote-winner",
      { ...body, force: true },
      AGENT,
    );
    expect(forced.status).toBe(403);
    expect(await forced.json()).toEqual({ error: "forbidden_agent_force" });
    const scopedForce = await request(
      "POST",
      "/v1/experiments/promote-winner",
      { ...body, force: true },
      SCOPED_PERSON,
    );
    expect(await scopedForce.json()).toEqual({
      error: "insufficient_scope",
      required: "breakglass:force",
    });
    const unwarranted = await request("POST", "/v1/experiments/promote-winner", body, AGENT);
    expect(unwarranted.status).toBe(403);
    expect(await unwarranted.json()).toEqual({
      error: "human_approval_required",
      reason: "missing",
    });

    const args = {
      tenant_id: tenantB,
      experiment_key: "exp_ty_monetize",
      winner_variant_key: "upsell_v1",
      confirm: true,
      expected_version: version,
    };
    expect(
      (await tool("convert_experiment_promote_winner", { ...args, force: true })).structuredContent,
    ).toMatchObject({
      error: "invalid_arguments",
    });
    expect((await tool("convert_experiment_promote_winner", args)).structuredContent).toEqual({
      error: "human_approval_required",
      reason: "missing",
    });
    const binding = {
      experimentKey: "exp_ty_monetize",
      winnerVariantKey: "upsell_v1",
      expectedVersion: version,
    };
    const self = approve(tenantB, { action: "promote_winner", binding }, AGENT_ACTOR);
    expect(
      (await tool("convert_experiment_promote_winner", { ...args, approval_token: self }))
        .structuredContent,
    ).toEqual({ error: "human_approval_required", reason: "self_approval" });
    const otherKey = approve(tenantB, {
      action: "promote_winner",
      binding: { ...binding, experimentKey: "exp_other" },
    });
    expect(
      (await tool("convert_experiment_promote_winner", { ...args, approval_token: otherKey }))
        .structuredContent,
    ).toEqual({ error: "human_approval_required", reason: "mismatch" });
    const token = approve(tenantB, { action: "promote_winner", binding });
    const promoted = await tool("convert_experiment_promote_winner", {
      ...args,
      approval_token: token,
    });
    expect(promoted.isError, JSON.stringify(promoted.structuredContent)).toBe(false);
    expect(promoted.structuredContent).toMatchObject({ status: "concluded", version: version + 1 });
    expect(
      (await tool("convert_experiment_promote_winner", { ...args, approval_token: token }))
        .structuredContent,
    ).toEqual({ error: "human_approval_required", reason: "replayed" });
  });
});

describe("H-2: permission scopes", () => {
  it("lets a read-only agent export, validate, diff, analyze and trace, and refuses every write", async () => {
    const exported = await tool("convert_config_export", { tenant_id: tenantA }, READ_ONLY_AGENT);
    expect(exported.isError).toBe(false);
    const config = exported.structuredContent["config"];
    expect((await tool("convert_config_validate", { config }, READ_ONLY_AGENT)).isError).toBe(
      false,
    );
    const diff = await tool("convert_config_diff", { tenant_id: tenantA, config }, READ_ONLY_AGENT);
    expect(diff.isError).toBe(false);
    expect(
      (await tool("convert_analytics_overview", { tenant_id: tenantA }, READ_ONLY_AGENT)).isError,
    ).toBe(false);
    expect(
      (await tool("convert_trace_promo", { tenant_id: tenantA }, READ_ONLY_AGENT)).isError,
    ).toBe(false);
    const { base_revision, plan_hash } = diff.structuredContent as Row;
    const live = await tool(
      "convert_config_apply",
      {
        tenant_id: tenantA,
        config,
        dry_run: false,
        confirm: true,
        expected_revision: base_revision,
        plan_hash,
        idempotency_key: "s2-ro-1",
      },
      READ_ONLY_AGENT,
    );
    expect(live.structuredContent).toEqual({
      error: "insufficient_scope",
      required: "config:write",
    });
    const promote = await tool(
      "convert_experiment_promote_winner",
      {
        tenant_id: tenantA,
        experiment_key: "exp_ty_monetize",
        winner_variant_key: "upsell_v1",
        confirm: true,
        expected_version: 1,
      },
      READ_ONLY_AGENT,
    );
    expect(promote.structuredContent).toEqual({
      error: "insufficient_scope",
      required: "experiments:promote",
    });

    const httpLive = await request(
      "POST",
      "/v1/config/apply",
      {
        tenantId: tenantA,
        config,
        dry_run: false,
        expected_revision: base_revision,
        plan_hash,
      },
      READ_ONLY_AGENT,
    );
    expect(httpLive.status).toBe(403);
    const put = await request(
      "PUT",
      "/v1/config/apply",
      { tenantId: tenantA, profile: profile(tenantA) },
      READ_ONLY_AGENT,
    );
    expect(put.status).toBe(403);
    expect(await put.json()).toEqual({ error: "insufficient_scope", required: "config:write" });
    const httpPromote = await request(
      "POST",
      "/v1/experiments/promote-winner",
      {
        tenantId: tenantA,
        experimentKey: "exp_ty_monetize",
        winnerVariantKey: "upsell_v1",
      },
      READ_ONLY_AGENT,
    );
    expect(httpPromote.status).toBe(403);
    const exportHttp = await h.app.request(`/v1/config/export?format=v1&tenantId=${tenantA}`, {
      headers: { authorization: `Bearer ${READ_ONLY_AGENT.reveal()}` },
    });
    expect(exportHttp.status).toBe(200);
  });

  it("refuses config reads to a principal whose explicit scopes omit config:read", async () => {
    const res = await h.app.request(`/v1/config/export?format=v1&tenantId=${tenantA}`, {
      headers: { authorization: `Bearer ${NO_READ.reveal()}` },
    });
    expect(res.status).toBe(403);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(await res.json()).toEqual({ error: "insufficient_scope", required: "config:read" });
    const mcp = await request(
      "POST",
      "/v1/mcp",
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      NO_READ,
    );
    expect(mcp.status).toBe(403);
  });
});

describe("M-1: /v1/mcp Streamable HTTP transport rules", () => {
  const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  it("refuses a foreign Origin and accepts an allowlisted one", async () => {
    const evil = await request("POST", "/v1/mcp", list, ADMIN_TOKEN, {
      origin: "https://evil.example",
    });
    expect(evil.status).toBe(403);
    expect(await evil.json()).toEqual({ error: "forbidden_origin" });
    expect(evil.headers.get("cache-control")).toBe("private, no-store");
    const vary = (evil.headers.get("vary") ?? "").toLowerCase();
    expect(vary).toContain("origin");
    expect(vary).toContain("authorization");
    const nullOrigin = await request("POST", "/v1/mcp", list, ADMIN_TOKEN, { origin: "null" });
    expect(nullOrigin.status).toBe(403);
    const allowed = await request("POST", "/v1/mcp", list, ADMIN_TOKEN, { origin: ALLOWED_ORIGIN });
    expect(allowed.status).toBe(200);
    expect((allowed.headers.get("vary") ?? "").toLowerCase()).toContain("origin");
  });

  it("requires a JSON body and a JSON-acceptable reply", async () => {
    const plain = await request("POST", "/v1/mcp", list, ADMIN_TOKEN, {
      "content-type": "text/plain",
    });
    expect(plain.status).toBe(415);
    expect(await plain.json()).toEqual({ error: "unsupported_media_type" });
    const html = await request("POST", "/v1/mcp", list, ADMIN_TOKEN, { accept: "text/html" });
    expect(html.status).toBe(406);
    expect(await html.json()).toEqual({ error: "not_acceptable" });
    for (const headers of [
      {},
      { "content-type": "application/json; charset=utf-8" },
      { accept: "application/json, text/event-stream" },
      { accept: "*/*" },
    ]) {
      const ok = await request("POST", "/v1/mcp", list, ADMIN_TOKEN, headers);
      expect(ok.status, JSON.stringify(headers)).toBe(200);
    }
  });

  it("honours Accept quality weights and media-range specificity", async () => {
    for (const accept of [
      "application/json;q=0",
      "application/json; q=0.000",
      "application/json;q=0, */*;q=1",
      "application/json;q=0, application/*;q=1",
      "application/*;q=0, */*;q=1",
      "*/*;q=0",
      "text/html, */*;q=0",
      "application/json;q=abc",
      "application/json;q=1.5",
    ]) {
      const refused = await request("POST", "/v1/mcp", list, ADMIN_TOKEN, { accept });
      expect(refused.status, accept).toBe(406);
      expect(await refused.json()).toEqual({ error: "not_acceptable" });
    }
    for (const accept of [
      "application/json;q=0.5",
      "application/json;q=1, text/html;q=0",
      "text/html;q=0.9, application/*;q=0.1",
      "Application/JSON; charset=utf-8; q=0.8",
      "*/*;q=0, application/json",
      "application/json;q=abc, */*",
    ]) {
      const ok = await request("POST", "/v1/mcp", list, ADMIN_TOKEN, { accept });
      expect(ok.status, accept).toBe(200);
    }
  });

  it("never matches a range whose media parameters the JSON reply does not carry", async () => {
    for (const accept of [
      'application/json;profile="https://example.org/v2";q=1, application/json;q=0',
      'application/json;profile="https://example.org/v2"',
      "application/json;charset=latin1",
      "application/json;version",
      "application/json;q=1;charset=latin1",
      "application/json;q=1;ext=1",
      "application/json;q=0.5;ext=1",
      "application/json;=x;q=1",
      "application/json;charset=utf-8;charset=utf-8;q=1",
      "application/json;q=1;q=1",
      'application/json;q="1"',
      'application/json;charset=utf-8"',
    ]) {
      const refused = await request("POST", "/v1/mcp", list, ADMIN_TOKEN, { accept });
      expect(refused.status, accept).toBe(406);
      expect(await refused.json()).toEqual({ error: "not_acceptable" });
    }
    for (const accept of [
      'application/json;profile="https://example.org/v2";q=1, */*;q=0.5',
      'application/json; charset="UTF-8"',
      'application/json;charset="utf\\-8"',
      "application/json;q=0.8;charset=utf-8",
    ]) {
      const ok = await request("POST", "/v1/mcp", list, ADMIN_TOKEN, { accept });
      expect(ok.status, accept).toBe(200);
    }
  });

  it("ranks a range with matching media parameters above the same range without them", async () => {
    for (const accept of [
      "application/json;charset=utf-8;q=0, application/json;q=1",
      "application/json;q=1, application/json;charset=utf-8;q=0",
    ]) {
      const refused = await request("POST", "/v1/mcp", list, ADMIN_TOKEN, { accept });
      expect(refused.status, accept).toBe(406);
      expect(await refused.json()).toEqual({ error: "not_acceptable" });
    }
    for (const accept of [
      'application/json;q=0;profile="v2", application/json;q=1',
      "*/*;charset=utf-8;q=0, application/json;q=1",
      "application/*;charset=utf-8;q=0, application/json;q=0.2",
    ]) {
      const ok = await request("POST", "/v1/mcp", list, ADMIN_TOKEN, { accept });
      expect(ok.status, accept).toBe(200);
    }
  });

  it("splits Accept only on separators outside quoted strings", async () => {
    for (const accept of [
      'text/plain;note="x,application/json,y"',
      'text/plain;note="a\\"b,application/json"',
      'text/plain;note="x;q=0", application/json;q=0',
      'application/json;charset="utf-8',
      'application/json, text/plain;note="unterminated',
    ]) {
      const refused = await request("POST", "/v1/mcp", list, ADMIN_TOKEN, { accept });
      expect(refused.status, accept).toBe(406);
      expect(await refused.json()).toEqual({ error: "not_acceptable" });
    }
    for (const accept of [
      'application/json;charset="utf-8";q=1',
      'text/plain;note="x,y;z", application/json;q=0.3',
    ]) {
      const ok = await request("POST", "/v1/mcp", list, ADMIN_TOKEN, { accept });
      expect(ok.status, accept).toBe(200);
    }
  });
});

describe("M-3 / M-4: MCP output framing and scanning", () => {
  it("frames stored merchant text as untrusted data without changing structuredContent", async () => {
    const exported = await tool("convert_config_export", { tenant_id: tenantA }, ADMIN_TOKEN);
    expect(exported.isError).toBe(false);
    expect(exported.content[0]!.text).toBe(UNTRUSTED_DATA_NOTICE);
    expect(exported.content[0]!.text).toMatch(/UNTRUSTED DATA/);
    expect(JSON.parse(exported.content[1]!.text)).toEqual(exported.structuredContent);
    expect(exported["_meta"]).toMatchObject({ "archway.ai/untrusted_data": true });
    const validated = await tool(
      "convert_config_validate",
      { config: exported.structuredContent["config"] },
      ADMIN_TOKEN,
    );
    expect(validated.content).toHaveLength(1);
  });

  it("refuses to export a secret, email, card number or phone seeded straight into a tenant's config rows", async () => {
    const seeded = [
      "Contact jane.doe@example.com",
      "sk_live_51HxQwErTyUiOpAsDfGhJkLzXcVbNm",
      "Card 4111-1111-1111-1111",
      "Call +1 (415) 555-0123",
    ];
    for (const value of seeded) {
      await withTenantTransaction(h.db.pool, tenantA, (client) =>
        client.query(
          `update convert.rulesets
             set name = $2, definition_json = jsonb_set(definition_json, '{name}', to_jsonb($2::text))
           where workspace_id = $1`,
          [tenantA, value],
        ),
      );
      for (const name of ["convert_config_export", "convert_config_diff"]) {
        const args: Row = { tenant_id: tenantA };
        if (name === "convert_config_diff") args["config"] = { schema: "nope" };
        const result = await tool(name, args, ADMIN_TOKEN);
        expect(result.isError, `${name} ${value}`).toBe(true);
        expect(JSON.stringify(result), `${name} ${value}`).not.toContain(value);
      }
      const exported = await tool("convert_config_export", { tenant_id: tenantA }, ADMIN_TOKEN);
      expect(exported.structuredContent, value).toEqual({ error: "unsafe_tool_output" });
    }
    await applyProfile(h.db.pool, tenantA, profile(tenantA), { actor: "seed", force: true });
  });
});

const nested = (depth: number): Row => {
  let condition: Row = { type: "cart_subtotal", op: "gte", valueCents: 1 };
  for (let i = 0; i < depth; i++)
    condition = { type: "group", match: "all", conditions: [condition] };
  return condition;
};

describe("M-6: fail-closed parsing", () => {
  it("answers a 200-level nested inline ruleset with a clean 400, on HTTP and MCP", async () => {
    const ruleset = {
      id: "rs_deep",
      name: "Deep",
      version: 1,
      enabled: true,
      rules: [
        {
          id: "r_deep",
          match: "all",
          conditions: [nested(200)],
          action: { type: "static_variants", variantIds: ["gid://shopify/ProductVariant/1"] },
        },
      ],
    };
    const context = { cart: { currencyCode: "USD", subtotalCents: 100, lines: [] } };
    const res = await request(
      "POST",
      "/v1/debug/trace-offer",
      { tenantId: tenantA, ruleset, context },
      ADMIN_TOKEN,
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_ruleset" });
    const viaMcp = await tool(
      "convert_trace_offer",
      { tenant_id: tenantA, ruleset, context },
      ADMIN_TOKEN,
    );
    expect(viaMcp.isError).toBe(true);
    expect(["invalid_ruleset", "unsafe_arguments"]).toContain(viaMcp.structuredContent["error"]);
  });

  it("refuses __proto__, constructor and prototype keys in overlays instead of stripping them", async () => {
    const config = (await exportConfigV1(h.db.pool, tenantA)).config;
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const overlay = `{"${key}":{"resources":{"promo_placements":[]}}}`;
      const raw = `{"config":${JSON.stringify(config)},"overlay":${overlay}}`;
      const validate = await request("POST", "/v1/config/validate", raw, ADMIN_TOKEN);
      expect(validate.status, key).toBe(400);
      const diff = await request(
        "POST",
        "/v1/config/diff",
        `{"tenantId":"${tenantA}","config":${JSON.stringify(config)},"overlay":${overlay}}`,
        ADMIN_TOKEN,
      );
      expect(diff.status, key).toBe(400);
      const rpc = await request(
        "POST",
        "/v1/mcp",
        `{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"convert_config_validate","arguments":{"config":${JSON.stringify(config)},"overlay":${overlay}}}}`,
        ADMIN_TOKEN,
      );
      const body = (await rpc.json()) as { result: ToolResult };
      expect(body.result.structuredContent, key).toMatchObject({ error: "invalid_arguments" });
    }
  });

  it("never echoes a raw metafield reference payload from a trace", async () => {
    const payload = `gid://shopify/Product/${"9".repeat(4000)}`;
    const res = await request(
      "POST",
      "/v1/debug/trace-offer",
      {
        tenantId: tenantA,
        ruleset: {
          id: "rs_meta",
          name: "Meta",
          version: 1,
          enabled: true,
          rules: [
            {
              id: "r_meta",
              match: "all",
              conditions: [],
              action: {
                type: "metafield_references",
                namespace: "custom",
                key: "related",
                referenceType: "product",
                source: "cart_lines",
              },
            },
          ],
        },
        context: {
          cart: {
            currencyCode: "USD",
            subtotalCents: 100,
            lines: [
              {
                lineId: "l1",
                productId: "gid://shopify/Product/1",
                variantId: "gid://shopify/ProductVariant/1",
                quantity: 1,
                unitPriceCents: 100,
                metafields: [{ namespace: "custom", key: "related", value: payload }],
              },
            ],
          },
          catalog: [],
        },
      },
      ADMIN_TOKEN,
    );
    const text = await res.text();
    expect(res.status, text).toBe(200);
    expect(text).not.toContain("9".repeat(300));
  });
});
