import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { canonicalCompactJson } from "../src/envelope-v1.ts";
import { verifyHostPortability } from "../src/dual-host-check.ts";
import { resolveProfileOverlay } from "../src/overlays.ts";
import type { HostBinding } from "../src/schema.ts";

const ROOT = resolve(import.meta.dirname, "../../..");
const readJson = (path: string): Record<string, unknown> =>
  JSON.parse(readFileSync(resolve(ROOT, path), "utf8")) as Record<string, unknown>;

const PILOT = readJson("examples/merchant-pilot.convert-profile.json");
const COMMERCE_OVERLAY = readJson("agent-pack/convert/overlays/commerce-migration.example.json");

const COMMERCE_HOST: HostBinding = {
  adapter: "commerce",
  deployment: "archway-commerce",
  shopDomain: "shop.pilot-storybook.example",
  apiVersion: "2026-10",
  scopes: ["read_orders", "read_products", "write_orders"],
  secretSlotRef: "doppler:client-pilot-example/commerce:ARCHWAY_COMMERCE_ADMIN_TOKEN",
  webhookSecretSlotRef: "doppler:client-pilot-example/commerce:ARCHWAY_COMMERCE_WEBHOOK_HMAC",
};

function verified(profile: unknown, host: unknown) {
  const report = verifyHostPortability(profile, host);
  if (!report.valid) throw new Error(report.errors.join("\n"));
  return report;
}

describe("verifyHostPortability: Shopify -> Commerce", () => {
  const report = verified(PILOT, COMMERCE_HOST);

  it("proves zero drift outside host", () => {
    expect(report.ok).toBe(true);
    expect(report.lossless).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.nonHostChanges).toEqual([]);
    expect(report.preservedDomains).toEqual([
      "blocks",
      "experiments",
      "landingPages",
      "promoPlacements",
      "rulesets",
      "surveys",
    ]);
    expect(report.plan.changes.map((c) => c.domain)).toEqual(["host"]);
    expect(report.plan.summary).toMatchObject({ added: 0, removed: 0, updated: 1 });
    expect(report.sourceAdapter).toBe("shopify");
    expect(report.targetAdapter).toBe("commerce");
    expect(report.sourceDigest).not.toBe(report.targetDigest);
  });

  it("preserves every non-host section of the profile and the envelope byte for byte", () => {
    const { host: _a, ...source } = PILOT;
    const { host: _b, ...target } = report.profile;
    expect(canonicalCompactJson(target)).toBe(canonicalCompactJson(source));
    expect(report.envelopeV1.resources.host).toMatchObject({
      adapter: "commerce",
      secret_slot_ref: { $secretRef: COMMERCE_HOST.secretSlotRef },
    });
  });

  it("flags Shopify GIDs that need catalog mapping and Shopify-only host fields", () => {
    const gids = report.findings.filter((f) => f.code === "shopify_gid_requires_catalog_mapping");
    expect(gids.length).toBeGreaterThan(0);
    expect(
      gids.every((f) => f.value?.startsWith("gid://shopify/") && f.severity === "warning"),
    ).toBe(true);
    expect(gids.map((f) => f.path)).toContain("$.blocks[0].variantId");
    expect(gids.some((f) => f.value === "gid://shopify/SellingPlan/5000001")).toBe(true);
    expect(report.findings.some((f) => f.path.startsWith("$.host"))).toBe(false);
  });

  it("reports findings deterministically", () => {
    const again = verified(structuredClone(PILOT), structuredClone(COMMERCE_HOST));
    expect(JSON.stringify(again)).toBe(JSON.stringify(report));
  });
});

describe("verifyHostPortability: other directions and findings", () => {
  it("round-trips Commerce -> Shopify back to the original digest", () => {
    const toCommerce = verified(PILOT, COMMERCE_HOST);
    const back = verified(toCommerce.profile, PILOT["host"]);
    expect(back.ok).toBe(true);
    expect(back.targetDigest).toBe(toCommerce.sourceDigest);
    expect(back.findings.filter((f) => f.code === "shopify_gid_requires_catalog_mapping")).toEqual(
      [],
    );
  });

  it("matches the commerce-migration example overlay", () => {
    const compiled = resolveProfileOverlay(PILOT, COMMERCE_OVERLAY);
    if (!compiled.ok) throw new Error(compiled.errors.join("\n"));
    const report = verified(PILOT, compiled.profile.host);
    expect(report.ok).toBe(true);
    expect(report.targetDigest).toBe(compiled.digest);
    expect(report.plan.changes[0]?.changedFields).toEqual([
      "adapter",
      "checkoutBlockProviderId",
      "deployment",
      "secretSlotRef",
      "shopDomain",
      "shopId",
      "webhookSecretSlotRef",
    ]);
  });

  it("flags Archway GIDs bound for Shopify, extension-target slots and reused secret slots", () => {
    const profile = structuredClone(PILOT) as { blocks: Array<Record<string, unknown>> };
    profile.blocks[0]!["variantId"] = "gid://archway/ProductVariant/42";
    profile.blocks[1]!["slot"] = "purchase.checkout.block.render";
    const commerce = verified(profile, {
      ...COMMERCE_HOST,
      checkoutBlockProviderId: "archway_convert_checkout_provider",
      secretSlotRef: (PILOT["host"] as HostBinding).secretSlotRef,
    });
    const codes = commerce.findings.map((f) => `${f.code}@${f.path}`);
    // Paths index the canonical profile, where blocks sort by surface and slot.
    const slot = commerce.findings.find((f) => f.code === "shopify_extension_target_slot");
    expect(slot?.value).toBe("purchase.checkout.block.render");
    expect(slot?.path).toMatch(/^\$\.blocks\[\d+\]\.slot$/);
    expect(codes).toContain("shopify_only_host_field@$.host.checkoutBlockProviderId");
    expect(codes).toContain("secret_slot_reused_across_hosts@$.host.secretSlotRef");
    expect(commerce.ok).toBe(true);

    const shopify = verified(commerce.profile, { adapter: "shopify", deployment: "shopify" });
    const shopifyCodes = shopify.findings.map((f) => `${f.code}@${f.path}`);
    expect(shopifyCodes).toContain("archway_gid_requires_shopify_mapping@$.blocks[0].variantId");
    expect(shopifyCodes).toContain("shopify_host_missing_shop_domain@$.host.shopDomain");
  });

  it("refuses an invalid target host or profile", () => {
    const bad = verifyHostPortability(PILOT, { adapter: "shopify", deployment: "commerce" });
    expect(bad.valid).toBe(false);
    expect(bad.errors.join("\n")).toMatch(/targetHost\.deployment: shopify adapter requires/);
    const secret = verifyHostPortability(PILOT, {
      ...COMMERCE_HOST,
      secretSlotRef: "shpat_0123456789abcdef0123456789",
    });
    expect(secret.valid).toBe(false);
    expect(verifyHostPortability({ ...PILOT, host: undefined }, COMMERCE_HOST).errors[0]).toMatch(
      /^profile: /,
    );
  });
});
