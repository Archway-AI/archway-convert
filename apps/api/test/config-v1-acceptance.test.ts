import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { serve, type ServerType } from "@hono/node-server";
import {
  applyProfile,
  CONVERT_CONFIG_SCHEMA_ID,
  CONVERT_CONFIG_SCHEMA_URI,
  runCli,
  type ConfigApplyReceiptV1,
  type ConvertConfigDiffPlan,
  type ConvertConfigDocumentV1,
  type ExportConfigV1Result,
} from "@archwayai/convert-config";
import { withTenantTransaction } from "@archwayai/convert-db";
import { Secret } from "@archwayai/convert-host";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ReconcileFunctionsInput } from "../src/routes/config.ts";
import {
  ADMIN_TOKEN,
  adminSessions,
  createHarness,
  loadPilotProfile,
  type Harness,
} from "./support/harness.ts";

const CONSOLE_TOKEN = new Secret("console-oidc-session-token-0123456789");
const NO_STORE = "private, no-store";

/** The pilot example plus both promo kinds, so the envelope's secret-ref renames are exercised end to end. */
function fixtureProfile(): Record<string, unknown> {
  return {
    ...loadPilotProfile(),
    promoPlacements: [
      {
        key: "spring_overlay",
        kind: "promo_overlay",
        heading: "Unlock 15% Off",
        ctaLabel: "Claim offer",
        triggers: [{ type: "dwell_seconds", minSeconds: 5 }],
        leadCapture: {
          channels: ["email"],
          consentRequired: true,
          consentText: "I agree to receive marketing messages.",
          submitLabel: "Subscribe",
          campaignsWebhookSlotRef: "doppler:convert/dev:CAMPAIGNS_WEBHOOK",
        },
      },
      { key: "free_ship_bar", kind: "promo_bar", messages: ["Free shipping over $50"] },
    ],
  };
}

const envelope = (resources: Record<string, unknown>) => ({
  schema: CONVERT_CONFIG_SCHEMA_ID,
  schema_version: "1",
  resources,
});

interface CliRun {
  code: number;
  stdout: string;
  stderr: string;
}

async function cli(...argv: string[]): Promise<CliRun> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { stdout: (c) => out.push(c), stderr: (c) => err.push(c) });
  return { code, stdout: out.join(""), stderr: err.join("") };
}

/** Line-delimited JSON-RPC over the real `archway-convert-config mcp` child process. */
class McpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, (value: Record<string, unknown>) => void>();
  private nextId = 1;

  constructor(databaseUrl: string) {
    const cliPath = fileURLToPath(new URL("../../../packages/config/dist/cli.js", import.meta.url));
    this.child = spawn(
      process.execPath,
      [cliPath, "mcp", "--allow-all-tenants", "--actor", "mcp-test"],
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, DATABASE_URL: databaseUrl },
      },
    );
    createInterface({ input: this.child.stdout }).on("line", (line) => {
      const message = JSON.parse(line) as Record<string, unknown>;
      this.pending.get(message["id"] as number)?.(message);
    });
  }

  request(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  async tool(name: string, args: Record<string, unknown>) {
    const response = await this.request("tools/call", { name, arguments: args });
    return response["result"] as { isError: boolean; structuredContent: Record<string, unknown> };
  }

  close(): Promise<number | null> {
    return new Promise((resolve) => {
      this.child.once("exit", (code) => resolve(code));
      this.child.stdin.end();
    });
  }
}

