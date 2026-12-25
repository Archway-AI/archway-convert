import { describe, expect, it } from "vitest";
import {
  AST_PATCH_SCHEMA_VERSION,
  BRAND_KIT_MODES,
  BRAND_KIT_SCHEMA_VERSION,
  DEFAULT_BRAND_KIT,
  DEFAULT_COPY_EDITABLE_PROPS,
  PAGE_DOCUMENT_SCHEMA_VERSION,
  applyPageAstPatch,
  brandKitCssVars,
  buildConvertStarterManifest,
  buildSelectModeTarget,
  compileBrandKitCss,
  contrastRatio,
  lintPageAstDocument,
  pageBlockAttributes,
  pageSectionAttributes,
  parseSampledThemeBrandKit,
  parseSignifierAttributes,
  predicatesContradict,
  renderPageAstToHtml,
  validateBrandKitContrast,
  validatePageAstTransition,
  type ArchwayBrandKitV1,
  type ArchwayPageDocumentV1,
} from "../src/index.ts";

function makeBasePage(): ArchwayPageDocumentV1 {
  return {
    schemaVersion: PAGE_DOCUMENT_SCHEMA_VERSION,
    pageKey: "lp_summer_drop",
    slug: "summer-drop",
    pageKind: "landing_page",
    seo: {
      title: "Summer Collection Drop",
      description: "Limited release bundles crafted for everyday durability.",
    },
    sections: [
      {
        sectionId: "sec_hero",
        role: "hero",
        slot: "above_fold",
        componentType: "archway.hero_split@1",
        variant: "editorial",
        props: {
          headline: "Built for Bright Days",
          subheadline: "Lightweight gear engineered for comfort.",
          ctaLabel: "Shop Now",
          ctaHref: "/collections/summer",
          imageUrl: "https://cdn.example.com/hero.jpg",
          imageAlt: "Summer collection flatlay",
          offerSlotKey: "hero_offer",
        },
        blocks: [
          {
            blockId: "blk_hero_cta",
            role: "cta_banner",
            componentType: "ui.button@1",
            variant: "primary",
            props: { label: "Claim Bundle", href: "/cart" },
            offerSlotKey: "hero_offer",
          },
        ],
      },
      {
        sectionId: "sec_value",
        role: "value_props",
        slot: "main",
        componentType: "archway.value_props@1",
        variant: "grid_3",
        props: {
          heading: "Why Shoppers Switch",
          items: [
            { title: "Fast Delivery", body: "Ships within 24 hours." },
            { title: "30-Day Guarantee", body: "Hassle-free returns." },
          ],
        },
      },
      {
        sectionId: "sec_footer",
        role: "footer",
        slot: "footer",
        componentType: "archway.footer@1",
        variant: "compact",
        props: { copyright: "2026 Example Store" },
        lock: { mode: "locked", reason: "Compliance footer" },
      },
    ],
  };
}

describe("buildConvertStarterManifest", () => {
  it("builds archway-component-manifest/1 with all 12 Tier 1 presets and 8 Tier 2 primitives", () => {
    const manifest = buildConvertStarterManifest("shop_123");
    expect(manifest.schemaVersion).toBe("archway-component-manifest/1");
    expect(manifest.shopId).toBe("shop_123");
    expect(manifest.themeAdapter).toBe("archway_commerce_react");
    expect(manifest.brandKit).toEqual(DEFAULT_BRAND_KIT);

    const types = new Set(manifest.components.map((c) => c.componentType));
    for (const expectedTier1 of [
      "archway.hero_split@1",
      "archway.value_props@1",
      "archway.social_proof@1",
      "archway.quantity_breaks@1",
      "archway.bundle_builder@1",
      "archway.comparison_table@1",
      "archway.editorial_mdx@1",
      "archway.faq_accordion@1",
      "archway.lead_capture@1",
      "archway.trust_bar@1",
      "archway.cta_banner@1",
      "archway.footer@1",
    ]) {
      expect(types.has(expectedTier1), expectedTier1).toBe(true);
      expect(manifest.components.find((c) => c.componentType === expectedTier1)?.tier).toBe(1);
    }
    for (const expectedTier2 of [
      "layout.stack@1",
      "layout.grid@1",
      "layout.split@1",
      "ui.card@1",
      "ui.media@1",
      "ui.richtext@1",
      "ui.button@1",
      "ui.badge@1",
    ]) {
      expect(types.has(expectedTier2), expectedTier2).toBe(true);
      expect(manifest.components.find((c) => c.componentType === expectedTier2)?.tier).toBe(2);
    }
    expect(manifest.components).toHaveLength(20);
    for (const entry of manifest.components) {
      expect(entry.propsSchema.additionalProperties).toBe(false);
    }
  });

  it("applies custom brandKit and rejects invalid shopId", () => {
    const custom: ArchwayBrandKitV1 = {
      ...DEFAULT_BRAND_KIT,
      colors: { ...DEFAULT_BRAND_KIT.colors, accent: "#0f766e" },
    };
    const manifest = buildConvertStarterManifest("shop_custom", custom);
    expect(manifest.brandKit.colors.accent).toBe("#0f766e");
    expect(() => buildConvertStarterManifest("   ")).toThrow(RangeError);
  });
});

