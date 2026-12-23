import type { ProfileSurvey } from "@archwayai/convert-config";
import { describe, expect, it, vi } from "vitest";
import {
  createInMemorySubmissionLedger,
  hostedSurveyRoutes,
  mintHostedSurveyToken,
  verifyHostedSurveyToken,
  type HostedSurveyAnswer,
  type HostedSurveyZpdEvent,
} from "../src/routes/hosted-surveys.ts";

const KEY = "k".repeat(40);
const NOW = Date.parse("2026-06-01T00:00:00Z");
const EXP = NOW / 1000 + 600;

const survey = {
  key: "how_heard",
  slot: "thank_you_after_details",
  prompt: "How did you hear about us?",
  questionType: "single_choice",
  options: [
    { key: "friend", label: "A friend" },
    { key: "ad", label: "An ad" },
  ],
  allowOther: true,
  otherLabel: "Something else",
  randomizeOptions: true,
  skipReturningCustomers: true,
  metafieldNamespace: "secret_ns",
  metafieldKey: "secret_meta",
  enabled: true,
  incentive: { couponCode: "SAVE10", label: "10% off" },
  followUpQuestions: [
    {
      parentOptionKey: "friend",
      prompt: "Who told you?",
      options: [{ key: "family", label: "Family" }],
      allowFreeText: true,
      metafieldKey: "follow_meta",
    },
  ],
} as unknown as ProfileSurvey;

