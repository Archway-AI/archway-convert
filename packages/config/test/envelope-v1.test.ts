import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { canonicalizeProfile } from "../src/canonical.ts";
import {
  CONFIG_SECTIONS,
  ConfigV1Error,
  CONVERT_CONFIG_SCHEMA_ID,
  CONVERT_CONFIG_SCHEMA_URI,
  diffConvertConfigV1,
  fromConvertConfigV1,
  generateConvertConfigV1JsonSchema,
  LEGACY_CONVERT_PROFILE_ADAPTER,
  parseExpectedRevisionValue,
  parsePlanHashValue,
  toConvertConfigV1,
  validateConvertConfigV1,
  type ConvertConfigDocumentV1,
} from "../src/envelope-v1.ts";
import { parseConvertProfile, SECRET_SLOT_REF_RE, type ConvertProfile } from "../src/schema.ts";
import { makeSampleProfile } from "./support/fixtures.ts";

function sampleProfile(): ConvertProfile {
  const raw = {
    ...makeSampleProfile(),
    promoPlacements: [
      {
        key: "spring_overlay",
        kind: "promo_overlay",
        heading: "Unlock 15% Off",
        ctaLabel: "Claim offer",
        triggers: [{ type: "dwell_seconds", minSeconds: 5 }],
        leadCapture: {
          channels: ["email"],
          consentRequired: true,
          consentText: "I agree to receive marketing messages.",
          submitLabel: "Subscribe",
          campaignsWebhookSlotRef: "doppler:convert/dev:CAMPAIGNS_WEBHOOK",
        },
      },
      { key: "free_ship_bar", kind: "promo_bar", messages: ["Free shipping over $50"] },
    ],
  };
  const parsed = parseConvertProfile(raw);
  if (!parsed.ok) throw new Error(parsed.errors.join("\n"));
  return parsed.value;
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** An independent re-implementation of the hash input, so the test does not trust the code under test. */
function sortDeep(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v === null || typeof v !== "object") return v;
  return Object.fromEntries(
    Object.keys(v)
      .toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .map((k) => [k, sortDeep((v as Record<string, unknown>)[k])]),
  );
}

const sortedJson = (value: unknown): string => JSON.stringify(sortDeep(value));

function envelope(resources: Record<string, unknown>): Record<string, unknown> {
  return { schema: CONVERT_CONFIG_SCHEMA_ID, schema_version: "1", resources };
}

function errorsOf(result: ReturnType<typeof validateConvertConfigV1>): readonly string[] {
  return result.valid ? [] : result.errors;
}

