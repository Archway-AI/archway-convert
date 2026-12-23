import { randomUUID } from "node:crypto";
import { z } from "zod";
import { sinkClientFor, type SinkTransportOptions } from "./http-guard.ts";
import { assertZeroPiiPayload, type SinkDispatchResult } from "./types.ts";

export const CONNECTIONS_ZPD_SINK_NAME = "archway-connections";

export type ZpdSurveyChannel =
  "thank_you" | "order_status" | "onsite_micro" | "hosted_link" | "post_review";

export type ConnectionsZpdEvent =
  | {
      readonly type: "convert_survey_submitted";
      readonly tenantId: string;
      readonly surveyKey: string;
      readonly channel: ZpdSurveyChannel;
      readonly questionType: string;
      readonly selectedOptionKeys: readonly string[];
      readonly npsScore?: number | undefined;
      readonly followUpOptionKey?: string | undefined;
      readonly orderId?: string | undefined;
      readonly visitorToken?: string | undefined;
      readonly customerProperties?: Readonly<Record<string, string | number | boolean>> | undefined;
      readonly occurredAtIso: string;
    }
  | {
      readonly type: "convert_lead_captured";
      readonly tenantId: string;
      readonly overlayKey: string;
      readonly channel: "email" | "sms";
      readonly marketingConsentGranted: boolean;
      readonly consentText: string;
      readonly email?: string | undefined;
      readonly phone?: string | undefined;
      readonly occurredAtIso: string;
    }
  | {
      readonly type: "convert_post_review_survey_handoff";
      readonly tenantId: string;
      readonly reviewId: string;
      readonly rating: number;
      readonly productId: string;
      readonly surveyKey: string;
      readonly occurredAtIso: string;
    };

export interface ArchwayZpdEventV1 {
  readonly schema: "archway.event.v1";
  readonly eventId: string;
  readonly eventName: ConnectionsZpdEvent["type"];
  readonly sourceApp: "archway-convert";
  readonly tenantId: string;
  readonly occurredAt: string;
  readonly properties: Readonly<Record<string, unknown>>;
  readonly traits?: Readonly<Record<string, unknown>>;
}

export interface ConnectionsZpdBatch {
  readonly batch: readonly [ArchwayZpdEventV1];
}

export type ConnectionsZpdRejectReason = "invalid_event" | "consent_missing" | "pii_rejected";

export class ConnectionsZpdRejection extends Error {
  readonly reason: ConnectionsZpdRejectReason;
  constructor(reason: ConnectionsZpdRejectReason) {
    super(reason);
    this.name = "ConnectionsZpdRejection";
    this.reason = reason;
  }
}

const Id = z.string().min(1).max(256);
const Key = z.string().min(1).max(128);

const ConnectionsZpdEventSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("convert_survey_submitted"),
    tenantId: Id,
    surveyKey: Key,
    channel: z.enum(["thank_you", "order_status", "onsite_micro", "hosted_link", "post_review"]),
    questionType: Key,
    selectedOptionKeys: z.array(Key).max(50),
    npsScore: z.number().int().min(0).max(10).optional(),
    followUpOptionKey: Key.optional(),
    orderId: Id.optional(),
    visitorToken: Id.optional(),
    customerProperties: z
      .record(z.string(), z.union([z.string(), z.number().finite(), z.boolean()]))
      .optional(),
    occurredAtIso: Id,
  }),
  z.strictObject({
    type: z.literal("convert_lead_captured"),
    tenantId: Id,
    overlayKey: Key,
    channel: z.enum(["email", "sms"]),
    marketingConsentGranted: z.boolean(),
    consentText: z.string().min(1).max(1000),
    email: z.string().min(3).max(254).optional(),
    phone: z.string().min(5).max(32).optional(),
    occurredAtIso: Id,
  }),
  z.strictObject({
    type: z.literal("convert_post_review_survey_handoff"),
    tenantId: Id,
    reviewId: Id,
    rating: z.number().int().min(1).max(5),
    productId: Id,
    surveyKey: Key,
    occurredAtIso: Id,
  }),
]);

const PROPERTY_KEY_RE = /^[a-z0-9_]{1,64}$/;
const MAX_PROPERTY_ENTRIES = 20;
const MAX_PROPERTY_STRING = 64;

