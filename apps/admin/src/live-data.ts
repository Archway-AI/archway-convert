import { crossOrigin, trustedEndpoint, UUID } from "./http";

interface Report {
  tenantId: string;
  days: number;
}

export interface LiveOverviewResponse extends Report {
  currencyCode: string;
  activeExperimentsCount: number;
  incrementalRevenueCents: number;
  surveyImpressions: number;
  surveyResponses: number;
  surveyResponseRate: number | null;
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
    significant: boolean;
    statusLabel: string;
    aovLiftCents: number | null;
    aovPValue: number | null;
  }[];
}

export interface LiveSurveysSummaryResponse extends Report {
  surveys: {
    surveyKey: string;
    prompt: string;
    slot: string;
    enabled: boolean;
    impressions: number;
    responses: number;
    responseRatePct: number | null;
    clarificationsCount: number;
    options: {
      key: string;
      label: string;
      count: number;
      sharePct: number;
      clarificationsCount: number;
    }[];
  }[];
}

type Reports = {
  "analytics/overview": LiveOverviewResponse;
  "surveys/summary": LiveSurveysSummaryResponse;
};
type ReadResult<T> = { source: "preview" } | { source: "error" } | { source: "live"; data: T };

const failure = (status: number, error: string) => ({ status, body: { error } });
const unavailable = () => failure(502, "api_unavailable");

async function read(
  path: keyof Reports,
  request?: Request,
): Promise<{ status: number; body: unknown }> {
  const base = trustedEndpoint(process.env.CONVERT_API_URL);
  const tenantId = process.env.CONVERT_TENANT_ID?.toLowerCase();
  const token = process.env.CONVERT_API_ADMIN_TOKEN;
  if (!base || !tenantId || !UUID.test(tenantId)) return failure(503, "api_unconfigured");
  if (request && crossOrigin(request)) return failure(403, "cross_origin");
  if (!token || !/^[!-~]+$/.test(token)) return failure(503, "api_unconfigured");
  const query = request && new URL(request.url).searchParams;
  if (query?.has("tenantId") && query.get("tenantId")?.toLowerCase() !== tenantId)
    return failure(403, "tenant_mismatch");
  const days = query?.get("days") ?? "30";
  if (!/^[1-9]\d{0,2}$/.test(days) || Number(days) > 365) return failure(400, "invalid_days");
  const url = new URL(base.replace(/\/$/, "") + "/v1/" + path);
  url.search = new URLSearchParams({ tenantId, days }).toString();
  try {
    const response = await fetch(url.href, {
      method: "GET",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: { authorization: "Bearer " + token, accept: "application/json" },
    });
    const body: unknown = await response.json();
    if (JSON.stringify(body).includes(JSON.stringify(token).slice(1, -1))) return unavailable();
    if (
      response.ok &&
      (!body ||
        typeof body !== "object" ||
        !("tenantId" in body) ||
        body.tenantId !== tenantId ||
        !("days" in body) ||
        body.days !== Number(days))
    )
      return unavailable();
    return { status: response.status, body };
  } catch {
    return unavailable();
  }
}

export async function proxyRead(path: keyof Reports, request: Request) {
  const { body, status } = await read(path, request);
  return Response.json(body, { status, headers: { "cache-control": "private, no-store" } });
}

const numeric = (...values: unknown[]) => values.every(Number.isFinite);
const nullable = (value: unknown) => value === null || Number.isFinite(value);
const strings = (...values: unknown[]) => values.every((v) => typeof v === "string");

const checks: { [P in keyof Reports]: (data: Reports[P]) => boolean } = {
  "analytics/overview": (d) =>
    typeof d.currencyCode === "string" &&
    /^[A-Z]{3}$/.test(d.currencyCode) &&
    numeric(
      d.activeExperimentsCount,
      d.incrementalRevenueCents,
      d.surveyImpressions,
      d.surveyResponses,
    ) &&
    nullable(d.surveyResponseRate) &&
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
        typeof e.significant === "boolean" &&
        [e.pValue, e.aovLiftCents, e.aovPValue, e.srmPValue].every(nullable),
    ),
  "surveys/summary": (d) =>
    Array.isArray(d.surveys) &&
    d.surveys.every(
      (s) =>
        strings(s.surveyKey, s.prompt, s.slot) &&
        typeof s.enabled === "boolean" &&
        numeric(s.impressions, s.responses, s.clarificationsCount) &&
        nullable(s.responseRatePct) &&
        Array.isArray(s.options) &&
        s.options.every(
          (o) => strings(o.key, o.label) && numeric(o.count, o.sharePct, o.clarificationsCount),
        ),
    ),
};

export async function loadReport<P extends keyof Reports>(
  path: P,
): Promise<ReadResult<Reports[P]>> {
  if (!process.env.CONVERT_API_URL) return { source: "preview" };
  const { status, body } = await read(path);
  if (status === 200) {
    try {
      const data = body as Reports[P];
      if (checks[path](data)) return { source: "live", data };
    } catch {
      // A malformed upstream report must never trigger sample data.
    }
  }
  return { source: "error" };
}