describe("archway.convert.config.v1 across HTTP, CLI and MCP on PostgreSQL 18", () => {
  let h: Harness;
  let tmp: string;
  let sourceId: string;
  let freshId: string;
  let otherId: string;
  let sourceDoc: ConvertConfigDocumentV1;
  const reconciles: ReconcileFunctionsInput[] = [];
  const liveReconciles = (tenantId: string) =>
    reconciles.filter((r) => r.tenantId === tenantId && !r.dryRun).length;

  const request = (
    method: string,
    path: string,
    init: { body?: unknown; token?: string | null; headers?: Record<string, string> } = {},
  ): Promise<Response> =>
    Promise.resolve(
      h.app.request(path, {
        method,
        headers: {
          ...(init.token === null
            ? {}
            : { authorization: `Bearer ${init.token ?? ADMIN_TOKEN.reveal()}` }),
          "content-type": "application/json",
          ...init.headers,
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      }),
    );

  async function exportV1(tenantId: string): Promise<ExportConfigV1Result> {
    const res = await request("GET", `/v1/config/export?format=v1&tenantId=${tenantId}`);
    expect(res.status).toBe(200);
    return (await res.json()) as ExportConfigV1Result;
  }

  async function plan(
    tenantId: string,
    config: unknown,
    prune = false,
  ): Promise<ConvertConfigDiffPlan> {
    const res = await request("POST", "/v1/config/diff", { body: { tenantId, config, prune } });
    expect(res.status).toBe(200);
    return (await res.json()) as ConvertConfigDiffPlan;
  }

  async function liveApply(
    tenantId: string,
    config: unknown,
    extra: Record<string, unknown> = {},
  ): Promise<{ res: Response; body: ConfigApplyReceiptV1 & Record<string, unknown> }> {
    const reviewed = await plan(tenantId, config, extra["prune"] === true);
    const res = await request("POST", "/v1/config/apply", {
      body: {
        tenantId,
        config,
        dry_run: false,
        expected_revision: reviewed.base_revision,
        plan_hash: reviewed.plan_hash,
        ...extra,
      },
    });
    return { res, body: (await res.json()) as ConfigApplyReceiptV1 & Record<string, unknown> };
  }

  const tenantRow = async (tenantId: string) =>
    (
      await h.db.pool.query<{ config_version: number; audits: number; receipts: number }>(
        `select config_version,
                (select count(*)::int from convert.config_audit_log a where a.workspace_id = t.workspace_id) as audits,
                (select count(*)::int from convert.config_apply_receipts r where r.workspace_id = t.workspace_id) as receipts
         from convert.tenants t where workspace_id = $1`,
        [tenantId],
      )
    ).rows[0]!;

  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), "convert-config-v1-"));
    h = await createHarness({
      resolveAdminSession: async (token) =>
        token === CONSOLE_TOKEN.reveal()
          ? { actor: "console:store-admin", allowedTenantIds: [freshId] }
          : adminSessions(token),
      reconcileFunctions: async (input) => {
        reconciles.push(input);
        return { synced: true };
      },
    });
    sourceId = await h.provisionTenant("7001", false);
    freshId = await h.provisionTenant("7002", false);
    otherId = await h.provisionTenant("7003", false);
    for (const tenantId of [sourceId, otherId]) {
      await applyProfile(h.db.pool, tenantId, fixtureProfile(), {
        expectedVersion: 0,
        actor: "seed",
      });
    }
  });

  afterAll(async () => {
    await h.db.drop();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("serves the public schema and MCP manifest, and keeps admin responses private", async () => {
    const schema = await request("GET", "/v1/config/schema.json", { token: null });
    expect(schema.status).toBe(200);
    expect(schema.headers.get("content-type")).toMatch(/^application\/schema\+json/);
    expect(schema.headers.get("cache-control")).toBe("public, max-age=300");
    expect(await schema.json()).toMatchObject({ $id: CONVERT_CONFIG_SCHEMA_URI });

    const manifest = await request("GET", "/mcp/manifest", { token: null });
    expect(manifest.status).toBe(200);
    expect(manifest.headers.get("cache-control")).toBe("public, max-age=300");
    const body = (await manifest.json()) as {
      tools: Array<{ name: string }>;
      endpoints: Record<string, { path: string }>;
      resources: Array<{ uri: string }>;
    };
    expect(body).toMatchObject({
      schema: "archway.mcp.v1",
      server: { name: "archway-convert" },
      configSchema: CONVERT_CONFIG_SCHEMA_ID,
    });
    expect(Object.values(body.endpoints).map((e) => e.path)).toEqual([
      "/v1/config/schema.json",
      "/v1/config/export",
      "/v1/config/validate",
      "/v1/config/diff",
      "/v1/config/apply",
      "/v1/mcp",
      "/v1/debug/trace-offer",
      "/v1/debug/trace-promo",
    ]);
    expect(body.resources.map((r) => r.uri)).toEqual(["archway://convert/config/schema"]);
    expect(body.tools.map((t) => t.name).slice(0, 4)).toEqual([
      "convert_config_export",
      "convert_config_validate",
      "convert_config_diff",
      "convert_config_apply",
    ]);

    const unauthorized = await request("GET", `/v1/config/export?tenantId=${sourceId}`, {
      token: null,
    });
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get("cache-control")).toBe(NO_STORE);
    const malformed = await h.app.request("/v1/config/diff", {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN_TOKEN.reveal()}` },
      body: "{",
    });
    expect(malformed.status).toBe(400);
    expect(malformed.headers.get("cache-control")).toBe(NO_STORE);
  });

  it("exports with revision headers and keeps the legacy export body unchanged", async () => {
    const v1 = await request("GET", `/v1/config/export?format=v1&tenantId=${sourceId}`);
    expect(v1.status).toBe(200);
    const exported = (await v1.json()) as ExportConfigV1Result;
    sourceDoc = exported.config;
    expect(exported.revision).toBe(`cfg_${exported.content_sha256.slice(0, 16)}`);
    expect(v1.headers.get("etag")).toBe(`"${exported.revision}"`);
    expect(v1.headers.get("x-archway-config-sha256")).toBe(exported.content_sha256);
    expect(v1.headers.get("cache-control")).toBe(NO_STORE);
    expect(JSON.stringify(sourceDoc)).toContain('"campaigns_webhook_secret_ref"');

    const legacy = await request("GET", `/v1/config/export?tenantId=${sourceId}`);
    expect(legacy.status).toBe(200);
    expect(Object.keys((await legacy.json()) as object).toSorted()).toEqual([
      "digest",
      "profile",
      "tenantId",
      "version",
    ]);
    expect(legacy.headers.get("etag")).toBe(`"${exported.revision}"`);
    expect(legacy.headers.get("x-archway-config-sha256")).toBe(exported.content_sha256);
    expect(legacy.headers.get("cache-control")).toBe(NO_STORE);
  });

  it("names the exported configuration on a stored offer trace, never on a draft", async () => {
    const legacy = await request("GET", `/v1/config/export?tenantId=${sourceId}`);
    const { digest, profile } = (await legacy.json()) as {
      digest: string;
      profile: { rulesets: Array<{ id: string }> };
    };
    const context = { cart: { currencyCode: "USD", subtotalCents: 5000, lines: [] } };
    const trace = async (rules: object) => {
      const res = await request("POST", "/v1/debug/trace-offer", {
        body: { tenantId: sourceId, context, ...rules },
      });
      expect(res.status).toBe(200);
      return res.json();
    };
    const [ruleset] = profile.rulesets;
    expect(await trace({ rulesetId: ruleset!.id })).toMatchObject({
      rulesetSource: "stored",
      configDigest: digest,
    });
    const draft = await trace({ ruleset });
    expect(draft).toMatchObject({ rulesetSource: "inline" });
    expect(draft).not.toHaveProperty("configDigest");
  });

  it("validates envelopes and legacy profiles without mutating anything", async () => {
    const direct = await request("POST", "/v1/config/validate", { body: sourceDoc });
    expect(direct.status).toBe(200);
    expect(await direct.json()).toMatchObject({
      valid: true,
      content_sha256: sourceDoc.content_sha256,
    });

    const wrapped = await request("POST", "/v1/config/validate", {
      body: {
        config: fixtureProfile(),
        overlay: { host: { shopDomain: "overlay.myshopify.com" } },
      },
    });
    expect(await wrapped.json()).toMatchObject({
      valid: true,
      adapted_from: "convert-profile.v1.0.0",
      overlay_applied: true,
    });

    const leaky = await request("POST", "/v1/config/validate", {
      body: {
        config: sourceDoc,
        overlay: { resources: { host: { shopDomain: "ops@example.com" } } },
      },
    });
    expect(leaky.status).toBe(200);
    expect(await leaky.json()).toMatchObject({ valid: false });
    expect((await tenantRow(sourceId)).config_version).toBe(1);
  });

  it("applies an export to a fresh tenant losslessly (dry run by default)", async () => {
    const reviewed = await plan(freshId, sourceDoc);
    expect(reviewed).toMatchObject({ has_changes: true, in_sync: false });

    const dryRun = await request("POST", "/v1/config/apply", {
      body: { tenantId: freshId, config: sourceDoc },
    });
    expect(dryRun.status).toBe(200);
    expect(await dryRun.json()).toMatchObject({ dry_run: true, applied: false });
    expect((await tenantRow(freshId)).config_version).toBe(0);

    const before = liveReconciles(freshId);
    const { res, body } = await liveApply(freshId, sourceDoc, { idempotency_key: "seed-fresh-1" });
    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      dry_run: false,
      applied: true,
      idempotent_replay: false,
      after_revision: `cfg_${sourceDoc.content_sha256.slice(0, 16)}`,
      content_sha256: sourceDoc.content_sha256,
      functionSync: { synced: true },
    });
    expect(res.headers.get("etag")).toBe(`"${body.after_revision}"`);
    expect(liveReconciles(freshId)).toBe(before + 1);

    const after = await exportV1(freshId);
    expect(after.content_sha256).toBe(sourceDoc.content_sha256);
    expect(after.revision).toBe(body.after_revision);
    expect(after.config).toEqual(sourceDoc);
  });

  it("reports an empty second diff and detects drift from the CLI", async () => {
    const second = await plan(freshId, sourceDoc);
    expect(second).toMatchObject({ in_sync: true, has_changes: false });
    expect(second.summary).toMatchObject({ create: 0, update: 0, delete: 0 });

    const docFile = join(tmp, "config.json");
    writeFileSync(docFile, JSON.stringify(sourceDoc));
    const argvUrl = await cli(
      "config",
      "drift",
      docFile,
      "--tenant-id",
      freshId,
      "--database-url",
      h.db.connectionString,
    );
    expect(argvUrl.code).toBe(1);
    expect(argvUrl.stderr).toContain(
      "Pass DATABASE_URL via environment variable, not --database-url argv",
    );
    expect(argvUrl.stderr).not.toContain(h.db.connectionString);
    const previousUrl = process.env["DATABASE_URL"];
    process.env["DATABASE_URL"] = h.db.connectionString;
    try {
      const db = ["--tenant-id", freshId];
      const inSync = await cli("config", "drift", docFile, ...db);
      expect(inSync.code).toBe(0);
      expect(JSON.parse(inSync.stdout)).toMatchObject({
        in_sync: true,
        plan_hash: second.plan_hash,
      });

      const drifted = structuredClone(sourceDoc) as unknown as {
        content_sha256?: string;
        resources: { surveys: Array<{ prompt: string }> };
      };
      delete drifted.content_sha256;
      drifted.resources.surveys[0]!.prompt = "Who recommended us?";
      const driftFile = join(tmp, "drifted.json");
      writeFileSync(driftFile, JSON.stringify(drifted));
      const drift = await cli("config", "drift", driftFile, ...db);
      expect(drift.code).toBe(2);
      expect(JSON.parse(drift.stdout)).toMatchObject({ in_sync: false, summary: { update: 1 } });

      const offline = await cli("config", "diff", driftFile, "--current", docFile);
      expect(offline.code).toBe(0);
      expect(JSON.parse(offline.stdout).plan_hash).toBe(JSON.parse(drift.stdout).plan_hash);

      const refused = await cli("config", "apply", driftFile, "--confirm", ...db);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toMatch(/--expected-revision and --plan-hash/);
      const dry = await cli("config", "apply", driftFile, ...db);
      expect(dry.code).toBe(0);
      expect(JSON.parse(dry.stdout)).toMatchObject({ dry_run: true, applied: false });
      expect((await exportV1(freshId)).content_sha256).toBe(sourceDoc.content_sha256);
    } finally {
      if (previousUrl === undefined) delete process.env["DATABASE_URL"];
      else process.env["DATABASE_URL"] = previousUrl;
    }

    const valid = await cli("config", "validate", docFile);
    expect(valid.code).toBe(0);
    const schema = await cli("config", "schema");
    expect(JSON.parse(schema.stdout).$id).toBe(CONVERT_CONFIG_SCHEMA_URI);
  });

  it("exports over HTTP from the CLI without printing the admin token", async () => {
    const server: ServerType = await new Promise((resolve) => {
      const s = serve({ fetch: h.app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolve(s));
    });
    const previous = process.env["CONVERT_ADMIN_TOKEN"];
    process.env["CONVERT_ADMIN_TOKEN"] = ADMIN_TOKEN.reveal();
    try {
      const { port } = server.address() as AddressInfo;
      const run = await cli(
        "config",
        "export",
        "--url",
        `http://127.0.0.1:${port}`,
        "--tenant-id",
        freshId,
      );
      expect(run.code).toBe(0);
      expect(JSON.parse(run.stdout)).toMatchObject({ content_sha256: sourceDoc.content_sha256 });
      expect(run.stdout + run.stderr).not.toContain(ADMIN_TOKEN.reveal());
    } finally {
      if (previous === undefined) delete process.env["CONVERT_ADMIN_TOKEN"];
      else process.env["CONVERT_ADMIN_TOKEN"] = previous;
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("preserves unmentioned settings unless prune is set, and rolls back from the receipt", async () => {
    const onlyBar = envelope({
      promo_placements: sourceDoc.resources.promo_placements.filter(
        (p) => p.key === "free_ship_bar",
      ),
    });
    const keep = await plan(freshId, onlyBar);
    expect(keep).toMatchObject({ in_sync: true });
    expect(keep.unmanaged).toContain("promo_placements:spring_overlay");

    const pruned = await liveApply(freshId, onlyBar, { prune: true });
    expect(pruned.res.status).toBe(200);
    expect(pruned.body).toMatchObject({ applied: true, plan: { summary: { delete: 1 } } });
    expect(pruned.body.plan.risk.level).toBe("high");
    const afterPrune = await exportV1(freshId);
    expect(afterPrune.config.resources.promo_placements.map((p) => p.key)).toEqual([
      "free_ship_bar",
    ]);
    expect(afterPrune.config.resources.rulesets).toEqual(sourceDoc.resources.rulesets);

    const snapshot = pruned.body.rollback_snapshot;
    expect(snapshot.content_sha256).toBe(sourceDoc.content_sha256);
    const rollback = await liveApply(freshId, snapshot, { prune: true });
    expect(rollback.res.status).toBe(200);
    expect((await exportV1(freshId)).content_sha256).toBe(snapshot.content_sha256);
  });

  it("rejects stale revisions, stale plans, conflicting headers and reused idempotency keys", async () => {
    const desired = envelope({
      surveys: sourceDoc.resources.surveys.map((s) => ({ ...s, prompt: "How did you find us?" })),
    });
    const reviewed = await plan(freshId, desired);
    const body = {
      tenantId: freshId,
      config: desired,
      dry_run: false,
      expected_revision: reviewed.base_revision,
      plan_hash: reviewed.plan_hash,
    };
    const stale = "cfg_0000000000000000";

    const required = await request("POST", "/v1/config/apply", {
      body: { tenantId: freshId, config: desired, dry_run: false },
    });
    expect(required.status).toBe(400);
    expect(await required.json()).toMatchObject({ error: "precondition_required" });

    const staleBody = await request("POST", "/v1/config/apply", {
      body: { ...body, expected_revision: stale },
    });
    expect(staleBody.status).toBe(409);
    expect(staleBody.headers.get("cache-control")).toBe(NO_STORE);
    expect(await staleBody.json()).toMatchObject({
      error: "revision_conflict",
      expected_revision: stale,
      actual_revision: reviewed.base_revision,
    });

    const { expected_revision: _omit, ...withoutRevision } = body;
    const staleIfMatch = await request("POST", "/v1/config/apply", {
      body: withoutRevision,
      headers: { "if-match": `"${stale}"` },
    });
    expect(staleIfMatch.status).toBe(409);

    const goodIfMatch = await request("POST", "/v1/config/apply", {
      body: { ...withoutRevision, plan_hash: `sha256:${"0".repeat(64)}` },
      headers: { "if-match": `"${reviewed.base_revision}"` },
    });
    expect(goodIfMatch.status).toBe(409);
    expect(await goodIfMatch.json()).toMatchObject({
      error: "plan_hash_mismatch",
      actual_plan_hash: reviewed.plan_hash,
    });

    const disagreeing = await request("POST", "/v1/config/apply", {
      body,
      headers: { "if-match": `"${stale}"` },
    });
    expect(disagreeing.status).toBe(400);
    expect(await disagreeing.json()).toMatchObject({ error: "precondition_conflict" });
    const malformed = await request("POST", "/v1/config/apply", {
      body,
      headers: { "if-match": "*" },
    });
    expect(malformed.status).toBe(400);

    const keyMismatch = await request("POST", "/v1/config/apply", {
      body: { ...body, idempotency_key: "key-a" },
      headers: { "idempotency-key": "key-b" },
    });
    expect(keyMismatch.status).toBe(400);
    expect(await keyMismatch.json()).toMatchObject({ error: "idempotency_key_conflict" });

    const first = await request("POST", "/v1/config/apply", {
      body,
      headers: { "idempotency-key": "survey-copy-1" },
    });
    expect(first.status).toBe(200);
    const firstReceipt = (await first.json()) as ConfigApplyReceiptV1;
    const reused = await request("POST", "/v1/config/apply", {
      body: { ...body, prune: true },
      headers: { "idempotency-key": "survey-copy-1" },
    });
    expect(reused.status).toBe(409);
    expect(await reused.json()).toMatchObject({ error: "idempotency_conflict" });

    await liveApply(freshId, firstReceipt.rollback_snapshot, { prune: true });
    expect((await exportV1(freshId)).content_sha256).toBe(sourceDoc.content_sha256);
  });

  it("replays an idempotent apply without a second write or reconcile", async () => {
    const desired = envelope({
      surveys: sourceDoc.resources.surveys.map((s) => ({ ...s, prompt: "What brought you here?" })),
    });
    const reviewed = await plan(freshId, desired);
    const body = {
      tenantId: freshId,
      config: desired,
      dry_run: false,
      expected_revision: reviewed.base_revision,
      plan_hash: reviewed.plan_hash,
      idempotency_key: "survey-copy-2",
    };
    const before = await tenantRow(freshId);
    const reconcilesBefore = liveReconciles(freshId);

    const first = await request("POST", "/v1/config/apply", { body });
    const firstBody = (await first.json()) as ConfigApplyReceiptV1;
    expect(first.status).toBe(200);
    expect(firstBody).toMatchObject({ applied: true, idempotent_replay: false });
    const afterFirst = await tenantRow(freshId);
    expect(afterFirst).toEqual({
      config_version: before.config_version + 1,
      audits: before.audits + 1,
      receipts: before.receipts + 1,
    });
    expect(liveReconciles(freshId)).toBe(reconcilesBefore + 1);

    const replay = await request("POST", "/v1/config/apply", { body });
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as ConfigApplyReceiptV1;
    expect(replayBody.idempotent_replay).toBe(true);
    expect(replayBody.after_revision).toBe(firstBody.after_revision);
    expect(replayBody.plan.plan_hash).toBe(firstBody.plan.plan_hash);
    expect(await tenantRow(freshId)).toEqual(afterFirst);
    expect(liveReconciles(freshId)).toBe(reconcilesBefore + 1);

    // Roll the copy change back so later checks compare against the source export.
    await liveApply(freshId, firstBody.rollback_snapshot, { prune: true });
    expect((await exportV1(freshId)).content_sha256).toBe(sourceDoc.content_sha256);
  });

  it("isolates tenants, including a Console session bound to one store", async () => {
    const otherBefore = await exportV1(otherId);
    const asConsole = { token: CONSOLE_TOKEN.reveal() };

    const bound = await request("GET", "/v1/config/export?format=v1", asConsole);
    expect(bound.status).toBe(200);
    expect(((await bound.json()) as ExportConfigV1Result).tenantId).toBe(freshId);
    const boundDiff = await request("POST", "/v1/config/diff", {
      ...asConsole,
      body: { config: sourceDoc },
    });
    expect(await boundDiff.json()).toMatchObject({ in_sync: true });

    for (const [method, path, body] of [
      ["GET", `/v1/config/export?format=v1&tenantId=${otherId}`, undefined],
      ["GET", `/v1/config/export?tenantId=${otherId}`, undefined],
      ["POST", "/v1/config/diff", { tenantId: otherId, config: sourceDoc }],
      [
        "POST",
        "/v1/config/apply",
        { tenantId: otherId, config: envelope({ surveys: [] }), dry_run: false },
      ],
    ] as const) {
      const res = await request(method, path, { ...asConsole, ...(body ? { body } : {}) });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(await res.json()).toEqual({ error: "forbidden_tenant" });
      expect(res.headers.get("cache-control")).toBe(NO_STORE);
    }
    expect((await exportV1(otherId)).content_sha256).toBe(otherBefore.content_sha256);

    const unbound = await request("POST", "/v1/config/diff", { body: { config: sourceDoc } });
    expect(unbound.status).toBe(400);
    expect(await unbound.json()).toMatchObject({ error: "tenant_required" });
  });

  it("enforces FORCE RLS and append-only grants on apply receipts under convert_app", async () => {
    const flags = await h.db.pool.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      "select relrowsecurity, relforcerowsecurity from pg_class where oid = 'convert.config_apply_receipts'::regclass",
    );
    expect(flags.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });

    const visible = (tenantId: string) =>
      withTenantTransaction(h.db.pool, tenantId, async (client) => {
        const role = await client.query<{ current_user: string }>("select current_user");
        expect(role.rows[0]!.current_user).toBe("convert_app");
        const res = await client.query<{ n: number }>(
          "select count(*)::int as n from convert.config_apply_receipts",
        );
        return res.rows[0]!.n;
      });
    expect(await visible(freshId)).toBeGreaterThan(0);
    expect(await visible(otherId)).toBe(0);

    await expect(
      withTenantTransaction(h.db.pool, otherId, (client) =>
        client.query(
          `insert into convert.config_apply_receipts
             (workspace_id, idempotency_key, request_hash, plan_hash, before_revision, after_revision, actor, receipt_json)
           values ($1, 'forged', $2, $3, 'cfg_0000000000000000', 'cfg_0000000000000000', 'x', '{}')`,
          [freshId, "0".repeat(64), `sha256:${"0".repeat(64)}`],
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    for (const sql of [
      "update convert.config_apply_receipts set actor = 'tampered'",
      "delete from convert.config_apply_receipts",
    ]) {
      await expect(
        withTenantTransaction(h.db.pool, freshId, (client) => client.query(sql)),
      ).rejects.toMatchObject({ code: "42501" });
    }
  });

  it("drives the same engine over MCP stdio", async () => {
    const mcp = new McpClient(h.db.connectionString);
    try {
      const init = await mcp.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
      });
      expect(init["result"]).toMatchObject({ serverInfo: { name: "archway-convert" } });
      const tools = (await mcp.request("tools/list"))["result"] as {
        tools: Array<{ name: string }>;
      };
      expect(tools.tools.map((t) => t.name)).toEqual([
        "convert_config_export",
        "convert_config_validate",
        "convert_config_diff",
        "convert_config_apply",
      ]);
      const resources = (await mcp.request("resources/list"))["result"] as {
        resources: Array<{ uri: string }>;
      };
      expect(resources.resources.map((r) => r.uri)).toEqual(["archway://convert/config/schema"]);
      const read = (
        await mcp.request("resources/read", { uri: "archway://convert/config/schema" })
      )["result"] as { contents: Array<{ text: string }> };
      expect(JSON.parse(read.contents[0]!.text).$id).toBe(CONVERT_CONFIG_SCHEMA_URI);

      const exported = await mcp.tool("convert_config_export", { tenant_id: freshId });
      expect(exported.isError).toBe(false);
      expect(exported.structuredContent["content_sha256"]).toBe(sourceDoc.content_sha256);

      const validated = await mcp.tool("convert_config_validate", { config: sourceDoc });
      expect(validated.structuredContent).toMatchObject({ valid: true });

      const diff = await mcp.tool("convert_config_diff", { tenant_id: freshId, config: sourceDoc });
      expect(diff.structuredContent).toMatchObject({ in_sync: true, has_changes: false });

      const desired = envelope({
        surveys: sourceDoc.resources.surveys.map((s) => ({ ...s, prompt: "Asked over MCP" })),
      });
      const reviewed = (
        await mcp.tool("convert_config_diff", { tenant_id: freshId, config: desired })
      ).structuredContent as unknown as ConvertConfigDiffPlan;
      const dryRun = await mcp.tool("convert_config_apply", {
        tenant_id: freshId,
        config: desired,
      });
      expect(dryRun.structuredContent).toMatchObject({ dry_run: true, applied: false });

      const live = {
        tenant_id: freshId,
        config: desired,
        dry_run: false,
        expected_revision: reviewed.base_revision,
        plan_hash: reviewed.plan_hash,
        idempotency_key: "mcp-apply-1",
      };
      const unconfirmed = await mcp.tool("convert_config_apply", live);
      expect(unconfirmed).toMatchObject({
        isError: true,
        structuredContent: { error: "confirmation_required" },
      });
      const before = await tenantRow(freshId);
      const applied = await mcp.tool("convert_config_apply", { ...live, confirm: true });
      expect(applied.structuredContent).toMatchObject({ applied: true, idempotent_replay: false });
      const replay = await mcp.tool("convert_config_apply", { ...live, confirm: true });
      expect(replay.structuredContent).toMatchObject({ applied: true, idempotent_replay: true });
      expect((await tenantRow(freshId)).config_version).toBe(before.config_version + 1);

      const forbidden = await mcp.tool("convert_config_apply", {
        ...live,
        confirm: true,
        idempotency_key: "mcp-apply-2",
      });
      expect(forbidden).toMatchObject({
        isError: true,
        structuredContent: { error: "revision_conflict" },
      });
    } finally {
      expect(await mcp.close()).toBe(0);
    }
  });

  it("keeps the legacy PUT /v1/config/apply contract", async () => {
    const res = await request("PUT", "/v1/config/apply", {
      body: { tenantId: sourceId, profile: fixtureProfile(), dryRun: true },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe(NO_STORE);
    expect(await res.json()).toMatchObject({
      applied: false,
      dryRun: true,
      noOp: true,
      version: 1,
    });
  });
});
