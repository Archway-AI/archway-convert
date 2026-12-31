// Run from the admin package after building Next.
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import assert from "node:assert/strict";
import { computeProfileDigest } from "@archwayai/convert-config";
import { sample } from "../src/sample.ts";
import next from "next";
import { chromium } from "playwright";

const tenantId = "2addbd77-1599-4bd3-953b-24a2e136b818";
const report = {
  tenantId,
  days: 30,
  surveys: [
    {
      questionType: "single_choice",
      medianSubmitDeltaMs: null,
      surveyKey: "first",
      prompt: "Where did you find us?",
      slot: "top",
      enabled: true,
      impressions: 40,
      responses: 9,
      responseRatePct: 22.5,
      clarificationsCount: 4,
      options: [
        {
          attributedRevenueCents: 0,
          key: "radio",
          label: "Radio",
          count: 3,
          sharePct: 100 / 3,
          clarificationsCount: 2,
        },
      ],
    },
  ],
};

process.env.CONVERT_API_URL = "https://reports.example";
process.env.CONVERT_TENANT_ID = tenantId;
const original = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input.url ?? input);
  if (url.origin !== process.env.CONVERT_API_URL) return original(input, init);
  if (new Headers(init?.headers).get("authorization")?.endsWith("report-down")) {
    if (url.pathname === "/v1/surveys/summary") return new Response(null, { status: 503 });
    if (url.pathname === "/v1/config/export")
      return Response.json({
        tenantId,
        version: 5,
        profile: sample,
        digest: computeProfileDigest(sample),
      });
  }
  if (url.pathname === "/v1/surveys/summary") return Response.json(report);
  if (url.pathname === "/v1/config/export")
    return new Headers(init?.headers).get("authorization")?.endsWith("refused")
      ? new Response(null, { status: 503 })
      : Response.json({ tenantId, version: 5, profile: {} });
  throw Error("Unexpected fixture route");
};
const app = next({ dev: false });
await app.prepare();
const server = createServer(app.getRequestHandler()).listen(0, "127.0.0.1");
await once(server, "listening");
const browser = await chromium.launch();
try {
  await test("editable surveys offer one retry when reports are unavailable", async () => {
    const page = await browser.newPage({
      extraHTTPHeaders: { authorization: "Bearer fixture-report-down" },
    });
    try {
      await page.goto("http://127.0.0.1:" + server.address().port + "/surveys");
      const notice = page.getByRole("alert").filter({ hasText: "Survey reports could not load" });
      const text = await notice.innerText({ timeout: 5000 });
      assert.match(text, /The Convert service is temporarily unavailable\./);
      assert.equal(await notice.getByRole("link", { name: "Try again" }).count(), 1);
      assert.equal(text.match(/Try again/g)?.length, 1);
      assert.ok(await page.locator('a[href*="edit="]').count());
    } finally {
      await page.close();
    }
  });

  for (const state of ["refused", "invalid"])
    await test("read-only survey with " + state + " settings", async () => {
      const page = await browser.newPage({
        extraHTTPHeaders: { authorization: "Bearer fixture-" + state },
      });
      try {
        await page.goto("http://127.0.0.1:" + server.address().port + "/surveys");
        await page
          .waitForFunction(
            () =>
              document.body.innerText.includes("Radio") ||
              document.body.innerText.includes("Could not load this page"),
            null,
            { timeout: 5000 },
          )
          .catch(() => {});
        const body = await page.locator("body").innerText();
        for (const phrase of [
          "Where did you find us?",
          "Radio",
          "Editing is unavailable",
          "Try again",
        ])
          assert.ok(body.includes(phrase), body);
        assert.equal(await page.locator('a[href*="edit="],a[href*="new="]').count(), 0);
      } finally {
        await page.close();
      }
    });
} finally {
  await browser.close();
  server.close();
  await app.close();
  globalThis.fetch = original;
}
