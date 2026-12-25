import {
  AST_PATCH_SCHEMA_VERSION,
  BRAND_KIT_SCHEMA_VERSION,
  CONVERT_CONFIG_SCHEMA_ID,
  CONVERT_CONFIG_SCHEMA_VERSION,
  DEFAULT_BRAND_KIT,
  PAGE_DOCUMENT_SCHEMA_VERSION,
  applyProfile,
  exportConfigV1,
  type ArchwayBrandKitV1,
  type ArchwayPageDocumentV1,
  type ConvertProfile,
} from "@archwayai/convert-config";
import { Secret } from "@archwayai/convert-host";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeSampleProfile } from "../../../packages/config/test/support/fixtures.ts";
import { adminTokenMap } from "../src/admin-auth.ts";
import { mintHumanApprovalToken, type ApprovalSubject } from "../src/approval.ts";
import { createTenantSnapshotCache, type WorkspaceSnapshot } from "../src/cache.ts";
import { UNTRUSTED_DATA_NOTICE } from "../src/routes/mcp.ts";
import { ADMIN_TOKEN, createHarness, type Harness } from "./support/harness.ts";

const APPROVAL_KEY = new Secret("page-ast-approval-signing-key-0123456789");
const AGENT_TOKEN = new Secret("page-ast-agent-token-0123456789abcdef");
const READ_ONLY_AGENT = new Secret("page-ast-readonly-agent-token-0123456");
const SCOPED_TOKEN = new Secret("page-ast-scoped-token-0123456789abcde");
const AGENT_ACTOR = "agent:page-builder";
const PERSON_ACTOR = "person:reviewer";

