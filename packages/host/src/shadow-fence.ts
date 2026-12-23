import type { ConvertHostPort, OrderMetafieldWrite, MetafieldWriteOutcome } from "./host-port.ts";
import { normalizeOrderId } from "./order-id.ts";

const DEFAULT_SHADOW_SINK_TIMEOUT_MS = 10_000;

export interface ConvertShadowOptions {
  readonly sinkUrl?: string | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly log?: ((line: string) => void) | undefined;
  readonly timeoutMs?: number | undefined;
}

function defaultShadowLog(line: string): void {
  console.info(line);
}

/** Validates an optional Convert shadow sink URL (`http://` or `https://`, no credentials, query, or fragment). */
export function parseConvertShadowSinkUrl(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/[\r\n\0]/.test(trimmed)) {
    throw new Error("Invalid CONVERT_SHADOW_SINK_URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid CONVERT_SHADOW_SINK_URL");
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    trimmed.includes("?") ||
    trimmed.includes("#")
  ) {
    throw new Error("Invalid CONVERT_SHADOW_SINK_URL");
  }
  return trimmed.replace(/\/+$/, "");
}

export async function postConvertShadowAction(
  options: ConvertShadowOptions & {
    readonly action: string;
    readonly payload: Record<string, unknown>;
  },
): Promise<void> {
  const { action, payload, fetchImpl = fetch, log = defaultShadowLog } = options;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SHADOW_SINK_TIMEOUT_MS;
  const sinkBase = parseConvertShadowSinkUrl(options.sinkUrl);
  const envelope = {
    shadow: true,
    app: "convert",
    action,
    recordedAt: new Date().toISOString(),
    ...payload,
  };
  if (!sinkBase) {
    log(JSON.stringify({ level: "info", event: "convert_shadow_fenced", ...envelope }));
    return;
  }
  const endpoint = `${sinkBase}/webhook/convert/${encodeURIComponent(action)}`;
  const response = await fetchImpl(endpoint, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      "content-type": "application/json",
      "x-archway-shadow-sink": "1",
      "x-archway-shadow-action": action,
    },
    body: JSON.stringify(envelope),
  });
  await response.body?.cancel().catch(() => undefined);
  if (!response.ok) {
    throw new Error(`Convert shadow sink rejected ${action} (${response.status})`);
  }
}

export async function shadowWriteOrderMetafield(
  input: OrderMetafieldWrite,
  options: ConvertShadowOptions = {},
): Promise<MetafieldWriteOutcome> {
  const ownerId = normalizeOrderId(input.orderId);
  if (!ownerId) {
    return { status: "failed", reason: "invalid_order_id" };
  }
  await postConvertShadowAction({
    ...options,
    action: "order-metafield",
    payload: {
      tenantId: input.tenantId,
      orderId: ownerId,
      namespace: input.namespace,
      key: input.key,
      type: input.type,
      value: input.value,
    },
  });
  return { status: "written" };
}

/** Wraps any ConvertHostPort so order metafield writes never hit Shopify/Commerce live mutations. */
export function wrapHostPortWithShadowFence(
  base: ConvertHostPort,
  options: ConvertShadowOptions = {},
): ConvertHostPort {
  return {
    ...base,
    writeOrderMetafield: (input) => shadowWriteOrderMetafield(input, options),
  };
}