describe("archway.convert.config.v1 envelope", () => {
  it("hashes the compact, key-sorted JSON of { resources, schema, schema_version }", () => {
    const doc = toConvertConfigV1(sampleProfile());
    const expected = createHash("sha256")
      .update(
        sortedJson({
          resources: doc.resources,
          schema: doc.schema,
          schema_version: doc.schema_version,
        }),
      )
      .digest("hex");
    expect(doc.content_sha256).toBe(expected);
    expect(doc.content_sha256).toMatch(/^[0-9a-f]{64}$/);

    const validated = validateConvertConfigV1(clone(doc));
    expect(validated.valid && validated.revision).toBe(`cfg_${doc.content_sha256.slice(0, 16)}`);
  });

  it("is independent of key order and resource array order", () => {
    const profile = sampleProfile();
    const shuffled = {
      ...profile,
      blocks: profile.blocks.toReversed(),
      rulesets: profile.rulesets.toReversed(),
      promoPlacements: profile.promoPlacements!.toReversed(),
      host: { ...profile.host, scopes: profile.host.scopes.toReversed() },
    };
    expect(toConvertConfigV1(shuffled).content_sha256).toBe(
      toConvertConfigV1(profile).content_sha256,
    );
  });

  it("round-trips losslessly and maps secret slots to $secretRef", () => {
    const profile = sampleProfile();
    const doc = toConvertConfigV1(profile);
    expect(fromConvertConfigV1(doc)).toEqual(canonicalizeProfile(profile));
    expect(Object.keys(doc.resources).toSorted()).toEqual([...CONFIG_SECTIONS].toSorted());
    expect(doc.resources.host.secret_slot_ref).toEqual(
      profile.host.secretSlotRef ? { $secretRef: profile.host.secretSlotRef } : null,
    );
    expect(doc.resources.host).not.toHaveProperty("secretSlotRef");
    const overlay = doc.resources.promo_placements.find((p) => p.kind === "promo_overlay");
    expect(overlay?.kind === "promo_overlay" && overlay.leadCapture).toMatchObject({
      campaigns_webhook_secret_ref: { $secretRef: "doppler:convert/dev:CAMPAIGNS_WEBHOOK" },
    });
    expect(JSON.stringify(doc)).not.toContain("campaignsWebhookSlotRef");

    const withoutRefs = { ...profile, host: { ...profile.host } };
    delete withoutRefs.host.secretSlotRef;
    delete withoutRefs.host.webhookSecretSlotRef;
    const bare = toConvertConfigV1(withoutRefs);
    expect(bare.resources.host.secret_slot_ref).toBeNull();
    expect(fromConvertConfigV1(bare)).toEqual(canonicalizeProfile(withoutRefs));
  });

  it("adapts a legacy 1.0.0 convert-profile.json to the same document", () => {
    const example = JSON.parse(
      readFileSync(
        new URL("../../../examples/merchant-pilot.convert-profile.json", import.meta.url),
        "utf8",
      ),
    ) as Record<string, unknown>;
    const result = validateConvertConfigV1(example);
    expect(result.valid).toBe(true);
    if (!result.valid) return;
    expect(result.adapted_from).toBe(LEGACY_CONVERT_PROFILE_ADAPTER);
    expect(result.specified_sections).toEqual(CONFIG_SECTIONS);
    const parsed = parseConvertProfile(example);
    expect(parsed.ok && result.document).toEqual(parsed.ok && toConvertConfigV1(parsed.value));
  });

  it("fails closed on a content_sha256 that does not match the content", () => {
    const doc = clone(toConvertConfigV1(sampleProfile())) as {
      -readonly [K in keyof ConvertConfigDocumentV1]: ConvertConfigDocumentV1[K];
    };
    expect(validateConvertConfigV1(doc).valid).toBe(true);
    doc.content_sha256 = "0".repeat(64);
    expect(errorsOf(validateConvertConfigV1(doc))[0]).toMatch(/^content_sha256: mismatch/);
    const { content_sha256: _omitted, ...unhashed } = doc;
    expect(validateConvertConfigV1(unhashed).valid).toBe(true);
  });

  it("validates $secretRef values", () => {
    const doc = clone(toConvertConfigV1(sampleProfile()));
    const withRef = (ref: unknown) => {
      const { content_sha256: _c, ...rest } = clone(doc);
      return {
        ...rest,
        resources: { ...rest.resources, host: { ...rest.resources.host, secret_slot_ref: ref } },
      };
    };
    expect(
      validateConvertConfigV1(withRef({ $secretRef: "custody:tenant/admin-token" })).valid,
    ).toBe(true);
    expect(validateConvertConfigV1(withRef(null)).valid).toBe(true);
    for (const bad of [
      { $secretRef: "https://vault.example.test/secret" },
      { $secretRef: "vault:../../etc/passwd" },
      { $secretRef: "env:shpat_abcdefghijklmnopqrstuvwxyz012345" },
      { $secretRef: "env:KEY", extra: true },
      "doppler:convert/dev:KEY",
    ]) {
      expect(validateConvertConfigV1(withRef(bad)).valid, JSON.stringify(bad)).toBe(false);
    }
  });

  it("rejects raw secrets and PII anywhere, including in an overlay", () => {
    const doc = clone(toConvertConfigV1(sampleProfile()));
    const tainted = clone(doc) as unknown as { resources: { surveys: Array<{ prompt: string }> } };
    tainted.resources.surveys[0]!.prompt = "Contact ops@example.com for help";
    expect(errorsOf(validateConvertConfigV1(tainted)).join("\n")).toMatch(/email address PII/);

    const overlay = {
      resources: { host: { shopDomain: "Bearer abcdefghijklmnopqrstuvwxyz0123" } },
    };
    expect(errorsOf(validateConvertConfigV1(doc, { overlay })).join("\n")).toMatch(
      /\$overlay.*Authorization header token/,
    );
    const keyed = { resources: { host: { api_token: "x" } } };
    expect(errorsOf(validateConvertConfigV1(doc, { overlay: keyed })).join("\n")).toMatch(
      /secret-bearing key "api_token"/,
    );
  });

  it("scans a large adversarial document in linear time", () => {
    const doc = clone(toConvertConfigV1(sampleProfile())) as unknown as {
      resources: { surveys: Array<{ prompt: string }> };
    };
    const hostile = `${"a.".repeat(3000)}@`;
    for (const survey of doc.resources.surveys) survey.prompt = hostile;
    const start = performance.now();
    validateConvertConfigV1(doc);
    expect(performance.now() - start).toBeLessThan(250);
  });

  it("rejects prototype-pollution keys, deep nesting, oversized and non-plain input", () => {
    const polluted = JSON.parse(
      `{"schema":"${CONVERT_CONFIG_SCHEMA_ID}","schema_version":"1","resources":{"__proto__":{"admin":true}}}`,
    ) as unknown;
    expect(errorsOf(validateConvertConfigV1(polluted)).join("\n")).toMatch(
      /forbidden key "__proto__"/,
    );
    expect(({} as Record<string, unknown>)["admin"]).toBeUndefined();

    const overlay = JSON.parse('{"constructor":{"prototype":{"x":1}}}') as Record<string, unknown>;
    expect(
      errorsOf(validateConvertConfigV1(envelope({}), { overlay, partial: true })).join("\n"),
    ).toMatch(/forbidden key "constructor"/);

    let deep: unknown = "leaf";
    for (let i = 0; i < 40; i++) deep = { n: deep };
    expect(errorsOf(validateConvertConfigV1(envelope({ host: deep }))).join("\n")).toMatch(
      /nesting exceeds 32 levels/,
    );

    const wide = envelope({ rulesets: Array.from({ length: 10_001 }, () => 1) });
    expect(errorsOf(validateConvertConfigV1(wide)).join("\n")).toMatch(/exceeds 10000 nodes/);

    expect(validateConvertConfigV1(new Map()).valid).toBe(false);
    expect(validateConvertConfigV1([]).valid).toBe(false);
    expect(validateConvertConfigV1(envelope({}), { overlay: [] as never }).valid).toBe(false);
  });

  it("accepts partial resources only when asked", () => {
    const partial = envelope({ surveys: [] });
    expect(validateConvertConfigV1(partial).valid).toBe(false);
    const result = validateConvertConfigV1(partial, { partial: true });
    expect(result.valid && result.specified_sections).toEqual(["surveys"]);
    expect(result.valid && result.document).toBeNull();
    expect(validateConvertConfigV1({ schema: "other.v1", resources: {} }).valid).toBe(false);
    expect(
      validateConvertConfigV1({ ...partial, schema_version: "2" }, { partial: true }).valid,
    ).toBe(false);
  });

  it("applies an overlay as a JSON Merge Patch", () => {
    const doc = toConvertConfigV1(sampleProfile());
    const result = validateConvertConfigV1(clone(doc), {
      overlay: {
        resources: {
          host: { shopDomain: "overlay-store.myshopify.com", webhook_secret_slot_ref: null },
        },
      },
    });
    expect(result.valid).toBe(true);
    if (!result.valid) return;
    expect(result.overlay_applied).toBe(true);
    expect(result.resources.host?.shopDomain).toBe("overlay-store.myshopify.com");
    expect(result.resources.host?.webhook_secret_slot_ref).toBeNull();
    expect(result.content_sha256).not.toBe(doc.content_sha256);
    // The claimed hash covers the document, not the overlay.
    expect(result.resources.rulesets).toEqual(doc.resources.rulesets);
  });
});

