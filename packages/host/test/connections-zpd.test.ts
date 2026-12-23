import { createHmac } from "node:crypto";
import { EventEmitter } from "node:events";
import type { ClientRequest, IncomingMessage } from "node:http";
import { Secret } from "@archwayai/host-kit";
import { describe, expect, it, vi } from "vitest";
import {
  createConnectionsZpdSink,
  toConnectionsZpdBatch,
  type ConnectionsZpdEvent,
} from "../src/sinks/connections-zpd.ts";
import type { HttpsRequestFn } from "../src/sinks/http-guard.ts";

const SECRET_VALUE = "k".repeat(40);
const TENANT = "0b6f9f3e-8f1c-4c6e-9a43-0d3b0e1f2a3b";
const AT = "2026-12-23T10:00:00.000Z";
const EVENT_ID = "6f1d2c3e-1111-4222-8333-444455556666";
const EMAIL = "shopper@example.com";
const PHONE = "+14155550123";
const PUBLIC_V4 = { address: "93.184.216.34", family: 4 } as const;

interface Sent {
  options: Parameters<HttpsRequestFn>[0];
  body: string;
}

function harness(
  status = 202,
  resolved: readonly { address: string; family: 4 | 6 }[] = [PUBLIC_V4],
) {
  const sent: Sent[] = [];
  const request: HttpsRequestFn = (options, callback) => {
    const req = new EventEmitter() as ClientRequest;
    req.end = ((body: string) => {
      sent.push({ options, body });
      queueMicrotask(() => {
        callback({ statusCode: status, destroy: vi.fn() } as unknown as IncomingMessage);
      });
      return req;
    }) as ClientRequest["end"];
    return req;
  };
  const resolve = vi.fn(() => Promise.resolve(resolved));
  const sink = (url = "https://connections.example.com/v1/batch") =>
    createConnectionsZpdSink({
      url,
      signingSecret: new Secret(SECRET_VALUE),
      resolve,
      request,
      nowMs: () => 1_800_000_000_000,
      eventId: () => EVENT_ID,
    });
  return { sent, sink, resolve };
}

const survey: ConnectionsZpdEvent = {
  type: "convert_survey_submitted",
  tenantId: TENANT,
  surveyKey: "how-heard",
  channel: "thank_you",
  questionType: "single_choice",
  selectedOptionKeys: ["podcast"],
  npsScore: 9,
  followUpOptionKey: "weekly",
  orderId: "5551234567890",
  visitorToken: "vt_abc123",
  customerProperties: { heard_from: "podcast", is_gift: true, age_band: 3 },
  occurredAtIso: AT,
};

const lead = (
  over: Partial<Extract<ConnectionsZpdEvent, { type: "convert_lead_captured" }>> = {},
) =>
  ({
    type: "convert_lead_captured",
    tenantId: TENANT,
    overlayKey: "welcome-10",
    channel: "email",
    marketingConsentGranted: true,
    consentText: "I agree to receive marketing emails.",
    email: EMAIL,
    occurredAtIso: AT,
    ...over,
  }) as ConnectionsZpdEvent;

const handoff: ConnectionsZpdEvent = {
  type: "convert_post_review_survey_handoff",
  tenantId: TENANT,
  reviewId: "rev_1",
  rating: 4,
  productId: "gid://shopify/Product/1",
  surveyKey: "post-review",
  occurredAtIso: AT,
};

describe("connections ZPD transport guard", () => {
  it.each([
    ["http url", "http://connections.example.com/v1/batch", "invalid_url"],
    ["localhost", "https://localhost/v1/batch", "invalid_url"],
    ["loopback literal", "https://127.0.0.1/v1/batch", "blocked_address"],
    ["10.x literal", "https://10.1.2.3/v1/batch", "blocked_address"],
  ])("refuses %s and makes no request", async (_name, url, reason) => {
    const { sent, sink } = harness();
    await expect(sink(url).dispatch(survey)).resolves.toEqual({
      ok: false,
      sink: "archway-connections",
      reason,
    });
    expect(sent).toHaveLength(0);
  });

  it.each([
    ["10.x", "10.0.0.7"],
    ["127.0.0.1", "127.0.0.1"],
  ])("refuses a hostname that resolves to %s", async (_name, address) => {
    const { sent, sink } = harness(202, [{ address, family: 4 }]);
    const result = await sink().dispatch(survey);
    expect(result).toMatchObject({ ok: false, reason: "blocked_address" });
    expect(sent).toHaveLength(0);
  });

  it("returns redirect_rejected for a 3xx answer", async () => {
    const { sink } = harness(302);
    await expect(sink().dispatch(survey)).resolves.toEqual({
      ok: false,
      sink: "archway-connections",
      reason: "redirect_rejected",
      status: 302,
    });
  });

  it("signs `${timestamp}.${body}` with HMAC-SHA256 and sets the timestamp", async () => {
    const { sent, sink } = harness();
    await expect(sink().dispatch(survey)).resolves.toEqual({
      ok: true,
      sink: "archway-connections",
      status: 202,
    });
    const [only] = sent;
    const headers = only?.options.headers as Record<string, string>;
    expect(headers["x-archway-timestamp"]).toBe("1800000000");
    const expected = createHmac("sha256", SECRET_VALUE)
      .update(`1800000000.${only?.body ?? ""}`)
      .digest("hex");
    expect(headers["x-archway-signature"]).toBe(`sha256=${expected}`);
    expect(only?.options.path).toBe("/v1/batch");
    expect(JSON.stringify(only)).not.toContain(SECRET_VALUE);
  });
});