describe("applyPageAstPatch (all 10 ops, locks, CAS & prototype guards)", () => {
  it("applies all 10 patch operations immutably with deterministic diff and contentSha256", () => {
    const original = makeBasePage();
    const snapshotBefore = structuredClone(original);

    const res = applyPageAstPatch(
      original,
      {
        schemaVersion: AST_PATCH_SCHEMA_VERSION,
        expectedRevision: 3,
        ops: [
          {
            op: "insert_section",
            afterRole: "hero",
            section: {
              sectionId: "sec_trust",
              role: "trust_bar",
              slot: "main",
              componentType: "archway.trust_bar@1",
              variant: "strip",
              props: { items: [{ label: "Free Shipping" }] },
            },
          },
          {
            op: "update_section",
            sectionId: "sec_hero",
            propsPatch: { headline: "Summer Essentials" },
            variant: "bold",
            styleOverrides: { bg: "#ffffff", fg: "#111827" },
            showIf: { field: "utm.source", op: "eq", value: "meta" },
          },
          {
            op: "insert_block",
            sectionId: "sec_hero",
            afterBlockId: "blk_hero_cta",
            block: {
              blockId: "blk_badge",
              role: "announcement",
              componentType: "ui.badge@1",
              variant: "accent",
              props: { label: "New" },
            },
          },
          {
            op: "update_block",
            sectionId: "sec_hero",
            blockId: "blk_badge",
            propsPatch: { label: "Best Seller" },
          },
          {
            op: "swap_component",
            targetId: "sec_value",
            componentType: "archway.social_proof@1",
            variant: "cards",
            props: { heading: "Loved by 10,000+ Customers", rating: 4.9, reviewCount: 1200 },
          },
          {
            op: "move_section",
            sectionId: "sec_trust",
            afterSectionId: "sec_value",
          },
          {
            op: "bind_universal_ref",
            targetId: "sec_trust",
            sharedId: "mod_trust_bar",
            versionId: "v2",
          },
          {
            op: "detach_universal_ref",
            targetId: "sec_trust",
          },
          {
            op: "set_experiment_variant",
            sectionId: "sec_hero",
            experimentKey: "exp_hero_copy",
            variantKey: "treatment_a",
            propsPatch: { headline: "Built to Move" },
          },
          {
            op: "delete_node",
            targetId: "blk_badge",
          },
        ],
      },
      { currentRevision: 3 },
    );

    expect(original).toEqual(snapshotBefore);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.nextRevision).toBe(4);
    expect(res.contentSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(res.diff.length).toBeGreaterThanOrEqual(10);
    expect(res.document.sections.map((s) => s.sectionId)).toEqual([
      "sec_hero",
      "sec_value",
      "sec_trust",
      "sec_footer",
    ]);
    expect(res.document.sections[0]!.experimentKey).toBe("exp_hero_copy");
    expect(res.document.sections[0]!.variants).toHaveLength(1);
    expect(res.document.sections[0]!.blocks?.map((b) => b.blockId)).toEqual(["blk_hero_cta"]);
    expect(res.document.sections[2]!.universalRef).toBeUndefined();
  });

  it("enforces locked, copy_only (including inherited section lock and non-clobbering variant merge), and style_locked", () => {
    const doc = makeBasePage();
    doc.sections[0] = {
      ...doc.sections[0]!,
      experimentKey: "exp_hero",
      variants: [
        {
          variantKey: "v1",
          showIf: { field: "country", op: "eq", value: "US" },
          componentType: "archway.hero_split@1",
          propsPatch: { headline: "Old US Headline", ctaHref: "/us-bundle" },
        },
      ],
      lock: { mode: "copy_only", editableProps: ["headline", "label"], reason: "Brand locked" },
    };
    doc.sections[1] = {
      ...doc.sections[1]!,
      lock: { mode: "style_locked", reason: "Design locked" },
    };

    // locked section blocks update and delete
    const lockedUpdate = applyPageAstPatch(doc, {
      schemaVersion: AST_PATCH_SCHEMA_VERSION,
      ops: [{ op: "update_section", sectionId: "sec_footer", propsPatch: { copyright: "New" } }],
    });
    expect(lockedUpdate.ok).toBe(false);
    if (!lockedUpdate.ok) expect(lockedUpdate.errors[0]?.code).toBe("lock_violation");

    const lockedDelete = applyPageAstPatch(doc, {
      schemaVersion: AST_PATCH_SCHEMA_VERSION,
      ops: [{ op: "delete_node", targetId: "sec_footer" }],
    });
    expect(lockedDelete.ok).toBe(false);
    if (!lockedDelete.ok) expect(lockedDelete.errors[0]?.code).toBe("lock_violation");

    // copy_only section allows editable prop, blocks non-editable prop & variant/styleOverrides
    const copyAllowed = applyPageAstPatch(doc, {
      schemaVersion: AST_PATCH_SCHEMA_VERSION,
      ops: [
        { op: "update_section", sectionId: "sec_hero", propsPatch: { headline: "Fresh Copy" } },
      ],
    });
    expect(copyAllowed.ok).toBe(true);

    const copyBlockedProp = applyPageAstPatch(doc, {
      schemaVersion: AST_PATCH_SCHEMA_VERSION,
      ops: [{ op: "update_section", sectionId: "sec_hero", propsPatch: { ctaHref: "/other" } }],
    });
    expect(copyBlockedProp.ok).toBe(false);
    if (!copyBlockedProp.ok) expect(copyBlockedProp.errors[0]?.lockMode).toBe("copy_only");

    // Inherited copy_only lock on child block blocks href update, allows label update
    const inheritedBlockBlocked = applyPageAstPatch(doc, {
      schemaVersion: AST_PATCH_SCHEMA_VERSION,
      ops: [
        {
          op: "update_block",
          sectionId: "sec_hero",
          blockId: "blk_hero_cta",
          propsPatch: { href: "/evil" },
        },
      ],
    });
    expect(inheritedBlockBlocked.ok).toBe(false);
    if (!inheritedBlockBlocked.ok)
      expect(inheritedBlockBlocked.errors[0]?.code).toBe("lock_violation");

    const inheritedBlockAllowed = applyPageAstPatch(doc, {
      schemaVersion: AST_PATCH_SCHEMA_VERSION,
      ops: [
        {
          op: "update_block",
          sectionId: "sec_hero",
          blockId: "blk_hero_cta",
          propsPatch: { label: "Get Bundle" },
        },
      ],
    });
    expect(inheritedBlockAllowed.ok).toBe(true);

    // Non-clobbering variant merge under copy_only preserves showIf, componentType, and untouched propsPatch keys
    const mergedVariant = applyPageAstPatch(doc, {
      schemaVersion: AST_PATCH_SCHEMA_VERSION,
      ops: [
        {
          op: "set_experiment_variant",
          sectionId: "sec_hero",
          experimentKey: "exp_hero",
          variantKey: "v1",
          propsPatch: { headline: "New US Headline" },
        },
      ],
    });
    expect(mergedVariant.ok).toBe(true);
    if (mergedVariant.ok) {
      const v1 = mergedVariant.document.sections[0]!.variants![0]!;
      expect(v1.showIf).toEqual({ field: "country", op: "eq", value: "US" });
      expect(v1.componentType).toBe("archway.hero_split@1");
      expect(v1.propsPatch).toEqual({ headline: "New US Headline", ctaHref: "/us-bundle" });
    }

    // Default copy_only allowlist must NOT permit swapping offerSlotKey
    expect(DEFAULT_COPY_EDITABLE_PROPS).not.toContain("offerSlotKey");
    const defaultCopyDoc = makeBasePage();
    defaultCopyDoc.sections[0] = {
      ...defaultCopyDoc.sections[0]!,
      lock: { mode: "copy_only", reason: "Default copy only" },
    };
    const swapOfferBlocked = applyPageAstPatch(defaultCopyDoc, {
      schemaVersion: AST_PATCH_SCHEMA_VERSION,
      ops: [
        {
          op: "update_section",
          sectionId: "sec_hero",
          propsPatch: { offerSlotKey: "other_offer" },
        },
      ],
    });
    expect(swapOfferBlocked.ok).toBe(false);
    if (!swapOfferBlocked.ok) {
      expect(swapOfferBlocked.errors[0]?.code).toBe("lock_violation");
      expect(swapOfferBlocked.errors[0]?.lockMode).toBe("copy_only");
    }

    // style_locked blocks styleOverrides, variant, delete_node, insert_block, and universalRef bindings
    const styleBlocked = applyPageAstPatch(doc, {
      schemaVersion: AST_PATCH_SCHEMA_VERSION,
      ops: [{ op: "update_section", sectionId: "sec_value", styleOverrides: { bg: "#000000" } }],
    });
    expect(styleBlocked.ok).toBe(false);
    if (!styleBlocked.ok) expect(styleBlocked.errors[0]?.lockMode).toBe("style_locked");

    // Delete + reinsert bypass on style_locked section is blocked
    const styleDeleteReinsertSection = applyPageAstPatch(doc, {
      schemaVersion: AST_PATCH_SCHEMA_VERSION,
      ops: [
        { op: "delete_node", targetId: "sec_value" },
        {
          op: "insert_section",
          afterSectionId: "sec_hero",
          section: {
            sectionId: "sec_value",
            role: "social_proof",
            slot: "main",
            componentType: "archway.social_proof@1",
            variant: "cards",
            styleOverrides: { bg: "#000000", surface: "#000000", fg: "#ffffff" },
            props: { heading: "Restyled" },
          },
        },
      ],
    });
    expect(styleDeleteReinsertSection.ok).toBe(false);
    if (!styleDeleteReinsertSection.ok) {
      expect(styleDeleteReinsertSection.errors[0]?.code).toBe("lock_violation");
      expect(styleDeleteReinsertSection.errors[0]?.lockMode).toBe("style_locked");
    }

    // Delete + reinsert bypass on a style_locked block is blocked
    const styleBlockDoc = makeBasePage();
    styleBlockDoc.sections[0] = {
      ...styleBlockDoc.sections[0]!,
      blocks: [
        {
          ...styleBlockDoc.sections[0]!.blocks![0]!,
          lock: { mode: "style_locked", reason: "CTA button style locked" },
        },
      ],
    };
    const styleDeleteReinsertBlock = applyPageAstPatch(styleBlockDoc, {
      schemaVersion: AST_PATCH_SCHEMA_VERSION,
      ops: [
        { op: "delete_node", targetId: "blk_hero_cta" },
        {
          op: "insert_block",
          sectionId: "sec_hero",
          block: {
            blockId: "blk_hero_cta",
            role: "cta_banner",
            componentType: "ui.button@1",
            variant: "ghost",
            props: { label: "Restyled CTA", href: "/cart" },
          },
        },
      ],
    });
    expect(styleDeleteReinsertBlock.ok).toBe(false);
    if (!styleDeleteReinsertBlock.ok) {
      expect(styleDeleteReinsertBlock.errors[0]?.code).toBe("lock_violation");
      expect(styleDeleteReinsertBlock.errors[0]?.lockMode).toBe("style_locked");
    }

    // insert_block and bind_universal_ref on style_locked section are blocked
    const styleInsertBlock = applyPageAstPatch(doc, {
      schemaVersion: AST_PATCH_SCHEMA_VERSION,
      ops: [
        {
          op: "insert_block",
          sectionId: "sec_value",
          block: {
            blockId: "blk_extra",
            role: "announcement",
            componentType: "ui.badge@1",
            variant: "accent",
            props: { label: "Injected" },
          },
        },
      ],
    });
    expect(styleInsertBlock.ok).toBe(false);
    if (!styleInsertBlock.ok) expect(styleInsertBlock.errors[0]?.lockMode).toBe("style_locked");

    const styleBindRef = applyPageAstPatch(doc, {
      schemaVersion: AST_PATCH_SCHEMA_VERSION,
      ops: [
        {
          op: "bind_universal_ref",
          targetId: "sec_value",
          sharedId: "mod_shared",
          versionId: "v1",
        },
      ],
    });
    expect(styleBindRef.ok).toBe(false);
    if (!styleBindRef.ok) expect(styleBindRef.errors[0]?.lockMode).toBe("style_locked");

    const styleCopyOk = applyPageAstPatch(doc, {
      schemaVersion: AST_PATCH_SCHEMA_VERSION,
      ops: [
        { op: "update_section", sectionId: "sec_value", propsPatch: { heading: "Why Choose Us" } },
      ],
    });
    expect(styleCopyOk.ok).toBe(true);
  });

  it("rejects revision conflicts, prototype pollution keys, and deleting the last section", () => {
    const doc = makeBasePage();
    const conflict = applyPageAstPatch(
      doc,
      {
        schemaVersion: AST_PATCH_SCHEMA_VERSION,
        expectedRevision: 1,
        ops: [{ op: "update_section", sectionId: "sec_hero", propsPatch: { headline: "X" } }],
      },
      { currentRevision: 2 },
    );
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.errors[0]?.code).toBe("revision_conflict");

    // Fail closed when patch specifies expectedRevision but options.currentRevision is omitted
    const missingCurrentRev = applyPageAstPatch(doc, {
      schemaVersion: AST_PATCH_SCHEMA_VERSION,
      expectedRevision: 1,
      ops: [{ op: "update_section", sectionId: "sec_hero", propsPatch: { headline: "X" } }],
    });
    expect(missingCurrentRev.ok).toBe(false);
    if (!missingCurrentRev.ok) {
      expect(missingCurrentRev.errors[0]?.code).toBe("revision_conflict");
    }

    const protoPatch = JSON.parse(
      `{"schemaVersion":"archway-ast-patch/1","ops":[{"op":"update_section","sectionId":"sec_hero","propsPatch":{"__proto__":{"polluted":true}}}]}`,
    );
    const protoRes = applyPageAstPatch(doc, protoPatch);
    expect(protoRes.ok).toBe(false);
    if (!protoRes.ok) expect(protoRes.errors[0]?.code).toBe("forbidden_key");

    const singleSection: ArchwayPageDocumentV1 = {
      ...doc,
      sections: [doc.sections[0]!],
    };
    const deleteLast = applyPageAstPatch(singleSection, {
      schemaVersion: AST_PATCH_SCHEMA_VERSION,
      ops: [{ op: "delete_node", targetId: "sec_hero" }],
    });
    expect(deleteLast.ok).toBe(false);
    if (!deleteLast.ok) expect(deleteLast.errors[0]?.code).toBe("empty_sections");
  });
});

