import { sinkClientFor, type SinkTransportOptions } from "./http-guard.ts";
import {
  assertZeroPiiPayload,
  type ConvertEventSink,
  type ConvertSinkEvent,
  type SinkDispatchResult,
} from "./types.ts";

export const PIXEL_SINK_NAME = "archway-pixel";
export const PIXEL_SCHEMA_VERSION = "1.0.0";

export interface ArchwayPixelEnvelope {
  readonly schemaVersion: typeof PIXEL_SCHEMA_VERSION;
  readonly source: "archway-convert";
  readonly eventName: string;
  readonly tenantId: string;
  readonly occurredAtIso: string;
  readonly properties: Readonly<Record<string, unknown>>;
}

/** Drops `undefined` so optional fields are absent, not `null`, on the wire. */
export function eventProperties(event: ConvertSinkEvent): Record<string, unknown> {
  const { type: _type, tenantId: _tenantId, occurredAtIso: _occurredAtIso, ...rest } = event;
  return Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined));
}

export function toPixelEnvelope(event: ConvertSinkEvent): ArchwayPixelEnvelope {
  return {
    schemaVersion: PIXEL_SCHEMA_VERSION,
    source: "archway-convert",
    eventName: `convert.${event.type}`,
    tenantId: event.tenantId,
    occurredAtIso: event.occurredAtIso,
    properties: eventProperties(event),
  };
}

export type ArchwayPixelSinkOptions = SinkTransportOptions;

export function createArchwayPixelSink(options: ArchwayPixelSinkOptions): ConvertEventSink {
  const client = sinkClientFor(PIXEL_SINK_NAME, options);
  return {
    name: PIXEL_SINK_NAME,
    async dispatch(event: ConvertSinkEvent): Promise<SinkDispatchResult> {
      try {
        const envelope = toPixelEnvelope(event);
        try {
          assertZeroPiiPayload(envelope);
        } catch {
          return { ok: false, sink: PIXEL_SINK_NAME, reason: "pii_rejected" };
        }
        return await client.postJson(envelope);
      } catch {
        return { ok: false, sink: PIXEL_SINK_NAME, reason: "sink_error" };
      }
    },
  };
}
