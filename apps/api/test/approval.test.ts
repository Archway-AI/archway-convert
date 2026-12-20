import { Secret } from "@archwayai/convert-host";
import { describe, expect, it } from "vitest";
import type { AdminPrincipal } from "../src/admin-auth.ts";
import {
  ApprovalReplayCache,
  authorizeMutation,
  createHumanApprovalVerifier,
  MAX_APPROVAL_TTL_SECONDS,
  mintHumanApprovalToken,
  verifyHumanApprovalToken,
  type ApprovalSubject,
} from "../src/approval.ts";

const KEY = new Secret("approval-signing-key-for-tests-0123456789");
const TENANT = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const OTHER_TENANT = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c";
const NOW = new Date("2026-12-20T12:00:00.000Z");
const PLAN = `sha256:${"a".repeat(64)}`;
const apply: ApprovalSubject = {
  action: "config_apply",
  binding: { expectedRevision: "cfg_0123456789abcdef", planHash: PLAN, prune: false },
};
const promote: ApprovalSubject = {
  action: "promote_winner",
  binding: { experimentKey: "exp_a", winnerVariantKey: "treatment", expectedVersion: 3 },
};
const agent: AdminPrincipal = {
  actor: "agent:claude",
  allowedTenantIds: "all",
  actorKind: "agent",
};

const mint = (
  subject: ApprovalSubject,
  extra: Partial<{ approvedBy: string; now: Date; tenantId: string; ttlSeconds: number }> = {},
) =>
  mintHumanApprovalToken(KEY, {
    approvedBy: "person:alice",
    tenantId: TENANT,
    now: NOW,
    ...subject,
    ...extra,
  });

const verify = (
  token: string | undefined,
  subject: ApprovalSubject,
  replay = new ApprovalReplayCache(),
  extra: Partial<{ tenantId: string; requestingActor: string; now: Date }> = {},
) =>
  verifyHumanApprovalToken(
    KEY,
    token,
    {
      tenantId: extra.tenantId ?? TENANT,
      requestingActor: extra.requestingActor ?? agent.actor,
      subject,
    },
    { replay, now: extra.now ?? NOW },
  );

describe("human approval warrants", () => {
  it("verifies a person's warrant exactly once", () => {
    const replay = new ApprovalReplayCache();
    const token = mint(apply);
    expect(verify(token, apply, replay)).toMatchObject({
      ok: true,
      claims: { approvedBy: "person:alice", approvedActorKind: "person", tenantId: TENANT },
    });
    expect(verify(token, apply, replay)).toEqual({ ok: false, reason: "replayed" });
  });

  it("never lets the requesting agent approve itself, whatever the casing", () => {
    for (const approvedBy of ["agent:claude", "  AGENT:Claude "]) {
      expect(verify(mint(apply, { approvedBy }), apply)).toEqual({
        ok: false,
        reason: "self_approval",
      });
    }
  });

  it("binds tenant, action, plan hash, prune, revision and promotion target", () => {
    const token = mint(apply);
    const mismatched: ApprovalSubject[] = [
      {
        action: "config_apply",
        binding: { ...apply.binding, planHash: `sha256:${"b".repeat(64)}` },
      },
      { action: "config_apply", binding: { ...apply.binding, prune: true } },
      {
        action: "config_apply",
        binding: { ...apply.binding, expectedRevision: "cfg_fedcba9876543210" },
      },
      promote,
    ] as ApprovalSubject[];
    for (const subject of mismatched) {
      expect(verify(token, subject)).toEqual({ ok: false, reason: "mismatch" });
    }
    expect(verify(token, apply, undefined, { tenantId: OTHER_TENANT })).toEqual({
      ok: false,
      reason: "mismatch",
    });
    const promotion = mint(promote);
    for (const binding of [
      { ...promote.binding, experimentKey: "exp_b" },
      { ...promote.binding, winnerVariantKey: "control" },
      { ...promote.binding, expectedVersion: 4 },
      { experimentKey: "exp_a", winnerVariantKey: "treatment" },
    ]) {
      expect(verify(promotion, { action: "promote_winner", binding } as ApprovalSubject)).toEqual({
        ok: false,
        reason: "mismatch",
      });
    }
    // A mismatched attempt does not burn the warrant.
    expect(verify(promotion, promote)).toMatchObject({ ok: true });
  });

  it("expires, caps the TTL at 900 seconds and refuses tampering", () => {
    const token = mint(apply, { ttlSeconds: 60 });
    expect(verify(token, apply, undefined, { now: new Date(NOW.getTime() + 61_000) })).toEqual({
      ok: false,
      reason: "expired",
    });
    expect(() => mint(apply, { ttlSeconds: MAX_APPROVAL_TTL_SECONDS + 1 })).toThrow(/TTL/);
    expect(verify(mint(apply, { ttlSeconds: MAX_APPROVAL_TTL_SECONDS }), apply)).toMatchObject({
      ok: true,
    });
    const [payload, mac] = token.split(".") as [string, string];
    const forged = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    forged["approvedBy"] = "person:mallory";
    const forgedToken = `${Buffer.from(JSON.stringify(forged)).toString("base64url")}.${mac}`;
    expect(verify(forgedToken, apply)).toEqual({ ok: false, reason: "invalid" });
    const otherKey = mintHumanApprovalToken(new Secret("another-signing-key-0123456789abcdef"), {
      approvedBy: "person:alice",
      tenantId: TENANT,
      now: NOW,
      ...apply,
    });
    expect(verify(otherKey, apply)).toEqual({ ok: false, reason: "invalid" });
    expect(verify(undefined, apply)).toEqual({ ok: false, reason: "missing" });
    expect(verify("not.a-token", apply)).toEqual({ ok: false, reason: "invalid" });
  });

  it("refuses rather than evicts when the replay set is full of live warrants", () => {
    const replay = new ApprovalReplayCache(1);
    expect(verify(mint(apply), apply, replay)).toMatchObject({ ok: true });
    expect(verify(mint(apply), apply, replay)).toEqual({ ok: false, reason: "replayed" });
  });
});

