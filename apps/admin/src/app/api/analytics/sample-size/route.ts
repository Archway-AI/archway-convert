import type { SampleSizeInput } from "@archwayai/convert-rules-engine";
import { authorizeAdminRequest } from "../../../../auth";
import {
  crossOrigin,
  gatewayAuthorization,
  readJsonBodyWithLimit,
  trustedEndpoint,
  UUID,
} from "../../../../http";

const NO_STORE = { "cache-control": "private, no-store" } as const;
const MAX_BODY_BYTES = 4096;
const fail = (status: number, error: string) =>
  Response.json({ error }, { status, headers: NO_STORE });

const KEYS = new Set([
  "baselineRate",
  "mdeRelative",
  "mdeAbsolute",
  "alpha",
  "power",
  "controlWeight",
  "treatmentWeight",
  "dailyTraffic",
]);

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const unit = (v: unknown): v is number => finite(v) && v > 0 && v < 1;

type Input = Record<string, number>;

/** Mirrors SampleSizeSchema in packages/config; the tenant is never accepted from the dashboard. */
function parseInput(body: unknown): Input | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  if (Object.getPrototypeOf(body) !== Object.prototype) return null;
  const draft = body as Record<string, unknown>;
  if (Object.keys(draft).some((key) => !KEYS.has(key))) return null;
  const { baselineRate: p, mdeRelative: r, mdeAbsolute: a, alpha = 0.05, power = 0.8 } = draft;
  const { controlWeight, treatmentWeight, dailyTraffic } = draft;
  if (!unit(p) || !unit(alpha) || !(finite(power) && power > 0.5 && power < 1)) return null;
  if ((r === undefined) === (a === undefined)) return null;
  if (r !== undefined && !(finite(r) && r > 0)) return null;
  if (a !== undefined && !unit(a)) return null;
  const target = p + (a !== undefined ? (a as number) : p * (r as number));
  if (!(p < target && target < 1 && alpha < power)) return null;
  for (const weight of [controlWeight, treatmentWeight])
    if (weight !== undefined && !(finite(weight) && weight > 0)) return null;
  if (
    dailyTraffic !== undefined &&
    !(Number.isSafeInteger(dailyTraffic) && (dailyTraffic as number) > 0)
  )
    return null;
  return Object.fromEntries(
    Object.entries(draft).filter(([, value]) => value !== undefined),
  ) as Input;
}

const exposure = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

function parseResult(data: unknown) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const { controlExposures, treatmentExposures, totalExposures, estimatedDays } = data as Record<
    string,
    unknown
  >;
  if (!exposure(controlExposures) || !exposure(treatmentExposures) || !exposure(totalExposures))
    return null;
  if (estimatedDays !== undefined && !(finite(estimatedDays) && estimatedDays >= 0)) return null;
  return {
    controlExposures,
    treatmentExposures,
    totalExposures,
    ...(estimatedDays !== undefined ? { estimatedDays } : {}),
  };
}

const upstreamErrors: Record<number, string> = {
  400: "invalid_request",
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  413: "payload_too_large",
};

// Loaded by Node at runtime, not bundled: webpack rewrites the engine's `new URL("../wasm/...")`.
const engine = () => import(/* webpackIgnore: true */ "@archwayai/convert-rules-engine");
let kernel: ReturnType<Awaited<ReturnType<typeof engine>>["loadConvertKernelWasm"]> | undefined;

async function computeLocally(input: Input) {
  try {
    const { computeSampleSizeWasm, loadConvertKernelWasm } = await engine();
    kernel ??= loadConvertKernelWasm(undefined, "wasm");
    const result = parseResult(computeSampleSizeWasm(await kernel, input as SampleSizeInput));
    return result ? Response.json({ source: "preview", ...result }, { headers: NO_STORE }) : null;
  } catch (error) {
    kernel = undefined;
    if (error instanceof Error && /Invalid sample size|safe integer/.test(error.message))
      return fail(400, "invalid_request");
    return null;
  }
}

async function computeUpstream(
  base: string,
  tenantId: string,
  authorization: string,
  input: Input,
) {
  try {
    const response = await fetch(base.replace(/\/$/, "") + "/v1/analytics/sample-size", {
      method: "POST",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: {
        authorization,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({ tenantId, ...input }),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      const error = upstreamErrors[response.status];
      return error ? fail(response.status, error) : fail(502, "api_unavailable");
    }
    const parsed = await readJsonBodyWithLimit(response);
    const result = parsed.ok ? parseResult(parsed.value) : null;
    return result
      ? Response.json({ source: "live", ...result }, { headers: NO_STORE })
      : fail(502, "invalid_response");
  } catch {
    return fail(502, "api_unavailable");
  }
}

export async function POST(request: Request) {
  const oidc = await authorizeAdminRequest(request);
  if (oidc.kind === "denied") return fail(oidc.status, oidc.error);
  const granted = oidc.kind === "granted" ? oidc.principal : null;
  const live = granted !== null || Boolean(process.env.CONVERT_API_URL);
  const base = trustedEndpoint(process.env.CONVERT_API_URL);
  const tenantId = granted ? granted.tenantId : process.env.CONVERT_TENANT_ID?.toLowerCase();
  if (live && (!base || !tenantId || !UUID.test(tenantId))) return fail(503, "api_unconfigured");
  const authorization = granted ? granted.authorization : gatewayAuthorization(request.headers);
  if (live && !authorization) return fail(401, "unauthorized");
  if (!granted && crossOrigin(request)) return fail(403, "cross_origin");
  const body = await readJsonBodyWithLimit(request, MAX_BODY_BYTES, NO_STORE);
  if (!body.ok) return body.response;
  const input = parseInput(body.value);
  if (!input) return fail(400, "invalid_request");
  if (!live) return (await computeLocally(input)) ?? fail(502, "calculation_unavailable");
  return computeUpstream(base!, tenantId!, authorization!, input);
}
