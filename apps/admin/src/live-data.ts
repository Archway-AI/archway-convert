import {
  adminAuthMode,
  authorizeAdminAuthorization,
  authorizeAdminRequest,
  isShopifyPrincipal,
} from "./auth";
import {
  ADMIN_RESPONSE_HEADERS,
  crossOrigin,
  DIGEST,
  gatewayAuthorization,
  isUpstreamStoreSelectionRequired,
  readJsonBodyWithLimit,
  rejectDualCredentials,
  trustedEndpoint,
  UUID,
} from "./http";
import { answeredTenant, principalTenant } from "./plan";

interface Report {
  tenantId: string;
  days: number;
}

export interface LiveOverviewResponse extends Report {
  currencyCode: string;
  activeExperimentsCount: number;
  /** Null when no comparison has an order that could be counted. */
  incrementalRevenueCents: number | null;
  surveyImpressions: number;
  surveyResponses: number;
  surveyResponseRate: number | null;
  configVersion?: number;
  configDigest?: string;
  shopDomain?: string;
  experiments: {
    experimentKey: string;
    name: string;
    surface: string;
    status: string;
    controlVariantKey: string;
    treatmentVariantKey: string;
    controlExposures: number;
    controlConversions: number;
    treatmentExposures: number;
    treatmentConversions: number;
    expectedWeights: readonly number[];
    controlRatePct: number;
    treatmentRatePct: number;
    liftPp: number;
    ciLowPp: number;
    ciHighPp: number;
    pValue: number | null;
    srmPValue: number | null;
    srmWarning: boolean;
    bayesianWinProbability: number;
    guardrailsPassed: boolean;
    profit?: {
      currencyCode: string;
      incrementalCents: number | null;
      probability: number | null;
    };
    guardrailReasons: string[];
    significant: boolean;
    statusLabel: string;
    aovLiftCents: number | null;
    aovPValue: number | null;
  }[];
}

export interface LiveSurveysSummaryResponse extends Report {
  shopDomain?: string;
  surveys: {
    questionType: "single_choice" | "multi_response" | "open_ended" | "date" | "nps";
    nps?: { score: number | null; promoters: number; passives: number; detractors: number };
    medianSubmitDeltaMs: number | null;
    surveyKey: string;
    prompt: string;
    slot: string;
    enabled: boolean;
    impressions: number;
    responses: number;
    responseRatePct: number | null;
    clarificationsCount: number;
    /** The one currency of the attributed revenue. Null when it is mixed or missing. */
    currencyCode?: string | null;
    options: {
      key: string;
      label: string;
      count: number;
      attributedRevenueCents: number | null;
      sharePct: number;
      clarificationsCount: number;
    }[];
  }[];
}

type Reports = {
  "analytics/overview": LiveOverviewResponse;
  "surveys/summary": LiveSurveysSummaryResponse;
};
type ReadResult<T> =
  | { source: "preview" }
  | { source: "error"; status?: number; error?: string }
  | { source: "live"; data: T };

const failure = (status: number, error: string) => ({ status, body: { error } });
const unavailable = () => failure(502, "api_unavailable");
const upstreamErrors: Record<number, string> = {
  400: "invalid_request",
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
};

const sanitizers: { [K in keyof Reports]: (raw: unknown) => Reports[K] | null } = {
  "analytics/overview"(raw) {
    const d = raw as LiveOverviewResponse;
    if (!checks["analytics/overview"](d)) return null;
    return {
      tenantId: d.tenantId,
      days: d.days,
      currencyCode: d.currencyCode,
      activeExperimentsCount: d.activeExperimentsCount,
      incrementalRevenueCents: d.incrementalRevenueCents,
      surveyImpressions: d.surveyImpressions,
      surveyResponses: d.surveyResponses,
      surveyResponseRate: d.surveyResponseRate,
      ...(d.configVersion !== undefined ? { configVersion: d.configVersion } : {}),
      ...(d.configDigest !== undefined ? { configDigest: d.configDigest } : {}),
      ...(d.shopDomain !== undefined ? { shopDomain: d.shopDomain } : {}),
      experiments: d.experiments.map((e) => ({
        experimentKey: e.experimentKey,
        name: e.name,
        surface: e.surface,
        status: e.status,
        controlVariantKey: e.controlVariantKey,
        treatmentVariantKey: e.treatmentVariantKey,
        controlExposures: e.controlExposures,
        controlConversions: e.controlConversions,
        treatmentExposures: e.treatmentExposures,
        treatmentConversions: e.treatmentConversions,
        expectedWeights: [...e.expectedWeights],
        controlRatePct: e.controlRatePct,
        treatmentRatePct: e.treatmentRatePct,
        liftPp: e.liftPp,
        ciLowPp: e.ciLowPp,
        ciHighPp: e.ciHighPp,
        pValue: e.pValue,
        srmPValue: e.srmPValue,
        srmWarning: e.srmWarning,
        bayesianWinProbability: e.bayesianWinProbability,
        guardrailsPassed: e.guardrailsPassed,
        ...(e.profit
          ? {
              profit: {
                currencyCode: e.profit.currencyCode,
                incrementalCents: e.profit.incrementalCents,
                probability: e.profit.probability,
              },
            }
          : {}),
        guardrailReasons: [...e.guardrailReasons],
        significant: e.significant,
        statusLabel: e.statusLabel,
        aovLiftCents: e.aovLiftCents,
        aovPValue: e.aovPValue,
      })),
    };
  },
  "surveys/summary"(raw) {
    const d = raw as LiveSurveysSummaryResponse;
    if (!checks["surveys/summary"](d)) return null;
    return {
      tenantId: d.tenantId,
      days: d.days,
      ...(d.shopDomain !== undefined ? { shopDomain: d.shopDomain } : {}),
      surveys: d.surveys.map((s) => ({
        questionType: s.questionType,
        medianSubmitDeltaMs: s.medianSubmitDeltaMs,
        ...(s.nps
          ? {
              nps: {
                score: s.nps.score,
                promoters: s.nps.promoters,
                passives: s.nps.passives,
                detractors: s.nps.detractors,
              },
            }
          : {}),
        surveyKey: s.surveyKey,
        prompt: s.prompt,
        slot: s.slot,
        enabled: s.enabled,
        impressions: s.impressions,
        responses: s.responses,
        responseRatePct: s.responseRatePct,
        clarificationsCount: s.clarificationsCount,
        ...(s.currencyCode !== undefined ? { currencyCode: s.currencyCode } : {}),
        options: s.options.map((o) => ({
          key: o.key,
          label: o.label,
          count: o.count,
          attributedRevenueCents: o.attributedRevenueCents,
          sharePct: o.sharePct,
          clarificationsCount: o.clarificationsCount,
        })),
      })),
    };
  },
};

