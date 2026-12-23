import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { canonicalCompactJson, scanForSecretsOrPii } from "@archwayai/convert-config";
import type { Secret } from "@archwayai/convert-host";
import { isBlockedAddress } from "@archwayai/convert-host/sinks";
import { z } from "zod";

/**
 * Client and governance adapter for the Estate Action Ledger v2 contract. Every Convert mutation an agent proposes is
 * recorded first; medium and high risk actions run only under an approval warrant, and every run seals an outcome
 * receipt. Errors carry a code and an HTTP status, never a token, a response body or a payload.
 */

export const ACTION_LEDGER_TIMEOUT_MS = 5000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

// --- Risk tiers -----------------------------------------------------------------------------------------------------

export type ConvertMutationKind =
  | "config_plan"
  | "sample_size"
  | "survey_summary"
  | "config_apply"
  | "launch_experiment"
  | "promote_winner";

export type RiskTier = "low" | "medium" | "high";

export interface ConvertActionProposal {
  readonly kind: ConvertMutationKind;
  readonly orgId: string;
  /** The agent or person proposing the action; a warrant they approved themselves never counts. */
  readonly actor: string;
  /** Short human-readable description for the approver. Must not hold secrets or personal data. */
  readonly summary: string;
  /** Stable per logical action. Recording again with the same key returns the same action and its approval state. */
  readonly idempotencyKey: string;
  /** The exact change. Only its SHA-256 digest leaves this process. */
  readonly payload: unknown;
  /** `config_apply` with `prune: true` deletes resources, so it is high risk. */
  readonly prune?: boolean | undefined;
  /** `config_apply` that changes the host binding repoints the storefront, so it is high risk. */
  readonly changesHost?: boolean | undefined;
}

export interface RiskClassification {
  readonly tier: RiskTier;
  readonly requiresApproval: boolean;
}

const BASE_TIER: Record<ConvertMutationKind, RiskTier> = {
  config_plan: "low",
  sample_size: "low",
  survey_summary: "low",
  config_apply: "medium",
  launch_experiment: "medium",
  promote_winner: "high",
};

/** Low risk actions are receipt-only. Medium and high need an approval warrant before they run. */
export function classifyConvertMutation(
  action: Pick<ConvertActionProposal, "kind" | "prune" | "changesHost">,
): RiskClassification {
  if (!Object.hasOwn(BASE_TIER, action.kind)) {
    // Unknown kinds fail closed at the strictest tier.
    return { tier: "high", requiresApproval: true };
  }
  let tier = BASE_TIER[action.kind];
  if (action.kind === "config_apply" && (action.prune === true || action.changesHost === true)) {
    tier = "high";
  }
  return { tier, requiresApproval: tier !== "low" };
}

export function payloadDigest(payload: unknown): string {
  return `sha256:${createHash("sha256").update(canonicalCompactJson(payload), "utf8").digest("hex")}`;
}

// --- Wire contract --------------------------------------------------------------------------------------------------

const WarrantSchema = z.strictObject({
  warrantId: z.string().regex(ID),
  actionId: z.string().regex(ID),
  kind: z.string(),
  payloadDigest: z.string().regex(DIGEST),
  approvedBy: z.string().min(1).max(128),
  expiresAt: z.iso.datetime({ offset: true }),
});

const RecordResponseSchema = z.looseObject({
  actionId: z.string().regex(ID),
  status: z.enum(["recorded", "pending_approval", "approved", "denied"]),
  warrant: WarrantSchema.optional(),
});

const OutcomeResponseSchema = z.looseObject({
  receiptId: z.string().regex(ID),
  sealedAt: z.iso.datetime({ offset: true }),
});

const FeedbackResponseSchema = z.looseObject({ feedbackId: z.string().regex(ID) });

const AttentionResponseSchema = z.looseObject({
  items: z
    .array(
      z.looseObject({
        actionId: z.string().regex(ID),
        status: z.string().max(64),
        riskTier: z.enum(["low", "medium", "high"]).optional(),
        summary: z.string().max(500).optional(),
      }),
    )
    .max(500),
});