describe("lintPageAstDocument", () => {
  it("passes a clean page against the Convert starter manifest", () => {
    const manifest = buildConvertStarterManifest("shop_1");
    const result = lintPageAstDocument(makeBasePage(), {
      manifest,
      offerSlotKeys: ["hero_offer"],
    });
    expect(result.ok, JSON.stringify(result.issues)).toBe(true);
    expect(result.issues).toEqual([]);
  });

  it("detects showIf contradictions, shadowed variants, WCAG contrast failures, multiple H1s, missing alt, unsafe URLs, XSS/PII, and invalid offer slots", () => {
    expect(
      predicatesContradict(
        { field: "cart.total", op: "gt", value: 100 },
        { field: "cart.total", op: "lte", value: 100 },
      ),
    ).toBe(true);
    expect(
      predicatesContradict(
        { field: "utm.source", op: "eq", value: "meta" },
        { field: "utm.source", op: "neq", value: "meta" },
      ),
    ).toBe(true);
    expect(contrastRatio("#ffffff", "#111827")).toBeGreaterThan(15);

    const manifest = buildConvertStarterManifest("shop_1");
    const badPage = makeBasePage();
    badPage.themeOverride = {
      bg: "#ffffff",
      fg: "#d1d5db",
      accent: "#93c5fd",
      accentFg: "#ffffff",
    };
    badPage.sections[0] = {
      ...badPage.sections[0]!,
      showIf: { field: "utm.source", op: "eq", value: "meta" },
      variants: [
        {
          variantKey: "v1",
          showIf: { field: "utm.source", op: "eq", value: "tiktok" },
          propsPatch: { headline: "Contradicted" },
        },
        {
          variantKey: "v2",
          showIf: { field: "utm.source", op: "eq", value: "tiktok" },
          propsPatch: { headline: "Shadowed" },
        },
      ],
      props: {
        ...badPage.sections[0]!.props,
        imageAlt: "",
        ctaHref: "javascript:alert(1)",
        subheadline: "Contact leak@example.com or <script>alert(1)</script>",
      },
      blocks: [
        {
          ...badPage.sections[0]!.blocks![0]!,
          offerSlotKey: "missing_slot",
          props: { label: "Buy", href: "/buy" },
        },
      ],
    };
    badPage.sections[1] = {
      ...badPage.sections[1]!,
      props: { ...badPage.sections[1]!.props, headingLevel: 1 },
    };

    const lint = lintPageAstDocument(badPage, {
      manifest,
      offerSlotKeys: ["hero_offer"],
    });
    expect(lint.ok).toBe(false);
    const codes = new Set(lint.issues.map((i) => i.code));
    expect(codes.has("insufficient_contrast")).toBe(true);
    expect(codes.has("insufficient_accent_contrast")).toBe(true);
    expect(codes.has("contradicting_show_if")).toBe(true);
    expect(codes.has("shadowed_variant")).toBe(true);
    expect(codes.has("missing_image_alt")).toBe(true);
    expect(codes.has("unsafe_url")).toBe(true);
    expect(codes.has("invalid_offer_binding")).toBe(true);
    expect(codes.has("multiple_h1_headings")).toBe(true);
    expect(codes.has("pii_detected")).toBe(true);
    expect(codes.has("unsafe_html_or_script")).toBe(true);
  });

  it("enforces WCAG 2.1 AA >= 4.5:1 on accentFg/accent and fg/surface (page and section overrides)", () => {
    const manifest = buildConvertStarterManifest("shop_1");
    const lowAccentKit: ArchwayBrandKitV1 = {
      ...DEFAULT_BRAND_KIT,
      schemaVersion: BRAND_KIT_SCHEMA_VERSION,
      colors: {
        ...DEFAULT_BRAND_KIT.colors,
        // #ffffff on #0284c7 has contrast ~4.1:1 (< 4.5:1 WCAG AA for button/badge text)
        accent: "#0284c7",
        accentFg: "#ffffff",
      },
    };
    expect(contrastRatio(lowAccentKit.colors.accentFg, lowAccentKit.colors.accent)).toBeGreaterThan(
      3.0,
    );
    expect(contrastRatio(lowAccentKit.colors.accentFg, lowAccentKit.colors.accent)).toBeLessThan(
      4.5,
    );

    const lowAccentLint = lintPageAstDocument(makeBasePage(), {
      manifest,
      brandKit: lowAccentKit,
      offerSlotKeys: ["hero_offer"],
    });
    expect(lowAccentLint.ok).toBe(false);
    expect(lowAccentLint.issues.some((i) => i.code === "insufficient_accent_contrast")).toBe(true);

    const aaAccentKit: ArchwayBrandKitV1 = {
      ...DEFAULT_BRAND_KIT,
      schemaVersion: BRAND_KIT_SCHEMA_VERSION,
      colors: {
        ...DEFAULT_BRAND_KIT.colors,
        // #ffffff on #0369a1 has contrast ~5.9:1 (>= 4.5:1)
        accent: "#0369a1",
        accentFg: "#ffffff",
      },
    };
    expect(contrastRatio(aaAccentKit.colors.accentFg, aaAccentKit.colors.accent)).toBeGreaterThan(
      4.5,
    );
    const okAccent = lintPageAstDocument(makeBasePage(), {
      manifest,
      brandKit: aaAccentKit,
      offerSlotKeys: ["hero_offer"],
    });
    expect(okAccent.ok, JSON.stringify(okAccent.issues)).toBe(true);

    // Section override changing fg to white on dark bg without updating light inherited surface fails fg/surface check
    const badSurfacePage = makeBasePage();
    badSurfacePage.sections[1] = {
      ...badSurfacePage.sections[1]!,
      styleOverrides: { bg: "#111827", fg: "#ffffff" },
    };
    const badSurfaceLint = lintPageAstDocument(badSurfacePage, {
      manifest,
      brandKit: DEFAULT_BRAND_KIT,
      offerSlotKeys: ["hero_offer"],
    });
    expect(badSurfaceLint.ok).toBe(false);
    expect(
      badSurfaceLint.issues.some(
        (i) => i.code === "insufficient_contrast" && i.path?.endsWith(".styleOverrides.surface"),
      ),
    ).toBe(true);
  });

  it("enforces entry.supportsOfferBinding on blocks and variants", () => {
    const manifest = buildConvertStarterManifest("shop_1");
    const badBlockOffer = makeBasePage();
    badBlockOffer.sections[0] = {
      ...badBlockOffer.sections[0]!,
      blocks: [
        {
          blockId: "blk_badge_offer",
          role: "announcement",
          componentType: "ui.badge@1",
          variant: "accent",
          props: { label: "Promo" },
          offerSlotKey: "hero_offer",
        },
      ],
    };
    const r1 = lintPageAstDocument(badBlockOffer, {
      manifest,
      offerSlotKeys: ["hero_offer"],
    });
    expect(r1.ok).toBe(false);
    expect(
      r1.issues.some(
        (i) => i.code === "invalid_offer_binding" && i.message.includes("does not support"),
      ),
    ).toBe(true);

    const badVariantOffer = makeBasePage();
    badVariantOffer.sections[0] = {
      ...badVariantOffer.sections[0]!,
      variants: [
        {
          variantKey: "v_missing_slot",
          propsPatch: { offerSlotKey: "undeclared_slot" },
        },
      ],
    };
    const r2 = lintPageAstDocument(badVariantOffer, {
      manifest,
      offerSlotKeys: ["hero_offer"],
    });
    expect(r2.ok).toBe(false);
    expect(
      r2.issues.some(
        (i) =>
          i.code === "invalid_offer_binding" &&
          i.path?.includes("variants[0].propsPatch.offerSlotKey"),
      ),
    ).toBe(true);
  });

  it("enforces hero block H1 lint, merged variant alt-text, supportsExperiment, block maxPerPage, mutedFg contrast, and secret vs PII codes", () => {
    const manifest = buildConvertStarterManifest("shop_1");

    // Hero block implicit H1 alongside hero section triggers multiple_h1_headings
    const twoHeroH1 = makeBasePage();
    twoHeroH1.sections[1] = {
      ...twoHeroH1.sections[1]!,
      blocks: [
        {
          blockId: "blk_hero_split",
          role: "hero",
          componentType: "layout.split@1",
          variant: "balanced",
          props: { heading: "Second Hero H1" },
        },
      ],
    };
    const h1Lint = lintPageAstDocument(twoHeroH1, { manifest, offerSlotKeys: ["hero_offer"] });
    expect(h1Lint.ok).toBe(false);
    expect(h1Lint.issues.some((i) => i.code === "multiple_h1_headings")).toBe(true);

    // Variant changing only imageUrl inherits imageAlt cleanly; overriding imageAlt to "" fails
    const inheritedAlt = makeBasePage();
    inheritedAlt.sections[0] = {
      ...inheritedAlt.sections[0]!,
      variants: [
        {
          variantKey: "v_img",
          propsPatch: { imageUrl: "https://cdn.example.com/hero-b.jpg" },
        },
      ],
    };
    expect(lintPageAstDocument(inheritedAlt, { manifest, offerSlotKeys: ["hero_offer"] }).ok).toBe(
      true,
    );

    const clearedAlt = makeBasePage();
    clearedAlt.sections[0] = {
      ...clearedAlt.sections[0]!,
      variants: [{ variantKey: "v_clear_alt", propsPatch: { imageAlt: "" } }],
    };
    const clearedAltLint = lintPageAstDocument(clearedAlt, {
      manifest,
      offerSlotKeys: ["hero_offer"],
    });
    expect(clearedAltLint.ok).toBe(false);
    expect(clearedAltLint.issues.some((i) => i.code === "missing_image_alt")).toBe(true);

    // supportsExperiment=false blocks variants on archway.footer@1
    const footerExp = makeBasePage();
    footerExp.sections[2] = {
      ...footerExp.sections[2]!,
      variants: [{ variantKey: "v1", propsPatch: { copyright: "2027" } }],
    };
    const footerExpLint = lintPageAstDocument(footerExp, {
      manifest,
      offerSlotKeys: ["hero_offer"],
    });
    expect(footerExpLint.ok).toBe(false);
    expect(footerExpLint.issues.some((i) => i.code === "disallowed_experiment")).toBe(true);

    // maxPerPage counts child blocks too (extra archway.hero_split@1 block fails)
    const dupHeroBlock = makeBasePage();
    dupHeroBlock.sections[1] = {
      ...dupHeroBlock.sections[1]!,
      blocks: [
        {
          blockId: "blk_dup_hero",
          role: "hero",
          componentType: "archway.hero_split@1",
          variant: "minimal",
          props: { headline: "Extra Hero", headingLevel: 2 },
        },
      ],
    };
    const dupHeroLint = lintPageAstDocument(dupHeroBlock, {
      manifest,
      offerSlotKeys: ["hero_offer"],
    });
    expect(dupHeroLint.ok).toBe(false);
    expect(dupHeroLint.issues.some((i) => i.code === "max_per_page_exceeded")).toBe(true);

    // Unreadable mutedFg fails contrast check against an explicit light Brand Kit
    const badMuted = makeBasePage();
    badMuted.themeOverride = { mutedFg: "#d1d5db" };
    const mutedLint = lintPageAstDocument(badMuted, {
      manifest,
      brandKit: DEFAULT_BRAND_KIT,
      offerSlotKeys: ["hero_offer"],
    });
    expect(mutedLint.ok).toBe(false);
    expect(
      mutedLint.issues.some(
        (i) => i.code === "insufficient_contrast" && i.path === "page.themeOverride.mutedFg",
      ),
    ).toBe(true);

    // Secret in a prop path whose key does not contain PII words is classified as secret_detected
    const secretPage = makeBasePage();
    secretPage.sections[0] = {
      ...secretPage.sections[0]!,
      props: {
        ...secretPage.sections[0]!.props,
        subheadline: "ghp_1234567890abcdefghijklmnopqrstuvwxyz",
      },
    };
    const secretLint = lintPageAstDocument(secretPage, {
      manifest,
      offerSlotKeys: ["hero_offer"],
    });
    expect(secretLint.ok).toBe(false);
    expect(secretLint.issues.some((i) => i.code === "secret_detected")).toBe(true);
  });

  it("does not fall back to DEFAULT_BRAND_KIT for Auto-match pages (omitted brandKit) while still checking explicit color pairs", () => {
    const manifest = buildConvertStarterManifest("shop_auto");
    expect(manifest.brandKit).toEqual(DEFAULT_BRAND_KIT);

    // Dark section styleOverrides without an explicit surface pass on an Auto-match target
    // (must NOT falsely lint #ffffff fg against DEFAULT_BRAND_KIT.colors.surface #f8fafc).
    const darkSectionAutoPage = makeBasePage();
    darkSectionAutoPage.themeOverride = { mutedFg: "#cbd5e1" };
    darkSectionAutoPage.sections[1] = {
      ...darkSectionAutoPage.sections[1]!,
      styleOverrides: { bg: "#111827", fg: "#ffffff" },
    };
    const autoLint = lintPageAstDocument(darkSectionAutoPage, {
      manifest,
      brandKit: undefined,
      offerSlotKeys: ["hero_offer"],
    });
    expect(autoLint.ok, JSON.stringify(autoLint.issues)).toBe(true);

    // Resetting an unlocked dark-styled page from a dark Custom Brand Kit to Auto (brandKit: undefined) succeeds cleanly
    const unlockedDarkPage: ArchwayPageDocumentV1 = {
      ...darkSectionAutoPage,
      sections: darkSectionAutoPage.sections.map(({ lock: _lock, ...sec }) => sec),
    };
    const darkCustomKit: ArchwayBrandKitV1 = {
      ...DEFAULT_BRAND_KIT,
      mode: "custom",
      colors: {
        bg: "#0f172a",
        surface: "#1f2937",
        fg: "#f8fafc",
        mutedFg: "#cbd5e1",
        accent: "#0d9488",
        accentFg: "#042f2e",
        border: "#334155",
      },
    };
    const resetTransition = validatePageAstTransition(unlockedDarkPage, unlockedDarkPage, {
      manifest,
      prevBrandKit: darkCustomKit,
      brandKit: undefined,
      offerSlotKeys: ["hero_offer"],
      enforceLocks: true,
    });
    expect(resetTransition.ok, JSON.stringify(resetTransition)).toBe(true);

    // Explicit low-contrast pairs where BOTH foreground and background are set STILL fail on Auto-match pages
    const explicitBadPairPage = makeBasePage();
    explicitBadPairPage.sections[1] = {
      ...explicitBadPairPage.sections[1]!,
      styleOverrides: { bg: "#ffffff", fg: "#e5e7eb", accent: "#fde68a", accentFg: "#ffffff" },
    };
    const badPairLint = lintPageAstDocument(explicitBadPairPage, {
      manifest,
      brandKit: undefined,
      offerSlotKeys: ["hero_offer"],
    });
    expect(badPairLint.ok).toBe(false);
    expect(badPairLint.issues.some((i) => i.code === "insufficient_contrast")).toBe(true);
    expect(badPairLint.issues.some((i) => i.code === "insufficient_accent_contrast")).toBe(true);
  });
});

