import { provisionTenant } from "@archwayai/convert-db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "../../db/test/support/db.ts";
import { computeProfileDigest, serializeCanonicalProfile } from "../src/canonical.ts";
import { CONVERT_CONFIG_SCHEMA_ID, CONVERT_CONFIG_SCHEMA_VERSION } from "../src/envelope-v1.ts";
import { createConvertConfigMcpHandler } from "../src/mcp.ts";
import {
  AST_PATCH_SCHEMA_VERSION,
  ArchwayBrandKitV1Schema,
  ArchwayPageDocumentV1Schema,
  AstPatchRequestSchema,
  AstShowIfPredicateSchema,
  BRAND_KIT_SCHEMA_VERSION,
  LandingPageSchema,
  NodeLockPolicySchema,
  PAGE_DOCUMENT_SCHEMA_VERSION,
  parseConvertProfile,
  type ArchwayBrandKitV1,
  type ArchwayPageDocumentV1,
} from "../src/schema.ts";
import { applyConfigV1, diffConfigV1, exportConfigV1 } from "../src/service-v1.ts";
import { applyProfile } from "../src/service.ts";
import { makeSampleProfile } from "./support/fixtures.ts";

const VALID_BRAND_KIT: ArchwayBrandKitV1 = {
  schemaVersion: BRAND_KIT_SCHEMA_VERSION,
  colors: {
    bg: "#ffffff",
    surface: "#f8fafc",
    fg: "#111827",
    mutedFg: "#4b5563",
    accent: "#1d4ed8",
    accentFg: "#ffffff",
    border: "#e5e7eb",
  },
  typography: {
    displayFont: "Instrument Sans, system-ui, sans-serif",
    bodyFont: "Inter, system-ui, sans-serif",
    scale: "balanced",
  },
  shape: {
    radiusCardPx: 12,
    radiusButtonPx: 8,
    density: "normal",
  },
  assets: {
    logoUrl: "https://cdn.example.com/logo.svg",
  },
};

const VALID_PAGE_AST: ArchwayPageDocumentV1 = {
  schemaVersion: PAGE_DOCUMENT_SCHEMA_VERSION,
  pageKey: "lp_holiday_gift",
  slug: "holiday-gift-guide",
  pageKind: "landing_page",
  seo: {
    title: "Holiday Gift Guide",
    description: "Curated holiday gift sets with fast delivery.",
  },
  sections: [
    {
      sectionId: "sec_hero",
      role: "hero",
      slot: "above_fold",
      componentType: "archway.hero_split@1",
      variant: "editorial",
      props: {
        headline: "Gift Better This Season",
        subheadline: "Build your custom bundle in minutes.",
        ctaLabel: "Shop the Bundle",
        ctaHref: "/collections/holiday",
        offerSlotKey: "hero_primary",
      },
      lock: { mode: "copy_only", editableProps: ["headline", "subheadline", "ctaLabel"] },
      blocks: [
        {
          blockId: "blk_hero_cta",
          role: "cta_banner",
          componentType: "ui.button@1",
          variant: "primary",
          props: { label: "Shop Bundle", href: "/cart" },
          offerSlotKey: "hero_primary",
        },
      ],
    },
    {
      sectionId: "sec_footer",
      role: "footer",
      slot: "footer",
      componentType: "archway.footer@1",
      variant: "compact",
      props: { copyright: "2026 Storefront Inc." },
      lock: { mode: "locked", reason: "Legal footer" },
    },
  ],
};

const LEGACY_SAMPLE_PROFILE_DIGEST =
  "96ae93bd97840cc4da06778bd6b988e0dbe451a0809208dacc1ca177e76ea6c4";