function sanitizeReport<P extends keyof Reports>(path: P, raw: unknown): Reports[P] | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return sanitizers[path](raw);
}

async function read<P extends keyof Reports>(
  path: P,
  authorization: string | null,
  request?: Request,
  defaultDays = 30,
): Promise<{ status: number; body: unknown }> {
  const oidc = await (request
    ? authorizeAdminRequest(request)
    : authorizeAdminAuthorization(authorization));
  if (oidc.kind === "denied") return failure(oidc.status, oidc.error);
  const base = trustedEndpoint(process.env.CONVERT_API_URL);
  const granted = oidc.kind === "granted" ? oidc.principal : null;
  const shopify = isShopifyPrincipal(granted);
  const tenantId = granted
    ? principalTenant(granted, request)
    : process.env.CONVERT_TENANT_ID?.toLowerCase();
  if (!base || (!shopify && (!tenantId || !UUID.test(tenantId))))
    return failure(503, "api_unconfigured");
  if (granted) authorization = granted.authorization;
  if (!authorization) return failure(401, "unauthorized");
  if (oidc.kind === "disabled" && request && crossOrigin(request))
    return failure(403, "cross_origin");
  const query = request && new URL(request.url).searchParams;
  if (query?.has("tenantId") && query.get("tenantId")?.toLowerCase() !== tenantId)
    return failure(403, "tenant_mismatch");
  const days = query?.get("days") ?? String(defaultDays);
  if (!/^[1-9]\d{0,2}$/.test(days) || Number(days) > 365) return failure(400, "invalid_days");
  const url = new URL(base.replace(/\/$/, "") + "/v1/" + path);
  url.search = new URLSearchParams({ ...(tenantId ? { tenantId } : {}), days }).toString();
  try {
    const response = await fetch(url.href, {
      method: "GET",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: { authorization, accept: "application/json" },
    });
    if (!response.ok) {
      if (response.status === 403) {
        if (await isUpstreamStoreSelectionRequired(response))
          return failure(403, "store_selection_required");
      } else {
        void response.body?.cancel().catch(() => {});
      }
      const error = upstreamErrors[response.status];
      return error ? failure(response.status, error) : unavailable();
    }
    const parsed = await readJsonBodyWithLimit(response);
    if (!parsed.ok) return unavailable();
    const body = parsed.value;
    if (
      !body ||
      typeof body !== "object" ||
      !("tenantId" in body) ||
      (tenantId === undefined
        ? answeredTenant(undefined, body.tenantId) !== body.tenantId
        : body.tenantId !== tenantId) ||
      !("days" in body) ||
      body.days !== Number(days)
    )
      return unavailable();
    const clean = sanitizeReport(path, body);
    return clean ? { status: 200, body: clean } : unavailable();
  } catch {
    return unavailable();
  }
}

export async function proxyRead(path: keyof Reports, request: Request) {
  const { body, status } = await read(path, gatewayAuthorization(request.headers), request);
  return Response.json(body, { status, headers: ADMIN_RESPONSE_HEADERS });
}

const numeric = (...values: unknown[]) => values.every(Number.isFinite);
const nullable = (value: unknown) => value === null || Number.isFinite(value);
const optionalText = (value: unknown) =>
  value === undefined || (typeof value === "string" && value.trim() !== "");