describe("diffConvertConfigV1", () => {
  const current = toConvertConfigV1(sampleProfile());

  it("is in sync against itself with a deterministic plan_hash", () => {
    const plan = diffConvertConfigV1(current, clone(current));
    expect(plan).toMatchObject({
      in_sync: true,
      has_changes: false,
      base_revision: plan.desired_revision,
      risk: { level: "low", reasons: [] },
    });
    expect(plan.summary).toMatchObject({ create: 0, update: 0, delete: 0 });
    expect(plan.plan_hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(diffConvertConfigV1(current, clone(current)).plan_hash).toBe(plan.plan_hash);
    expect(diffConvertConfigV1(current, clone(current), { prune: true }).plan_hash).not.toBe(
      plan.plan_hash,
    );
  });

  it("preserves unmentioned resources unless prune is set", () => {
    const desired = envelope({
      promo_placements: current.resources.promo_placements.filter((p) => p.key === "free_ship_bar"),
    });
    const keep = diffConvertConfigV1(current, desired);
    expect(keep.in_sync).toBe(true);
    expect(keep.unmanaged).toContain("promo_placements:spring_overlay");
    expect(keep.unmanaged).toContain("rulesets:rs_ty_upsell");
    expect(keep.effective_desired.content_sha256).toBe(current.content_sha256);

    const pruned = diffConvertConfigV1(current, desired, { prune: true });
    expect(pruned.summary.delete).toBe(1);
    expect(pruned.operations.find((o) => o.action === "delete")).toMatchObject({
      resource: "promo_placements:spring_overlay",
      after: null,
    });
    expect(pruned.risk.level).toBe("high");
    expect(pruned.effective_desired.resources.promo_placements).toHaveLength(1);
    // Sections the document omits are never pruned.
    expect(pruned.effective_desired.resources.rulesets).toEqual(current.resources.rulesets);
  });

  it("orders operations deterministically and flags running experiments as high risk", () => {
    const experiments = clone(current.resources.experiments) as unknown as Array<{ name: string }>;
    experiments[0]!.name = "Renamed lift test";
    const plan = diffConvertConfigV1(current, envelope({ experiments }));
    const changed = plan.operations.filter((o) => o.action !== "unchanged");
    expect(changed).toEqual([
      expect.objectContaining({ resource: "experiments:exp_ty_monetize", action: "update" }),
    ]);
    expect(plan.risk).toMatchObject({ level: "high" });
    expect(plan.risk.reasons).toContain("changes running experiment exp_ty_monetize");
    expect(plan.operations[0]!.resource).toBe("host");
  });

  it("throws a typed validation error for invalid desired or effective configs", () => {
    expect(() => diffConvertConfigV1(current, envelope({ surveys: "nope" }))).toThrow(
      ConfigV1Error,
    );
    try {
      // Removing every ruleset orphans the blocks that reference them.
      diffConvertConfigV1(current, envelope({ rulesets: [] }), { prune: true });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigV1Error);
      expect((error as ConfigV1Error).status).toBe(400);
      expect((error as ConfigV1Error).details["errors"]).toEqual(
        expect.arrayContaining([expect.stringMatching(/unknown ruleset/)]),
      );
    }
  });
});

