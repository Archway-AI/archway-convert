// Run from the admin package after building Next.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { computeProfileDigest } from "@archwayai/convert-config";
import next from "next";
import { chromium } from "playwright";
import { sample } from "../src/sample.ts";

const tenantId = "2addbd77-1599-4bd3-953b-24a2e136b818";
const digest = computeProfileDigest(sample);
const checkout = sample.experiments[0];
const experiments = [
  {
    experimentKey: checkout.key,
    name: checkout.name,
    surface: checkout.surface,
    status: "running",
    controlVariantKey: "control_holdout",
    treatmentVariantKey: "treatment",
    controlExposures: 296,
    controlConversions: 42,
    treatmentExposures: 305,
    treatmentConversions: 58,
    expectedWeights: [50, 50],
    controlRatePct: 14.2,
    treatmentRatePct: 19,
    liftPp: 4.8,
    ciLowPp: 1.1,
    ciHighPp: 8.7,
    pValue: 0.02,
    srmPValue: 0.6,
    srmWarning: false,
    bayesianWinProbability: 0.982,
    guardrailsPassed: true,
    guardrailReasons: [],
    significant: true,
    statusLabel: "Significant",
    aovLiftCents: 325,
    aovPValue: 0.04,
  },
];

process.env.CONVERT_API_URL = "https://reports.example";
process.env.CONVERT_TENANT_ID = tenantId;
const original = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input.url ?? input);
  if (url.origin !== process.env.CONVERT_API_URL) return original(input, init);
  if (url.pathname === "/v1/config/export")
    return Response.json({ tenantId, profile: sample, digest, version: 5 });
  if (url.pathname === "/v1/analytics/overview")
    return Response.json({
      tenantId,
      days: 30,
      currencyCode: "USD",
      activeExperimentsCount: 1,
      configVersion: 5,
      configDigest: digest,
      incrementalRevenueCents: 75520,
      surveyImpressions: 0,
      surveyResponses: 0,
      surveyResponseRate: null,
      experiments,
    });
  throw Error("Unexpected fixture route");
};

const app = next({ dev: false });
await app.prepare();
const server = createServer(app.getRequestHandler()).listen(0, "127.0.0.1");
await once(server, "listening");
const origin = "http://127.0.0.1:" + server.address().port;
process.env.CONVERT_ADMIN_ORIGIN = origin;
const browser = await chromium.launch();
try {
  for (const width of [1440, 390])
    await test("review the draft blocking promotion at " + width, async () => {
      const page = await browser.newPage({
        viewport: { width, height: 844 },
        extraHTTPHeaders: { authorization: "Bearer fixture" },
      });
      try {
        await page.goto(origin + "/experiments/" + checkout.key);
        await page.getByRole("textbox", { name: "Name", exact: true }).fill("Winter pairings");
        await page.getByRole("button", { name: "Save draft" }).click();
        await page.getByText("Saved to your draft", { exact: true }).waitFor();
        await page.goto(origin + "/experiments");
        const notice = page.getByRole("status").filter({
          hasText: "Publish or remove the Winter pairings draft before promoting.",
        });
        await notice.getByRole("button", { name: "Review changes" }).click();
        const review = page.getByRole("dialog", { name: "Review changes" });
        await review.getByText("All checks passed", { exact: true }).waitFor();
        const plan = await review.innerText();
        assert.ok(plan.includes(checkout.name), plan);
        assert.ok(plan.includes("Winter pairings"), plan);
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