const withToken = (token: string | undefined, subject: ApprovalSubject = apply) => ({
  token,
  subject,
});

describe("authorizeMutation", () => {
  it("fails every agent write closed without a signing key", () => {
    const verifier = createHumanApprovalVerifier(undefined);
    expect(
      authorizeMutation(agent, verifier, {
        scope: "config:write",
        tenantId: TENANT,
        approval: withToken(mint(apply)),
      }),
    ).toEqual({ error: "human_approval_required", reason: "not_configured" });
    expect(
      authorizeMutation(agent, undefined, {
        scope: "config:write",
        tenantId: TENANT,
        approval: withToken(mint(apply)),
      }),
    ).toEqual({ error: "human_approval_required", reason: "not_configured" });
  });

  it("never lets an agent force, and needs breakglass:force for a scoped person", () => {
    const verifier = createHumanApprovalVerifier(KEY, { now: () => NOW });
    expect(
      authorizeMutation(agent, verifier, {
        scope: "experiments:promote",
        tenantId: TENANT,
        force: true,
        approval: withToken(mint(promote), promote),
      }),
    ).toEqual({ error: "forbidden_agent_force" });
    const scoped: AdminPrincipal = {
      actor: "person:bob",
      allowedTenantIds: "all",
      scopes: ["config:read", "config:write"],
    };
    expect(
      authorizeMutation(scoped, verifier, { scope: "config:write", tenantId: TENANT, force: true }),
    ).toEqual({
      error: "insufficient_scope",
      required: "breakglass:force",
    });
    expect(
      authorizeMutation({ ...scoped, scopes: [...scoped.scopes!, "breakglass:force"] }, verifier, {
        scope: "config:write",
        tenantId: TENANT,
        force: true,
      }),
    ).toBeNull();
  });

  it("enforces explicit scopes and leaves legacy person principals unchanged", () => {
    const verifier = createHumanApprovalVerifier(KEY, { now: () => NOW });
    const readOnly: AdminPrincipal = { ...agent, scopes: ["config:read"] };
    expect(
      authorizeMutation(readOnly, verifier, {
        scope: "config:write",
        tenantId: TENANT,
        approval: withToken(mint(apply)),
      }),
    ).toEqual({ error: "insufficient_scope", required: "config:write" });
    const legacy: AdminPrincipal = { actor: "ops-bot", allowedTenantIds: "all" };
    expect(
      authorizeMutation(legacy, verifier, {
        scope: "config:write",
        tenantId: TENANT,
        force: true,
        approval: withToken(undefined),
      }),
    ).toBeNull();
    expect(
      authorizeMutation(agent, verifier, {
        scope: "config:write",
        tenantId: TENANT,
        approval: withToken(mint(apply)),
      }),
    ).toBeNull();
  });
});
