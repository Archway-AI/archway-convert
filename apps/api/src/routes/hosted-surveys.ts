import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import {
  sanitizeSurveyFreeText,
  scanForSecretsOrPii,
  SurveyIncentiveSchema,
  type ProfileSurvey,
} from "@archwayai/convert-config";
import { OTHER_OPTION_KEY } from "@archwayai/convert-config/survey-delivery";
import { Hono } from "hono";
import { z } from "zod";
import { parseJsonBody } from "../json.ts";

const MIN_KEY_BYTES = 32;

const ClaimsSchema = z.strictObject({
  tenantId: z.string().min(1).max(256),
  surveyKey: z.string().min(1).max(128),
  channel: z.enum(["hosted_link", "post_review"]),
  orderId: z.string().min(1).max(256).optional(),
  reviewId: z.string().min(1).max(256).optional(),
  jti: z.string().min(1).max(128),
  exp: z.number().int().positive(),
});

export type HostedSurveyClaims = z.output<typeof ClaimsSchema>;
export type HostedSurveyVerifyResult =
  | { readonly ok: true; readonly claims: HostedSurveyClaims }
  | { readonly ok: false; readonly reason: "malformed" | "bad_signature" | "expired" };

function sign(signingKey: string, payloadPart: string): Buffer {
  if (Buffer.byteLength(signingKey) < MIN_KEY_BYTES) {
    throw new Error(`Hosted survey signing key must be at least ${MIN_KEY_BYTES} bytes`);
  }
  return createHmac("sha256", signingKey).update(payloadPart).digest();
}

export function mintHostedSurveyToken(
  signingKey: string,
  claims: Omit<HostedSurveyClaims, "jti"> & { readonly jti?: string },
): string {
  const payload = Buffer.from(
    JSON.stringify(ClaimsSchema.parse({ ...claims, jti: claims.jti ?? randomUUID() })),
  ).toString("base64url");
  return `${payload}.${sign(signingKey, payload).toString("base64url")}`;
}

export function verifyHostedSurveyToken(
  signingKey: string,
  token: string,
  nowMs: number,
): HostedSurveyVerifyResult {
  const parts = token.split(".");
  const [payload, signature] = parts;
  if (parts.length !== 2 || !payload || !signature) return { ok: false, reason: "malformed" };
  const given = Buffer.from(signature, "base64url");
  const expected = sign(signingKey, payload);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { ok: false, reason: "bad_signature" };
  }
  const json = parseJsonBody(Buffer.from(payload, "base64url").toString("utf8"));
  const claims = json.ok ? ClaimsSchema.safeParse(json.value) : undefined;
  if (!claims?.success) return { ok: false, reason: "malformed" };
  if (claims.data.exp * 1000 <= nowMs) return { ok: false, reason: "expired" };
  return { ok: true, claims: claims.data };
}

/**
 * Single-use token ledger. `claimSubmission` reserves the token before the answer is stored;
 * `releaseSubmission` gives it back when the answer could not be persisted, so the shopper can
 * retry with the same link. A reservation that is never released is the committed claim.
 */
export interface HostedSurveySubmissionLedger {
  claimSubmission(
    tenantId: string,
    jti: string,
    expMs: number,
    meta: HostedSurveyClaimMeta,
  ): Promise<boolean>;
  releaseSubmission(tenantId: string, jti: string): Promise<unknown> | unknown;
}

/** What the claimed link answers, for a ledger that records it. */
export interface HostedSurveyClaimMeta {
  readonly surveyKey: string;
  readonly orderId?: string | undefined;
}

const ledgerKey = (tenantId: string, jti: string) => `${tenantId}\u0000${jti}`;

export function createInMemorySubmissionLedger(
  now: () => number = Date.now,
): HostedSurveySubmissionLedger {
  const claimed = new Map<string, number>();
  return {
    async claimSubmission(tenantId, jti, expMs) {
      const current = now();
      for (const [key, until] of claimed) if (until <= current) claimed.delete(key);
      const key = ledgerKey(tenantId, jti);
      if (claimed.has(key)) return false;
      claimed.set(key, expMs);
      return true;
    },
    releaseSubmission(tenantId, jti) {
      claimed.delete(ledgerKey(tenantId, jti));
    },
  };
}

export interface HostedSurveyZpdEvent {
  readonly type: "convert_survey_submitted";
  readonly tenantId: string;
  readonly surveyKey: string;
  readonly channel: HostedSurveyClaims["channel"];
  readonly questionType: string;
  readonly selectedOptionKeys: readonly string[];
  readonly npsScore?: number;
  readonly followUpOptionKey?: string;
  readonly orderId?: string;
  readonly occurredAtIso: string;
}

