// Single-use human approval warrants for agent-initiated writes. A person mints a short-lived HMAC token bound to one
// tenant and one exact change; an agent principal must present it, and can never present one it approved itself.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { canonicalCompactJson } from "@archwayai/convert-config";
import type { Secret } from "@archwayai/convert-host";
import { z } from "zod";
import { hasAdminScope, type AdminPrincipal, type AdminScope } from "./admin-auth.ts";

export const APPROVAL_TOKEN_HEADER = "x-archway-approval-token" as const;
export const APPROVAL_DOMAIN = "archway-convert-approval-v1:" as const;
export const MAX_APPROVAL_TTL_SECONDS = 900;
const DEFAULT_APPROVAL_TTL_SECONDS = 300;
const CLOCK_SKEW_SECONDS = 30;
const MAX_TOKEN_CHARS = 4096;
const DEFAULT_REPLAY_CAPACITY = 10_000;

const ActorString = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^\p{Cc}\p{Cf}\s][^\p{Cc}\p{Cf}]*$/u);
const CanonicalTenantId = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const Key = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,127}$/);

const ConfigApplyBinding = z.strictObject({
  expectedRevision: z.string().min(1).max(256),
  planHash: z.string().min(1).max(256),
  prune: z.boolean(),
});
const PromoteWinnerBinding = z.strictObject({
  experimentKey: Key,
  winnerVariantKey: Key,
  expectedRevision: z.string().min(1).max(256).optional(),
  expectedVersion: z.int().min(0).optional(),
  expectedDigest: z.string().min(1).max(256).optional(),
});

const common = {
  v: z.literal(1),
  approvedBy: ActorString,
  approvedActorKind: z.literal("person"),
  tenantId: CanonicalTenantId,
  jti: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/),
  iat: z.int().min(0),
  exp: z.int().min(0),
};
const ApprovalClaimsSchema = z.discriminatedUnion("action", [
  z.strictObject({ ...common, action: z.literal("config_apply"), binding: ConfigApplyBinding }),
  z.strictObject({ ...common, action: z.literal("promote_winner"), binding: PromoteWinnerBinding }),
]);

export type ApprovalClaims = z.output<typeof ApprovalClaimsSchema>;
export type ConfigApplyApproval = z.output<typeof ConfigApplyBinding>;
export type PromoteWinnerApproval = z.output<typeof PromoteWinnerBinding>;

/** What one approval authorizes: exactly one action on one tenant, with every precondition pinned. */
export type ApprovalSubject =
  | { readonly action: "config_apply"; readonly binding: ConfigApplyApproval }
  | { readonly action: "promote_winner"; readonly binding: PromoteWinnerApproval };

export type MintApprovalInput = ApprovalSubject & {
  /** The approving person; recorded and compared against the requesting agent's actor. */
  readonly approvedBy: string;
  readonly tenantId: string;
  readonly ttlSeconds?: number | undefined;
  readonly now?: Date | undefined;
  readonly jti?: string | undefined;
};

export type ApprovalFailure =
  "missing" | "not_configured" | "invalid" | "expired" | "mismatch" | "self_approval" | "replayed";

export type ApprovalResult =
  | { readonly ok: true; readonly claims: ApprovalClaims }
  | { readonly ok: false; readonly reason: ApprovalFailure };

const b64url = (value: Buffer | string) => Buffer.from(value).toString("base64url");
const mac = (key: Secret, payload: string) =>
  createHmac("sha256", key.reveal())
    .update(APPROVAL_DOMAIN + payload, "utf8")
    .digest();
const seconds = (date: Date) => Math.floor(date.getTime() / 1000);
const sameActor = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Mints a `<payload>.<mac>` token. Throws on any claim that would not verify (bad tenant, TTL over 900s). */
export function mintHumanApprovalToken(key: Secret, input: MintApprovalInput): string {
  const ttl = input.ttlSeconds ?? DEFAULT_APPROVAL_TTL_SECONDS;
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > MAX_APPROVAL_TTL_SECONDS) {
    throw new Error(`Approval TTL must be 1..${MAX_APPROVAL_TTL_SECONDS} seconds`);
  }
  const iat = seconds(input.now ?? new Date());
  const claims = ApprovalClaimsSchema.parse({
    v: 1,
    approvedBy: input.approvedBy.trim(),
    approvedActorKind: "person",
    tenantId: input.tenantId.toLowerCase(),
    action: input.action,
    binding: input.binding,
    jti: input.jti ?? randomBytes(18).toString("base64url"),
    iat,
    exp: iat + ttl,
  });
  const payload = canonicalCompactJson(claims);
  return `${b64url(payload)}.${b64url(mac(key, payload))}`;
}

