import type { ConvertHostPort } from "@archwayai/convert-host";
import type { EvaluationContext, RuleAction, Ruleset } from "@archwayai/convert-rules-engine";
import {
  evaluateQuizSession,
  GuidedQuizSchema,
  isQuizLeadSatisfied,
  type GuidedQuiz,
  type QuizStep,
  type ZeroPartyProfile,
} from "@archwayai/convert-rules-engine/quiz";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { ApiDeps } from "../app.ts";
import { EvaluationContextSchema, KeySchema, TenantIdSchema } from "../contract.ts";
import { parseJsonBody } from "../json.ts";
import { catalogNeeds, hydrateCatalog, withHostInventory } from "../offer-catalog.ts";

const NO_STORE = { "cache-control": "private, no-store" } as const;

/** What a completed quiz session tells the zero-party data sink (e.g. Connections). */
export interface QuizCompletionEvent {
  readonly tenantId: string;
  readonly quizKey: string;
  readonly completedAt: string;
  readonly zeroPartyProfile: ZeroPartyProfile;
  readonly derivedTags: readonly string[];
  readonly recommendedVariantIds: readonly string[];
  readonly leadSkipped: boolean;
  /** Present only when the shopper consented to the gate's exact copy. */
  readonly lead?:
    | {
        readonly email?: string | undefined;
        readonly phone?: string | undefined;
        readonly consentText: string;
      }
    | undefined;
}

export interface QuizRouteDeps extends Pick<
  ApiDeps,
  "resolveStorefrontSession" | "checkTenantRateLimit" | "now"
> {
  readonly hostPort: ConvertHostPort;
  /** The tenant's stored quiz definition, unparsed; it is validated on every read and fails closed. */
  readonly resolveQuiz: (tenantId: string, quizKey: string) => Promise<unknown> | unknown;
  readonly resolveRuleset: (
    tenantId: string,
    rulesetKey: string,
  ) => Promise<Ruleset | null | undefined> | Ruleset | null | undefined;
  /** Called once per completed, unlocked session. Failures never affect the shopper's response. */
  readonly onQuizCompleted?: ((event: QuizCompletionEvent) => unknown) | undefined;
}

const MAX_ANSWERED_STEPS = 8;

const QuizEvaluateRequest = z.strictObject({
  answers: z
    .record(KeySchema, z.array(KeySchema).min(1).max(12))
    .refine((answers) => Object.keys(answers).length <= MAX_ANSWERED_STEPS),
  context: EvaluationContextSchema,
  lead: z
    .strictObject({
      email: z.string().max(254).optional(),
      phone: z.string().max(16).optional(),
      consent: z.boolean(),
      consentText: z.string().max(500),
    })
    .optional(),
  skipLead: z.boolean().optional(),
});

/** A step as the storefront may see it: merchandising tags and signals stay server-side. */
function publicStep(step: QuizStep) {
  return {
    key: step.key,
    type: step.type,
    prompt: step.prompt,
    options: step.options.map((o) => ({
      key: o.key,
      label: o.label,
      ...(o.nextStepKey !== undefined ? { nextStepKey: o.nextStepKey } : {}),
    })),
    ...(step.nextStepKey !== undefined ? { nextStepKey: step.nextStepKey } : {}),
    ...(step.maxSelections !== undefined ? { maxSelections: step.maxSelections } : {}),
  };
}

function publicQuiz(quiz: GuidedQuiz) {
  return {
    key: quiz.key,
    ...(quiz.title !== undefined ? { title: quiz.title } : {}),
    ...(quiz.startStepKey !== undefined ? { startStepKey: quiz.startStepKey } : {}),
    steps: quiz.steps.map(publicStep),
    ...(quiz.leadGate ? { leadGate: quiz.leadGate } : {}),
    ...(quiz.bundleKey !== undefined ? { bundleKey: quiz.bundleKey } : {}),
  };
}

/** Variants actions name directly; hydrated too, so a recommendation is only ever shown when the host lists it. */
function namedVariantIds(ruleset: Ruleset): string[] {
  const actions: RuleAction[] = ruleset.rules.map((r) => r.action);
  if (ruleset.fallbackAction) actions.push(ruleset.fallbackAction);
  return actions.flatMap((action) => {
    if (action.type === "static_variants") return [...action.variantIds];
    if (action.type === "variant_upgrade") return action.upgrades.map((u) => u.toVariantId);
    return [];
  });
}

type Loaded =
  | { readonly ok: true; readonly tenantId: string; readonly quiz: GuidedQuiz }
  | { readonly ok: false; readonly response: Response };