export interface HostedSurveyAnswer {
  readonly claims: HostedSurveyClaims;
  readonly selectedOptionKeys: readonly string[];
  readonly npsScore?: number;
  readonly date?: string;
  readonly freeText: string | null;
  readonly followUpOptionKey?: string;
  readonly followUpFreeText: string | null;
}

export interface HostedSurveyDeps extends HostedSurveySubmissionLedger {
  readonly signingKey: string;
  loadSurvey(tenantId: string, surveyKey: string): Promise<ProfileSurvey | undefined>;
  /** Durable answer store. A throw or rejection means the answer was not persisted. */
  storeAnswer(answer: HostedSurveyAnswer): Promise<unknown> | unknown;
  /**
   * Spends the single-use token and stores the answer in one atomic step. When present it replaces
   * `claimSubmission` + `storeAnswer` + `releaseSubmission`: `duplicate` means the token was already used, and a
   * throw or rejection means nothing was persisted, so there is no claim to give back.
   */
  commitSubmission?(answer: HostedSurveyAnswer): Promise<"stored" | "duplicate">;
  /** Best-effort downstream delivery, run only after the answer is durably stored. */
  onZpdEmit?(event: HostedSurveyZpdEvent): Promise<unknown> | unknown;
  /** Reports storage, release and delivery failures; never affects the response. */
  onError?(stage: "store_answer" | "release_submission" | "zpd_emit", error: unknown): void;
  now?(): number;
}

type FollowUp = NonNullable<ProfileSurvey["followUpQuestions"]>[number];

function publicQuestion(question: FollowUp | undefined) {
  if (!question) return undefined;
  const { parentOptionKey, prompt, options, allowFreeText = true } = question;
  return { parentOptionKey, prompt, options, allowFreeText };
}

function publicIncentive(value: unknown) {
  const parsed = SurveyIncentiveSchema.safeParse(value);
  return parsed.success && scanForSecretsOrPii(parsed.data).length === 0 ? parsed.data : undefined;
}

const SubmitSchema = z.strictObject({
  token: z.string().min(1).max(2048),
  selectedOptionKey: z.string().min(1).max(128).optional(),
  selectedOptionKeys: z.array(z.string().min(1).max(128)).max(20).optional(),
  npsScore: z.number().int().optional(),
  freeText: z.string().max(4000).optional(),
  date: z.string().max(10).optional(),
  followUp: z
    .strictObject({
      optionKey: z.string().min(1).max(128).optional(),
      freeText: z.string().max(4000).optional(),
    })
    .optional(),
});
type SubmitRequest = z.output<typeof SubmitSchema>;

function isRealDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

function validAnswer(survey: ProfileSurvey, req: SubmitRequest): readonly string[] | undefined {
  const known = new Set(survey.options.map((option) => option.key));
  if (survey.allowOther) known.add(OTHER_OPTION_KEY);
  switch (survey.questionType ?? "single_choice") {
    case "single_choice":
      return req.selectedOptionKey !== undefined && known.has(req.selectedOptionKey)
        ? [req.selectedOptionKey]
        : undefined;
    case "multi_response": {
      const keys = req.selectedOptionKeys;
      const unique = keys !== undefined && new Set(keys).size === keys.length;
      return unique &&
        keys.length >= 1 &&
        keys.length <= (survey.maxSelections ?? survey.options.length) &&
        keys.every((key) => known.has(key))
        ? keys
        : undefined;
    }
    case "nps":
      return req.npsScore !== undefined && req.npsScore >= 0 && req.npsScore <= 10 ? [] : undefined;
    case "date":
      return req.date !== undefined && isRealDate(req.date) ? [] : undefined;
    case "open_ended":
      return req.freeText?.trim() ? [] : undefined;
  }
}