function decode(key: Secret, token: string): ApprovalClaims | null {
  if (token.length > MAX_TOKEN_CHARS) return null;
  const parts = token.split(".");
  if (parts.length !== 2 || !parts.every((p) => /^[A-Za-z0-9_-]+$/.test(p))) return null;
  const payload = Buffer.from(parts[0]!, "base64url").toString("utf8");
  const presented = Buffer.from(parts[1]!, "base64url");
  const expected = mac(key, payload);
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) return null;
  try {
    const parsed = ApprovalClaimsSchema.safeParse(JSON.parse(payload));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Bounded TTL set of consumed `jti`s. When full of live entries it refuses rather than evicting. */
export class ApprovalReplayCache {
  readonly #seen = new Map<string, number>();
  readonly #capacity: number;
  constructor(capacity = DEFAULT_REPLAY_CAPACITY) {
    this.#capacity = capacity;
  }
  /** Returns false when the jti was already consumed or no slot is free. */
  consume(jti: string, exp: number, now: number): boolean {
    if (this.#seen.has(jti)) return false;
    if (this.#seen.size >= this.#capacity) {
      for (const [id, expiry] of this.#seen)
        if (expiry + CLOCK_SKEW_SECONDS < now) this.#seen.delete(id);
      if (this.#seen.size >= this.#capacity) return false;
    }
    this.#seen.set(jti, exp);
    return true;
  }
}

export interface VerifyApprovalExpectation {
  readonly tenantId: string;
  /** The agent principal asking to act; an approval it minted for itself never verifies. */
  readonly requestingActor: string;
  readonly subject: ApprovalSubject;
}

/**
 * Verifies MAC, claims, expiry (TTL <= 900s), tenant, exact action binding and `approvedBy !== requestingActor`, then
 * consumes the `jti`. The jti is only consumed once every other check has passed.
 */
export function verifyHumanApprovalToken(
  key: Secret,
  token: string | undefined,
  expected: VerifyApprovalExpectation,
  options: { readonly replay: ApprovalReplayCache; readonly now?: Date | undefined },
): ApprovalResult {
  if (token === undefined || token.trim() === "") return { ok: false, reason: "missing" };
  const claims = decode(key, token.trim());
  if (claims === null) return { ok: false, reason: "invalid" };
  const now = seconds(options.now ?? new Date());
  if (claims.exp - claims.iat > MAX_APPROVAL_TTL_SECONDS || claims.exp <= claims.iat) {
    return { ok: false, reason: "invalid" };
  }
  if (claims.iat > now + CLOCK_SKEW_SECONDS || claims.exp <= now) {
    return { ok: false, reason: "expired" };
  }
  if (
    claims.tenantId !== expected.tenantId.toLowerCase() ||
    claims.action !== expected.subject.action ||
    canonicalCompactJson(claims.binding) !== canonicalCompactJson(expected.subject.binding)
  ) {
    return { ok: false, reason: "mismatch" };
  }
  if (sameActor(claims.approvedBy, expected.requestingActor)) {
    return { ok: false, reason: "self_approval" };
  }
  if (!options.replay.consume(claims.jti, claims.exp, now)) {
    return { ok: false, reason: "replayed" };
  }
  return { ok: true, claims };
}

export interface HumanApprovalVerifier {
  verify(token: string | undefined, expected: VerifyApprovalExpectation): ApprovalResult;
}

/** One verifier per app instance; without a signing key every agent write fails closed. */
export function createHumanApprovalVerifier(
  key: Secret | undefined,
  options: { readonly now?: (() => Date) | undefined; readonly capacity?: number } = {},
): HumanApprovalVerifier {
  const replay = new ApprovalReplayCache(options.capacity);
  return {
    verify(token, expected) {
      if (key === undefined) return { ok: false, reason: "not_configured" };
      return verifyHumanApprovalToken(key, token, expected, { replay, now: options.now?.() });
    },
  };
}

export type MutationDenial =
  | { readonly error: "insufficient_scope"; readonly required: AdminScope }
  | { readonly error: "forbidden_agent_force" }
  | { readonly error: "human_approval_required"; readonly reason: ApprovalFailure };

export interface MutationRequest {
  readonly scope: AdminScope;
  readonly tenantId: string;
  readonly force?: boolean | undefined;
  /** Omitted for writes that never need a warrant (dry runs). */
  readonly approval?:
    { readonly token: string | undefined; readonly subject: ApprovalSubject } | undefined;
}

/**
 * The one write gate: scope, then break-glass force (never for agents), then a human warrant for agent principals.
 * Returns `null` when the write may proceed.
 */
export function authorizeMutation(
  admin: AdminPrincipal,
  verifier: HumanApprovalVerifier | undefined,
  request: MutationRequest,
): MutationDenial | null {
  if (!hasAdminScope(admin, request.scope)) {
    return { error: "insufficient_scope", required: request.scope };
  }
  if (request.force === true) {
    if (admin.actorKind === "agent") return { error: "forbidden_agent_force" };
    if (!hasAdminScope(admin, "breakglass:force")) {
      return { error: "insufficient_scope", required: "breakglass:force" };
    }
  }
  if (admin.actorKind !== "agent" || request.approval === undefined) return null;
  const result = verifier
    ? verifier.verify(request.approval.token, {
        tenantId: request.tenantId,
        requestingActor: admin.actor,
        subject: request.approval.subject,
      })
    : ({ ok: false, reason: "not_configured" } as const);
  return result.ok ? null : { error: "human_approval_required", reason: result.reason };
}