describe("validatePageAstTransition", () => {
  it("allows valid copy_only edits and unlocked additions while blocking lock bypasses and lint failures", () => {
    const manifest = buildConvertStarterManifest("shop_1");
    const prev = makeBasePage();
    prev.sections[0] = {
      ...prev.sections[0]!,
      lock: { mode: "copy_only", editableProps: ["headline", "label"] },
    };
    prev.sections[1] = {
      ...prev.sections[1]!,
      lock: { mode: "style_locked" },
    };

    // Valid copy edit + inserting a new unlocked section above locked footer passes
    const validNext = structuredClone(prev);
    validNext.sections[0]!.props["headline"] = "Updated Copy";
    validNext.sections.splice(2, 0, {
      sectionId: "sec_trust",
      role: "trust_bar",
      slot: "main",
      componentType: "archway.trust_bar@1",
      variant: "strip",
      props: { items: [{ label: "Free Shipping" }] },
    });
    const okRes = validatePageAstTransition(prev, validNext, {
      manifest,
      offerSlotKeys: ["hero_offer"],
    });
    expect(okRes.ok, JSON.stringify(okRes)).toBe(true);
    expect(okRes.lockViolations).toEqual([]);

    // Stripping lock on locked section + mutating it fails
    const strippedLock = structuredClone(prev);
    delete strippedLock.sections[2]!.lock;
    strippedLock.sections[2]!.props["copyright"] = "Hijacked";
    const stripRes = validatePageAstTransition(prev, strippedLock, {
      manifest,
      offerSlotKeys: ["hero_offer"],
    });
    expect(stripRes.ok).toBe(false);
    expect(stripRes.lockViolations.some((v) => v.code === "lock_weakened_or_removed")).toBe(true);
    expect(stripRes.lockViolations.some((v) => v.code === "locked_node_mutated")).toBe(true);

    // Widening copy_only editableProps fails
    const widened = structuredClone(prev);
    widened.sections[0]!.lock = {
      mode: "copy_only",
      editableProps: ["headline", "label", "ctaHref"],
    };
    const widenRes = validatePageAstTransition(prev, widened, {
      manifest,
      offerSlotKeys: ["hero_offer"],
    });
    expect(widenRes.ok).toBe(false);
    expect(widenRes.lockViolations.some((v) => v.code === "lock_weakened_or_removed")).toBe(true);

    // Removing pageAst entirely when locked/copy_only sections exist fails
    const removedRes = validatePageAstTransition(prev, undefined, {
      manifest,
      offerSlotKeys: ["hero_offer"],
    });
    expect(removedRes.ok).toBe(false);
    expect(
      removedRes.lockViolations.some((v) => v.code === "page_ast_removed_with_locked_nodes"),
    ).toBe(true);

    // Disallowed style override on style_locked section fails
    const styleMutated = structuredClone(prev);
    styleMutated.sections[1]!.styleOverrides = { bg: "#111827", fg: "#ffffff", surface: "#1f2937" };
    const styleRes = validatePageAstTransition(prev, styleMutated, {
      manifest,
      offerSlotKeys: ["hero_offer"],
    });
    expect(styleRes.ok).toBe(false);
    expect(styleRes.lockViolations.some((v) => v.code === "style_locked_node_mutated")).toBe(true);

    // Lint failure (javascript: URL) on unlocked node fails even without lock violations
    const badLintNext = structuredClone(prev);
    badLintNext.sections.splice(2, 0, {
      sectionId: "sec_cta_bad",
      role: "cta_banner",
      slot: "main",
      componentType: "archway.cta_banner@1",
      variant: "centered",
      props: { headline: "Click", ctaLabel: "Go", ctaHref: "javascript:alert(1)" },
    });
    const lintRes = validatePageAstTransition(prev, badLintNext, {
      manifest,
      offerSlotKeys: ["hero_offer"],
    });
    expect(lintRes.ok).toBe(false);
    expect(lintRes.lockViolations).toEqual([]);
    expect(lintRes.lintIssues.some((i) => i.code === "unsafe_url")).toBe(true);

    // Deleting a style_locked section or modifying pageAst.themeOverride when locked/style_locked sections exist fails
    const deletedStyleSec = structuredClone(prev);
    deletedStyleSec.sections.splice(1, 1);
    const delStyleRes = validatePageAstTransition(prev, deletedStyleSec, {
      manifest,
      offerSlotKeys: ["hero_offer"],
    });
    expect(delStyleRes.ok).toBe(false);
    expect(delStyleRes.lockViolations.some((v) => v.code === "style_locked_node_deleted")).toBe(
      true,
    );

    const themeChanged = structuredClone(prev);
    themeChanged.themeOverride = { bg: "#111827", fg: "#ffffff", surface: "#1f2937" };
    const themeRes = validatePageAstTransition(prev, themeChanged, {
      manifest,
      offerSlotKeys: ["hero_offer"],
    });
    expect(themeRes.ok).toBe(false);
    expect(
      themeRes.lockViolations.some(
        (v) =>
          v.path === "page.themeOverride" &&
          (v.code === "style_locked_node_mutated" || v.code === "locked_node_mutated"),
      ),
    ).toBe(true);

    // style_locked parent section with a locked child block cannot rebind universalRef
    const parentChildPrev = makeBasePage();
    parentChildPrev.sections[1] = {
      ...parentChildPrev.sections[1]!,
      lock: { mode: "style_locked" },
      blocks: [
        {
          blockId: "blk_locked_child",
          role: "announcement",
          componentType: "ui.badge@1",
          variant: "accent",
          props: { label: "Compliance" },
          lock: { mode: "locked" },
        },
      ],
    };
    const parentChildNext = structuredClone(parentChildPrev);
    parentChildNext.sections[1]!.universalRef = { sharedId: "mod_1", versionId: "v1" };
    const parentChildRes = validatePageAstTransition(parentChildPrev, parentChildNext, {
      manifest,
      offerSlotKeys: ["hero_offer"],
    });
    expect(parentChildRes.ok).toBe(false);
    expect(parentChildRes.lockViolations.some((v) => v.nodeId === "blk_locked_child")).toBe(true);
    expect(parentChildRes.lockViolations.some((v) => v.nodeId === "sec_value")).toBe(true);

    // Final Opus audit regressions 1-2:
    // 1a. Changing or removing brandKit when locked/copy_only/style_locked nodes exist fails closed
    const altKit: ArchwayBrandKitV1 = {
      ...DEFAULT_BRAND_KIT,
      colors: { ...DEFAULT_BRAND_KIT.colors, accent: "#0f766e" },
    };
    const brandKitChanged = validatePageAstTransition(prev, prev, {
      manifest,
      prevBrandKit: DEFAULT_BRAND_KIT,
      brandKit: altKit,
      offerSlotKeys: ["hero_offer"],
    });
    expect(brandKitChanged.ok).toBe(false);
    expect(brandKitChanged.lockViolations.some((v) => v.path === "page.brandKit")).toBe(true);

    const brandKitRemoved = validatePageAstTransition(prev, prev, {
      manifest,
      prevBrandKit: altKit,
      brandKit: undefined,
      offerSlotKeys: ["hero_offer"],
    });
    expect(brandKitRemoved.ok).toBe(false);
    expect(brandKitRemoved.lockViolations.some((v) => v.path === "page.brandKit")).toBe(true);

    // 1b. Two-step laundering (style_locked -> copy_only) and copy_only themeOverride are blocked
    const launderedLock = structuredClone(prev);
    launderedLock.sections[1]!.lock = { mode: "copy_only", editableProps: ["heading"] };
    const launderRes = validatePageAstTransition(prev, launderedLock, {
      manifest,
      offerSlotKeys: ["hero_offer"],
    });
    expect(launderRes.ok).toBe(false);
    expect(launderRes.lockViolations.some((v) => v.code === "lock_weakened_or_removed")).toBe(true);

    const copyOnlyPage = makeBasePage();
    copyOnlyPage.sections[0] = {
      ...copyOnlyPage.sections[0]!,
      lock: { mode: "copy_only", editableProps: ["headline"] },
    };
    delete copyOnlyPage.sections[2]!.lock;
    const copyThemeNext = structuredClone(copyOnlyPage);
    copyThemeNext.themeOverride = { bg: "#111827", fg: "#ffffff", surface: "#1f2937" };
    const copyThemeRes = validatePageAstTransition(copyOnlyPage, copyThemeNext, {
      manifest,
      offerSlotKeys: ["hero_offer"],
    });
    expect(copyThemeRes.ok).toBe(false);
    expect(copyThemeRes.lockViolations.some((v) => v.path === "page.themeOverride")).toBe(true);

    // 2. Unlocked parent section mutating showIf/showOn/styleOverrides/variant/componentType when a child block is locked fails on BOTH patch and transition paths
    const unlockedParentPrev = makeBasePage();
    unlockedParentPrev.sections[1] = {
      ...unlockedParentPrev.sections[1]!,
      blocks: [
        {
          blockId: "blk_compliance_locked",
          role: "announcement",
          componentType: "ui.badge@1",
          variant: "accent",
          props: { label: "Compliance" },
          lock: { mode: "locked", reason: "Compliance badge" },
        },
      ],
    };
    const hideByShowIfPatch = applyPageAstPatch(unlockedParentPrev, {
      schemaVersion: AST_PATCH_SCHEMA_VERSION,
      ops: [
        {
          op: "update_section",
          sectionId: "sec_value",
          showIf: { field: "never.set", op: "exists" },
        },
      ],
    });
    expect(hideByShowIfPatch.ok).toBe(false);

    const restyleParentPatch = applyPageAstPatch(unlockedParentPrev, {
      schemaVersion: AST_PATCH_SCHEMA_VERSION,
      ops: [
        {
          op: "update_section",
          sectionId: "sec_value",
          styleOverrides: { bg: "#111827", surface: "#111827", fg: "#ffffff" },
        },
      ],
    });
    expect(restyleParentPatch.ok).toBe(false);

    const swapParentPatch = applyPageAstPatch(unlockedParentPrev, {
      schemaVersion: AST_PATCH_SCHEMA_VERSION,
      ops: [
        {
          op: "swap_component",
          targetId: "sec_value",
          componentType: "archway.social_proof@1",
          props: { heading: "Swapped" },
        },
      ],
    });
    expect(swapParentPatch.ok).toBe(false);

    const hideParentTransitionNext = structuredClone(unlockedParentPrev);
    hideParentTransitionNext.sections[1]!.showIf = { field: "never.set", op: "exists" };
    hideParentTransitionNext.sections[1]!.showOn = "desktop";
    hideParentTransitionNext.sections[1]!.styleOverrides = {
      bg: "#111827",
      surface: "#111827",
      fg: "#ffffff",
    };
    const hideParentTransRes = validatePageAstTransition(
      unlockedParentPrev,
      hideParentTransitionNext,
      { manifest, offerSlotKeys: ["hero_offer"] },
    );
    expect(hideParentTransRes.ok).toBe(false);
    const transPaths = new Set(hideParentTransRes.lockViolations.map((v) => v.path));
    expect(transPaths.has("page.sections[1].showIf")).toBe(true);
    expect(transPaths.has("page.sections[1].showOn")).toBe(true);
    expect(transPaths.has("page.sections[1].styleOverrides")).toBe(true);

    // Round-4 Opus regressions:
    // 1. set_experiment_variant cannot swap componentType on an unlocked parent wrapping a locked child
    const varSwapPatch = applyPageAstPatch(unlockedParentPrev, {
      schemaVersion: AST_PATCH_SCHEMA_VERSION,
      ops: [
        {
          op: "set_experiment_variant",
          sectionId: "sec_value",
          experimentKey: "exp_parent_swap",
          variantKey: "treatment",
          componentType: "layout.stack@1",
          propsPatch: {},
        },
      ],
    });
    expect(varSwapPatch.ok).toBe(false);
    if (!varSwapPatch.ok) {
      expect(varSwapPatch.errors[0]?.code).toBe("lock_violation");
    }

    const varSwapNext = structuredClone(unlockedParentPrev);
    varSwapNext.sections[1]!.experimentKey = "exp_parent_swap";
    varSwapNext.sections[1]!.variants = [
      { variantKey: "treatment", componentType: "layout.stack@1", propsPatch: {} },
    ];
    const varSwapTrans = validatePageAstTransition(unlockedParentPrev, varSwapNext, {
      manifest,
      offerSlotKeys: ["hero_offer"],
    });
    expect(varSwapTrans.ok).toBe(false);
    expect(
      varSwapTrans.lockViolations.some((v) => v.path.endsWith(".variants.treatment.componentType")),
    ).toBe(true);

    // 2. Rebinding or removing an offerBinding referenced by a protected node fails closed
    const offerLockedPrev = makeBasePage();
    offerLockedPrev.sections[0]!.lock = { mode: "locked", reason: "Pricing lock" };
    offerLockedPrev.sections[0]!.props = {
      ...offerLockedPrev.sections[0]!.props,
      offerSlotKey: "hero_offer",
    };
    const prevBindings = [{ slotKey: "hero_offer", offerKey: "offer_a", rulesetKey: "rs_1" }];
    const reboundBindings = [{ slotKey: "hero_offer", offerKey: "offer_b", rulesetKey: "rs_1" }];
    const rebindRes = validatePageAstTransition(offerLockedPrev, offerLockedPrev, {
      manifest,
      prevOfferBindings: prevBindings,
      offerBindings: reboundBindings,
      offerSlotKeys: ["hero_offer"],
    });
    expect(rebindRes.ok).toBe(false);
    expect(rebindRes.lockViolations.some((v) => v.path === "page.offerBindings.hero_offer")).toBe(
      true,
    );
  });
});