describe("revision and plan hash parsers", () => {
  it("accepts ETag-quoted revisions and rejects malformed values", () => {
    expect(parseExpectedRevisionValue('"cfg_0123456789abcdef"')).toBe("cfg_0123456789abcdef");
    expect(parseExpectedRevisionValue("cfg_0123456789abcdef")).toBe("cfg_0123456789abcdef");
    for (const bad of ["*", 'W/"cfg_0123456789abcdef"', "cfg_0123456789ABCDEF", "cfg_012"]) {
      expect(parseExpectedRevisionValue(bad)).toBeNull();
    }
    expect(parsePlanHashValue(`sha256:${"a".repeat(64)}`)).toBe(`sha256:${"a".repeat(64)}`);
    expect(parsePlanHashValue("a".repeat(64))).toBeNull();
  });
});

describe("generateConvertConfigV1JsonSchema", () => {
  it("describes the envelope and matches the published file", () => {
    const schema = generateConvertConfigV1JsonSchema() as {
      $id: string;
      required: string[];
      properties: Record<string, { const?: string; properties?: Record<string, unknown> }>;
    };
    expect(schema.$id).toBe(CONVERT_CONFIG_SCHEMA_URI);
    expect(schema.required).toEqual(
      expect.arrayContaining(["schema", "schema_version", "resources"]),
    );
    expect(schema.properties["schema"]?.const).toBe(CONVERT_CONFIG_SCHEMA_ID);
    expect(Object.keys(schema.properties["resources"]?.properties ?? {}).toSorted()).toEqual(
      [...CONFIG_SECTIONS].toSorted(),
    );
    const published = readFileSync(
      new URL("../schemas/archway.convert.config.v1.schema.json", import.meta.url),
      "utf8",
    );
    expect(JSON.parse(published)).toEqual(JSON.parse(JSON.stringify(schema)));
  });
});

