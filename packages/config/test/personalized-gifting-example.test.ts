import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { diagnoseProfileBindings } from "../../rules-engine/src/binding-diagnostics.ts";
import { computeProfileDigest, serializeCanonicalProfile } from "../src/canonical.ts";
import {
  parseConvertProfile,
  scanForSecretsOrPii,
  type ConvertProfile,
  type ProfileBlock,
} from "../src/schema.ts";

const raw = readFileSync(
  resolve(import.meta.dirname, "../../../examples/personalized-gifting.convert-profile.json"),
  "utf8",
);

function parse(text: string): ConvertProfile {
  const parsed = parseConvertProfile(JSON.parse(text) as unknown);
  expect(parsed.ok, parsed.ok ? "" : parsed.errors.join("\n")).toBe(true);
  if (!parsed.ok) throw new Error("profile did not parse");
  return parsed.value;
}

function byType<T extends ProfileBlock["blockType"]>(profile: ConvertProfile, type: T) {
  return profile.blocks.filter(
    (block): block is Extract<ProfileBlock, { blockType: T }> => block.blockType === type,
  );
}

describe("examples/personalized-gifting.convert-profile.json", () => {
  it("parses, carries no secrets or PII, and is byte-identical canonical JSON", () => {
    expect(scanForSecretsOrPii(JSON.parse(raw))).toEqual([]);
    const profile = parse(raw);
    expect(serializeCanonicalProfile(profile)).toBe(raw);
    expect(computeProfileDigest(parse(serializeCanonicalProfile(profile)))).toBe(
      computeProfileDigest(profile),
    );
  });

  it("has no binding diagnostics", () => {
    expect(diagnoseProfileBindings(parse(raw))).toEqual([]);
  });

  it("covers every part of the gifting pack", () => {
    const profile = parse(raw);
    const [bar] = byType(profile, "smart_cart_progress_bar");
    expect(bar?.tiers.map((t) => t.rewardType)).toEqual([
      "free_shipping",
      "percent_discount",
      "free_gift",
    ]);

    const [companion] = byType(profile, "smart_cart_cross_sell");
    expect(companion?.attributeBinding).toMatchObject({
      mode: "inherit_from_cart",
      requiredKeys: ["Engraving", "FontStyle"],
      missingPolicy: "launch_configurator",
    });

    expect(byType(profile, "smart_cart_addon")[0]).toMatchObject({
      autoRemoveOrphan: true,
      requiredTags: ["personalizable"],
    });

    const steps = byType(profile, "post_purchase_funnel")[0]?.steps ?? [];
    expect(steps.length).toBeGreaterThan(0);
    for (const step of steps) expect(step.attributeBinding?.mode ?? "static").toBe("static");

    const [survey] = profile.surveys;
    // Canonical form omits questionType because single_choice is the default.
    expect(survey?.questionType ?? "single_choice").toBe("single_choice");
    expect(survey?.followUpQuestions?.[0]?.parentOptionKey).toBe("wedding");
    expect(profile.experiments[0]?.variants.some((variant) => variant.isHoldout)).toBe(true);
  });

  it("would flag a configurator offer moved onto checkout", () => {
    const profile = parse(raw);
    const [companion] = byType(profile, "smart_cart_cross_sell");
    const broken = {
      ...profile,
      blocks: profile.blocks.map((block) =>
        block.blockType === "upsell_offer" && block.surface === "checkout"
          ? { ...block, attributeBinding: companion?.attributeBinding }
          : block,
      ),
    };
    expect(diagnoseProfileBindings(broken).map((d) => d.code)).toEqual([
      "configurator_on_locked_surface",
      "unbound_configurator_flow",
    ]);
  });
});