type Row = Record<string, unknown>;
interface ToolResult {
  readonly isError: boolean;
  readonly structuredContent: Row;
  readonly content: Array<{ type: string; text: string; annotations?: Row }>;
  readonly _meta?: Row;
}
interface RpcBody {
  readonly id?: unknown;
  readonly result?: ToolResult;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

const CUSTOM_BRAND_KIT: ArchwayBrandKitV1 = {
  schemaVersion: BRAND_KIT_SCHEMA_VERSION,
  colors: {
    bg: "#ffffff",
    surface: "#f8fafc",
    fg: "#0f172a",
    mutedFg: "#475569",
    accent: "#1d4ed8",
    accentFg: "#ffffff",
    border: "#e2e8f0",
  },
  typography: {
    displayFont: "Instrument Sans, system-ui, sans-serif",
    bodyFont: "Inter, system-ui, sans-serif",
    scale: "balanced",
  },
  shape: {
    radiusCardPx: 14,
    radiusButtonPx: 10,
    density: "normal",
  },
};

const INITIAL_PAGE_AST: ArchwayPageDocumentV1 = {
  schemaVersion: PAGE_DOCUMENT_SCHEMA_VERSION,
  pageKey: "lp_holiday_gift",
  slug: "holiday-gift-guide",
  pageKind: "landing_page",
  seo: {
    title: "Holiday Gift Guide",
    description: "Shop seasonal gift bundles.",
  },
  sections: [
    {
      sectionId: "sec_hero",
      role: "hero",
      slot: "above_fold",
      componentType: "archway.hero_split@1",
      variant: "editorial",
      props: {
        headline: "Holiday Gift Guide",
        subheadline: "Curated bundles ready to ship.",
        ctaLabel: "Shop Now",
        ctaHref: "/collections/gifts",
        offerSlotKey: "hero_primary",
      },
      lock: {
        mode: "copy_only",
        editableProps: ["headline", "subheadline", "ctaLabel"],
        reason: "Layout locked by merchandising",
      },
      blocks: [
        {
          blockId: "blk_hero_badge",
          role: "announcement",
          componentType: "ui.badge@1",
          variant: "accent",
          props: { label: "Best Seller" },
        },
      ],
    },
    {
      sectionId: "sec_faq",
      role: "faq",
      slot: "main",
      componentType: "archway.faq_accordion@1",
      variant: "minimal",
      props: {
        heading: "Frequently Asked Questions",
        items: [{ question: "When does it ship?", answer: "Within 24 hours." }],
      },
    },
    {
      sectionId: "sec_footer",
      role: "footer",
      slot: "footer",
      componentType: "archway.footer@1",
      variant: "compact",
      props: { copyright: "2026 Storefront Inc." },
      lock: { mode: "locked", reason: "Legal copy locked" },
    },
  ],
};

function makeAstProfile(shop: string): ConvertProfile {
  const base = makeSampleProfile();
  return {
    ...base,
    host: { ...base.host, shopDomain: `ast-${shop}.myshopify.com` },
    landingPages: [
      {
        ...base.landingPages[0]!,
        pageAst: INITIAL_PAGE_AST,
        brandKit: CUSTOM_BRAND_KIT,
      },
    ],
  } as ConvertProfile;
}

let h: Harness;
let tenantA: string;
let tenantB: string;
const invalidated: string[] = [];
let rpcId = 0;

async function callRpc(method: string, params: unknown, token: Secret = AGENT_TOKEN) {
  const res = await h.app.request("/v1/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token.reveal()}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  return { status: res.status, body: (await res.json()) as RpcBody };
}

async function callTool(name: string, args: Row, token: Secret = AGENT_TOKEN): Promise<ToolResult> {
  const { body } = await callRpc("tools/call", { name, arguments: args }, token);
  expect(body.result, JSON.stringify(body)).toBeDefined();
  return body.result!;
}

const approve = (tenantId: string, subject: ApprovalSubject, approvedBy = PERSON_ACTOR) =>
  mintHumanApprovalToken(APPROVAL_KEY, { approvedBy, tenantId, ...subject });

beforeAll(async () => {
  const snapshotCache = createTenantSnapshotCache<WorkspaceSnapshot>();
  snapshotCache.onInvalidate((tenantId) => {
    if (tenantId !== null) invalidated.push(tenantId);
  });
  h = await createHarness({
    snapshotCache,
    approvalSigningKey: APPROVAL_KEY,
    resolveAdminSession: adminTokenMap([
      [ADMIN_TOKEN, { actor: "ops-person", allowedTenantIds: "all", actorKind: "person" }],
      [AGENT_TOKEN, { actor: AGENT_ACTOR, allowedTenantIds: "all", actorKind: "agent" }],
      [
        READ_ONLY_AGENT,
        {
          actor: "agent:readonly",
          allowedTenantIds: "all",
          actorKind: "agent",
          scopes: ["config:read"],
        },
      ],
      [SCOPED_TOKEN, { actor: "agent:scoped", allowedTenantIds: [], actorKind: "agent" }],
    ]),
  });
  tenantA = await h.provisionTenant("9501", false);
  tenantB = await h.provisionTenant("9502", false);
  for (const tid of [tenantA, tenantB]) {
    await applyProfile(h.db.pool, tid, makeAstProfile(tid), { actor: "seed", force: true });
  }
});

afterAll(async () => h.db.drop());

describe("Block AST MCP tools over POST /v1/mcp", () => {
  it("lists and fetches live embedded Convert skills without requiring tenant_id", async () => {
    const listed = await callTool("convert_skills_get", {});
    expect(listed.isError).toBe(false);
    expect(listed.structuredContent).toMatchObject({ ok: true, mode: "list" });
    const skills = listed.structuredContent["skills"] as Array<{ name: string }>;
    expect(skills.map((s) => s.name)).toEqual(["convert-page-builder", "convert-ast-patching"]);

    const fetched = await callTool("convert_skills_get", { name: "convert-ast-patching" });
    expect(fetched.isError).toBe(false);
    expect(fetched.structuredContent).toMatchObject({
      ok: true,
      mode: "get",
      skill: { name: "convert-ast-patching" },
    });
    expect(String((fetched.structuredContent["skill"] as Row)["content"])).toContain(
      "archway-ast-patch/1",
    );

    const missing = await callTool("convert_skills_get", { name: "does_not_exist" });
    expect(missing.isError).toBe(true);
    expect(missing.structuredContent).toMatchObject({
      error: "skill_not_found",
      availableSkills: ["convert-page-builder", "convert-ast-patching"],
    });
  });

  it("returns the tenant's Convert component manifest with brandKitSource and UNTRUSTED_DATA_NOTICE", async () => {
    // When page_key is omitted, returns DEFAULT_BRAND_KIT (never an arbitrary page's kit) with brandKitSource: "default"
    const defaultRes = await callTool("convert_page_manifest_get", {
      tenant_id: tenantA,
    });
    expect(defaultRes.isError, JSON.stringify(defaultRes.structuredContent)).toBe(false);
    expect(defaultRes.content[0]?.text).toBe(UNTRUSTED_DATA_NOTICE);
    expect(defaultRes["_meta"]).toMatchObject({ "archway.ai/untrusted_data": true });
    expect(defaultRes.structuredContent).toMatchObject({
      schemaVersion: "archway-component-manifest/1",
      themeAdapter: "archway_commerce_react",
      brandKit: DEFAULT_BRAND_KIT,
      brandKitSource: "default",
    });

    // When page_key is specified, returns that page's custom Brand Kit and brandKitSource: pageKey
    const res = await callTool("convert_page_manifest_get", {
      tenant_id: tenantA,
      page_key: "lp_holiday_gift",
    });
    expect(res.isError, JSON.stringify(res.structuredContent)).toBe(false);
    expect(res.content[0]?.text).toBe(UNTRUSTED_DATA_NOTICE);
    expect(res["_meta"]).toMatchObject({ "archway.ai/untrusted_data": true });
    expect(res.structuredContent).toMatchObject({
      schemaVersion: "archway-component-manifest/1",
      themeAdapter: "archway_commerce_react",
      brandKit: CUSTOM_BRAND_KIT,
      brandKitSource: "lp_holiday_gift",
    });
    expect((res.structuredContent["components"] as unknown[]).length).toBe(20);

    const notFound = await callTool("convert_page_manifest_get", {
      tenant_id: tenantA,
      page_key: "missing_page",
    });
    expect(notFound.isError).toBe(true);
    expect(notFound.structuredContent["error"]).toBe("landing_page_not_found");
  });

  it("returns pageAst, revision, offerBindings, and lockSummary with UNTRUSTED_DATA_NOTICE", async () => {
    const doc = await callTool("convert_page_document_get", {
      tenant_id: tenantA,
      page_key: "lp_holiday_gift",
    });
    expect(doc.isError).toBe(false);
    expect(doc.content[0]?.text).toBe(UNTRUSTED_DATA_NOTICE);
    expect(doc["_meta"]).toMatchObject({ "archway.ai/untrusted_data": true });
    expect(doc.structuredContent).toMatchObject({
      tenantId: tenantA,
      pageKey: "lp_holiday_gift",
      hasPageAst: true,
      pageAst: INITIAL_PAGE_AST,
      lockSummary: {
        lockedSectionIds: ["sec_footer"],
        copyOnlySectionIds: ["sec_hero"],
        copyOnlyBlockIds: ["blk_hero_badge"],
      },
    });
  });

  it("dry-runs patches without writing, catches lock violations and WCAG contrast errors, and accepts single-level JSON string args", async () => {
    const before = await exportConfigV1(h.db.pool, tenantA);

    // 1. Valid patch via JSON-stringified `patch` argument
    const validPatch = {
      schemaVersion: AST_PATCH_SCHEMA_VERSION,
      ops: [
        {
          op: "update_section",
          sectionId: "sec_hero",
          propsPatch: { headline: "Holiday Gifts Made Simple" },
        },
      ],
    };
    const dryRun = await callTool("convert_page_patch_dry_run", {
      tenant_id: tenantA,
      page_key: "lp_holiday_gift",
      expected_revision: before.revision,
      patch: JSON.stringify(validPatch),
    });
    expect(dryRun.isError, JSON.stringify(dryRun.structuredContent)).toBe(false);
    expect(dryRun.content[0]?.text).toBe(UNTRUSTED_DATA_NOTICE);
    expect(dryRun.structuredContent).toMatchObject({
      valid: true,
      baseRevision: before.revision,
      lintIssues: [],
      patchErrors: [],
    });
    expect(dryRun.structuredContent["planHash"]).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(dryRun.structuredContent["nextRevision"]).toMatch(/^cfg_[0-9a-f]{16}$/);
    expect(Number(dryRun.structuredContent["previewHtmlBytes"])).toBeGreaterThan(200);

    // Zero DB writes from dry-run
    const afterDryRun = await exportConfigV1(h.db.pool, tenantA);
    expect(afterDryRun.revision).toBe(before.revision);

    // 2. Lock violation in dry-run returns valid: false with planHash: null
    const lockedDryRun = await callTool("convert_page_patch_dry_run", {
      tenant_id: tenantA,
      page_key: "lp_holiday_gift",
      patch: {
        schemaVersion: AST_PATCH_SCHEMA_VERSION,
        ops: [{ op: "delete_node", targetId: "sec_footer" }],
      },
    });
    expect(lockedDryRun.isError).toBe(false);
    expect(lockedDryRun.structuredContent).toMatchObject({
      valid: false,
      planHash: null,
      patchErrors: [expect.objectContaining({ code: "lock_violation", nodeId: "sec_footer" })],
    });

    // 3. WCAG contrast failure in dry-run returns valid: false with planHash: null
    const badContrastDryRun = await callTool("convert_page_patch_dry_run", {
      tenant_id: tenantA,
      page_key: "lp_holiday_gift",
      patch: {
        schemaVersion: AST_PATCH_SCHEMA_VERSION,
        ops: [
          {
            op: "update_section",
            sectionId: "sec_faq",
            styleOverrides: { bg: "#ffffff", fg: "#e5e7eb" },
          },
        ],
      },
    });
    expect(badContrastDryRun.isError).toBe(false);
    expect(badContrastDryRun.structuredContent["valid"]).toBe(false);
    expect(badContrastDryRun.structuredContent["planHash"]).toBeNull();
    expect(
      (badContrastDryRun.structuredContent["lintIssues"] as Array<{ code: string }>).some(
        (i) => i.code === "insufficient_contrast",
      ),
    ).toBe(true);

    // 4. Rejects double-encoded JSON string, prototype keys in JSON string, and secret inside JSON string
    const doubleEncoded = await callTool("convert_page_patch_dry_run", {
      tenant_id: tenantA,
      page_key: "lp_holiday_gift",
      patch: JSON.stringify(JSON.stringify(validPatch)),
    });
    expect(doubleEncoded.isError).toBe(true);
    expect(doubleEncoded.structuredContent["error"]).toBe("invalid_arguments");

    const protoString = await callTool("convert_page_patch_dry_run", {
      tenant_id: tenantA,
      page_key: "lp_holiday_gift",
      patch: '{"schemaVersion":"archway-ast-patch/1","__proto__":{"polluted":true},"ops":[]}',
    });
    expect(protoString.isError).toBe(true);
    expect(protoString.structuredContent["error"]).toBe("invalid_arguments");

    const secretInString = await callTool("convert_page_patch_dry_run", {
      tenant_id: tenantA,
      page_key: "lp_holiday_gift",
      patch: JSON.stringify({
        schemaVersion: AST_PATCH_SCHEMA_VERSION,
        ops: [
          {
            op: "update_section",
            sectionId: "sec_hero",
            propsPatch: { headline: "Call +1 (415) 555-0199" },
          },
        ],
      }),
    });
    expect(secretInString.isError).toBe(true);
    expect(secretInString.structuredContent["error"]).toBe("unsafe_arguments");

    // 5. Tenant authorization runs BEFORE JSON-string coercion
    const forbidden = await callRpc(
      "tools/call",
      {
        name: "convert_page_patch_dry_run",
        arguments: { tenant_id: tenantA, page_key: "lp_holiday_gift", patch: "{not json" },
      },
      SCOPED_TOKEN,
    );
    expect(forbidden.body.error).toEqual({
      code: -32003,
      message: "forbidden_tenant",
      data: { error: "forbidden_tenant" },
    });
  });

  it("enforces approval gate, CAS, plan_hash, idempotency, and snapshot invalidation on convert_page_patch_apply", async () => {
    const before = await exportConfigV1(h.db.pool, tenantA);
    const patch = {
      schemaVersion: AST_PATCH_SCHEMA_VERSION,
      ops: [
        {
          op: "update_section",
          sectionId: "sec_hero",
          propsPatch: { headline: "Holiday Bundles Live" },
        },
      ],
    };

    const dryRun = await callTool("convert_page_patch_dry_run", {
      tenant_id: tenantA,
      page_key: "lp_holiday_gift",
      expected_revision: before.revision,
      patch,
    });
    expect(dryRun.structuredContent["valid"]).toBe(true);
    const planHash = dryRun.structuredContent["planHash"] as string;
    const expectedRevision = before.revision;

    // Missing confirm: true
    const noConfirm = await callTool("convert_page_patch_apply", {
      tenant_id: tenantA,
      page_key: "lp_holiday_gift",
      patch,
      confirm: false,
      expected_revision: expectedRevision,
      plan_hash: planHash,
      idempotency_key: "ast-apply-1",
    });
    expect(noConfirm.isError).toBe(true);
    expect(noConfirm.structuredContent["error"]).toBe("confirmation_required");

    // Agent missing approval token
    const noToken = await callTool("convert_page_patch_apply", {
      tenant_id: tenantA,
      page_key: "lp_holiday_gift",
      patch,
      confirm: true,
      expected_revision: expectedRevision,
      plan_hash: planHash,
      idempotency_key: "ast-apply-1",
    });
    expect(noToken.isError).toBe(true);
    expect(noToken.structuredContent).toEqual({
      error: "human_approval_required",
      reason: "missing",
    });

    // Agent self-approval refused
    const selfToken = approve(
      tenantA,
      {
        action: "config_apply",
        binding: { expectedRevision, planHash, prune: false },
      },
      AGENT_ACTOR,
    );
    const selfApproved = await callTool("convert_page_patch_apply", {
      tenant_id: tenantA,
      page_key: "lp_holiday_gift",
      patch,
      confirm: true,
      expected_revision: expectedRevision,
      plan_hash: planHash,
      idempotency_key: "ast-apply-1",
      approval_token: selfToken,
    });
    expect(selfApproved.isError).toBe(true);
    expect(selfApproved.structuredContent).toEqual({
      error: "human_approval_required",
      reason: "self_approval",
    });

    // Read-only agent refused for missing config:write scope
    const readOnlyDenied = await callTool(
      "convert_page_patch_apply",
      {
        tenant_id: tenantA,
        page_key: "lp_holiday_gift",
        patch,
        confirm: true,
        expected_revision: expectedRevision,
        plan_hash: planHash,
        idempotency_key: "ast-apply-1",
      },
      READ_ONLY_AGENT,
    );
    expect(readOnlyDenied.isError).toBe(true);
    expect(readOnlyDenied.structuredContent).toEqual({
      error: "insufficient_scope",
      required: "config:write",
    });

    // Valid human approval token applies cleanly and invalidates snapshotCache
    invalidated.length = 0;
    const validToken = approve(tenantA, {
      action: "config_apply",
      binding: { expectedRevision, planHash, prune: false },
    });
    const applied = await callTool("convert_page_patch_apply", {
      tenant_id: tenantA,
      page_key: "lp_holiday_gift",
      patch: JSON.stringify(patch),
      confirm: true,
      expected_revision: expectedRevision,
      plan_hash: planHash,
      idempotency_key: "ast-apply-1",
      approval_token: validToken,
    });
    expect(applied.isError, JSON.stringify(applied.structuredContent)).toBe(false);
    expect(applied.content[0]?.text).toBe(UNTRUSTED_DATA_NOTICE);
    expect(applied.structuredContent).toMatchObject({
      applied: true,
      idempotentReplay: false,
      pageKey: "lp_holiday_gift",
      beforeRevision: expectedRevision,
      planHash,
    });
    expect(invalidated).toEqual([tenantA]);

    // Persisted in DB and readable via convert_page_document_get
    const updatedDoc = await callTool("convert_page_document_get", {
      tenant_id: tenantA,
      page_key: "lp_holiday_gift",
    });
    const pageAst = updatedDoc.structuredContent["pageAst"] as ArchwayPageDocumentV1;
    expect(pageAst.sections[0]!.props["headline"]).toBe("Holiday Bundles Live");
    expect(updatedDoc.structuredContent["revision"]).toBe(applied.structuredContent["revision"]);

    // Idempotent replay succeeds without re-invalidating and returns the EXACT same AST contentSha256
    invalidated.length = 0;
    const afterExport = await exportConfigV1(h.db.pool, tenantA);
    expect(applied.structuredContent["contentSha256"]).not.toBe(afterExport.content_sha256);
    const replay = await callTool(
      "convert_page_patch_apply",
      {
        tenant_id: tenantA,
        page_key: "lp_holiday_gift",
        patch,
        confirm: true,
        expected_revision: expectedRevision,
        plan_hash: planHash,
        idempotency_key: "ast-apply-1",
      },
      ADMIN_TOKEN,
    );
    expect(replay.isError, JSON.stringify(replay.structuredContent)).toBe(false);
    expect(replay.structuredContent).toMatchObject({
      applied: true,
      idempotentReplay: true,
      pageKey: "lp_holiday_gift",
      revision: applied.structuredContent["revision"],
      contentSha256: applied.structuredContent["contentSha256"],
    });
    expect(invalidated).toEqual([]);

    // Reusing idempotency_key with same expected_revision + plan_hash but a DIFFERENT/nonexistent page_key fails closed
    const conflictPageKey = await callTool(
      "convert_page_patch_apply",
      {
        tenant_id: tenantA,
        page_key: "nonexistent_page",
        patch,
        confirm: true,
        expected_revision: expectedRevision,
        plan_hash: planHash,
        idempotency_key: "ast-apply-1",
      },
      ADMIN_TOKEN,
    );
    expect(conflictPageKey.isError).toBe(true);
    expect(conflictPageKey.structuredContent["error"]).toBe("idempotency_conflict");

    // Reusing idempotency_key with same expected_revision + plan_hash + page_key but a DIFFERENT patch fails closed
    const differentPatch = {
      schemaVersion: AST_PATCH_SCHEMA_VERSION,
      ops: [
        {
          op: "update_section",
          sectionId: "sec_hero",
          propsPatch: { headline: "Tampered Replay Headline" },
        },
      ],
    };
    const conflictPatch = await callTool(
      "convert_page_patch_apply",
      {
        tenant_id: tenantA,
        page_key: "lp_holiday_gift",
        patch: differentPatch,
        confirm: true,
        expected_revision: expectedRevision,
        plan_hash: planHash,
        idempotency_key: "ast-apply-1",
      },
      ADMIN_TOKEN,
    );
    expect(conflictPatch.isError).toBe(true);
    expect(conflictPatch.structuredContent["error"]).toBe("idempotency_conflict");

    // Reusing idempotency_key for a different planHash fails closed
    const conflictIdem = await callTool(
      "convert_page_patch_apply",
      {
        tenant_id: tenantA,
        page_key: "lp_holiday_gift",
        patch,
        confirm: true,
        expected_revision: expectedRevision,
        plan_hash: `sha256:${"0".repeat(64)}`,
        idempotency_key: "ast-apply-1",
      },
      ADMIN_TOKEN,
    );
    expect(conflictIdem.isError).toBe(true);
    expect(conflictIdem.structuredContent["error"]).toBe("idempotency_conflict");

    // Stale expected_revision with a FRESH idempotency_key fails with revision_conflict
    const staleRev = await callTool(
      "convert_page_patch_apply",
      {
        tenant_id: tenantA,
        page_key: "lp_holiday_gift",
        patch,
        confirm: true,
        expected_revision: expectedRevision,
        plan_hash: planHash,
        idempotency_key: "ast-apply-fresh-stale-rev",
      },
      ADMIN_TOKEN,
    );
    expect(staleRev.isError).toBe(true);
    expect(staleRev.structuredContent["error"]).toBe("revision_conflict");

    // Overlong idempotency_key (> 128 chars) is rejected at schema validation
    const overlongKey = await callTool(
      "convert_page_patch_apply",
      {
        tenant_id: tenantA,
        page_key: "lp_holiday_gift",
        patch,
        confirm: true,
        expected_revision: afterExport.revision,
        plan_hash: planHash,
        idempotency_key: "k".repeat(129),
      },
      ADMIN_TOKEN,
    );
    expect(overlongKey.isError).toBe(true);
    expect(overlongKey.structuredContent["error"]).toBe("invalid_arguments");
  });

  it("blocks lock and lint bypass attempts through convert_config_diff and convert_config_apply", async () => {
    const before = await exportConfigV1(h.db.pool, tenantA);
    const page = before.config.resources.landing_pages[0]!;
    const currentAst = page.pageAst!;

    // 1. Attempting to strip lock and mutate the locked sec_footer via convert_config_diff / convert_config_apply
    const lockBypassAst: ArchwayPageDocumentV1 = {
      ...currentAst,
      sections: [
        currentAst.sections[0]!,
        currentAst.sections[1]!,
        {
          ...currentAst.sections[2]!,
          lock: undefined,
          props: { copyright: "Bypassed via convert_config_apply" },
        },
      ],
    };
    const lockBypassConfig = {
      schema: CONVERT_CONFIG_SCHEMA_ID,
      schema_version: CONVERT_CONFIG_SCHEMA_VERSION,
      resources: { landing_pages: [{ ...page, pageAst: lockBypassAst }] },
    };

    const diffBypass = await callTool("convert_config_diff", {
      tenant_id: tenantA,
      config: lockBypassConfig,
    });
    expect(diffBypass.isError, JSON.stringify(diffBypass.structuredContent)).toBe(false);
    expect(diffBypass.structuredContent["page_ast_validation"]).toMatchObject({
      valid: false,
      blocking: true,
    });
    const bypassPlanHash = diffBypass.structuredContent["plan_hash"] as string;
    const bypassBaseRev = diffBypass.structuredContent["base_revision"] as string;

    // Dry-run convert_config_apply refuses with page_ast_lock_violation
    const dryRunBypass = await callTool("convert_config_apply", {
      tenant_id: tenantA,
      config: lockBypassConfig,
      dry_run: true,
    });
    expect(dryRunBypass.isError).toBe(true);
    expect(dryRunBypass.structuredContent["error"]).toBe("page_ast_lock_violation");

    // Even with a human-minted approval token, live MCP convert_config_apply refuses with page_ast_lock_violation
    const liveBypassToken = approve(tenantA, {
      action: "config_apply",
      binding: { expectedRevision: bypassBaseRev, planHash: bypassPlanHash, prune: false },
    });
    const liveBypass = await callTool("convert_config_apply", {
      tenant_id: tenantA,
      config: lockBypassConfig,
      dry_run: false,
      confirm: true,
      expected_revision: bypassBaseRev,
      plan_hash: bypassPlanHash,
      idempotency_key: "bypass-lock-attempt-1",
      approval_token: liveBypassToken,
    });
    expect(liveBypass.isError).toBe(true);
    expect(liveBypass.structuredContent["error"]).toBe("page_ast_lock_violation");

    // 2. Attempting to write a lint-failing unlocked section via convert_config_apply refuses with page_ast_lint_failed
    const lintBypassAst: ArchwayPageDocumentV1 = {
      ...currentAst,
      sections: [
        currentAst.sections[0]!,
        {
          ...currentAst.sections[1]!,
          styleOverrides: { bg: "#ffffff", fg: "#e5e7eb" },
        },
        currentAst.sections[2]!,
      ],
    };
    const lintBypassConfig = {
      schema: CONVERT_CONFIG_SCHEMA_ID,
      schema_version: CONVERT_CONFIG_SCHEMA_VERSION,
      resources: { landing_pages: [{ ...page, pageAst: lintBypassAst }] },
    };
    const lintApplyRefusal = await callTool("convert_config_apply", {
      tenant_id: tenantA,
      config: lintBypassConfig,
      dry_run: true,
    });
    expect(lintApplyRefusal.isError).toBe(true);
    expect(lintApplyRefusal.structuredContent["error"]).toBe("page_ast_lint_failed");

    // Verify DB stayed completely untouched
    const after = await exportConfigV1(h.db.pool, tenantA);
    expect(after.revision).toBe(before.revision);
  });

  it("enforces pageAst locks on REST POST /v1/config/apply and PUT /v1/config/apply for agent tokens while allowing human operators", async () => {
    const before = await exportConfigV1(h.db.pool, tenantB);
    const page = before.config.resources.landing_pages[0]!;
    const currentAst = page.pageAst!;

    const lockBypassAst: ArchwayPageDocumentV1 = {
      ...currentAst,
      sections: [
        currentAst.sections[0]!,
        currentAst.sections[1]!,
        {
          ...currentAst.sections[2]!,
          lock: undefined,
          props: { copyright: "Restored via REST bypass" },
        },
      ],
    };
    const lockBypassConfig = {
      schema: CONVERT_CONFIG_SCHEMA_ID,
      schema_version: CONVERT_CONFIG_SCHEMA_VERSION,
      resources: { landing_pages: [{ ...page, pageAst: lockBypassAst }] },
    };

    // Get plan hash via REST diff
    const diffRes = await h.app.request("/v1/config/diff", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${AGENT_TOKEN.reveal()}`,
      },
      body: JSON.stringify({ tenantId: tenantB, config: lockBypassConfig, prune: false }),
    });
    expect(diffRes.status).toBe(200);
    const diffBody = (await diffRes.json()) as { base_revision: string; plan_hash: string };

    // Agent dry-run via REST POST /v1/config/apply refuses with 403 page_ast_lock_violation
    const restDryRun = await h.app.request("/v1/config/apply", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${AGENT_TOKEN.reveal()}`,
      },
      body: JSON.stringify({
        tenantId: tenantB,
        config: lockBypassConfig,
        dry_run: true,
        prune: false,
      }),
    });
    expect(restDryRun.status).toBe(403);
    const restDryBody = (await restDryRun.json()) as Row;
    expect(restDryBody["error"]).toBe("page_ast_lock_violation");
    expect(String(restDryBody["message"])).toContain("a human operator must change locked nodes");

    // Agent live apply via REST POST /v1/config/apply refuses even with a valid human approval token
    const approvalToken = approve(tenantB, {
      action: "config_apply",
      binding: {
        expectedRevision: diffBody.base_revision,
        planHash: diffBody.plan_hash,
        prune: false,
      },
    });
    const restLiveAgent = await h.app.request("/v1/config/apply", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${AGENT_TOKEN.reveal()}`,
        "x-archway-approval-token": approvalToken,
      },
      body: JSON.stringify({
        tenantId: tenantB,
        config: lockBypassConfig,
        dry_run: false,
        prune: false,
        expected_revision: diffBody.base_revision,
        plan_hash: diffBody.plan_hash,
        idempotency_key: "rest-agent-bypass-1",
      }),
    });
    expect(restLiveAgent.status).toBe(403);
    const restLiveBody = (await restLiveAgent.json()) as Row;
    expect(restLiveBody["error"]).toBe("page_ast_lock_violation");

    // Agent live apply via whole-profile REST PUT /v1/config/apply also refuses with 403
    const exportProfileRes = await h.app.request(`/v1/config/export?tenantId=${tenantB}`, {
      headers: { authorization: `Bearer ${ADMIN_TOKEN.reveal()}` },
    });
    expect(exportProfileRes.status).toBe(200);
    const exportedProfile = (await exportProfileRes.json()) as {
      profile: ConvertProfile;
      version: number;
      digest: string;
    };
    const bypassedProfile: ConvertProfile = {
      ...exportedProfile.profile,
      landingPages: [
        {
          ...exportedProfile.profile.landingPages[0]!,
          pageAst: lockBypassAst,
        },
      ],
    };
    const pruneDiffRes = await h.app.request("/v1/config/diff", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${AGENT_TOKEN.reveal()}`,
      },
      body: JSON.stringify({
        tenantId: tenantB,
        config: {
          schema: CONVERT_CONFIG_SCHEMA_ID,
          schema_version: CONVERT_CONFIG_SCHEMA_VERSION,
          resources: {
            ...before.config.resources,
            landing_pages: [{ ...page, pageAst: lockBypassAst }],
          },
        },
        prune: true,
      }),
    });
    expect(pruneDiffRes.status).toBe(200);
    const pruneDiff = (await pruneDiffRes.json()) as { base_revision: string; plan_hash: string };
    const putApproval = approve(tenantB, {
      action: "config_apply",
      binding: {
        expectedRevision: pruneDiff.base_revision,
        planHash: pruneDiff.plan_hash,
        prune: true,
      },
    });
    const restPutAgent = await h.app.request("/v1/config/apply", {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${AGENT_TOKEN.reveal()}`,
        "x-archway-approval-token": putApproval,
      },
      body: JSON.stringify({
        tenantId: tenantB,
        profile: bypassedProfile,
        expectedVersion: exportedProfile.version,
        expectedDigest: exportedProfile.digest,
      }),
    });
    expect(restPutAgent.status).toBe(403);
    expect(((await restPutAgent.json()) as Row)["error"]).toBe("page_ast_lock_violation");

    // Rejects mismatched patch.idempotencyKey vs idempotency_key on convert_page_patch_apply
    const mismatchRes = await callTool(
      "convert_page_patch_apply",
      {
        tenant_id: tenantB,
        page_key: page.key,
        patch: {
          schemaVersion: AST_PATCH_SCHEMA_VERSION,
          idempotencyKey: "patch-key-a",
          ops: [{ op: "update_section", sectionId: "sec_hero", propsPatch: { headline: "Hi" } }],
        },
        confirm: true,
        expected_revision: diffBody.base_revision,
        plan_hash: diffBody.plan_hash,
        idempotency_key: "arg-key-b",
      },
      ADMIN_TOKEN,
    );
    expect(mismatchRes.isError).toBe(true);
    expect(mismatchRes.structuredContent["error"]).toBe("idempotency_key_conflict");

    // Human operator (actorKind: "person") CAN update a locked node via REST POST /v1/config/apply
    const humanApply = await h.app.request("/v1/config/apply", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ADMIN_TOKEN.reveal()}`,
      },
      body: JSON.stringify({
        tenantId: tenantB,
        config: lockBypassConfig,
        dry_run: false,
        prune: false,
        expected_revision: diffBody.base_revision,
        plan_hash: diffBody.plan_hash,
        idempotency_key: "rest-human-unlock-1",
      }),
    });
    expect(humanApply.status).toBe(200);
    const humanBody = (await humanApply.json()) as Row;
    expect(humanBody["applied"]).toBe(true);

    // Unrelated landing-page metadata flip (enabled: false) succeeds when pageAst/brandKit/offerBindings are unchanged
    const afterHuman = await exportConfigV1(h.db.pool, tenantB);
    const updatedPage = afterHuman.config.resources.landing_pages[0]!;
    const toggleDisabledConfig = {
      schema: CONVERT_CONFIG_SCHEMA_ID,
      schema_version: CONVERT_CONFIG_SCHEMA_VERSION,
      resources: { landing_pages: [{ ...updatedPage, enabled: false }] },
    };
    const toggleDryRun = await callTool("convert_config_apply", {
      tenant_id: tenantB,
      config: toggleDisabledConfig,
      dry_run: true,
    });
    expect(toggleDryRun.isError, JSON.stringify(toggleDryRun.structuredContent)).toBe(false);
  });
});