describe("partial host patches (prune: false)", () => {
  const current = toConvertConfigV1(sampleProfile());
  const binding = { adapter: "shopify", deployment: "shopify", shopId: "987654321" };

  it("preserves every host field the patch omits", () => {
    const plan = diffConvertConfigV1(current, envelope({ host: binding }));
    expect(plan.in_sync).toBe(true);
    expect(plan.effective_desired.resources.host).toEqual(current.resources.host);
    expect(plan.effective_desired.resources.host).toMatchObject({
      shopDomain: "demo-merchant.myshopify.com",
      scopes: ["read_orders", "read_products", "write_orders"],
      secret_slot_ref: { $secretRef: "doppler:archway-convert/dev:SHOPIFY_TOKEN" },
      webhook_secret_slot_ref: { $secretRef: "doppler:archway-convert/dev:WEBHOOK_HMAC" },
    });
  });

  it("overwrites only the fields present, and an explicit null clears a secret ref", () => {
    const plan = diffConvertConfigV1(
      current,
      envelope({ host: { ...binding, scopes: ["read_orders"], webhook_secret_slot_ref: null } }),
    );
    const host = plan.effective_desired.resources.host;
    expect(host.scopes).toEqual(["read_orders"]);
    expect(host.webhook_secret_slot_ref).toBeNull();
    expect(host.secret_slot_ref).toEqual(current.resources.host.secret_slot_ref);
    expect(host.shopDomain).toBe(current.resources.host.shopDomain);
  });

  it("treats a host key the overlay deletes as explicitly cleared", () => {
    const plan = diffConvertConfigV1(current, envelope({ host: binding }), {
      overlay: { resources: { host: { shopDomain: null, secret_slot_ref: null } } },
    });
    const host = plan.effective_desired.resources.host;
    expect(host.shopDomain).toBeUndefined();
    expect(host.secret_slot_ref).toBeNull();
    expect(host.webhook_secret_slot_ref).toEqual(current.resources.host.webhook_secret_slot_ref);
  });

  it("maps legacy camelCase host fields onto the v1 names", () => {
    const plan = diffConvertConfigV1(current, {
      schemaVersion: "1.0.0",
      host: { ...binding, secretSlotRef: "doppler:archway-convert/dev:ROTATED" },
    });
    const host = plan.effective_desired.resources.host;
    expect(host.secret_slot_ref).toEqual({ $secretRef: "doppler:archway-convert/dev:ROTATED" });
    expect(host.webhook_secret_slot_ref).toEqual(current.resources.host.webhook_secret_slot_ref);
    expect(host.scopes).toEqual(current.resources.host.scopes);
  });

  it("replaces the whole host binding under prune: true", () => {
    const plan = diffConvertConfigV1(current, envelope({ host: binding }), { prune: true });
    expect(plan.effective_desired.resources.host).toEqual({
      ...binding,
      apiVersion: "2026-10",
      scopes: [],
      secret_slot_ref: null,
      webhook_secret_slot_ref: null,
    });
    expect(plan.operations[0]).toMatchObject({ resource: "host", action: "update" });
  });
});