describe("connections ZPD events", () => {
  it("builds a survey batch item with ids, keys and scores only", async () => {
    const { sent, sink } = harness();
    await sink().dispatch(survey);
    expect(JSON.parse(sent[0]?.body ?? "")).toEqual({
      batch: [
        {
          schema: "archway.event.v1",
          eventId: EVENT_ID,
          eventName: "convert_survey_submitted",
          sourceApp: "archway-convert",
          tenantId: TENANT,
          occurredAt: AT,
          properties: {
            surveyKey: "how-heard",
            channel: "thank_you",
            questionType: "single_choice",
            selectedOptionKeys: ["podcast"],
            npsScore: 9,
            followUpOptionKey: "weekly",
            orderId: "5551234567890",
            visitorToken: "vt_abc123",
            customerProperties: { heard_from: "podcast", is_gift: true, age_band: 3 },
          },
        },
      ],
    });
  });

  it("defaults eventId to a uuid", () => {
    expect(toConnectionsZpdBatch(survey).batch[0].eventId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("rejects a customerProperties value that is an email with pii_rejected, sending nothing", async () => {
    const { sent, sink } = harness();
    const result = await sink().dispatch({
      ...survey,
      customerProperties: { contact: EMAIL },
    } as ConnectionsZpdEvent);
    expect(result).toEqual({ ok: false, sink: "archway-connections", reason: "pii_rejected" });
    expect(sent).toHaveLength(0);
  });

  it.each([
    ["non-slug key", { "Free Text": "x" }],
    ["long value", { note: "x".repeat(65) }],
    ["pii-named key", { email_domain: "example" }],
  ])("rejects customerProperties with a %s", async (_name, customerProperties) => {
    const { sent, sink } = harness();
    const result = await sink().dispatch({ ...survey, customerProperties });
    expect(result).toMatchObject({ ok: false, reason: "pii_rejected" });
    expect(sent).toHaveLength(0);
  });

  it("rejects free-text-like extra fields through the strict schema", async () => {
    const { sent, sink } = harness();
    const withFreeText = { ...survey, freeTextAnswer: "my private story" };
    const result = await sink().dispatch(withFreeText as unknown as ConnectionsZpdEvent);
    expect(result).toEqual({ ok: false, sink: "archway-connections", reason: "invalid_event" });
    expect(sent).toHaveLength(0);
  });

  it("builds the post-review handoff event", () => {
    expect(toConnectionsZpdBatch(handoff, { eventId: () => EVENT_ID }).batch[0]).toEqual({
      schema: "archway.event.v1",
      eventId: EVENT_ID,
      eventName: "convert_post_review_survey_handoff",
      sourceApp: "archway-convert",
      tenantId: TENANT,
      occurredAt: AT,
      properties: {
        reviewId: "rev_1",
        rating: 4,
        productId: "gid://shopify/Product/1",
        surveyKey: "post-review",
      },
    });
  });

  it.each([0, 6, 3.5])("rejects post-review rating %s", async (rating) => {
    const { sent, sink } = harness();
    const result = await sink().dispatch({ ...handoff, rating } as ConnectionsZpdEvent);
    expect(result).toMatchObject({ ok: false, reason: "invalid_event" });
    expect(sent).toHaveLength(0);
  });
});

describe("connections ZPD consent gate", () => {
  it("lead with consent true carries email in traits only", async () => {
    const { sent, sink } = harness();
    await sink().dispatch(lead());
    const item = JSON.parse(sent[0]?.body ?? "").batch[0];
    expect(item.traits).toEqual({
      email: EMAIL,
      consentGranted: true,
      consentText: "I agree to receive marketing emails.",
    });
    expect(JSON.stringify(item.properties)).not.toContain(EMAIL);
  });

  it("sms lead with consent true carries phone in traits", () => {
    const item = toConnectionsZpdBatch(lead({ channel: "sms", email: undefined, phone: PHONE }))
      .batch[0];
    expect(item.traits).toMatchObject({ phone: PHONE, consentGranted: true });
  });

  it("lead with consent false is skipped as consent_missing and no email or phone is sent", async () => {
    const { sent, sink } = harness();
    const result = await sink().dispatch(lead({ marketingConsentGranted: false, phone: PHONE }));
    expect(result).toEqual({ ok: false, sink: "archway-connections", reason: "consent_missing" });
    expect(sent).toHaveLength(0);
  });

  it("lead with consent flag missing fails closed as invalid_event and sends nothing", async () => {
    const { sent, sink } = harness();
    const { marketingConsentGranted: _omit, ...noConsent } = lead() as Extract<
      ConnectionsZpdEvent,
      { type: "convert_lead_captured" }
    >;
    const result = await sink().dispatch(noConsent as unknown as ConnectionsZpdEvent);
    expect(result).toMatchObject({ ok: false, reason: "invalid_event" });
    expect(sent).toHaveLength(0);
  });

  it("a consented lead without the channel identity is invalid_event", async () => {
    const { sent, sink } = harness();
    const result = await sink().dispatch(lead({ email: undefined }));
    expect(result).toMatchObject({ ok: false, reason: "invalid_event" });
    expect(sent).toHaveLength(0);
  });
});
