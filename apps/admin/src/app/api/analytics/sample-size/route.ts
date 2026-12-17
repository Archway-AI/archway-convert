import type {
  ConvertKernel,
  SampleSizeInput,
  SampleSizeResult,
} from "@archwayai/convert-rules-engine";
import { resolveAdminSession } from "../../../../auth";
import { crossOrigin, readJsonBodyWithLimit, trustedEndpoint } from "../../../../http";

const NO_STORE = { "cache-control": "private, no-store" } as const;
const MAX_SAMPLE_SIZE_BODY_BYTES = 4096;
const fail = (status: number, error: string) =>
  Response.json({ error }, { status, headers: NO_STORE });
const upstreamErrors: Record<number, string> = {
  400: "invalid_request",
  401: "unauthorized",
  403: "forbidden",
};

const allowed = new Set([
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
const probability = (v: unknown): v is number => finite(v) && v > 0 && v < 1;
const positive = (v: unknown): v is number => finite(v) && v > 0;
const statisticalPower = (v: unknown): v is number => finite(v) && v > 0.5 && v < 1;
const traffic = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;

/** Optional numeric field: absent, or present and passing `check`; null on violation. */
function field(draft: Record<string, unknown>, key: string, check: (v: unknown) => v is number) {
  const value = draft[key];
  if (value === undefined) return { ok: true as const, value: undefined };
  return check(value) ? { ok: true as const, value } : { ok: false as const };
}

/** Mirrors apps/api's SampleSizeSchema, minus tenantId, which only the session may choose. */
function parseSampleSizeInput(body: unknown): SampleSizeInput | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const draft = body as Record<string, unknown>;
  if (Object.keys(draft).some((key) => !allowed.has(key))) return null;
  const { baselineRate } = draft;
  if (!probability(baselineRate)) return null;
  const relative = field(draft, "mdeRelative", positive);
  const absolute = field(draft, "mdeAbsolute", probability);
  const alpha = field(draft, "alpha", probability);
  const power = field(draft, "power", statisticalPower);
  const controlWeight = field(draft, "controlWeight", positive);
  const treatmentWeight = field(draft, "treatmentWeight", positive);
  const dailyTraffic = field(draft, "dailyTraffic", traffic);
  if (
    !relative.ok ||
    !absolute.ok ||
    !alpha.ok ||
    !power.ok ||
    !controlWeight.ok ||
    !treatmentWeight.ok ||
    !dailyTraffic.ok
  )
    return null;
  const options = {
    baselineRate,
    ...(alpha.value !== undefined ? { alpha: alpha.value } : {}),
    ...(power.value !== undefined ? { power: power.value } : {}),
    ...(controlWeight.value !== undefined ? { controlWeight: controlWeight.value } : {}),
    ...(treatmentWeight.value !== undefined ? { treatmentWeight: treatmentWeight.value } : {}),
    ...(dailyTraffic.value !== undefined ? { dailyTraffic: dailyTraffic.value } : {}),
  };
  if ((alpha.value ?? 0.05) >= (power.value ?? 0.8)) return null;
  let input: SampleSizeInput;
  if (relative.value !== undefined && absolute.value === undefined)
    input = { ...options, mdeRelative: relative.value };
  else if (absolute.value !== undefined && relative.value === undefined)
    input = { ...options, mdeAbsolute: absolute.value };
  else return null;
  const target = baselineRate + (absolute.value ?? baselineRate * relative.value!);
  return baselineRate < target && target < 1 ? input : null;
}

const count = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;

function sanitizeResult(raw: unknown): SampleSizeResult | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { controlExposures, treatmentExposures, totalExposures, estimatedDays } = raw as Record<
    string,
    unknown
  >;
  if (
    !count(controlExposures) ||
    !count(treatmentExposures) ||
    !count(totalExposures) ||
    (estimatedDays !== undefined && !count(estimatedDays))
  )
    return null;
  return {
    controlExposures: controlExposures as number,
    treatmentExposures: treatmentExposures as number,
    totalExposures: totalExposures as number,
    ...(estimatedDays !== undefined ? { estimatedDays: estimatedDays as number } : {}),
  };
}

type RulesEngine = typeof import("@archwayai/convert-rules-engine");
let engine: Promise<RulesEngine> | undefined;
let kernel: Promise<ConvertKernel> | undefined;

/**
 * Webpack rewrites the kernel's `new URL("../wasm/…", import.meta.url)` into a public asset path the
 * server cannot read, so Node imports the package itself, as next.config.mjs does for convert-config.
 */
function loadEngine() {
  engine ??= (
    import(/* webpackIgnore: true */ "@archwayai/convert-rules-engine") as Promise<RulesEngine>
  ).catch((error: unknown) => {
    engine = undefined;
    throw error;
  });
  return engine;
}

/** Standalone preview: the same deterministic WASM kernel apps/api uses, loaded once per process. */
async function computeLocally(input: SampleSizeInput) {
  kernel ??= loadEngine()
    .then(({ loadConvertKernelWasm }) => loadConvertKernelWasm(undefined, "wasm"))
    .catch((error: unknown) => {
      kernel = undefined;
      throw error;
    });
  let rulesEngine: RulesEngine;
  let wasm: ConvertKernel;
  try {
    [rulesEngine, wasm] = await Promise.all([loadEngine(), kernel]);
  } catch {
    return fail(503, "kernel_unavailable");
  }
  try {
    const result = sanitizeResult(rulesEngine.computeSampleSizeWasm(wasm, input));
    return result ? Response.json(result, { headers: NO_STORE }) : fail(400, "invalid_request");
  } catch (error) {
    // A trap poisons the instance; reload on the next request.
    if (error instanceof WebAssembly.RuntimeError || /poisoned/i.test(String(error)))
      kernel = undefined;
    return fail(400, "invalid_request");
  }
}

export async function POST(request: Request) {
  const configured = process.env.CONVERT_API_URL;
  const base = trustedEndpoint(configured);
  if (configured && !base) return fail(503, "api_unconfigured");
  const session = base ? resolveAdminSession(request.headers) : null;
  if (session && !session.ok && session.status !== 403) return fail(session.status, session.error);
  if (crossOrigin(request)) return fail(403, "cross_origin");
  if (session && !session.ok) return fail(session.status, session.error);
  const body = await readJsonBodyWithLimit(request, MAX_SAMPLE_SIZE_BODY_BYTES);
  if (!body.ok)
    return fail(
      body.response.status,
      body.response.status === 413 ? "payload_too_large" : "invalid_request",
    );
  const input = parseSampleSizeInput(body.value);
  if (!input) return fail(400, "invalid_request");
  if (!base || !session?.ok) return computeLocally(input);

  const { authorization, tenantId } = session.context;
  try {
    const response = await fetch(base.replace(/\/$/, "") + "/v1/analytics/sample-size", {
      method: "POST",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: { authorization, "content-type": "application/json", accept: "application/json" },
      // apps/api's SampleSizeSchema is a flat strict object: { tenantId, ...SampleSizeInput }.
      body: JSON.stringify({ tenantId, ...input }),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      const error = upstreamErrors[response.status];
      return error ? fail(response.status, error) : fail(502, "api_unavailable");
    }
    const parsed = await readJsonBodyWithLimit(response, MAX_SAMPLE_SIZE_BODY_BYTES);
    const result = parsed.ok ? sanitizeResult(parsed.value) : null;
    return result ? Response.json(result, { headers: NO_STORE }) : fail(502, "api_unavailable");
  } catch {
    return fail(502, "api_unavailable");
  }
}