describe("host field presence", () => {
  const current = toConvertConfigV1(sampleProfile());
  const binding = { adapter: "shopify", deployment: "shopify", shopId: "987654321" };

  it("distinguishes an omitted secret_slot_ref from an explicit null", () => {
    const omitted = validateConvertConfigV1(envelope({ host: binding }), { partial: true });
    const explicit = validateConvertConfigV1(
      envelope({ host: { ...binding, secret_slot_ref: null } }),
      { partial: true },
    );
    expect(omitted.valid && omitted.resources).toEqual(explicit.valid && explicit.resources);
    expect(omitted.valid && omitted.specified_host_fields).toEqual([
      "adapter",
      "deployment",
      "shopId",
    ]);
    expect(explicit.valid && explicit.specified_host_fields).toEqual([
      "adapter",
      "deployment",
      "secret_slot_ref",
      "shopId",
    ]);
    const plan = diffConvertConfigV1(
      current,
      envelope({ host: { ...binding, secret_slot_ref: null } }),
    );
    expect(plan.specified_host_fields).toEqual(explicit.valid && explicit.specified_host_fields);
    expect(plan.effective_desired.resources.host.secret_slot_ref).toBeNull();
    const kept = diffConvertConfigV1(current, envelope({ host: binding }));
    expect(kept.specified_host_fields).not.toContain("secret_slot_ref");
    expect(kept.effective_desired.resources.host.secret_slot_ref).toEqual(
      current.resources.host.secret_slot_ref,
    );
  });

  it("records no host fields when host is not specified", () => {
    const result = validateConvertConfigV1(envelope({ surveys: [] }), { partial: true });
    expect(result.valid && result.specified_host_fields).toEqual([]);
  });

  it.each([
    ["an explicit null", { host: { ...binding, secret_slot_ref: null } }, undefined],
    ["an overlay delete", { host: binding }, { resources: { host: { shopDomain: null } } }],
  ])(
    "re-diffs effective_desired under prune: true to the same plan (%s)",
    (_label, resources, overlay) => {
      for (const prune of [false, true]) {
        const plan = diffConvertConfigV1(current, envelope(resources), { overlay, prune });
        expect(validateConvertConfigV1(plan.effective_desired)).toMatchObject({
          valid: true,
          content_sha256: plan.effective_desired.content_sha256,
        });
        const replan = diffConvertConfigV1(current, plan.effective_desired, { prune: true });
        expect(replan.effective_desired).toEqual(plan.effective_desired);
        expect(replan.desired_revision).toBe(plan.desired_revision);
        expect(replan.operations).toEqual(plan.operations);
        expect(replan.unmanaged).toEqual([]);
        if (prune) expect(replan.plan_hash).toBe(plan.plan_hash);
        // After the plan is applied, the authoritative document is in sync with the new current state.
        expect(
          diffConvertConfigV1(plan.effective_desired, plan.effective_desired, { prune: true })
            .in_sync,
        ).toBe(true);
      }
    },
  );
});

describe("legacy 1.0.0 and v1 pruning parity", () => {
  const current = toConvertConfigV1(sampleProfile());
  const legacyHost = sampleProfile().host;
  const legacy = { schemaVersion: "1.0.0", host: legacyHost };
  const v1 = envelope({ host: current.resources.host });

  it.each([false, true])("plans a host-only input identically with prune: %s", (prune) => {
    const fromLegacy = diffConvertConfigV1(current, clone(legacy), { prune });
    const fromV1 = diffConvertConfigV1(current, clone(v1), { prune });
    expect(fromLegacy.adapted_from).toBe(LEGACY_CONVERT_PROFILE_ADAPTER);
    expect(fromLegacy.specified_sections).toEqual(["host"]);
    expect(fromV1.specified_sections).toEqual(["host"]);
    expect(fromLegacy.summary).toEqual(fromV1.summary);
    expect(fromLegacy.summary.delete).toBe(0);
    expect(fromLegacy.plan_hash).toBe(fromV1.plan_hash);
    expect(fromLegacy.effective_desired).toEqual(current);
  });

  it("reports legacy sections from the raw keys, mapping camelCase names", () => {
    const result = validateConvertConfigV1(
      { schemaVersion: "1.0.0", host: legacyHost, promoPlacements: [], landingPages: [] },
      { partial: true },
    );
    expect(result.valid && result.specified_sections).toEqual([
      "host",
      "promo_placements",
      "landing_pages",
    ]);
    // A full (non-partial) validation still treats a legacy profile as complete.
    const full = validateConvertConfigV1(clone(legacy));
    expect(full.valid && full.specified_sections).toEqual([...CONFIG_SECTIONS]);
    expect(full.valid && full.document).not.toBeNull();
  });

  it("counts sections a legacy overlay adds", () => {
    const result = validateConvertConfigV1(clone(legacy), {
      partial: true,
      overlay: { surveys: [] },
    });
    expect(result.valid && result.specified_sections).toEqual(["host", "surveys"]);
  });
});