describe("Block AST Zod schemas & LandingPageSchema backward compatibility", () => {
  it("validates brand kits, lock policies, showIf predicates, page documents (including rawMdx), and patch requests", () => {
    expect(ArchwayBrandKitV1Schema.safeParse(VALID_BRAND_KIT).success).toBe(true);
    expect(
      NodeLockPolicySchema.safeParse({ mode: "copy_only", editableProps: ["headline"] }).success,
    ).toBe(true);
    expect(
      AstShowIfPredicateSchema.safeParse({ field: "utm.source", op: "eq", value: "meta" }).success,
    ).toBe(true);
    expect(
      AstShowIfPredicateSchema.safeParse({ field: "cart.hasGift", op: "exists" }).success,
    ).toBe(true);
    expect(ArchwayPageDocumentV1Schema.safeParse(VALID_PAGE_AST).success).toBe(true);
    const withRawMdx: ArchwayPageDocumentV1 = {
      ...VALID_PAGE_AST,
      sections: [
        {
          ...VALID_PAGE_AST.sections[0]!,
          blocks: [
            ...VALID_PAGE_AST.sections[0]!.blocks!,
            {
              blockId: "blk_mdx_slot",
              role: "editorial",
              componentType: "ui.richtext@1",
              props: {},
              mdxBody: [{ kind: "rawMdx", text: '<OfferSlot slotKey="hero_primary" />' }],
            },
          ],
        },
        VALID_PAGE_AST.sections[1]!,
      ],
    };
    expect(ArchwayPageDocumentV1Schema.safeParse(withRawMdx).success).toBe(true);
    expect(
      AstPatchRequestSchema.safeParse({
        schemaVersion: AST_PATCH_SCHEMA_VERSION,
        expectedRevision: 1,
        ops: [
          {
            op: "update_section",
            sectionId: "sec_hero",
            propsPatch: { headline: "Updated Season Headline" },
          },
        ],
      }).success,
    ).toBe(true);
  });

  it("preserves legacy LandingPageSchema behavior and pinned canonical digest when pageAst/brandKit are omitted", () => {
    const legacy = makeSampleProfile();
    const parsed = parseConvertProfile(legacy);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.landingPages[0]?.pageAst).toBeUndefined();
    expect(parsed.value.landingPages[0]?.brandKit).toBeUndefined();

    const canonicalJson = serializeCanonicalProfile(legacy);
    expect(canonicalJson).not.toContain('"pageAst"');
    expect(canonicalJson).not.toContain('"brandKit"');
    expect(serializeCanonicalProfile(parsed.value)).toBe(canonicalJson);
    expect(computeProfileDigest(legacy)).toBe(LEGACY_SAMPLE_PROFILE_DIGEST);
    expect(computeProfileDigest(parsed.value)).toBe(LEGACY_SAMPLE_PROFILE_DIGEST);
  });

  it("accepts optional pageAst and brandKit on LandingPageSchema and enforces pageKey, slug, and offerSlotKey parity", () => {
    const basePage = makeSampleProfile().landingPages[0]!;
    const enriched = {
      ...basePage,
      pageAst: VALID_PAGE_AST,
      brandKit: VALID_BRAND_KIT,
    };
    expect(LandingPageSchema.safeParse(enriched).success).toBe(true);

    // Leading slash on pageAst.slug normalizes cleanly to LandingPage.slug
    expect(
      LandingPageSchema.safeParse({
        ...enriched,
        pageAst: { ...VALID_PAGE_AST, slug: `/${basePage.slug}` },
      }).success,
    ).toBe(true);

    // Mismatched pageAst.pageKey is rejected
    const wrongPageKey = LandingPageSchema.safeParse({
      ...enriched,
      pageAst: { ...VALID_PAGE_AST, pageKey: "lp_other_page" },
    });
    expect(wrongPageKey.success).toBe(false);
    if (!wrongPageKey.success) {
      expect(
        wrongPageKey.error.issues.some(
          (i) => i.path.join(".") === "pageAst.pageKey" && i.message.includes("lp_other_page"),
        ),
      ).toBe(true);
    }

    // Mismatched pageAst.slug is rejected
    const wrongSlug = LandingPageSchema.safeParse({
      ...enriched,
      pageAst: { ...VALID_PAGE_AST, slug: "different-slug" },
    });
    expect(wrongSlug.success).toBe(false);
    if (!wrongSlug.success) {
      expect(
        wrongSlug.error.issues.some(
          (i) => i.path.join(".") === "pageAst.slug" && i.message.includes("different-slug"),
        ),
      ).toBe(true);
    }

    const missingSectionSlot = {
      ...enriched,
      pageAst: {
        ...VALID_PAGE_AST,
        sections: [
          {
            ...VALID_PAGE_AST.sections[0]!,
            props: { ...VALID_PAGE_AST.sections[0]!.props, offerSlotKey: "unknown_slot" },
          },
          VALID_PAGE_AST.sections[1]!,
        ],
      },
    };
    const r1 = LandingPageSchema.safeParse(missingSectionSlot);
    expect(r1.success).toBe(false);
    if (!r1.success) {
      expect(r1.error.issues.some((i) => i.message.includes("unknown_slot"))).toBe(true);
    }

    const missingVariantSlot = {
      ...enriched,
      pageAst: {
        ...VALID_PAGE_AST,
        sections: [
          {
            ...VALID_PAGE_AST.sections[0]!,
            variants: [
              {
                variantKey: "treatment_b",
                propsPatch: { offerSlotKey: "unknown_variant_slot" },
              },
            ],
          },
          VALID_PAGE_AST.sections[1]!,
        ],
      },
    };
    const rVariant = LandingPageSchema.safeParse(missingVariantSlot);
    expect(rVariant.success).toBe(false);
    if (!rVariant.success) {
      expect(
        rVariant.error.issues.some(
          (i) =>
            i.path.join(".") === "pageAst.sections.0.variants.0.propsPatch.offerSlotKey" &&
            i.message.includes("unknown_variant_slot"),
        ),
      ).toBe(true);
    }

    const missingBlockSlot = {
      ...enriched,
      pageAst: {
        ...VALID_PAGE_AST,
        sections: [
          {
            ...VALID_PAGE_AST.sections[0]!,
            blocks: [{ ...VALID_PAGE_AST.sections[0]!.blocks![0]!, offerSlotKey: "bad_blk_slot" }],
          },
          VALID_PAGE_AST.sections[1]!,
        ],
      },
    };
    const r2 = LandingPageSchema.safeParse(missingBlockSlot);
    expect(r2.success).toBe(false);
    if (!r2.success) {
      expect(r2.error.issues.some((i) => i.message.includes("bad_blk_slot"))).toBe(true);
    }
  });

  it("rejects duplicate section and block IDs within pageAst", () => {
    const dupSection = {
      ...VALID_PAGE_AST,
      sections: [
        VALID_PAGE_AST.sections[0]!,
        { ...VALID_PAGE_AST.sections[1]!, sectionId: "sec_hero" },
      ],
    };
    expect(ArchwayPageDocumentV1Schema.safeParse(dupSection).success).toBe(false);

    const blockCollidesWithSection = {
      ...VALID_PAGE_AST,
      sections: [
        {
          ...VALID_PAGE_AST.sections[0]!,
          blocks: [{ ...VALID_PAGE_AST.sections[0]!.blocks![0]!, blockId: "sec_footer" }],
        },
        VALID_PAGE_AST.sections[1]!,
      ],
    };
    expect(ArchwayPageDocumentV1Schema.safeParse(blockCollidesWithSection).success).toBe(false);
  });

  it("rejects invalid showIf operators, prototype keys, invalid patch anchors, and embedded secrets", () => {
    expect(
      AstShowIfPredicateSchema.safeParse({ field: "utm.source", op: "exists", value: true })
        .success,
    ).toBe(false);
    expect(
      AstShowIfPredicateSchema.safeParse({ field: "cart.total", op: "gt", value: "100" }).success,
    ).toBe(false);
    expect(
      AstShowIfPredicateSchema.safeParse({ field: "__proto__.polluted", op: "exists" }).success,
    ).toBe(false);

    const protoPatch = JSON.parse(
      `{"schemaVersion":"archway-ast-patch/1","ops":[{"op":"update_section","sectionId":"sec_hero","propsPatch":{"__proto__":{"polluted":true}}}]}`,
    );
    expect(AstPatchRequestSchema.safeParse(protoPatch).success).toBe(false);

    expect(
      AstPatchRequestSchema.safeParse({
        schemaVersion: AST_PATCH_SCHEMA_VERSION,
        ops: [
          {
            op: "insert_section",
            afterSectionId: "sec_hero",
            afterRole: "hero",
            section: VALID_PAGE_AST.sections[1],
          },
        ],
      }).success,
    ).toBe(false);
    expect(
      AstPatchRequestSchema.safeParse({
        schemaVersion: AST_PATCH_SCHEMA_VERSION,
        ops: [{ op: "move_section", sectionId: "sec_hero" }],
      }).success,
    ).toBe(false);
    expect(
      AstPatchRequestSchema.safeParse({
        schemaVersion: AST_PATCH_SCHEMA_VERSION,
        ops: [
          { op: "move_section", sectionId: "sec_hero", toIndex: 0, afterSectionId: "sec_footer" },
        ],
      }).success,
    ).toBe(false);

    const withSecret = makeSampleProfile();
    withSecret.landingPages[0] = {
      ...withSecret.landingPages[0]!,
      pageAst: {
        ...VALID_PAGE_AST,
        sections: [
          {
            ...VALID_PAGE_AST.sections[0]!,
            props: {
              ...VALID_PAGE_AST.sections[0]!.props,
              subheadline: "Contact leak@example.com for support",
            },
          },
          VALID_PAGE_AST.sections[1]!,
        ],
      },
    };
    const parsedSecret = parseConvertProfile(withSecret);
    expect(parsedSecret.ok).toBe(false);
  });
});