export type ApprovalWarrant = z.output<typeof WarrantSchema>;
export type RecordActionResponse = z.output<typeof RecordResponseSchema>;
export type OutcomeResponse = z.output<typeof OutcomeResponseSchema>;
export type AttentionResponse = z.output<typeof AttentionResponseSchema>;

export interface RecordActionRequest {
  readonly idempotencyKey: string;
  readonly kind: ConvertMutationKind;
  readonly riskTier: RiskTier;
  readonly requiresApproval: boolean;
  readonly actor: string;
  readonly summary: string;
  readonly payloadDigest: string;
  readonly source: "archway-convert";
}

export interface OutcomeReceipt {
  readonly actionId: string;
  readonly kind: ConvertMutationKind;
  readonly result: "success" | "failed";
  readonly payloadDigest: string;
  readonly warrantId: string | null;
  readonly startedAt: string;
  readonly finishedAt: string;
  /** `sha256:` digest of the result, or null on failure. */
  readonly resultDigest: string | null;
  /** Error class name on failure; never the message, which may carry data. */
  readonly errorCode: string | null;
  /** `sha256:` digest over every other field, so the ledger can detect a changed receipt. */
  readonly seal: string;
}

export interface FeedbackRequest {
  readonly rating: "helpful" | "not_helpful" | "harmful";
  readonly note?: string | undefined;
}

// --- Client ---------------------------------------------------------------------------------------------------------

export type ActionLedgerErrorCode =
  | "invalid_config"
  | "invalid_request"
  | "timeout"
  | "network"
  | "http_error"
  | "redirect"
  | "invalid_response";

export class ActionLedgerError extends Error {
  readonly code: ActionLedgerErrorCode;
  readonly status: number | undefined;
  constructor(code: ActionLedgerErrorCode, message: string, status?: number) {
    super(message);
    this.name = "ActionLedgerError";
    this.code = code;
    this.status = status;
  }
}

export type ActionLedgerAuth =
  | { readonly bearer: Secret; readonly cookie?: never }
  | { readonly cookie: Secret; readonly bearer?: never };

export interface ActionLedgerClientOptions {
  /** HTTPS origin of the ledger, such as `https://estate.example.com`. */
  readonly baseUrl: string;
  readonly auth: ActionLedgerAuth;
  readonly fetch?: typeof fetch | undefined;
  readonly timeoutMs?: number | undefined;
  /** Tests only: accept `http://127.0.0.1`, `http://localhost` or `http://[::1]` with a port. */
  readonly allowLoopback?: boolean | undefined;
}

export interface ActionLedgerClient {
  record(orgId: string, request: RecordActionRequest): Promise<RecordActionResponse>;
  outcome(orgId: string, actionId: string, receipt: OutcomeReceipt): Promise<OutcomeResponse>;
  feedback(
    orgId: string,
    actionId: string,
    request: FeedbackRequest,
  ): Promise<{ feedbackId: string }>;
  attention(orgId: string): Promise<AttentionResponse>;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".localdomain", ".home.arpa"];

const originError = () =>
  new ActionLedgerError("invalid_config", "Action Ledger URL must be a public HTTPS origin");

/** Returns the origin, or throws `invalid_config` for anything but a public HTTPS origin (or opted-in loopback). */
export function parseLedgerOrigin(raw: string, allowLoopback = false): string {
  if (!URL.canParse(raw)) throw originError();
  const url = new URL(raw);
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/")
    throw originError();
  if (allowLoopback && url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname) && url.port) {
    return url.origin;
  }
  if (url.protocol !== "https:") throw originError();
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) !== 0) {
    if (isBlockedAddress(host)) throw originError();
    return url.origin;
  }
  if (
    host === "localhost" ||
    !host.includes(".") ||
    host.endsWith(".") ||
    BLOCKED_SUFFIXES.some((s) => host.endsWith(s))
  ) {
    throw originError();
  }
  return url.origin;
}