describe("overlay validation", () => {
  const doc = toConvertConfigV1(sampleProfile());

  it.each([
    [{ resources: { blockz: null } }, "$overlay.resources.blockz: unknown resource section"],
    [{ content_sha256: "0".repeat(64) }, "$overlay.content_sha256: an overlay cannot rewrite"],
    [{ schema: "archway.convert.config.v2" }, "$overlay.schema: an overlay cannot rewrite"],
    [{ schema_version: null }, "$overlay.schema_version: an overlay cannot rewrite"],
    [{ rulesets: [] }, "$overlay.rulesets: unknown overlay key"],
    [{ resources: null }, "$overlay.resources: must be a JSON object"],
  ])("rejects %j on a v1 document", (overlay, message) => {
    const result = validateConvertConfigV1(clone(doc), {
      overlay: overlay as Record<string, unknown>,
    });
    expect(result.valid).toBe(false);
    expect(errorsOf(result).some((e) => e.startsWith(message))).toBe(true);
  });

  it("rejects envelope keys and v1 names on a legacy profile", () => {
    const profile = clone(sampleProfile());
    for (const overlay of [
      { schemaVersion: "2.0.0" },
      { resources: { host: null } },
      { landing_pages: [] },
    ]) {
      expect(validateConvertConfigV1(profile, { overlay }).valid).toBe(false);
    }
    expect(validateConvertConfigV1(profile, { overlay: { landingPages: [] } }).valid).toBe(true);
  });

  it.each([
    [{ secretSlotRef: null }, "$overlay.resources.host.secretSlotRef: unknown host key"],
    [
      { webhookSecretSlotRef: null },
      "$overlay.resources.host.webhookSecretSlotRef: unknown host key",
    ],
    [{ bogus: null }, "$overlay.resources.host.bogus: unknown host key"],
  ])("rejects host overlay %j on a v1 document and never clears a secret ref", (host, message) => {
    const overlay = { resources: { host } };
    const result = validateConvertConfigV1(clone(doc), { overlay });
    expect(result.valid).toBe(false);
    expect(errorsOf(result).some((e) => e.startsWith(message))).toBe(true);
    expect(() =>
      diffConvertConfigV1(doc, envelope({ host: doc.resources.host }), { overlay }),
    ).toThrow(ConfigV1Error);
    expect(doc.resources.host.secret_slot_ref).not.toBeNull();
  });

  it("checks legacy host overlay keys against the legacy host names", () => {
    const profile = clone(sampleProfile());
    for (const host of [
      { secret_slot_ref: null },
      { webhook_secret_slot_ref: null },
      { bogus: null },
    ]) {
      const result = validateConvertConfigV1(profile, { overlay: { host } });
      expect(result.valid).toBe(false);
      expect(errorsOf(result)[0]).toMatch(/^\$overlay\.host\.\w+: unknown host key/);
    }
    const cleared = validateConvertConfigV1(profile, {
      overlay: { host: { secretSlotRef: null } },
      partial: true,
    });
    expect(cleared.valid && cleared.resources.host?.secret_slot_ref).toBeNull();
    expect(cleared.valid && cleared.specified_host_fields).toContain("secret_slot_ref");
    expect(cleared.valid && cleared.specified_host_fields).not.toContain("secretSlotRef");
  });

  it("makes diff fail closed instead of silently ignoring a misspelled section", () => {
    expect(() =>
      diffConvertConfigV1(doc, clone(doc), { overlay: { resources: { blockz: null } } }),
    ).toThrow(ConfigV1Error);
  });
});