function setup(overrides: Partial<ProfileSurvey> = {}, extra: Record<string, unknown> = {}) {
  const events: HostedSurveyZpdEvent[] = [];
  const answers: HostedSurveyAnswer[] = [];
  const app = hostedSurveyRoutes({
    signingKey: KEY,
    loadSurvey: async () => ({ ...survey, ...overrides }),
    ...createInMemorySubmissionLedger(() => NOW),
    onZpdEmit: (event) => void events.push(event),
    storeAnswer: (answer) => void answers.push(answer),
    now: () => NOW,
    ...extra,
  });
  const token = (claims: Record<string, unknown> = {}) =>
    mintHostedSurveyToken(KEY, {
      tenantId: "t1",
      surveyKey: "how_heard",
      channel: "hosted_link",
      orderId: "order-secret-1",
      exp: EXP,
      ...claims,
    });
  const submit = (body: Record<string, unknown>, key = "how_heard") =>
    app.request(`/surveys/hosted/${key}/submit`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  return { app, events, answers, token, submit };
}

describe("hosted survey tokens", () => {
  const claims = {
    tenantId: "t1",
    surveyKey: "s",
    channel: "post_review",
    reviewId: "r1",
    exp: EXP,
  } as const;

  it("round trips and generates a jti", () => {
    const token = mintHostedSurveyToken(KEY, claims);
    const result = verifyHostedSurveyToken(KEY, token, NOW);
    expect(result).toMatchObject({ ok: true, claims: { ...claims } });
    expect(result.ok && result.claims.jti).toBeTruthy();
  });

  it("rejects a tampered payload and a tampered signature", () => {
    const [payload, sig] = mintHostedSurveyToken(KEY, claims).split(".") as [string, string];
    const forged = Buffer.from(JSON.stringify({ ...claims, tenantId: "t2", jti: "x" })).toString(
      "base64url",
    );
    expect(verifyHostedSurveyToken(KEY, `${forged}.${sig}`, NOW)).toEqual({
      ok: false,
      reason: "bad_signature",
    });
    expect(verifyHostedSurveyToken(KEY, `${payload}.${"A".repeat(sig.length)}`, NOW)).toEqual({
      ok: false,
      reason: "bad_signature",
    });
  });

  it("rejects expired and malformed tokens", () => {
    const token = mintHostedSurveyToken(KEY, claims);
    expect(verifyHostedSurveyToken(KEY, token, EXP * 1000)).toEqual({
      ok: false,
      reason: "expired",
    });
    expect(verifyHostedSurveyToken(KEY, "garbage", NOW)).toEqual({
      ok: false,
      reason: "malformed",
    });
  });

  it("requires a signing key of at least 32 bytes", () => {
    expect(() => mintHostedSurveyToken("short", claims)).toThrow(/32 bytes/);
  });
});

describe("GET /surveys/hosted/:surveyKey", () => {
  it("returns only the public definition with no-store", async () => {
    const { app, token } = setup();
    const res = await app.request(`/surveys/hosted/how_heard?token=${token()}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const text = await res.text();
    for (const leak of [
      "metafield",
      "couponCode",
      "SAVE10",
      "orderId",
      "order-secret-1",
      "secret_",
    ])
      expect(text).not.toContain(leak);
    expect(JSON.parse(text)).toMatchObject({
      surveyKey: "how_heard",
      channel: "hosted_link",
      questionType: "single_choice",
      allowOther: true,
      followUpQuestions: [{ parentOptionKey: "friend", allowFreeText: true }],
    });
  });

  it("accepts a bearer token", async () => {
    const { app, token } = setup();
    const res = await app.request("/surveys/hosted/how_heard", {
      headers: { authorization: `Bearer ${token()}` },
    });
    expect(res.status).toBe(200);
  });

  it("rejects a token for another survey, an expired token and no token", async () => {
    const { app, token } = setup();
    for (const url of [
      `/surveys/hosted/other?token=${token()}`,
      `/surveys/hosted/how_heard?token=${token({ exp: NOW / 1000 - 1 })}`,
      "/surveys/hosted/how_heard",
    ]) {
      const res = await app.request(url);
      expect(res.status).toBe(401);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
    }
  });

  it("returns 404 for a disabled survey", async () => {
    const { app, token } = setup({ enabled: false });
    expect((await app.request(`/surveys/hosted/how_heard?token=${token()}`)).status).toBe(404);
  });
});

describe("POST /surveys/hosted/:surveyKey/submit", () => {
  it("accepts a single choice with follow-up and incentive, then rejects replay", async () => {
    const { token, submit, events } = setup();
    const t = token({ channel: "post_review", reviewId: "rev-1" });
    const res = await submit({ token: t, selectedOptionKey: "friend" });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(await res.json()).toEqual({
      accepted: true,
      followUp: {
        parentOptionKey: "friend",
        prompt: "Who told you?",
        options: [{ key: "family", label: "Family" }],
        allowFreeText: true,
      },
      incentive: { couponCode: "SAVE10", label: "10% off" },
    });
    expect(events).toEqual([
      {
        type: "convert_survey_submitted",
        tenantId: "t1",
        surveyKey: "how_heard",
        channel: "post_review",
        questionType: "single_choice",
        selectedOptionKeys: ["friend"],
        orderId: "order-secret-1",
        occurredAtIso: "2026-06-01T00:00:00.000Z",
      },
    ]);
    const replay = await submit({ token: t, selectedOptionKey: "friend" });
    expect(replay.status).toBe(409);
    expect(await replay.json()).toEqual({ error: "already_submitted" });
    expect(events).toHaveLength(1);
  });

  it("returns 422 for an invalid option and keeps the token usable", async () => {
    const { token, submit } = setup();
    const t = token();
    expect((await submit({ token: t, selectedOptionKey: "nope" })).status).toBe(422);
    expect((await submit({ token: t, selectedOptionKey: "ad" })).status).toBe(200);
  });

  it("returns 422 for a follow-up key outside the branched question", async () => {
    const { token, submit, events } = setup();
    const t = token();
    const bad = { token: t, selectedOptionKey: "ad", followUp: { optionKey: "family" } };
    expect((await submit(bad)).status).toBe(422);
    const unknown = { token: t, selectedOptionKey: "friend", followUp: { optionKey: "x" } };
    expect((await submit(unknown)).status).toBe(422);
    expect(events).toHaveLength(0);
    expect((await submit({ ...unknown, followUp: { optionKey: "family" } })).status).toBe(200);
  });

  it("rejects a token for a different survey path", async () => {
    const { token, submit } = setup();
    expect((await submit({ token: token(), selectedOptionKey: "ad" }, "other")).status).toBe(401);
  });

  it("validates nps, multi_response and date answers", async () => {
    const nps = setup({ questionType: "nps", options: [] });
    expect((await nps.submit({ token: nps.token(), npsScore: 11 })).status).toBe(422);
    expect((await nps.submit({ token: nps.token(), npsScore: 9 })).status).toBe(200);
    expect(nps.events[0]).toMatchObject({ npsScore: 9, selectedOptionKeys: [] });

    const multi = setup({ questionType: "multi_response", maxSelections: 1 });
    expect(
      (await multi.submit({ token: multi.token(), selectedOptionKeys: ["ad", "friend"] })).status,
    ).toBe(422);
    expect(
      (await multi.submit({ token: multi.token(), selectedOptionKeys: ["ad", "ad"] })).status,
    ).toBe(422);
    expect((await multi.submit({ token: multi.token(), selectedOptionKeys: ["ad"] })).status).toBe(
      200,
    );

    const date = setup({ questionType: "date", options: [] });
    expect((await date.submit({ token: date.token(), date: "2026-02-31" })).status).toBe(422);
    expect((await date.submit({ token: date.token(), date: "2026-02-28" })).status).toBe(200);
  });

  it("drops unsafe free text and never sends free text to ZPD", async () => {
    const { token, submit, events, answers } = setup();
    const res = await submit({
      token: token(),
      selectedOptionKey: "friend",
      freeText: "mail me at jane@example.com",
      followUp: { optionKey: "family", freeText: "my sister, thanks" },
    });
    expect(res.status).toBe(200);
    expect(answers[0]).toMatchObject({
      freeText: null,
      followUpOptionKey: "family",
      followUpFreeText: "my sister, thanks",
    });
    expect(events[0]).toMatchObject({ followUpOptionKey: "family" });
    const emitted = JSON.stringify(events);
    expect(emitted).not.toContain("jane@example.com");
    expect(emitted).not.toContain("my sister");
  });

  it("returns 503 on a storage failure, keeps the token usable and persists the retry", async () => {
    const stored: HostedSurveyAnswer[] = [];
    let storageUp = false;
    const storeAnswer = vi.fn(async (answer: HostedSurveyAnswer) => {
      if (!storageUp) throw new Error("db down");
      stored.push(answer);
    });
    const onError = vi.fn();
    const { token, submit, events } = setup(
      { questionType: "date", options: [] },
      { storeAnswer, onError },
    );
    const t = token();
    const failed = await submit({ token: t, date: "2026-02-28" });
    expect(failed.status).toBe(503);
    const body = await failed.json();
    expect(body).toEqual({ error: "answer_persistence_failed" });
    expect(body).not.toHaveProperty("accepted");
    expect(events).toHaveLength(0);
    expect(onError).toHaveBeenCalledWith("store_answer", expect.any(Error));

    storageUp = true;
    const retry = await submit({ token: t, date: "2026-02-28" });
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ accepted: true });
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ date: "2026-02-28", claims: { jti: expect.any(String) } });
    expect(events).toHaveLength(1);
    expect((await submit({ token: t, date: "2026-02-28" })).status).toBe(409);
  });

  it("accepts a durably stored answer when downstream event emission fails", async () => {
    const onZpdEmit = vi.fn().mockRejectedValue(new Error("down"));
    const onError = vi.fn();
    const { token, submit, answers } = setup({}, { onZpdEmit, onError });
    const t = token();
    const res = await submit({ token: t, selectedOptionKey: "ad" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ accepted: true });
    expect(answers).toHaveLength(1);
    expect(onZpdEmit).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledWith("zpd_emit", expect.any(Error));
    expect((await submit({ token: t, selectedOptionKey: "ad" })).status).toBe(409);
  });
});