describe("compileBrandKitCss, renderPageAstToHtml & DOM signifiers round-trip", () => {
  it("emits all 11 --aw-* Brand Kit CSS custom properties and rejects unsafe selectors", () => {
    const vars = brandKitCssVars(DEFAULT_BRAND_KIT);
    expect(Object.keys(vars)).toEqual([
      "--aw-bg",
      "--aw-surface",
      "--aw-fg",
      "--aw-muted-fg",
      "--aw-accent",
      "--aw-accent-fg",
      "--aw-border",
      "--aw-font-display",
      "--aw-font-body",
      "--aw-radius-card",
      "--aw-radius-btn",
    ]);
    const css = compileBrandKitCss(DEFAULT_BRAND_KIT, '[data-archway-page="lp_summer_drop"]');
    for (const key of Object.keys(vars)) expect(css).toContain(`${key}:`);
    expect(() => compileBrandKitCss(DEFAULT_BRAND_KIT, ":root {} body")).toThrow(RangeError);
    expect(() => compileBrandKitCss(DEFAULT_BRAND_KIT, "@import url(evil)")).toThrow(RangeError);
  });

  it("renders deterministic XSS-safe HTML with round-trippable data-archway-* signifiers and Select Mode targets", () => {
    const page = makeBasePage();
    page.sections[0] = {
      ...page.sections[0]!,
      props: {
        ...page.sections[0]!.props,
        headline: 'Summer <script>alert("xss")</script> Drop',
        ctaHref: "javascript:alert(1)",
      },
    };

    const html1 = renderPageAstToHtml(page, { brandKit: DEFAULT_BRAND_KIT, revision: 7 });
    const html2 = renderPageAstToHtml(page, { brandKit: DEFAULT_BRAND_KIT, revision: 7 });
    expect(html1).toBe(html2);
    expect(html1).not.toContain("<script>");
    expect(html1).not.toContain("javascript:");
    expect(html1).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;");
    expect(html1).toContain("--aw-bg: #ffffff;");

    // Verify exact signifier round-trip on section and block wrappers
    const secAttrs = pageSectionAttributes(page, page.sections[0]!, 7);
    for (const [k, v] of Object.entries(secAttrs)) {
      expect(html1).toContain(`${k}="${v}"`);
    }
    expect(parseSignifierAttributes(secAttrs)).toEqual({
      kind: "section",
      pageKey: "lp_summer_drop",
      pageRevision: 7,
      sectionId: "sec_hero",
      role: "hero",
      componentType: "archway.hero_split@1",
      variant: "editorial",
      lockMode: "unlocked",
    });

    const blkAttrs = pageBlockAttributes(page.sections[0]!.blocks![0]!);
    for (const [k, v] of Object.entries(blkAttrs)) {
      expect(html1).toContain(`${k}="${v}"`);
    }
    expect(parseSignifierAttributes(blkAttrs)).toEqual({
      kind: "block",
      blockId: "blk_hero_cta",
      role: "cta_banner",
      componentType: "ui.button@1",
      slot: "hero_offer",
      lockMode: "unlocked",
    });

    // Verify buildSelectModeTarget inherits parent lock onto child block
    const lockedHero = {
      ...page.sections[0]!,
      lock: { mode: "copy_only" as const, editableProps: ["headline"] },
    };
    const sectionTarget = buildSelectModeTarget(page, lockedHero, undefined, 7);
    expect(sectionTarget).toMatchObject({
      pageKey: "lp_summer_drop",
      revision: 7,
      targetKind: "section",
      targetId: "sec_hero",
      blockId: null,
      lock: { mode: "copy_only", editableProps: ["headline"] },
    });
    const blockTarget = buildSelectModeTarget(page, lockedHero, lockedHero.blocks![0]!, 7);
    expect(blockTarget).toMatchObject({
      pageKey: "lp_summer_drop",
      revision: 7,
      targetKind: "block",
      targetId: "blk_hero_cta",
      sectionId: "sec_hero",
      blockId: "blk_hero_cta",
      lock: { mode: "copy_only", editableProps: ["headline"] },
    });

    // Rendered DOM data-archway-lock on child blocks must match effective inherited lock from buildSelectModeTarget
    const inheritedPage: ArchwayPageDocumentV1 = {
      ...page,
      sections: [lockedHero, page.sections[1]!, page.sections[2]!],
    };
    const inheritedHtml = renderPageAstToHtml(inheritedPage, { revision: 7 });
    const inheritedBlkAttrs = pageBlockAttributes(
      lockedHero.blocks![0]!,
      undefined,
      blockTarget.lock,
    );
    expect(inheritedBlkAttrs["data-archway-lock"]).toBe("copy_only");
    for (const [k, v] of Object.entries(inheritedBlkAttrs)) {
      expect(inheritedHtml).toContain(`${k}="${v}"`);
    }

    // rawMdx blocks render escaped and lint cleanly (while script tags fail lint and stay escaped)
    const rawMdxPage = makeBasePage();
    rawMdxPage.sections[1] = {
      ...rawMdxPage.sections[1]!,
      blocks: [
        {
          blockId: "blk_raw_mdx",
          role: "editorial",
          componentType: "ui.richtext@1",
          props: {},
          mdxBody: [{ kind: "rawMdx", text: '<OfferSlot slotKey="hero_offer" />' }],
        },
      ],
    };
    const rawMdxLint = lintPageAstDocument(rawMdxPage, {
      manifest: buildConvertStarterManifest("shop_1"),
      offerSlotKeys: ["hero_offer"],
    });
    expect(rawMdxLint.ok, JSON.stringify(rawMdxLint.issues)).toBe(true);
    const rawMdxHtml = renderPageAstToHtml(rawMdxPage, { revision: 1 });
    expect(rawMdxHtml).toContain(
      '<div data-archway-raw-mdx="true">&lt;OfferSlot slotKey=&quot;hero_offer&quot; /&gt;</div>',
    );
  });

  it("re-exports Brand Kit contrast validator and sampled theme importer cleanly", () => {
    expect(BRAND_KIT_MODES).toEqual(["auto_theme", "custom"]);
    const contrast = validateBrandKitContrast(DEFAULT_BRAND_KIT);
    expect(contrast.ok).toBe(true);
    expect(contrast.pairs).toHaveLength(5);

    const parsed = parseSampledThemeBrandKit(
      JSON.stringify({
        colors: DEFAULT_BRAND_KIT.colors,
        typography: { displayFont: "Inter, sans-serif", bodyFont: "Inter, sans-serif" },
        shape: { radiusCardPx: 10, radiusButtonPx: 6 },
      }),
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.brandKit.mode).toBe("custom");
      expect(brandKitCssVars(parsed.brandKit)["--aw-radius-card"]).toBe("10px");
    }
  });

  it("emits zero hardcoded DEFAULT_BRAND_KIT CSS on Auto-match pages (omitted brandKit or auto_theme) and scoped CSS for Custom Brand Kits", () => {
    const page = makeBasePage();

    // Auto-match (omitted brandKit — the persisted Auto representation): ZERO <style>, ZERO --aw-*, ZERO #1d4ed8
    const autoOmittedHtml = renderPageAstToHtml(page, { revision: 4 });
    expect(autoOmittedHtml).not.toContain("<style>");
    expect(autoOmittedHtml).not.toContain("--aw-");
    expect(autoOmittedHtml).not.toContain("#1d4ed8");
    expect(autoOmittedHtml).toContain('data-archway-page="lp_summer_drop"');

    const autoExplicitUndefinedHtml = renderPageAstToHtml(page, {
      brandKit: undefined,
      revision: 4,
    });
    expect(autoExplicitUndefinedHtml).toBe(autoOmittedHtml);

    // Auto-match page with explicit themeOverride emits ONLY those override tokens, never DEFAULT_BRAND_KIT
    const overrideAutoPage: ArchwayPageDocumentV1 = {
      ...page,
      themeOverride: { bg: "#111827", fg: "#ffffff" },
    };
    const overrideAutoHtml = renderPageAstToHtml(overrideAutoPage, { revision: 4 });
    expect(overrideAutoHtml).toContain("--aw-bg: #111827;");
    expect(overrideAutoHtml).toContain("--aw-fg: #ffffff;");
    expect(overrideAutoHtml).not.toContain("--aw-accent");
    expect(overrideAutoHtml).not.toContain("#1d4ed8");
    expect(overrideAutoHtml).not.toContain("Inter");

    // Custom Brand Kit emits its exact scoped --aw-* <style> block
    const customKit: ArchwayBrandKitV1 = {
      ...DEFAULT_BRAND_KIT,
      mode: "custom",
      colors: { ...DEFAULT_BRAND_KIT.colors, bg: "#fafaf9", accent: "#0f766e" },
    };
    const customHtml = renderPageAstToHtml(page, { brandKit: customKit, revision: 4 });
    expect(customHtml).toContain('<style>[data-archway-page="lp_summer_drop"] {');
    expect(customHtml).toContain("--aw-bg: #fafaf9;");
    expect(customHtml).toContain("--aw-accent: #0f766e;");
    expect(customHtml).not.toContain("#1d4ed8");

    // Explicit opt-out (`includeBrandKitCss: false`) omits <style> even for a Custom Brand Kit
    const suppressedHtml = renderPageAstToHtml(page, {
      brandKit: customKit,
      includeBrandKitCss: false,
      revision: 4,
    });
    expect(suppressedHtml).not.toContain("<style>");
    expect(suppressedHtml).not.toContain("--aw-");

    // Explicit opt-in (`includeBrandKitCss: true`) with omitted brandKit renders DEFAULT_BRAND_KIT
    const optInDefaultHtml = renderPageAstToHtml(page, {
      includeBrandKitCss: true,
      revision: 4,
    });
    expect(optInDefaultHtml).toContain("--aw-accent: #1d4ed8;");

    // Defense-in-depth: legacy mode: "auto_theme" emits zero custom --aw-* tokens
    const autoThemeKit: ArchwayBrandKitV1 = {
      ...DEFAULT_BRAND_KIT,
      mode: "auto_theme",
      colors: { ...DEFAULT_BRAND_KIT.colors, bg: "#fafaf9", accent: "#0f766e" },
    };

    expect(brandKitCssVars(autoThemeKit)).toEqual({});
    expect(compileBrandKitCss(autoThemeKit, '[data-archway-page="lp_summer_drop"]')).toBe("");

    const rendered = renderPageAstToHtml(page, { brandKit: autoThemeKit, revision: 4 });
    expect(rendered).not.toContain("<style>");
    expect(rendered).not.toContain("--aw-");
    expect(rendered).toContain('data-archway-page="lp_summer_drop"');

    const manifest = buildConvertStarterManifest("shop_auto", autoThemeKit);
    expect(manifest.brandKit).toEqual(DEFAULT_BRAND_KIT);
  });
});
