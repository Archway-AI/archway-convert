import { randomUUID } from "node:crypto";
import { scanForSecretsOrPii } from "@archwayai/convert-config";
import { isValidUuid } from "@archwayai/convert-db";
import { assertIdsOnlyPayload } from "@archwayai/workflow-kit";

export const CONVERT_SOURCE_APP = "archway-convert" as const;

export const CONVERT_EVENT_NAMES = [
  "checkout_block_viewed",
  "checkout_block_interacted",
  "survey_submitted",
  "checkout_experiment_attributed",
] as const;

export type ConvertEventName = (typeof CONVERT_EVENT_NAMES)[number];

export type EventPropertyValue = string | number | boolean | null;

export type EventProperties = Readonly<Record<string, EventPropertyValue>>;

/** The shared Archway analytics envelope. Properties carry identifiers and metadata only. */
export interface ArchwayEventV1 {
  readonly schema: "archway.event.v1";
  readonly eventId: string;
  readonly eventName: ConvertEventName;
  readonly sourceApp: typeof CONVERT_SOURCE_APP;
  readonly tenantId: string;
  readonly occurredAt: string;
  readonly properties: EventProperties;
}

export interface CreateConvertEventInput {
  readonly eventName: ConvertEventName;
  readonly tenantId: string;
  readonly properties: EventProperties;
  readonly occurredAt?: Date | undefined;
}

/** Builds an `archway.event.v1` envelope, refusing PII-bearing keys, PII values, and secrets. */
export function createConvertEvent(input: CreateConvertEventInput): ArchwayEventV1 {
  if (!isValidUuid(input.tenantId)) {
    throw new Error("Invalid analytics event: tenantId must be a canonical UUID");
  }
  assertIdsOnlyPayload(input.properties, "properties");
  const findings = scanForSecretsOrPii(input.properties, "$.properties");
  if (findings.length > 0) {
    throw new Error(`Invalid analytics event: ${findings.join("; ")}`);
  }
  return {
    schema: "archway.event.v1",
    eventId: randomUUID(),
    eventName: input.eventName,
    sourceApp: CONVERT_SOURCE_APP,
    tenantId: input.tenantId.toLowerCase(),
    occurredAt: (input.occurredAt ?? new Date()).toISOString(),
    properties: { ...input.properties },
  };
}
