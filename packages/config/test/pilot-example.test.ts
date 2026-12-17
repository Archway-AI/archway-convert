import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { provisionTenant } from "@archwayai/convert-db";
import {
  assignExperimentBucket,
  evaluateRuleset,
  type EvaluationContext,
  type Ruleset,
} from "@archwayai/convert-rules-engine";
import { createTestDb, type TestDb } from "../../db/test/support/db.ts";
import { serializeCanonicalProfile } from "../src/canonical.ts";
import { parseConvertProfile } from "../src/schema.ts";
import { applyProfile, exportProfile } from "../src/service.ts";

const PILOT_PROFILE_PATH = resolve(
  import.meta.dirname,
  "../../../examples/magic-story-pilot.convert-profile.json",
);

describe("examples/magic-story-pilot.convert-profile.json end-to-end verification", () => {
  let db: TestDb;
  let tenantId: string;

  beforeAll(async () => {
    db = await createTestDb();
    const tenant = await provisionTenant(db.pool, {
      tenantKey: "shop:shopify:shopify:100000001",
      host: "shopify",
      deployment: "shopify",
      shopId: "100000001",
      displayName: "Pilot Example Store",
    });
    tenantId = tenant.tenantId;
  });

  afterAll(async () => {
    await db.drop();
  });

  it("validates cleanly, is already byte-identical canonical JSON, and executes all pilot rules & experiments", () => {
    const raw = readFileSync(PILOT_PROFILE_PATH, "utf8");
    const parsed = parseConvertProfile(JSON.parse(raw) as unknown);
    expect(parsed.ok, parsed.ok ? "" : parsed.errors.join("\n")).toBe(true);
    if (!parsed.ok) return;

    // Checked-in example file stays strictly canonical.
    expect(serializeCanonicalProfile(parsed.value)).toBe(raw);

    const ctx: EvaluationContext = {
      cart: {
        currencyCode: "USD",
        subtotalCents: 3900,
        lines: [
          {
            lineId: "l1",
            productId: "gid://shopify/Product/2001",
            variantId: "gid://shopify/ProductVariant/1000000002",
            quantity: 1,
            unitPriceCents: 3900,
            tags: ["softcover", "personalized"],
            attributes: [{ key: "Character", value: "Leo" }],
          },
        ],
      },
      countryCode: "US",
      copurchaseEdges: [
        {
          sourceProductId: "gid://shopify/Product/2001",
          targetProductId: "gid://shopify/Product/2004",
          targetVariantId: "gid://shopify/ProductVariant/1000000004",
          cooccurrenceCount: 180,
          support: 0.15,
          confidence: 0.42,
          lift: 2.6,
        },
      ],
    };

    const giftWrapRs = parsed.value.rulesets.find((r) => r.id === "rs_cart_gift_wrap")!;
    const giftRes = evaluateRuleset(giftWrapRs as Ruleset, ctx);
    expect(giftRes.candidates.map((c) => c.variantId)).toEqual([
      "gid://shopify/ProductVariant/1000000001",
    ]);
    expect(giftRes.candidates[0]?.customAttributes).toEqual([{ key: "_gift_wrap", value: "true" }]);

    const upgradeRs = parsed.value.rulesets.find((r) => r.id === "rs_checkout_hardcover_upgrade")!;
    const upgradeRes = evaluateRuleset(upgradeRs as Ruleset, ctx);
    expect(upgradeRes.candidates[0]?.variantId).toBe("gid://shopify/ProductVariant/1000000003");
    expect(upgradeRes.candidates[0]?.priceDeltaCents).toBe(1000);

    const tyRs = parsed.value.rulesets.find((r) => r.id === "rs_thank_you_monetize")!;
    const tyRes = evaluateRuleset(tyRs as Ruleset, ctx);
    expect(tyRes.candidates[0]?.variantId).toBe("gid://shopify/ProductVariant/1000000004");

    const exp = parsed.value.experiments.find((e) => e.key === "exp_thank_you_monetize_v1")!;
    const bucketed = assignExperimentBucket({
      tenantSecret: "pilot-example-test-hmac-key",
      tenantId,
      subjectToken: "cart_pilot_sample_001",
      experiment: {
        experimentId: exp.key,
        status: exp.status,
        variants: exp.variants,
        winnerVariantKey: exp.winnerVariantKey,
      },
    });
    expect(bucketed.assigned).toBe(true);
  });

  it("applies cleanly to PostgreSQL 18 and round-trips export -> apply as an idempotent no-op", async () => {
    const raw = JSON.parse(readFileSync(PILOT_PROFILE_PATH, "utf8")) as unknown;
    const applied = await applyProfile(db.pool, tenantId, raw, {
      expectedVersion: 0,
      actor: "pilot-smoke-test",
    });
    expect(applied.applied).toBe(true);
    expect(applied.version).toBe(1);

    const exported = await exportProfile(db.pool, tenantId);
    const reapplied = await applyProfile(db.pool, tenantId, exported.profile, {
      expectedVersion: 1,
      expectedDigest: exported.digest,
      actor: "pilot-smoke-test",
    });
    expect(reapplied.applied).toBe(false);
    expect(reapplied.noOp).toBe(true);
  });
});