export function createActionLedgerClient(options: ActionLedgerClientOptions): ActionLedgerClient {
  const origin = parseLedgerOrigin(options.baseUrl, options.allowLoopback === true);
  const auth = options.auth as { bearer?: Secret; cookie?: Secret };
  if ((auth.bearer === undefined) === (auth.cookie === undefined)) {
    throw new ActionLedgerError("invalid_config", "Configure exactly one of bearer or cookie auth");
  }
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? ACTION_LEDGER_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > ACTION_LEDGER_TIMEOUT_MS) {
    throw new ActionLedgerError(
      "invalid_config",
      `timeoutMs must be 1..${ACTION_LEDGER_TIMEOUT_MS}`,
    );
  }

  async function call<T>(
    method: "GET" | "POST",
    route: string,
    path: string,
    schema: z.ZodType<T>,
    body?: unknown,
  ): Promise<T> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (auth.bearer) headers["authorization"] = `Bearer ${auth.bearer.reveal()}`;
    else headers["cookie"] = auth.cookie!.reveal();
    if (body !== undefined) headers["content-type"] = "application/json";
    let response: Response;
    try {
      response = await doFetch(`${origin}${path}`, {
        method,
        headers,
        cache: "no-store",
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) {
      const timedOut =
        error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      throw timedOut
        ? new ActionLedgerError("timeout", `${method} ${route} timed out after ${timeoutMs}ms`)
        : new ActionLedgerError("network", `${method} ${route} failed before a response`);
    }
    if (response.status >= 300 && response.status < 400) {
      void response.body?.cancel().catch(() => {});
      throw new ActionLedgerError("redirect", `${method} ${route} was redirected`, response.status);
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new ActionLedgerError(
        "http_error",
        `${method} ${route} returned ${response.status}`,
        response.status,
      );
    }
    const text = await readCapped(response).catch(() => null);
    let json: unknown;
    try {
      json = text === null ? undefined : JSON.parse(text);
    } catch {
      json = undefined;
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      throw new ActionLedgerError(
        "invalid_response",
        `${method} ${route} returned an unexpected body`,
        response.status,
      );
    }
    return parsed.data;
  }

  return {
    async record(orgId, request) {
      assertSafeText(request.summary, "summary");
      return call(
        "POST",
        "record",
        `/v1/orgs/${segment(orgId, "orgId")}/actions/record`,
        RecordResponseSchema,
        request,
      );
    },
    async outcome(orgId, actionId, receipt) {
      return call(
        "POST",
        "outcome",
        `/v1/orgs/${segment(orgId, "orgId")}/actions/${segment(actionId, "actionId")}/outcome`,
        OutcomeResponseSchema,
        receipt,
      );
    },
    async feedback(orgId, actionId, request) {
      if (request.note !== undefined) assertSafeText(request.note, "note");
      return call(
        "POST",
        "feedback",
        `/v1/orgs/${segment(orgId, "orgId")}/actions/${segment(actionId, "actionId")}/feedback`,
        FeedbackResponseSchema,
        request,
      );
    },
    async attention(orgId) {
      return call(
        "GET",
        "attention",
        `/v1/orgs/${segment(orgId, "orgId")}/attention`,
        AttentionResponseSchema,
      );
    },
  };
}

function segment(value: string, name: string): string {
  if (!ID.test(value))
    throw new ActionLedgerError("invalid_request", `${name} must match ${ID.source}`);
  return value;
}

function assertSafeText(value: string, name: string): void {
  if (value.length > 500 || scanForSecretsOrPii(value).length > 0) {
    throw new ActionLedgerError(
      "invalid_request",
      `${name} must be at most 500 characters without secrets or personal data`,
    );
  }
}