function legacyWith(ref: string): ConvertProfile {
  const profile = clone(sampleProfile());
  profile.host.secretSlotRef = ref;
  profile.host.webhookSecretSlotRef = ref;
  const overlay = profile.promoPlacements!.find((p) => p.kind === "promo_overlay");
  if (overlay?.kind === "promo_overlay" && overlay.leadCapture) {
    overlay.leadCapture.campaignsWebhookSlotRef = ref;
  }
  return profile;
}

describe("secret reference parity between legacy and v1", () => {
  const schemes = [
    "doppler:project/config:KEY",
    "vault:secret/data/convert:token",
    "kms:projects/p/locations/l/keyRings/r/cryptoKeys/k",
    "aws-sm:arn:aws:secretsmanager:us-east-1:123456789012:secret/convert-abc",
    "gcp-sm:projects/p/secrets/convert/versions/3",
    "env:SHOPIFY_TOKEN",
    "slot:app.v2",
    "custody:tenant/shopify-token",
    "connect:shopify/offline-token",
  ];

  it.each(schemes)("accepts and round-trips %s in both formats", (ref) => {
    const legacy = legacyWith(ref);
    expect(parseConvertProfile(legacy).ok).toBe(true);
    const legacyResult = validateConvertConfigV1(clone(legacy));
    expect(legacyResult.valid).toBe(true);
    const doc = toConvertConfigV1(legacy);
    expect(doc.resources.host.secret_slot_ref).toEqual({ $secretRef: ref });
    const v1Result = validateConvertConfigV1(clone(doc));
    expect(v1Result.valid && v1Result.content_sha256).toBe(doc.content_sha256);
    expect(fromConvertConfigV1(doc)).toEqual(canonicalizeProfile(legacy));
  });

  it.each(["slot:app..v2", "doppler:../KEY", "vault:a/../b"])(
    "rejects %s in both formats",
    (ref) => {
      const legacy = legacyWith(ref);
      const parsed = parseConvertProfile(legacy);
      expect(parsed.ok).toBe(false);
      const errors = parsed.ok ? [] : parsed.errors;
      for (const field of [
        "host.secretSlotRef",
        "host.webhookSecretSlotRef",
        "promoPlacements.0.leadCapture.campaignsWebhookSlotRef",
      ]) {
        expect(errors.some((e) => e.startsWith(`${field}:`))).toBe(true);
      }
      expect(validateConvertConfigV1(clone(legacy)).valid).toBe(false);

      const doc = clone(toConvertConfigV1(sampleProfile())) as unknown as {
        content_sha256?: string;
        resources: { host: Record<string, unknown> };
      };
      delete doc.content_sha256;
      doc.resources.host["secret_slot_ref"] = { $secretRef: ref };
      const v1 = validateConvertConfigV1(doc);
      expect(v1.valid).toBe(false);
      expect(
        errorsOf(v1).some((e) => e.startsWith("resources.host.secret_slot_ref.$secretRef")),
      ).toBe(true);
    },
  );

  it("publishes the same secret reference pattern in both JSON Schemas", () => {
    const legacySchema = JSON.stringify(
      JSON.parse(
        readFileSync(new URL("../schemas/convert-profile.v1.schema.json", import.meta.url), "utf8"),
      ),
    );
    const v1Schema = JSON.stringify(generateConvertConfigV1JsonSchema());
    const pattern = JSON.stringify(SECRET_SLOT_REF_RE.source);
    expect(legacySchema).toContain(pattern);
    expect(v1Schema).toContain(pattern);
    expect(new RegExp(SECRET_SLOT_REF_RE.source).test("slot:app..v2")).toBe(false);
  });
});