const strings = (...values: unknown[]) => values.every((v) => typeof v === "string");

const checks: { [P in keyof Reports]: (data: Reports[P]) => boolean } = {
  "analytics/overview": (d) =>
    typeof d.currencyCode === "string" &&
    /^[A-Z]{3}$/.test(d.currencyCode) &&
    numeric(d.activeExperimentsCount, d.surveyImpressions, d.surveyResponses) &&
    nullable(d.incrementalRevenueCents) &&
    nullable(d.surveyResponseRate) &&
    (d.configVersion === undefined ||
      (Number.isSafeInteger(d.configVersion) && d.configVersion >= 0)) &&
    (d.configDigest === undefined ||
      (typeof d.configDigest === "string" && DIGEST.test(d.configDigest))) &&
    optionalText(d.shopDomain) &&
    Array.isArray(d.experiments) &&
    d.experiments.every(
      (e) =>
        strings(
          e.experimentKey,
          e.name,
          e.surface,
          e.status,
          e.controlVariantKey,
          e.treatmentVariantKey,
          e.statusLabel,
        ) &&
        numeric(
          e.controlRatePct,
          e.treatmentRatePct,
          e.liftPp,
          e.ciLowPp,
          e.ciHighPp,
          e.controlExposures,
          e.controlConversions,
          e.treatmentExposures,
          e.treatmentConversions,
        ) &&
        Array.isArray(e.expectedWeights) &&
        e.expectedWeights.length === 2 &&
        numeric(...e.expectedWeights) &&
        typeof e.srmWarning === "boolean" &&
        numeric(e.bayesianWinProbability) &&
        e.bayesianWinProbability >= 0 &&
        e.bayesianWinProbability <= 1 &&
        typeof e.guardrailsPassed === "boolean" &&
        (e.profit === undefined ||
          (e.profit !== null &&
            typeof e.profit.currencyCode === "string" &&
            /^[A-Z]{3}$/.test(e.profit.currencyCode) &&
            (e.profit.incrementalCents === null ||
              Number.isSafeInteger(e.profit.incrementalCents)) &&
            (e.profit.probability === null ||
              (numeric(e.profit.probability) &&
                e.profit.probability >= 0 &&
                e.profit.probability <= 1)) &&
            (!e.guardrailsPassed ||
              (e.profit.incrementalCents !== null &&
                e.profit.incrementalCents > 0 &&
                e.profit.probability !== null)))) &&
        Array.isArray(e.guardrailReasons) &&
        e.guardrailReasons.every((r) => typeof r === "string" && /^[a-z_]+$/.test(r)) &&
        typeof e.significant === "boolean" &&
        [e.pValue, e.aovLiftCents, e.aovPValue, e.srmPValue].every(nullable),
    ),
  "surveys/summary": (d) =>
    optionalText(d.shopDomain) &&
    Array.isArray(d.surveys) &&
    d.surveys.every(
      (s) =>
        ["single_choice", "multi_response", "open_ended", "date", "nps"].includes(s.questionType) &&
        nullable(s.medianSubmitDeltaMs) &&
        (s.questionType === "nps"
          ? !!s.nps &&
            (s.nps.score === null || (numeric(s.nps.score) && Math.abs(s.nps.score) <= 100)) &&
            [s.nps.promoters, s.nps.passives, s.nps.detractors].every(
              (n) => Number.isSafeInteger(n) && n >= 0,
            )
          : s.nps === undefined) &&
        strings(s.surveyKey, s.prompt, s.slot) &&
        typeof s.enabled === "boolean" &&
        numeric(s.impressions, s.responses, s.clarificationsCount) &&
        nullable(s.responseRatePct) &&
        (s.currencyCode === undefined ||
          s.currencyCode === null ||
          (typeof s.currencyCode === "string" && /^[A-Z]{3}$/.test(s.currencyCode))) &&
        Array.isArray(s.options) &&
        s.options.every(
          (o) =>
            nullable(o.attributedRevenueCents) &&
            strings(o.key, o.label) &&
            numeric(o.count, o.sharePct, o.clarificationsCount),
        ),
    ),
};

export async function loadReport<P extends keyof Reports>(
  path: P,
  authorization: string | null,
  requestHeaders?: Headers,
  days = 30,
): Promise<ReadResult<Reports[P]>> {
  const mode = adminAuthMode();
  if (mode !== "invalid") {
    if (requestHeaders) {
      const dual = rejectDualCredentials(requestHeaders);
      if (!dual.ok) return { source: "error", status: dual.status, error: dual.error };
    } else if (authorization) {
      const dual = rejectDualCredentials(new Headers({ authorization }));
      if (!dual.ok) return { source: "error", status: dual.status, error: dual.error };
    }
  }
  if (mode === "off" && !process.env.CONVERT_API_URL) return { source: "preview" };
  const { status, body } = await read(path, authorization, undefined, days);
  if (status === 200) {
    return { source: "live", data: body as Reports[P] };
  }
  const error = (body as { error?: unknown } | null)?.error;
  return { source: "error", status, ...(typeof error === "string" ? { error } : {}) };
}
