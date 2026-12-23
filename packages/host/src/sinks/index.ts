import { MAX_SINK_TIMEOUT_MS } from "./http-guard.ts";
import type { ConvertEventSink, ConvertSinkEvent, SinkDispatchResult } from "./types.ts";

export * from "./types.ts";
export * from "./http-guard.ts";
export * from "./pixel-sink.ts";
export * from "./campaigns-sink.ts";
export * from "./connections-zpd.ts";

export interface CompositeEventSink extends ConvertEventSink {
  /** Per-sink results, in sink order. */
  dispatchAll(event: ConvertSinkEvent): Promise<readonly SinkDispatchResult[]>;
}

export interface CompositeEventSinkOptions {
  /** Hard ceiling per sink, so a hung sink cannot hold the caller. Defaults to the 5000 ms sink cap. */
  readonly perSinkTimeoutMs?: number | undefined;
}

async function isolated(
  sink: ConvertEventSink,
  event: ConvertSinkEvent,
  timeoutMs: number,
): Promise<SinkDispatchResult> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<SinkDispatchResult>((resolve) => {
    timer = setTimeout(() => {
      resolve({ ok: false, sink: sink.name, reason: "timeout" });
    }, timeoutMs);
  });
  try {
    return await Promise.race([Promise.resolve().then(() => sink.dispatch(event)), timeout]);
  } catch {
    return { ok: false, sink: sink.name, reason: "sink_error" };
  } finally {
    clearTimeout(timer);
  }
}

/** Fans one event out to every sink. A failing, throwing or hung sink never affects its siblings or the caller. */
export function createCompositeEventSink(
  sinks: readonly ConvertEventSink[],
  options: CompositeEventSinkOptions = {},
): CompositeEventSink {
  const timeoutMs = Math.min(options.perSinkTimeoutMs ?? MAX_SINK_TIMEOUT_MS, MAX_SINK_TIMEOUT_MS);
  const dispatchAll = async (event: ConvertSinkEvent): Promise<readonly SinkDispatchResult[]> => {
    const settled = await Promise.allSettled(sinks.map((sink) => isolated(sink, event, timeoutMs)));
    return settled.map((outcome, index) =>
      outcome.status === "fulfilled"
        ? outcome.value
        : { ok: false, sink: sinks[index]?.name ?? "unknown", reason: "sink_error" },
    );
  };
  return {
    name: "composite",
    dispatchAll,
    async dispatch(event) {
      const results = await dispatchAll(event);
      const accepted = results.find((result) => result.ok);
      return accepted ?? { ok: false, sink: "composite", reason: "no_sink_accepted" };
    },
  };
}