describe("PG18 persistence round-trip & stdio MCP JSON-string coercion", () => {
  let db: TestDb;
  let tenantId: string;

  beforeAll(async () => {
    db = await createTestDb();
    const tenant = await provisionTenant(db.pool, {
      tenantKey: "shop:shopify:shopify:777888999",
      host: "shopify",
      deployment: "shopify",
      shopId: "777888999",
      displayName: "Block AST Tenant",
    });
    tenantId = tenant.tenantId;
    const base = makeSampleProfile();
    base.host.shopId = "777888999";
    base.host.shopDomain = "block-ast-pg.myshopify.com";
    await applyProfile(db.pool, tenantId, base, { actor: "seed", expectedVersion: 0 });
  });

  afterAll(async () => {
    await db.drop();
  });

  it("persists and re-exports pageAst and brandKit cleanly through applyConfigV1/exportConfigV1", async () => {
    const initial = await exportConfigV1(db.pool, tenantId);
    const page = initial.config.resources.landing_pages[0]!;
    expect(page.pageAst).toBeUndefined();
    expect(page.brandKit).toBeUndefined();

    const desiredPartial = {
      schema: CONVERT_CONFIG_SCHEMA_ID,
      schema_version: CONVERT_CONFIG_SCHEMA_VERSION,
      resources: {
        landing_pages: [{ ...page, pageAst: VALID_PAGE_AST, brandKit: VALID_BRAND_KIT }],
      },
    };
    const plan = await diffConfigV1(db.pool, tenantId, desiredPartial);
    const receipt = await applyConfigV1(db.pool, tenantId, desiredPartial, {
      actor: "test",
      dryRun: false,
      expectedRevision: plan.base_revision,
      planHash: plan.plan_hash,
      idempotencyKey: "block-ast-pg-roundtrip-1",
    });
    expect(receipt.applied).toBe(true);

    const exported = await exportConfigV1(db.pool, tenantId);
    const roundTripped = exported.config.resources.landing_pages[0]!;
    expect(roundTripped.pageAst).toEqual(VALID_PAGE_AST);
    expect(roundTripped.brandKit).toEqual(VALID_BRAND_KIT);
  });

  it("coerces single-level JSON strings in stdio MCP while authorizing tenant first and blocking __proto__", async () => {
    const OTHER_TENANT = "00000000-0000-4000-8000-0000000000ff";
    const handler = createConvertConfigMcpHandler({
      actor: "test",
      databaseUrl: db.connectionString,
      allowedTenantIds: [tenantId],
    });
    try {
      // Single-level JSON string coercion works for convert_config_validate.
      const exported = await exportConfigV1(db.pool, tenantId);
      const res = await handler.handle({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "convert_config_validate",
          arguments: {
            config: JSON.stringify(exported.config),
            overlay: JSON.stringify({ resources: {} }),
          },
        },
      });
      const result = res?.result as {
        isError: boolean;
        structuredContent: Record<string, unknown>;
      };
      expect(result.isError).toBe(false);
      expect(result.structuredContent["valid"]).toBe(true);

      // Prototype key in JSON string is refused.
      const protoRes = await handler.handle({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "convert_config_validate",
          arguments: {
            config: JSON.stringify(exported.config),
            overlay: '{"__proto__":{"polluted":true}}',
          },
        },
      });
      const protoResult = protoRes?.result as {
        isError: boolean;
        structuredContent: Record<string, unknown>;
      };
      expect(protoResult.isError).toBe(true);
      expect(protoResult.structuredContent["error"]).toBe("invalid_arguments");

      // Double-encoded JSON string is NOT double-parsed.
      const doubleEncoded = await handler.handle({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "convert_config_validate",
          arguments: {
            config: JSON.stringify(JSON.stringify(exported.config)),
          },
        },
      });
      const doubleResult = doubleEncoded?.result as {
        isError: boolean;
        structuredContent: Record<string, unknown>;
      };
      expect(doubleResult.isError).toBe(true);
      expect(doubleResult.structuredContent["error"]).toBe("invalid_arguments");

      // Tenant authorization happens BEFORE JSON-string coercion.
      const foreign = await handler.handle({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "convert_config_diff",
          arguments: {
            tenant_id: OTHER_TENANT,
            config: "{not valid json",
          },
        },
      });
      const foreignResult = foreign?.result as {
        isError: boolean;
        structuredContent: Record<string, unknown>;
      };
      expect(foreignResult.isError).toBe(true);
      expect(foreignResult.structuredContent["error"]).toBe("forbidden_tenant");

      // Stdio MCP convert_config_apply refuses lock violations on pageAst (bypass prevention)
      const currentPage = exported.config.resources.landing_pages[0]!;
      const strippedLockConfig = {
        schema: CONVERT_CONFIG_SCHEMA_ID,
        schema_version: CONVERT_CONFIG_SCHEMA_VERSION,
        resources: {
          landing_pages: [
            {
              ...currentPage,
              pageAst: {
                ...currentPage.pageAst!,
                sections: [
                  currentPage.pageAst!.sections[0]!,
                  {
                    ...currentPage.pageAst!.sections[1]!,
                    lock: undefined,
                    props: { copyright: "Bypassed Footer" },
                  },
                ],
              },
            },
          ],
        },
      };
      const diffBypass = await handler.handle({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "convert_config_diff",
          arguments: { tenant_id: tenantId, config: strippedLockConfig },
        },
      });
      const diffBypassRes = diffBypass?.result as {
        isError: boolean;
        structuredContent: Record<string, unknown>;
      };
      expect(diffBypassRes.isError).toBe(false);
      expect(diffBypassRes.structuredContent["page_ast_validation"]).toMatchObject({
        valid: false,
        blocking: true,
      });

      const applyBypass = await handler.handle({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "convert_config_apply",
          arguments: { tenant_id: tenantId, config: strippedLockConfig, dry_run: true },
        },
      });
      const applyBypassRes = applyBypass?.result as {
        isError: boolean;
        structuredContent: Record<string, unknown>;
      };
      expect(applyBypassRes.isError).toBe(true);
      expect(applyBypassRes.structuredContent["error"]).toBe("page_ast_lock_violation");
    } finally {
      await handler.close();
    }
  });
});