export function hostedSurveyRoutes(deps: HostedSurveyDeps): Hono {
  const app = new Hono();
  const now = () => deps.now?.() ?? Date.now();

  app.use("*", async (c, next) => {
    await next();
    c.header("Cache-Control", "private, no-store");
  });

  const authorize = (token: string | undefined, surveyKey: string) => {
    const verified = token ? verifyHostedSurveyToken(deps.signingKey, token, now()) : undefined;
    return verified?.ok && verified.claims.surveyKey === surveyKey ? verified.claims : undefined;
  };

  const loadEnabled = async (claims: HostedSurveyClaims) => {
    const survey = await deps.loadSurvey(claims.tenantId, claims.surveyKey);
    return survey?.enabled ? survey : undefined;
  };

  app.get("/surveys/hosted/:surveyKey", async (c) => {
    const bearer = c.req.header("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
    const claims = authorize(c.req.query("token") ?? bearer, c.req.param("surveyKey"));
    if (!claims) return c.json({ error: "invalid_token" }, 401);
    const survey = await loadEnabled(claims);
    if (!survey) return c.json({ error: "survey_not_found" }, 404);
    return c.json({
      surveyKey: survey.key,
      channel: claims.channel,
      prompt: survey.prompt,
      questionType: survey.questionType ?? "single_choice",
      options: survey.options,
      ...(survey.maxSelections === undefined ? {} : { maxSelections: survey.maxSelections }),
      allowOther: survey.allowOther,
      ...(survey.otherLabel === undefined ? {} : { otherLabel: survey.otherLabel }),
      followUpQuestions: (survey.followUpQuestions ?? []).map((question) =>
        publicQuestion(question),
      ),
    });
  });

  app.post("/surveys/hosted/:surveyKey/submit", async (c) => {
    const json = parseJsonBody(await c.req.text());
    const parsed = json.ok ? SubmitSchema.safeParse(json.value) : undefined;
    if (!parsed?.success) return c.json({ error: "invalid_request" }, 400);
    const req = parsed.data;
    const claims = authorize(req.token, c.req.param("surveyKey"));
    if (!claims) return c.json({ error: "invalid_token" }, 401);
    const survey = await loadEnabled(claims);
    if (!survey) return c.json({ error: "survey_not_found" }, 404);
    const keys = validAnswer(survey, req);
    if (!keys) return c.json({ error: "invalid_answer" }, 422);
    const followUpQuestion =
      keys.length === 1 && survey.questionType !== "multi_response"
        ? survey.followUpQuestions?.find((question) => question.parentOptionKey === keys[0])
        : undefined;
    const followUpKey = req.followUp?.optionKey;
    if (
      followUpKey !== undefined &&
      !followUpQuestion?.options?.some((option) => option.key === followUpKey)
    ) {
      return c.json({ error: "invalid_answer" }, 422);
    }

    const report = (stage: Parameters<NonNullable<HostedSurveyDeps["onError"]>>[0], e: unknown) => {
      try {
        deps.onError?.(stage, e);
      } catch {
        // Reporting must never change the response.
      }
    };
    const answer: HostedSurveyAnswer = {
      claims,
      selectedOptionKeys: keys,
      ...(req.npsScore === undefined ? {} : { npsScore: req.npsScore }),
      ...(req.date === undefined ? {} : { date: req.date }),
      freeText: sanitizeSurveyFreeText(req.freeText),
      ...(req.followUp?.optionKey === undefined
        ? {}
        : { followUpOptionKey: req.followUp.optionKey }),
      followUpFreeText: sanitizeSurveyFreeText(req.followUp?.freeText),
    };

    if (deps.commitSubmission) {
      let outcome: "stored" | "duplicate";
      try {
        outcome = await deps.commitSubmission(answer);
      } catch (error) {
        // Nothing was committed, so the same link can simply be retried.
        report("store_answer", error);
        return c.json({ error: "answer_persistence_failed" }, 503);
      }
      if (outcome !== "stored") return c.json({ error: "already_submitted" }, 409);
    } else {
      const claimed = await deps.claimSubmission(claims.tenantId, claims.jti, claims.exp * 1000, {
        surveyKey: claims.surveyKey,
        orderId: claims.orderId,
      });
      if (!claimed) {
        return c.json({ error: "already_submitted" }, 409);
      }
      try {
        await deps.storeAnswer(answer);
      } catch (error) {
        report("store_answer", error);
        // The answer was not persisted: give the single-use token back so the shopper can retry.
        try {
          await deps.releaseSubmission(claims.tenantId, claims.jti);
        } catch (releaseError) {
          report("release_submission", releaseError);
        }
        return c.json({ error: "answer_persistence_failed" }, 503);
      }
    }
    try {
      await deps.onZpdEmit?.({
        type: "convert_survey_submitted",
        tenantId: claims.tenantId,
        surveyKey: survey.key,
        channel: claims.channel,
        questionType: survey.questionType ?? "single_choice",
        selectedOptionKeys: keys,
        ...(req.npsScore === undefined ? {} : { npsScore: req.npsScore }),
        ...(req.followUp?.optionKey === undefined
          ? {}
          : { followUpOptionKey: req.followUp.optionKey }),
        ...(claims.orderId === undefined ? {} : { orderId: claims.orderId }),
        occurredAtIso: new Date(now()).toISOString(),
      });
    } catch (error) {
      // The answer is already durable; ZPD delivery is retried independently.
      report("zpd_emit", error);
    }
    const incentive = publicIncentive(survey.incentive);
    return c.json({
      accepted: true,
      ...(followUpQuestion ? { followUp: publicQuestion(followUpQuestion) } : {}),
      ...(incentive ? { incentive } : {}),
    });
  });

  return app;
}