function parseEvent(event: unknown): z.infer<typeof ConnectionsZpdEventSchema> {
  let detached: unknown;
  try {
    detached = JSON.parse(JSON.stringify(event));
  } catch {
    throw new ConnectionsZpdRejection("invalid_event");
  }
  const parsed = ConnectionsZpdEventSchema.safeParse(detached);
  if (!parsed.success) {
    throw new ConnectionsZpdRejection("invalid_event");
  }
  return parsed.data;
}

function checkCustomerProperties(props: Readonly<Record<string, string | number | boolean>>): void {
  const entries = Object.entries(props);
  const valid =
    entries.length <= MAX_PROPERTY_ENTRIES &&
    entries.every(
      ([key, value]) =>
        PROPERTY_KEY_RE.test(key) &&
        (typeof value !== "string" || value.length <= MAX_PROPERTY_STRING),
    );
  if (!valid) {
    throw new ConnectionsZpdRejection("pii_rejected");
  }
}

function defined(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined));
}

/** Pure. Throws `ConnectionsZpdRejection`; lead identity leaves only in `traits`, and only with consent. */
export function toConnectionsZpdBatch(
  event: ConnectionsZpdEvent,
  options: { readonly eventId?: (() => string) | undefined } = {},
): ConnectionsZpdBatch {
  const safe = parseEvent(event);
  let properties: Record<string, unknown>;
  let traits: Record<string, unknown> | undefined;
  switch (safe.type) {
    case "convert_survey_submitted":
      if (safe.customerProperties !== undefined) {
        checkCustomerProperties(safe.customerProperties);
      }
      properties = defined({
        surveyKey: safe.surveyKey,
        channel: safe.channel,
        questionType: safe.questionType,
        selectedOptionKeys: safe.selectedOptionKeys,
        npsScore: safe.npsScore,
        followUpOptionKey: safe.followUpOptionKey,
        orderId: safe.orderId,
        visitorToken: safe.visitorToken,
        customerProperties: safe.customerProperties,
      });
      break;
    case "convert_lead_captured": {
      if (!safe.marketingConsentGranted) {
        throw new ConnectionsZpdRejection("consent_missing");
      }
      const identity = safe.channel === "email" ? safe.email : safe.phone;
      if (identity === undefined) {
        throw new ConnectionsZpdRejection("invalid_event");
      }
      properties = {
        overlayKey: safe.overlayKey,
        channel: safe.channel,
        marketingConsentGranted: true,
      };
      traits = {
        ...(safe.channel === "email" ? { email: identity } : { phone: identity }),
        consentGranted: true,
        consentText: safe.consentText,
      };
      break;
    }
    case "convert_post_review_survey_handoff":
      properties = {
        reviewId: safe.reviewId,
        rating: safe.rating,
        productId: safe.productId,
        surveyKey: safe.surveyKey,
      };
      break;
  }
  try {
    assertZeroPiiPayload(properties);
  } catch {
    throw new ConnectionsZpdRejection("pii_rejected");
  }
  return {
    batch: [
      {
        schema: "archway.event.v1",
        eventId: (options.eventId ?? randomUUID)(),
        eventName: safe.type,
        sourceApp: "archway-convert",
        tenantId: safe.tenantId,
        occurredAt: safe.occurredAtIso,
        properties,
        ...(traits === undefined ? {} : { traits }),
      },
    ],
  };
}

export type ConnectionsZpdSinkOptions = SinkTransportOptions & {
  readonly eventId?: (() => string) | undefined;
};

export function createConnectionsZpdSink(options: ConnectionsZpdSinkOptions): {
  readonly name: string;
  dispatch(event: ConnectionsZpdEvent): Promise<SinkDispatchResult>;
} {
  const client = sinkClientFor(CONNECTIONS_ZPD_SINK_NAME, options);
  const fail = (reason: string): SinkDispatchResult => ({
    ok: false,
    sink: CONNECTIONS_ZPD_SINK_NAME,
    reason,
  });
  return {
    name: CONNECTIONS_ZPD_SINK_NAME,
    async dispatch(event: ConnectionsZpdEvent): Promise<SinkDispatchResult> {
      try {
        const batch = toConnectionsZpdBatch(event, { eventId: options.eventId });
        return await client.postJson(batch);
      } catch (error) {
        return fail(error instanceof ConnectionsZpdRejection ? error.reason : "sink_error");
      }
    },
  };
}

/** The `createArchway*Sink` name the other Archway sinks use. */
export const createArchwayConnectionsZpdSink = createConnectionsZpdSink;