export function quizzesRoutes(deps: QuizRouteDeps) {
  const app = new Hono();

  const load = async (c: Context): Promise<Loaded> => {
    const fail = (body: { error: string }, status: 401 | 403 | 404 | 500) => ({
      ok: false as const,
      response: c.json(body, status, NO_STORE),
    });
    // Fail closed unless an explicit storefront session resolver authenticates the caller.
    if (!deps.resolveStorefrontSession) return fail({ error: "unauthorized" }, 401);
    const session = await deps.resolveStorefrontSession(c.req.raw);
    const tenant = TenantIdSchema.safeParse(session?.tenantId);
    if (!tenant.success) return fail({ error: "unauthorized" }, 401);
    const tenantId = tenant.data;
    const claimed = [c.req.header("x-tenant-id"), c.req.header("x-archway-tenant-id")];
    if (claimed.some((id) => id !== undefined && id.toLowerCase() !== tenantId)) {
      return fail({ error: "forbidden" }, 403);
    }
    const limited = deps.checkTenantRateLimit?.(c, "/v1/quizzes", tenantId);
    if (limited) return { ok: false, response: limited };
    const quizKey = KeySchema.safeParse(c.req.param("quizKey"));
    if (!quizKey.success) return fail({ error: "quiz_not_found" }, 404);
    const stored = await deps.resolveQuiz(tenantId, quizKey.data);
    if (stored === null || stored === undefined) return fail({ error: "quiz_not_found" }, 404);
    const parsed = GuidedQuizSchema.safeParse(stored);
    if (!parsed.success) return fail({ error: "quiz_invalid" }, 500);
    if (parsed.data.key !== quizKey.data) return fail({ error: "quiz_not_found" }, 404);
    return { ok: true, tenantId, quiz: parsed.data };
  };

  app.get("/:quizKey", async (c) => {
    const loaded = await load(c);
    if (!loaded.ok) return loaded.response;
    return c.json(publicQuiz(loaded.quiz), 200, NO_STORE);
  });

  app.post("/:quizKey/evaluate", async (c) => {
    const loaded = await load(c);
    if (!loaded.ok) return loaded.response;
    const { tenantId, quiz } = loaded;
    const raw = parseJsonBody(await c.req.text());
    const parsed = QuizEvaluateRequest.safeParse(raw.ok ? raw.value : null);
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400, NO_STORE);
    const { answers, lead, skipLead } = parsed.data;
    // Shopper-supplied catalog and co-purchase data are never trusted: availability comes from the host only.
    const { catalog: _catalog, copurchaseEdges: _edges, ...shopper } = parsed.data.context;
    const context: EvaluationContext = shopper;

    const ruleset = await deps.resolveRuleset(tenantId, quiz.rulesetKey);
    if (!ruleset) return c.json({ error: "ruleset_not_found" }, 404, NO_STORE);

    // Walk the path first without touching the host, so in-progress steps cost no catalog reads.
    let session;
    try {
      session = evaluateQuizSession(quiz, answers, { ...ruleset, enabled: false }, context);
    } catch {
      return c.json({ error: "ruleset_invalid" }, 500, NO_STORE);
    }
    if (!session.ok) {
      return c.json({ error: session.error, stepKey: session.stepKey }, 400, NO_STORE);
    }
    if (!session.complete) {
      const next = quiz.steps.find((s) => s.key === session.nextStepKey)!;
      return c.json(
        {
          status: "in_progress",
          quizKey: quiz.key,
          path: session.path,
          progressPercent: session.progressPercent,
          nextStep: publicStep(next),
        },
        200,
        NO_STORE,
      );
    }

    const gate = quiz.leadGate;
    const leadOk = gate !== undefined && lead !== undefined && isQuizLeadSatisfied(gate, lead);
    if (gate && lead !== undefined && !leadOk) {
      return c.json({ error: "lead_invalid" }, 422, NO_STORE);
    }
    const skipped = gate !== undefined && !leadOk && skipLead === true && gate.allowSkip === true;
    if (gate && !leadOk && !skipped) {
      return c.json(
        { status: "lead_required", quizKey: quiz.key, progressPercent: 100, leadGate: gate },
        200,
        NO_STORE,
      );
    }

    const needs = catalogNeeds(ruleset, context.cart.lines);
    const catalog = await hydrateCatalog(deps.hostPort, tenantId, {
      ...needs,
      actionNeeds: [
        ...namedVariantIds(ruleset).map((id) => ({ kind: "variant" as const, id })),
        ...needs.actionNeeds,
      ],
    });
    let result;
    try {
      result = evaluateQuizSession(
        quiz,
        answers,
        ruleset,
        {
          ...context,
          cart: { ...context.cart, lines: withHostInventory(context.cart.lines, catalog) },
          catalog,
          nowIso: (deps.now?.() ?? new Date()).toISOString(),
        },
        { requireListedAvailability: true },
      );
    } catch {
      return c.json({ error: "ruleset_invalid" }, 500, NO_STORE);
    }
    if (!result.ok || !result.complete) {
      return c.json({ error: "invalid_request" }, 400, NO_STORE);
    }
    const recommendations = result.recommendations.map((candidate) => ({
      variantId: candidate.variantId,
      sourceRuleId: candidate.sourceRuleId,
      customAttributes: candidate.customAttributes,
      ...(candidate.badge !== undefined ? { badge: candidate.badge } : {}),
    }));
    const unlocked = gate === undefined || leadOk;

    if (deps.onQuizCompleted) {
      const event: QuizCompletionEvent = {
        tenantId,
        quizKey: quiz.key,
        completedAt: (deps.now?.() ?? new Date()).toISOString(),
        zeroPartyProfile: result.zeroPartyProfile,
        derivedTags: result.derivedTags,
        recommendedVariantIds: recommendations.map((r) => r.variantId),
        leadSkipped: skipped,
        ...(leadOk && lead
          ? {
              lead: {
                ...(lead.email !== undefined ? { email: lead.email } : {}),
                ...(lead.phone !== undefined ? { phone: lead.phone } : {}),
                consentText: lead.consentText,
              },
            }
          : {}),
      };
      const sink = deps.onQuizCompleted;
      void Promise.resolve()
        .then(() => sink(event))
        .catch(() => {});
    }

    return c.json(
      {
        status: "complete",
        quizKey: quiz.key,
        progressPercent: 100,
        zeroPartyProfile: result.zeroPartyProfile,
        matchedRuleIds: result.matchedRuleIds,
        recommendations,
        ...(quiz.bundleKey !== undefined ? { bundleKey: quiz.bundleKey } : {}),
        ...(unlocked && quiz.incentive ? { incentive: quiz.incentive } : {}),
      },
      200,
      NO_STORE,
    );
  });

  return app;
}
