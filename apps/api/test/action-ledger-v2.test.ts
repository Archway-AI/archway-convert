import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Secret } from "@archwayai/convert-host";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ACTION_LEDGER_TIMEOUT_MS,
  ActionLedgerError,
  classifyConvertMutation,
  createActionLedgerClient,
  executeGovernedConvertAction,
  parseLedgerOrigin,
  payloadDigest,
  sealReceipt,
  type ApprovalWarrant,
  type ConvertActionProposal,
  type OutcomeReceipt,
} from "../src/action-ledger-v2.ts";

const TOKEN = ["ledger", "bearer", "value", "0123456789abcdef"].join("-");
const ORG = "org_convert_01";
const NOW = new Date("2026-12-20T12:00:00.000Z");

interface Seen {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

/** Fake ledger: a scripted fetch that records every request. */
function fakeLedger(
  handler: (req: Seen) => { status?: number; body?: unknown; headers?: Record<string, string> },
) {
  const seen: Seen[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const req: Seen = {
      method: init?.method ?? "GET",
      path: url.pathname,
      headers,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    seen.push(req);
    const res = handler(req);
    return new Response(res.body === undefined ? null : JSON.stringify(res.body), {
      status: res.status ?? 200,
      headers: { "content-type": "application/json", ...res.headers },
    });
  };
  const client = createActionLedgerClient({
    baseUrl: "https://ledger.archway.example",
    auth: { bearer: new Secret(TOKEN) },
    fetch: fetchFn,
  });
  return { client, seen };
}

const applyPayload = {
  expectedRevision: "cfg_0123456789abcdef",
  planHash: `sha256:${"a".repeat(64)}`,
};
const apply: ConvertActionProposal = {
  kind: "config_apply",
  orgId: ORG,
  actor: "agent:weekly-cro-loop",
  summary: "Launch free-shipping bar test on cart",
  idempotencyKey: "wk51-apply-1",
  payload: applyPayload,
};

function warrant(overrides: Partial<ApprovalWarrant> = {}): ApprovalWarrant {
  return {
    warrantId: "wrt_1",
    actionId: "act_1",
    kind: "config_apply",
    payloadDigest: payloadDigest(applyPayload),
    approvedBy: "person:merchant-lead",
    expiresAt: "2026-12-20T12:15:00.000Z",
    ...overrides,
  };
}

function ledgerReplying(record: unknown) {
  return fakeLedger((req) =>
    req.path.endsWith("/record")
      ? { body: record }
      : req.path.endsWith("/outcome")
        ? { body: { receiptId: "rcpt_1", sealedAt: NOW.toISOString() } }
        : { status: 404 },
  );
}

describe("classifyConvertMutation", () => {
  it.each([
    ["config_plan", "low", false],
    ["sample_size", "low", false],
    ["survey_summary", "low", false],
    ["config_apply", "medium", true],
    ["launch_experiment", "medium", true],
    ["promote_winner", "high", true],
  ] as const)("%s is %s risk", (kind, tier, requiresApproval) => {
    expect(classifyConvertMutation({ kind })).toEqual({ tier, requiresApproval });
  });

  it("raises destructive applies to high and fails closed on unknown kinds", () => {
    expect(classifyConvertMutation({ kind: "config_apply", prune: true }).tier).toBe("high");
    expect(classifyConvertMutation({ kind: "config_apply", changesHost: true }).tier).toBe("high");
    expect(classifyConvertMutation({ kind: "drop_tenant" as never })).toEqual({
      tier: "high",
      requiresApproval: true,
    });
  });
});

describe("executeGovernedConvertAction", () => {
  it("holds a pending action without executing it", async () => {
    const { client, seen } = ledgerReplying({ actionId: "act_1", status: "pending_approval" });
    let ran = false;
    const result = await executeGovernedConvertAction(client, apply, async () => {
      ran = true;
    });
    expect(result).toEqual({ status: "pending_approval", actionId: "act_1", tier: "medium" });
    expect(ran).toBe(false);
    expect(seen.map((r) => r.path)).toEqual([`/v1/orgs/${ORG}/actions/record`]);
    expect(seen[0]?.body).toEqual({
      idempotencyKey: "wk51-apply-1",
      kind: "config_apply",
      riskTier: "medium",
      requiresApproval: true,
      actor: "agent:weekly-cro-loop",
      summary: "Launch free-shipping bar test on cart",
      payloadDigest: payloadDigest(applyPayload),
      source: "archway-convert",
    });
    expect(JSON.stringify(seen[0]?.body)).not.toContain("cfg_0123456789abcdef");
  });

  it("does not execute a medium action that is merely recorded, or denied", async () => {
    for (const status of ["recorded", "denied"] as const) {
      const { client } = ledgerReplying({ actionId: "act_1", status });
      let ran = false;
      const result = await executeGovernedConvertAction(client, apply, async () => {
        ran = true;
      });
      expect(result.status).toBe(status === "denied" ? "denied" : "pending_approval");
      expect(ran).toBe(false);
    }
  });

  it.each([
    ["missing", undefined],
    ["expired", warrant({ expiresAt: "2026-12-20T11:59:59.000Z" })],
    ["for another action", warrant({ actionId: "act_2" })],
    ["for another payload", warrant({ payloadDigest: `sha256:${"b".repeat(64)}` })],
    ["for another kind", warrant({ kind: "promote_winner" })],
    ["self-approved", warrant({ approvedBy: "Agent:Weekly-CRO-Loop " })],
  ])("refuses an approved action whose warrant is %s", async (_label, w) => {
    const { client, seen } = ledgerReplying({ actionId: "act_1", status: "approved", warrant: w });
    let ran = false;
    const result = await executeGovernedConvertAction(
      client,
      apply,
      async () => {
        ran = true;
      },
      { now: () => NOW },
    );
    expect(result).toEqual({ status: "invalid_warrant", actionId: "act_1", tier: "medium" });
    expect(ran).toBe(false);
    expect(seen).toHaveLength(1);
  });

  it("executes under a valid warrant and seals a success receipt", async () => {
    const { client, seen } = ledgerReplying({
      actionId: "act_1",
      status: "approved",
      warrant: warrant(),
    });
    const result = await executeGovernedConvertAction(
      client,
      apply,
      async (ctx) => {
        expect(ctx).toEqual({ actionId: "act_1", warrant: warrant() });
        return { revision: "cfg_fedcba9876543210" };
      },
      { now: () => NOW },
    );
    expect(result.status).toBe("executed");
    if (result.status !== "executed") return;
    expect(result.sealed).toBe(true);
    expect(result.result).toEqual({ revision: "cfg_fedcba9876543210" });
    const { seal, ...fields } = result.receipt;
    expect(fields).toEqual({
      actionId: "act_1",
      kind: "config_apply",
      result: "success",
      payloadDigest: payloadDigest(applyPayload),
      warrantId: "wrt_1",
      startedAt: NOW.toISOString(),
      finishedAt: NOW.toISOString(),
      resultDigest: payloadDigest({ revision: "cfg_fedcba9876543210" }),
      errorCode: null,
    });
    expect(seal).toBe(payloadDigest(fields));
    expect(seen.map((r) => r.path)).toEqual([
      `/v1/orgs/${ORG}/actions/record`,
      `/v1/orgs/${ORG}/actions/act_1/outcome`,
    ]);
    expect(seen[1]?.body).toEqual(result.receipt);
  });

  it("seals a failed receipt with the error class only", async () => {
    const { client, seen } = ledgerReplying({
      actionId: "act_1",
      status: "approved",
      warrant: warrant(),
    });
    class ConfigConflictError extends Error {
      override name = "ConfigConflictError";
    }
    const result = await executeGovernedConvertAction(
      client,
      apply,
      async () => {
        throw new ConfigConflictError(`revision moved; token ${TOKEN}`);
      },
      { now: () => NOW },
    );
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.receipt).toMatchObject({
      result: "failed",
      resultDigest: null,
      errorCode: "ConfigConflictError",
    });
    expect(result.error).toBeInstanceOf(ConfigConflictError);
    expect(JSON.stringify(seen[1]?.body)).not.toContain(TOKEN);
  });

  it("runs low risk actions receipt-only, without a warrant", async () => {
    const { client, seen } = ledgerReplying({ actionId: "act_9", status: "recorded" });
    const result = await executeGovernedConvertAction(
      client,
      { ...apply, kind: "sample_size", idempotencyKey: "wk51-ss", payload: { baseline: 0.03 } },
      async (ctx) => {
        expect(ctx.warrant).toBeNull();
        return { perArm: 12000 };
      },
      { now: () => NOW },
    );
    expect(result).toMatchObject({
      status: "executed",
      tier: "low",
      sealed: true,
      receipt: { warrantId: null },
    });
    expect(seen).toHaveLength(2);
  });

  it("holds a low risk action when the ledger says it is pending", async () => {
    const { client } = ledgerReplying({ actionId: "act_9", status: "pending_approval" });
    let ran = false;
    const result = await executeGovernedConvertAction(
      client,
      { ...apply, kind: "config_plan" },
      async () => {
        ran = true;
      },
    );
    expect(result.status).toBe("pending_approval");
    expect(ran).toBe(false);
  });

  it("fails closed when the ledger is down, and reports an unsealed receipt after execution", async () => {
    const down = fakeLedger(() => ({ status: 503, body: { detail: `upstream ${TOKEN}` } }));
    let ran = false;
    const err = await executeGovernedConvertAction(down.client, apply, async () => {
      ran = true;
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ActionLedgerError);
    expect(err).toMatchObject({ code: "http_error", status: 503 });
    expect(ran).toBe(false);

    const flaky = fakeLedger((req) =>
      req.path.endsWith("/record")
        ? { body: { actionId: "act_1", status: "approved", warrant: warrant() } }
        : { status: 500 },
    );
    const result = await executeGovernedConvertAction(flaky.client, apply, async () => "ok", {
      now: () => NOW,
    });
    expect(result).toMatchObject({ status: "executed", sealed: false });
  });
});

describe("createActionLedgerClient", () => {
  it("sends bearer auth only, and never a cookie", async () => {
    const { client, seen } = fakeLedger(() => ({ body: { items: [] } }));
    await client.attention(ORG);
    expect(seen[0]).toMatchObject({ method: "GET", path: `/v1/orgs/${ORG}/attention` });
    expect(seen[0]?.headers["authorization"]).toBe(`Bearer ${TOKEN}`);
    expect(seen[0]?.headers["cookie"]).toBeUndefined();
  });

  it("calls feedback and parses attention items", async () => {
    const { client, seen } = fakeLedger((req) =>
      req.path.endsWith("/feedback")
        ? { body: { feedbackId: "fb_1" } }
        : {
            body: { items: [{ actionId: "act_1", status: "pending_approval", riskTier: "high" }] },
          },
    );
    await expect(
      client.feedback(ORG, "act_1", { rating: "helpful", note: "Lift held" }),
    ).resolves.toEqual({
      feedbackId: "fb_1",
    });
    expect(seen[0]).toMatchObject({
      method: "POST",
      path: `/v1/orgs/${ORG}/actions/act_1/feedback`,
    });
    await expect(client.attention(ORG)).resolves.toEqual({
      items: [{ actionId: "act_1", status: "pending_approval", riskTier: "high" }],
    });
  });

  it("requires exactly one of bearer and cookie", () => {
    const both = { bearer: new Secret(TOKEN), cookie: new Secret("sid=1") } as never;
    expect(() =>
      createActionLedgerClient({ baseUrl: "https://ledger.archway.example", auth: both }),
    ).toThrow(/exactly one/);
    expect(() =>
      createActionLedgerClient({ baseUrl: "https://ledger.archway.example", auth: {} as never }),
    ).toThrow(/exactly one/);
  });

  it.each([
    "http://ledger.archway.example",
    "https://localhost",
    "https://ledger.internal",
    "https://intranet",
    "https://10.0.0.5",
    "https://169.254.169.254",
    "https://[::1]",
    "https://user:pw@ledger.archway.example",
    "https://ledger.archway.example/v1",
    "https://ledger.archway.example/?x=1",
    "http://127.0.0.1:8080",
  ])("rejects non-public origin %s", (url) => {
    expect(() => parseLedgerOrigin(url)).toThrow(ActionLedgerError);
  });

  it("accepts public HTTPS origins and loopback only when allowed", () => {
    expect(parseLedgerOrigin("https://ledger.archway.example/")).toBe(
      "https://ledger.archway.example",
    );
    expect(parseLedgerOrigin("https://8.8.8.8")).toBe("https://8.8.8.8");
    expect(parseLedgerOrigin("http://127.0.0.1:8080", true)).toBe("http://127.0.0.1:8080");
    expect(() => parseLedgerOrigin("http://127.0.0.1", true)).toThrow(ActionLedgerError);
  });

  it("keeps tokens and response bodies out of errors", async () => {
    const leaky = fakeLedger(() => ({ status: 401, body: { error: `bad token ${TOKEN}` } }));
    const err = (await leaky.client.attention(ORG).catch((e: unknown) => e)) as ActionLedgerError;
    expect(err).toMatchObject({ code: "http_error", status: 401 });
    expect(`${err.message} ${err.stack} ${JSON.stringify(err)}`).not.toContain(TOKEN);

    const redirect = fakeLedger(() => ({
      status: 307,
      headers: { location: "https://evil.example/" },
    }));
    await expect(redirect.client.attention(ORG)).rejects.toMatchObject({ code: "redirect" });

    const garbage = fakeLedger(() => ({ body: { surprise: TOKEN } }));
    const bad = (await garbage.client.attention(ORG).catch((e: unknown) => e)) as ActionLedgerError;
    expect(bad.code).toBe("invalid_response");
    expect(bad.message).not.toContain(TOKEN);
  });

  it("rejects unsafe path segments and summaries with personal data before sending", async () => {
    const { client, seen } = fakeLedger(() => ({ body: {} }));
    await expect(client.attention("../admin")).rejects.toMatchObject({ code: "invalid_request" });
    await expect(
      client.record(ORG, {
        idempotencyKey: "k",
        kind: "config_plan",
        riskTier: "low",
        requiresApproval: false,
        actor: "agent:x",
        summary: `Email ${["shopper", "example.com"].join("@")} the plan`,
        payloadDigest: payloadDigest({}),
        source: "archway-convert",
      }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    expect(seen).toHaveLength(0);
  });

  it("validates the timeout bound", () => {
    expect(() =>
      createActionLedgerClient({
        baseUrl: "https://ledger.archway.example",
        auth: { bearer: new Secret(TOKEN) },
        timeoutMs: ACTION_LEDGER_TIMEOUT_MS + 1,
      }),
    ).toThrow(/timeoutMs/);
  });
});

describe("over real HTTP on loopback", () => {
  let server: Server;
  let base: string;
  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url?.endsWith("/attention")) {
        // Never answers: the client must give up on its own.
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ items: [] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it("times out and fails closed without executing", async () => {
    const client = createActionLedgerClient({
      baseUrl: base,
      auth: { bearer: new Secret(TOKEN) },
      allowLoopback: true,
      timeoutMs: 200,
    });
    const started = Date.now();
    await expect(client.attention(ORG)).rejects.toMatchObject({ code: "timeout" });
    expect(Date.now() - started).toBeLessThan(ACTION_LEDGER_TIMEOUT_MS);
  });
});

describe("sealReceipt", () => {
  it("changes the seal when any field changes", () => {
    const base: Omit<OutcomeReceipt, "seal"> = {
      actionId: "act_1",
      kind: "promote_winner",
      result: "success",
      payloadDigest: payloadDigest({ a: 1 }),
      warrantId: "wrt_1",
      startedAt: NOW.toISOString(),
      finishedAt: NOW.toISOString(),
      resultDigest: null,
      errorCode: null,
    };
    expect(sealReceipt(base).seal).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(sealReceipt({ ...base, result: "failed" }).seal).not.toBe(sealReceipt(base).seal);
  });
});
