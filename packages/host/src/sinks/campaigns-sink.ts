import { sinkClientFor, type SinkTransportOptions } from "./http-guard.ts";
import { eventProperties } from "./pixel-sink.ts";
import {
  assertZeroPiiPayload,
  parseAndDetachSinkEvent,
  type ConvertEventSink,
  type ConvertSinkEvent,
  type SinkDispatchResult,
} from "./types.ts";

export const CAMPAIGNS_SINK_NAME = "archway-campaigns";
export const CAMPAIGNS_SCHEMA_VERSION = "1.0.0";

export interface ArchwayCampaignsEnvelope {
  readonly schemaVersion: typeof CAMPAIGNS_SCHEMA_VERSION;
  readonly source: "archway-convert";
  readonly signalType: ConvertSinkEvent["type"];
  readonly tenantId: string;
  readonly occurredAtIso: string;
  readonly cohort: Readonly<Record<string, unknown>>;
}

export type ArchwayCampaignsSinkOptions = SinkTransportOptions & {
  /** Block views are high-volume noise for cohorting, so they are skipped unless opted in. */
  readonly includeBlockViews?: boolean | undefined;
};

export function toCampaignsEnvelope(event: ConvertSinkEvent): ArchwayCampaignsEnvelope {
  const safe = parseAndDetachSinkEvent(event);
  return {
    schemaVersion: CAMPAIGNS_SCHEMA_VERSION,
    source: "archway-convert",
    signalType: safe.type,
    tenantId: safe.tenantId,
    occurredAtIso: safe.occurredAtIso,
    cohort: eventProperties(safe),
  };
}

export function createArchwayCampaignsSink(options: ArchwayCampaignsSinkOptions): ConvertEventSink {
  const client = sinkClientFor(CAMPAIGNS_SINK_NAME, options);
  const includeBlockViews = options.includeBlockViews === true;
  return {
    name: CAMPAIGNS_SINK_NAME,
    async dispatch(event: ConvertSinkEvent): Promise<SinkDispatchResult> {
      try {
        if (event.type === "checkout_block_viewed" && !includeBlockViews) {
          return { ok: false, sink: CAMPAIGNS_SINK_NAME, reason: "skipped_by_policy" };
        }
        let envelope: ArchwayCampaignsEnvelope;
        try {
          envelope = toCampaignsEnvelope(event);
          assertZeroPiiPayload(envelope);
        } catch {
          return { ok: false, sink: CAMPAIGNS_SINK_NAME, reason: "pii_rejected" };
        }
        return await client.postJson(envelope);
      } catch {
        return { ok: false, sink: CAMPAIGNS_SINK_NAME, reason: "sink_error" };
      }
    },
  };
}