async function readCapped(response: Response): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    size += read.value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(read.value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

// --- Governed execution ---------------------------------------------------------------------------------------------

export interface WarrantContext {
  readonly actionId: string;
  readonly warrant: ApprovalWarrant | null;
}

export type GovernedActionResult<T> =
  | {
      readonly status: "pending_approval" | "denied" | "invalid_warrant";
      readonly actionId: string;
      readonly tier: RiskTier;
    }
  | {
      readonly status: "executed";
      readonly actionId: string;
      readonly tier: RiskTier;
      readonly result: T;
      readonly receipt: OutcomeReceipt;
      /** False when the action ran but the ledger did not confirm the receipt; resend `receipt` with `outcome`. */
      readonly sealed: boolean;
    }
  | {
      readonly status: "failed";
      readonly actionId: string;
      readonly tier: RiskTier;
      readonly error: unknown;
      readonly receipt: OutcomeReceipt;
      readonly sealed: boolean;
    };

export interface GovernedActionOptions {
  readonly now?: (() => Date) | undefined;
}

/**
 * Record, then gate, then execute, then seal. `executeFn` never runs when the ledger is unreachable, the action is
 * pending or denied, or the warrant does not bind this exact action, payload and time window.
 */
export async function executeGovernedConvertAction<T>(
  client: ActionLedgerClient,
  proposal: ConvertActionProposal,
  executeFn: (context: WarrantContext) => Promise<T>,
  options: GovernedActionOptions = {},
): Promise<GovernedActionResult<T>> {
  const now = options.now ?? (() => new Date());
  const { tier, requiresApproval } = classifyConvertMutation(proposal);
  const digest = payloadDigest(proposal.payload);
  const recorded = await client.record(proposal.orgId, {
    idempotencyKey: proposal.idempotencyKey,
    kind: proposal.kind,
    riskTier: tier,
    requiresApproval,
    actor: proposal.actor,
    summary: proposal.summary,
    payloadDigest: digest,
    source: "archway-convert",
  });
  const { actionId } = recorded;

  if (recorded.status === "denied") return { status: "denied", actionId, tier };
  // The ledger may hold any action, even one this client rates low.
  if (recorded.status === "pending_approval") return { status: "pending_approval", actionId, tier };
  let warrant: ApprovalWarrant | null = null;
  if (requiresApproval) {
    if (recorded.status !== "approved") return { status: "pending_approval", actionId, tier };
    if (!warrantBinds(recorded.warrant, { actionId, proposal, digest, now: now() })) {
      return { status: "invalid_warrant", actionId, tier };
    }
    warrant = recorded.warrant!;
  }

  const startedAt = now().toISOString();
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };
  try {
    outcome = { ok: true, value: await executeFn({ actionId, warrant }) };
  } catch (error) {
    outcome = { ok: false, error };
  }
  const receipt = sealReceipt({
    actionId,
    kind: proposal.kind,
    result: outcome.ok ? "success" : "failed",
    payloadDigest: digest,
    warrantId: warrant?.warrantId ?? null,
    startedAt,
    finishedAt: now().toISOString(),
    resultDigest: outcome.ok ? payloadDigest(outcome.value ?? null) : null,
    errorCode: outcome.ok ? null : errorCode(outcome.error),
  });
  const sealed = await client.outcome(proposal.orgId, actionId, receipt).then(
    () => true,
    () => false,
  );
  return outcome.ok
    ? { status: "executed", actionId, tier, result: outcome.value, receipt, sealed }
    : { status: "failed", actionId, tier, error: outcome.error, receipt, sealed };
}

function warrantBinds(
  warrant: ApprovalWarrant | undefined,
  expected: { actionId: string; proposal: ConvertActionProposal; digest: string; now: Date },
): boolean {
  return (
    warrant !== undefined &&
    warrant.actionId === expected.actionId &&
    warrant.kind === expected.proposal.kind &&
    warrant.payloadDigest === expected.digest &&
    Date.parse(warrant.expiresAt) > expected.now.getTime() &&
    warrant.approvedBy.trim().toLowerCase() !== expected.proposal.actor.trim().toLowerCase()
  );
}

export function sealReceipt(fields: Omit<OutcomeReceipt, "seal">): OutcomeReceipt {
  return { ...fields, seal: payloadDigest(fields) };
}

function errorCode(error: unknown): string {
  const name = error instanceof Error ? error.name : "NonError";
  return /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) ? name : "Error";
}
