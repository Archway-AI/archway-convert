import type pg from "pg";
import { z } from "zod";
import { withTenantTransaction, type DbClient } from "@archwayai/convert-db";
import { canonicalizeProfile, compareCodeUnits } from "./canonical.ts";
import { canonicalCompactJson, SecretRefSchema, sha256Hex } from "./envelope-v1.ts";
import { isPlainObject, jsonShapeErrors } from "./json-shape.ts";
import {
  BlockSchema,
  LandingPageSchema,
  parseConvertProfile,
  PromoPlacementSchema,
  RulesetSchema,
  scanForSecretsOrPii,
  SCHEMA_VERSION,
  SurveySchema,
  validateBrandKitContrast,
  type ConvertProfile,
  type ProfileBlock,
  type ProfileLandingPage,
  type ProfileRuleset,
  type ProfileSurvey,
} from "./schema.ts";
import {
  ConfigValidationError,
  persistProfileInTx,
  readCurrentStateInTx,
  TenantNotFoundError,
  validateActor,
  type ApplyProfileOptions,
  type CurrentTenantState,
  type ServiceTxOptions,
} from "./service.ts";

export const ARCHWAY_EXTENSION_SCHEMA_ID = "archway.extension.v1" as const;
export const ARCHWAY_EXTENSION_HOST = "convert" as const;

export const EXTENSION_APP_SLUG_RE = /^[a-z][a-z0-9_-]{1,63}$/;
export const EXTENSION_PINNED_SHA_RE = /^[0-9a-f]{40}$/;
export const EXTENSION_SHA256_HEX_RE = /^[0-9a-f]{64}$/;

const CONTROL_CHARS_RE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const DOT_SEGMENT_RE = /(?:^|\/)\.\.(?:\/|$)/;
const MAX_FRAGMENTS_PER_EXTENSION = 100;

export type ExtensionErrorCode =
  | "INVALID_FRAGMENT"
  | "PLAN_HASH_MISMATCH"
  | "RESOURCE_KEY_CONFLICT"
  | "RESOURCE_DEPENDENCY_CONFLICT"
  | "TENANT_NOT_FOUND";

const EXTENSION_ERROR_STATUS: Record<ExtensionErrorCode, 404 | 409 | 422> = {
  INVALID_FRAGMENT: 422,
  PLAN_HASH_MISMATCH: 409,
  RESOURCE_KEY_CONFLICT: 409,
  RESOURCE_DEPENDENCY_CONFLICT: 409,
  TENANT_NOT_FOUND: 404,
};

export class ExtensionError extends Error {
  readonly code: ExtensionErrorCode;
  readonly status: 404 | 409 | 422;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: ExtensionErrorCode,
    message: string,
    details: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = "ExtensionError";
    this.code = code;
    this.status = EXTENSION_ERROR_STATUS[code];
    this.details = details;
  }
}

export type ProfilePromoPlacement = NonNullable<ConvertProfile["promoPlacements"]>[number];

export const EXTENSION_RESOURCE_DOMAINS = [
  "blocks",
  "rulesets",
  "promoPlacements",
  "surveyQuestions",
  "landingPages",
] as const;
export type ExtensionResourceDomain = (typeof EXTENSION_RESOURCE_DOMAINS)[number];

const DIFF_PREFIX_BY_DOMAIN: Record<ExtensionResourceDomain, string> = {
  blocks: "block",
  rulesets: "ruleset",
  promoPlacements: "promo_placement",
  surveyQuestions: "survey_question",
  landingPages: "landing_page",
};

export interface ExtensionOwnedResources {
  readonly blocks: readonly string[];
  readonly rulesets: readonly string[];
  readonly promoPlacements: readonly string[];
  readonly surveyQuestions: readonly string[];
  readonly landingPages: readonly string[];
}

export interface ExtensionRemovedCounts {
  readonly blocks: number;
  readonly rulesets: number;
  readonly promoPlacements: number;
  readonly surveyQuestions: number;
  readonly landingPages: number;
}

export interface InstalledAppExtension {
  readonly appSlug: string;
  readonly version: string;
  readonly pinnedSha: string | null;
  readonly manifestSha256: string;
  readonly planHash: string;
  readonly ownedResources: ExtensionOwnedResources;
  readonly installedBy: string;
  readonly installedAt: string;
  readonly updatedAt: string;
}

export interface ExtensionDiff {
  readonly added: readonly string[];
  readonly updated: readonly string[];
  readonly removed: readonly string[];
  readonly unchanged: readonly string[];
}

export interface ExtensionBlocker {
  readonly code: "RESOURCE_KEY_CONFLICT" | "LANDING_PAGE_SLUG_CONFLICT";
  readonly resource: string;
  readonly owner: string;
  readonly message: string;
}

export interface ListExtensionsResult {
  readonly ok: true;
  readonly schema: typeof ARCHWAY_EXTENSION_SCHEMA_ID;
  readonly host: typeof ARCHWAY_EXTENSION_HOST;
  readonly tenantId: string;
  readonly extensions: readonly InstalledAppExtension[];
}

export interface InspectExtensionResult {
  readonly ok: true;
  readonly schema: typeof ARCHWAY_EXTENSION_SCHEMA_ID;
  readonly host: typeof ARCHWAY_EXTENSION_HOST;
  readonly tenantId: string;
  readonly appSlug: string;
  readonly version: string;
  readonly pinnedSha: string | null;
  readonly manifestSha256: string;
  readonly installed: boolean;
  readonly installedVersion: string | null;
  readonly installable: boolean;
  readonly requiresReconsent: boolean;
  readonly planHash: string;
  readonly diff: ExtensionDiff;
  readonly blockers: readonly ExtensionBlocker[];
  readonly ownedResources: ExtensionOwnedResources;
}

export interface ApplyExtensionResult {
  readonly ok: true;
  readonly schema: typeof ARCHWAY_EXTENSION_SCHEMA_ID;
  readonly host: typeof ARCHWAY_EXTENSION_HOST;
  readonly tenantId: string;
  readonly appSlug: string;
  readonly version: string;
  readonly pinnedSha: string | null;
  readonly manifestSha256: string;
  readonly planHash: string;
  readonly applied: boolean;
  readonly noOp: boolean;
  readonly configVersion: number;
  readonly configDigest: string;
  readonly diff: ExtensionDiff;
  readonly ownedResources: ExtensionOwnedResources;
  readonly installedBy: string;
  readonly installedAt: string;
  readonly updatedAt: string;
}

export type UninstallExtensionResult =
  | {
      readonly ok: true;
      readonly schema: typeof ARCHWAY_EXTENSION_SCHEMA_ID;
      readonly host: typeof ARCHWAY_EXTENSION_HOST;
      readonly tenantId: string;
      readonly appSlug: string;
      readonly uninstalled: false;
      readonly removed: Record<string, never>;
    }
  | {
      readonly ok: true;
      readonly schema: typeof ARCHWAY_EXTENSION_SCHEMA_ID;
      readonly host: typeof ARCHWAY_EXTENSION_HOST;
      readonly tenantId: string;
      readonly appSlug: string;
      readonly uninstalled: true;
      readonly configVersion: number;
      readonly configDigest: string;
      readonly removed: ExtensionRemovedCounts;
    };

export interface ApplyExtensionOptions extends ServiceTxOptions {
  readonly actor: string;
  readonly beforeCommit?: ApplyProfileOptions["beforeCommit"];
}

export interface UninstallExtensionOptions extends ServiceTxOptions {
  readonly actor: string;
  readonly beforeCommit?: ApplyProfileOptions["beforeCommit"];
}

// ---------------------------------------------------------------------------------------------
// Strict Request Schemas

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ExtensionTenantIdSchema = z
  .string()
  .regex(UUID_RE, "tenantId must be a canonical UUID")
  .transform((id) => id.toLowerCase());

export const ExtensionAppSlugSchema = z
  .string()
  .regex(EXTENSION_APP_SLUG_RE, "appSlug must match ^[a-z][a-z0-9_-]{1,63}$");

const ExtensionVersionSchema = z
  .string()
  .trim()
  .min(1, "version must be non-empty")
  .max(128, "version must be at most 128 characters")
  .refine((v) => !CONTROL_CHARS_RE.test(v), "version must not contain control characters")
  .refine((v) => scanForSecretsOrPii(v).length === 0, "version must not contain secrets or PII");

const ExtensionPinnedShaSchema = z
  .string()
  .regex(EXTENSION_PINNED_SHA_RE, "pinnedSha must be 40 lowercase hex characters");

const ExtensionSha256Schema = z
  .string()
  .regex(EXTENSION_SHA256_HEX_RE, "must be 64 lowercase hex characters");

export const ExtensionConfigFragmentSchema = z.strictObject({
  path: z
    .string()
    .min(1, "fragment path must be non-empty")
    .max(512, "fragment path must be at most 512 characters")
    .refine(
      (p) =>
        !p.startsWith("/") &&
        !p.includes("\\") &&
        !DOT_SEGMENT_RE.test(p) &&
        !CONTROL_CHARS_RE.test(p),
      "fragment path must be a safe relative path",
    ),
  content: z.unknown().refine((v) => v !== undefined, "content is required"),
});

export const ExtensionPayloadSchema = z.strictObject({
  required: z.boolean().optional(),
  configFragments: z
    .array(ExtensionConfigFragmentSchema)
    .max(MAX_FRAGMENTS_PER_EXTENSION)
    .optional(),
});

const BaseInspectFields = {
  tenantId: ExtensionTenantIdSchema.optional(),
  appSlug: ExtensionAppSlugSchema,
  version: ExtensionVersionSchema,
  pinnedSha: ExtensionPinnedShaSchema.nullable().optional(),
  manifestSha256: ExtensionSha256Schema,
  extension: ExtensionPayloadSchema,
};

export const InspectExtensionRequestSchema = z.strictObject(BaseInspectFields);

export const ApplyExtensionRequestSchema = z.strictObject({
  ...BaseInspectFields,
  expectedPlanHash: ExtensionSha256Schema.optional(),
});

export const UninstallExtensionRequestSchema = z.strictObject({
  tenantId: ExtensionTenantIdSchema.optional(),
  appSlug: ExtensionAppSlugSchema,
});

export type ExtensionConfigFragment = z.output<typeof ExtensionConfigFragmentSchema>;
export type InspectExtensionInput = z.input<typeof InspectExtensionRequestSchema>;
export type ApplyExtensionInput = z.input<typeof ApplyExtensionRequestSchema>;
export type UninstallExtensionInput = z.input<typeof UninstallExtensionRequestSchema>;

// ---------------------------------------------------------------------------------------------
// Fragment Parsing & Validation

interface ParsedExtensionResources {
  readonly blocks: readonly ProfileBlock[];
  readonly rulesets: readonly ProfileRuleset[];
  readonly promoPlacements: readonly ProfilePromoPlacement[];
  readonly surveyQuestions: readonly ProfileSurvey[];
  readonly landingPages: readonly ProfileLandingPage[];
}

const FRAGMENT_ENVELOPE_META_KEYS = new Set([
  "schema",
  "schema_version",
  "schemaVersion",
  "content_sha256",
]);

const FRAGMENT_RESOURCE_KEY_TO_DOMAIN: Readonly<Record<string, ExtensionResourceDomain>> = {
  blocks: "blocks",
  rulesets: "rulesets",
  promo_placements: "promoPlacements",
  promoPlacements: "promoPlacements",
  survey_questions: "surveyQuestions",
  surveyQuestions: "surveyQuestions",
  surveys: "surveyQuestions",
  landing_pages: "landingPages",
  landingPages: "landingPages",
};

const CHECKOUT_PCI_SURFACES = new Set(["checkout", "thank_you", "order_status"]);
const CHECKOUT_PCI_BLOCK_TYPES = new Set([
  "upsell_offer",
  "callout_banner",
  "survey_card",
  "control_holdout",
]);
const CART_BLOCK_TYPES = new Set([
  "smart_cart_progress_bar",
  "smart_cart_cross_sell",
  "smart_cart_addon",
]);

function zodIssues(error: z.ZodError, prefix: string): string[] {
  return error.issues.map((issue) => {
    const sub = issue.path.map(String).join(".");
    const loc = sub ? `${prefix}.${sub}` : prefix;
    return `${loc}: ${issue.message}`;
  });
}

function normalizePromoInput(
  raw: unknown,
  path: string,
): { ok: true; value: unknown } | { ok: false; errors: string[] } {
  if (!isPlainObject(raw)) return { ok: true, value: raw };
  if (raw["kind"] !== "promo_overlay" || !isPlainObject(raw["leadCapture"])) {
    return { ok: true, value: raw };
  }
  const lead = raw["leadCapture"];
  if (!Object.hasOwn(lead, "campaigns_webhook_secret_ref")) {
    return { ok: true, value: raw };
  }
  if (Object.hasOwn(lead, "campaignsWebhookSlotRef")) {
    return {
      ok: false,
      errors: [
        `${path}.leadCapture: cannot specify both campaigns_webhook_secret_ref and campaignsWebhookSlotRef`,
      ],
    };
  }
  const refValue = lead["campaigns_webhook_secret_ref"];
  const { campaigns_webhook_secret_ref: _removed, ...restLead } = lead;
  if (refValue === undefined) {
    return { ok: true, value: { ...raw, leadCapture: restLead } };
  }
  const parsedRef = SecretRefSchema.safeParse(refValue);
  if (!parsedRef.success) {
    return {
      ok: false,
      errors: zodIssues(parsedRef.error, `${path}.leadCapture.campaigns_webhook_secret_ref`),
    };
  }
  return {
    ok: true,
    value: {
      ...raw,
      leadCapture: {
        ...restLead,
        campaignsWebhookSlotRef: parsedRef.data.$secretRef,
      },
    },
  };
}

function checkBlockSurfaceInvariant(block: ProfileBlock, label: string): string | null {
  if (CHECKOUT_PCI_SURFACES.has(block.surface) && !CHECKOUT_PCI_BLOCK_TYPES.has(block.blockType)) {
    return `${label}.blockType: surface "${block.surface}" only permits declarative CHECKOUTBLOCKS1 types, not "${block.blockType}"`;
  }
  if (block.surface === "cart" && !CART_BLOCK_TYPES.has(block.blockType)) {
    return `${label}.blockType: surface "cart" only permits smart_cart_* block types, not "${block.blockType}"`;
  }
  if (block.surface === "post_purchase" && block.blockType !== "post_purchase_funnel") {
    return `${label}.blockType: surface "post_purchase" only permits "post_purchase_funnel", not "${block.blockType}"`;
  }
  return null;
}

function unwrapFragmentResources(
  content: unknown,
  fragPath: string,
): { ok: true; container: Record<string, unknown> } | { ok: false; errors: string[] } {
  let decoded: unknown = content;
  if (typeof content === "string") {
    try {
      decoded = JSON.parse(content);
    } catch {
      return { ok: false, errors: [`fragment "${fragPath}": content string is not valid JSON`] };
    }
  }
  const shape = jsonShapeErrors(decoded, `fragment[${fragPath}]`);
  if (shape.length > 0) return { ok: false, errors: shape };
  if (!isPlainObject(decoded)) {
    return { ok: false, errors: [`fragment "${fragPath}": content must be a JSON object`] };
  }
  const security = scanForSecretsOrPii(decoded, `fragment[${fragPath}]`);
  if (security.length > 0) return { ok: false, errors: security };

  const hasResources = Object.hasOwn(decoded, "resources");
  const hasConfig = Object.hasOwn(decoded, "config");
  if (hasResources && hasConfig) {
    return {
      ok: false,
      errors: [`fragment "${fragPath}": cannot specify both "resources" and "config"`],
    };
  }

  let container: Record<string, unknown>;
  if (hasResources || hasConfig) {
    const wrapperKey = hasResources ? "resources" : "config";
    const badSiblings = Object.keys(decoded).filter(
      (k) => k !== wrapperKey && !FRAGMENT_ENVELOPE_META_KEYS.has(k),
    );
    if (badSiblings.length > 0) {
      return {
        ok: false,
        errors: badSiblings.map(
          (k) => `fragment "${fragPath}": unexpected sibling key "${k}" alongside "${wrapperKey}"`,
        ),
      };
    }
    const inner = decoded[wrapperKey];
    if (!isPlainObject(inner)) {
      return {
        ok: false,
        errors: [`fragment "${fragPath}".${wrapperKey}: must be a JSON object`],
      };
    }
    if (hasConfig && Object.hasOwn(inner, "resources")) {
      const badInnerSiblings = Object.keys(inner).filter(
        (k) => k !== "resources" && !FRAGMENT_ENVELOPE_META_KEYS.has(k),
      );
      if (badInnerSiblings.length > 0) {
        return {
          ok: false,
          errors: badInnerSiblings.map(
            (k) =>
              `fragment "${fragPath}".config: unexpected sibling key "${k}" alongside "resources"`,
          ),
        };
      }
      if (!isPlainObject(inner["resources"])) {
        return {
          ok: false,
          errors: [`fragment "${fragPath}".config.resources: must be a JSON object`],
        };
      }
      container = inner["resources"];
    } else {
      container = inner;
    }
  } else {
    container = decoded;
  }

  return { ok: true, container };
}

/**
 * Parses and strictly validates all `configFragments` for an extension. Rejects invalid JSON shapes,
 * secrets/PII, unsupported resource keys (such as `host`), Zod schema violations, PCI/surface violations,
 * and duplicate resource keys or landing page slugs within the extension itself with `ExtensionError` (422).
 */
export function parseExtensionFragments(
  fragments: readonly ExtensionConfigFragment[] | undefined,
): ParsedExtensionResources {
  const blocks: ProfileBlock[] = [];
  const rulesets: ProfileRuleset[] = [];
  const promoPlacements: ProfilePromoPlacement[] = [];
  const surveyQuestions: ProfileSurvey[] = [];
  const landingPages: ProfileLandingPage[] = [];

  const seenKeys: Record<ExtensionResourceDomain, Set<string>> = {
    blocks: new Set(),
    rulesets: new Set(),
    promoPlacements: new Set(),
    surveyQuestions: new Set(),
    landingPages: new Set(),
  };
  const seenSlugs = new Set<string>();
  const errors: string[] = [];

  for (const fragment of fragments ?? []) {
    const unwrapped = unwrapFragmentResources(fragment.content, fragment.path);
    if (!unwrapped.ok) {
      errors.push(...unwrapped.errors);
      continue;
    }
    const { container } = unwrapped;

    for (const [key, value] of Object.entries(container)) {
      if (FRAGMENT_ENVELOPE_META_KEYS.has(key)) continue;
      const domain = FRAGMENT_RESOURCE_KEY_TO_DOMAIN[key];
      if (domain === undefined) {
        errors.push(`fragment "${fragment.path}": unsupported resource key "${key}"`);
        continue;
      }
      if (!Array.isArray(value)) {
        errors.push(`fragment "${fragment.path}".${key}: must be an array`);
        continue;
      }

      for (let i = 0; i < value.length; i++) {
        const item = value[i];
        const label = `fragment "${fragment.path}".${key}[${i}]`;

        switch (domain) {
          case "blocks": {
            const parsed = BlockSchema.safeParse(item);
            if (!parsed.success) {
              errors.push(...zodIssues(parsed.error, label));
              break;
            }
            const surfaceError = checkBlockSurfaceInvariant(parsed.data, label);
            if (surfaceError !== null) {
              errors.push(surfaceError);
              break;
            }
            if (seenKeys.blocks.has(parsed.data.key)) {
              errors.push(
                `${label}: duplicate block key "${parsed.data.key}" in extension fragments`,
              );
              break;
            }
            seenKeys.blocks.add(parsed.data.key);
            blocks.push(parsed.data);
            break;
          }
          case "rulesets": {
            const parsed = RulesetSchema.safeParse(item);
            if (!parsed.success) {
              errors.push(...zodIssues(parsed.error, label));
              break;
            }
            if (seenKeys.rulesets.has(parsed.data.id)) {
              errors.push(
                `${label}: duplicate ruleset id "${parsed.data.id}" in extension fragments`,
              );
              break;
            }
            seenKeys.rulesets.add(parsed.data.id);
            rulesets.push(parsed.data);
            break;
          }
          case "promoPlacements": {
            const normalized = normalizePromoInput(item, label);
            if (!normalized.ok) {
              errors.push(...normalized.errors);
              break;
            }
            const parsed = PromoPlacementSchema.safeParse(normalized.value);
            if (!parsed.success) {
              errors.push(...zodIssues(parsed.error, label));
              break;
            }
            if (seenKeys.promoPlacements.has(parsed.data.key)) {
              errors.push(
                `${label}: duplicate promo placement key "${parsed.data.key}" in extension fragments`,
              );
              break;
            }
            seenKeys.promoPlacements.add(parsed.data.key);
            promoPlacements.push(parsed.data);
            break;
          }
          case "surveyQuestions": {
            const parsed = SurveySchema.safeParse(item);
            if (!parsed.success) {
              errors.push(...zodIssues(parsed.error, label));
              break;
            }
            if (seenKeys.surveyQuestions.has(parsed.data.key)) {
              errors.push(
                `${label}: duplicate survey question key "${parsed.data.key}" in extension fragments`,
              );
              break;
            }
            seenKeys.surveyQuestions.add(parsed.data.key);
            surveyQuestions.push(parsed.data);
            break;
          }
          case "landingPages": {
            const parsed = LandingPageSchema.safeParse(item);
            if (!parsed.success) {
              errors.push(...zodIssues(parsed.error, label));
              break;
            }
            if (seenKeys.landingPages.has(parsed.data.key)) {
              errors.push(
                `${label}: duplicate landing page key "${parsed.data.key}" in extension fragments`,
              );
              break;
            }
            if (seenSlugs.has(parsed.data.slug)) {
              errors.push(
                `${label}: duplicate landing page slug "${parsed.data.slug}" in extension fragments`,
              );
              break;
            }
            seenKeys.landingPages.add(parsed.data.key);
            seenSlugs.add(parsed.data.slug);
            landingPages.push(parsed.data);
            break;
          }
        }
      }
    }
  }

  if (errors.length > 0) {
    throw new ExtensionError("INVALID_FRAGMENT", "Invalid extension config fragments", {
      errors: [...new Set(errors)],
    });
  }

  return {
    blocks: blocks.toSorted((a, b) => compareCodeUnits(a.key, b.key)),
    rulesets: rulesets.toSorted((a, b) => compareCodeUnits(a.id, b.id)),
    promoPlacements: promoPlacements.toSorted((a, b) => compareCodeUnits(a.key, b.key)),
    surveyQuestions: surveyQuestions.toSorted((a, b) => compareCodeUnits(a.key, b.key)),
    landingPages: landingPages.toSorted((a, b) => compareCodeUnits(a.key, b.key)),
  };
}

// ---------------------------------------------------------------------------------------------
// Ownership & Merge Planning

interface InstalledExtensionRow {
  readonly app_slug: string;
  readonly version: string;
  readonly pinned_sha: string | null;
  readonly manifest_sha256: string;
  readonly plan_hash: string;
  readonly owned_resources_json: unknown;
  readonly installed_by: string;
  readonly installed_at: Date | string;
  readonly updated_at: Date | string;
}

const EMPTY_OWNED: ExtensionOwnedResources = {
  blocks: [],
  rulesets: [],
  promoPlacements: [],
  surveyQuestions: [],
  landingPages: [],
};

function stringArray(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return [];
  const unique = new Set<string>();
  for (const entry of raw) {
    if (typeof entry === "string" && entry.length > 0) unique.add(entry);
  }
  return [...unique].toSorted(compareCodeUnits);
}

export function normalizeOwnedResources(raw: unknown): ExtensionOwnedResources {
  if (!isPlainObject(raw)) return EMPTY_OWNED;
  return {
    blocks: stringArray(raw["blocks"]),
    rulesets: stringArray(raw["rulesets"]),
    promoPlacements: stringArray(raw["promoPlacements"]),
    surveyQuestions: stringArray(raw["surveyQuestions"]),
    landingPages: stringArray(raw["landingPages"]),
  };
}

function ownedResourcesOf(parsed: ParsedExtensionResources): ExtensionOwnedResources {
  return {
    blocks: parsed.blocks.map((b) => b.key).toSorted(compareCodeUnits),
    rulesets: parsed.rulesets.map((r) => r.id).toSorted(compareCodeUnits),
    promoPlacements: parsed.promoPlacements.map((p) => p.key).toSorted(compareCodeUnits),
    surveyQuestions: parsed.surveyQuestions.map((s) => s.key).toSorted(compareCodeUnits),
    landingPages: parsed.landingPages.map((lp) => lp.key).toSorted(compareCodeUnits),
  };
}

function rowToInstalledExtension(row: InstalledExtensionRow): InstalledAppExtension {
  return {
    appSlug: row.app_slug,
    version: row.version,
    pinnedSha: row.pinned_sha,
    manifestSha256: row.manifest_sha256,
    planHash: row.plan_hash,
    ownedResources: normalizeOwnedResources(row.owned_resources_json),
    installedBy: row.installed_by,
    installedAt: new Date(row.installed_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function profileDomainMap(
  profile: ConvertProfile,
  domain: ExtensionResourceDomain,
): Map<string, unknown> {
  switch (domain) {
    case "blocks":
      return new Map(profile.blocks.map((b) => [b.key, b]));
    case "rulesets":
      return new Map(profile.rulesets.map((r) => [r.id, r]));
    case "promoPlacements":
      return new Map((profile.promoPlacements ?? []).map((p) => [p.key, p]));
    case "surveyQuestions":
      return new Map(profile.surveys.map((s) => [s.key, s]));
    case "landingPages":
      return new Map(profile.landingPages.map((lp) => [lp.key, lp]));
  }
}

interface ComputedExtensionPlan {
  readonly existingSelf: InstalledAppExtension | undefined;
  readonly ownedResources: ExtensionOwnedResources;
  readonly blockers: readonly ExtensionBlocker[];
  readonly diff: ExtensionDiff;
  readonly requiresReconsent: boolean;
  readonly planHash: string;
  readonly mergedProfile: ConvertProfile | null;
}

function buildMergedProfileCandidate(
  current: ConvertProfile,
  selfOwned: ExtensionOwnedResources,
  desired: ParsedExtensionResources,
  desiredOwned: ExtensionOwnedResources,
): ConvertProfile {
  const dropOrReplace = (domain: ExtensionResourceDomain): Set<string> =>
    new Set([...selfOwned[domain], ...desiredOwned[domain]]);

  const dropBlocks = dropOrReplace("blocks");
  const dropRulesets = dropOrReplace("rulesets");
  const dropPromos = dropOrReplace("promoPlacements");
  const dropSurveys = dropOrReplace("surveyQuestions");
  const dropPages = dropOrReplace("landingPages");

  const mergedPromos = [
    ...(current.promoPlacements ?? []).filter((p) => !dropPromos.has(p.key)),
    ...desired.promoPlacements,
  ];

  return {
    schemaVersion: SCHEMA_VERSION,
    host: current.host,
    rulesets: [...current.rulesets.filter((r) => !dropRulesets.has(r.id)), ...desired.rulesets],
    blocks: [...current.blocks.filter((b) => !dropBlocks.has(b.key)), ...desired.blocks],
    ...(mergedPromos.length > 0 ? { promoPlacements: mergedPromos } : {}),
    surveys: [
      ...current.surveys.filter((s) => !dropSurveys.has(s.key)),
      ...desired.surveyQuestions,
    ],
    experiments: [...current.experiments],
    landingPages: [
      ...current.landingPages.filter((lp) => !dropPages.has(lp.key)),
      ...desired.landingPages,
    ],
  };
}

function computeExtensionPlan(
  state: CurrentTenantState,
  installedRows: readonly InstalledExtensionRow[],
  request: {
    readonly appSlug: string;
    readonly version: string;
    readonly pinnedSha: string | null;
    readonly manifestSha256: string;
    readonly desired: ParsedExtensionResources;
  },
): ComputedExtensionPlan {
  const installed = installedRows.map(rowToInstalledExtension);
  const existingSelf = installed.find((ext) => ext.appSlug === request.appSlug);
  const selfOwned = existingSelf?.ownedResources ?? EMPTY_OWNED;
  const desiredOwned = ownedResourcesOf(request.desired);

  const otherOwners: Record<ExtensionResourceDomain, Map<string, string>> = {
    blocks: new Map(),
    rulesets: new Map(),
    promoPlacements: new Map(),
    surveyQuestions: new Map(),
    landingPages: new Map(),
  };
  for (const ext of installed) {
    if (ext.appSlug === request.appSlug) continue;
    for (const domain of EXTENSION_RESOURCE_DOMAINS) {
      for (const key of ext.ownedResources[domain]) {
        otherOwners[domain].set(key, ext.appSlug);
      }
    }
  }

  const blockers: ExtensionBlocker[] = [];

  for (const domain of EXTENSION_RESOURCE_DOMAINS) {
    const prefix = DIFF_PREFIX_BY_DOMAIN[domain];
    const currentMap = profileDomainMap(state.profile, domain);
    const selfSet = new Set(selfOwned[domain]);
    const others = otherOwners[domain];

    for (const key of desiredOwned[domain]) {
      const otherApp = others.get(key);
      const existsInProfile = currentMap.has(key);
      if (otherApp !== undefined) {
        blockers.push({
          code: "RESOURCE_KEY_CONFLICT",
          resource: `${prefix}:${key}`,
          owner: otherApp,
          message: `Resource "${prefix}:${key}" is already owned by installed extension "${otherApp}"`,
        });
      } else if (existsInProfile && !selfSet.has(key)) {
        blockers.push({
          code: "RESOURCE_KEY_CONFLICT",
          resource: `${prefix}:${key}`,
          owner: "merchant",
          message: `Resource "${prefix}:${key}" already exists in tenant configuration and is not owned by "${request.appSlug}"`,
        });
      }
    }
  }

  // Also detect landing-page slug collisions against merchant or sibling-app landing pages.
  const selfPageKeys = new Set(selfOwned.landingPages);
  const existingSlugOwners = new Map<string, { readonly key: string; readonly owner: string }>();
  for (const lp of state.profile.landingPages) {
    if (selfPageKeys.has(lp.key)) continue;
    const otherApp = otherOwners.landingPages.get(lp.key);
    existingSlugOwners.set(lp.slug, { key: lp.key, owner: otherApp ?? "merchant" });
  }
  for (const lp of request.desired.landingPages) {
    const slugConflict = existingSlugOwners.get(lp.slug);
    if (slugConflict !== undefined && slugConflict.key !== lp.key) {
      blockers.push({
        code: "LANDING_PAGE_SLUG_CONFLICT",
        resource: `landing_page:${lp.key}`,
        owner: slugConflict.owner,
        message: `Landing page "${lp.key}" uses slug "${lp.slug}" already claimed by ${slugConflict.owner} landing page "${slugConflict.key}"`,
      });
    }
  }

  blockers.sort((a, b) => {
    const r = compareCodeUnits(a.resource, b.resource);
    return r !== 0 ? r : compareCodeUnits(a.code, b.code);
  });

  // Validate the candidate merged profile through Convert's canonical validator (catches PCI/surface,
  // cross-references, Cart Transform single-currency, post-purchase step cycles, etc.).
  // When slug blockers exist, exclude conflicting non-owned pages ONLY for the validation probe so
  // unrelated PCI/cross-ref errors are still reported as 422 while slug conflicts stay 200/409 blockers.
  const candidate = buildMergedProfileCandidate(
    state.profile,
    selfOwned,
    request.desired,
    desiredOwned,
  );
  const probeProfile: ConvertProfile = blockers.some((b) => b.code === "LANDING_PAGE_SLUG_CONFLICT")
    ? {
        ...candidate,
        landingPages: [
          ...state.profile.landingPages.filter(
            (lp) =>
              !selfPageKeys.has(lp.key) &&
              !request.desired.landingPages.some((d) => d.key === lp.key || d.slug === lp.slug),
          ),
          ...request.desired.landingPages,
        ],
      }
    : candidate;

  const validated = parseConvertProfile(probeProfile);
  if (!validated.ok) {
    throw new ExtensionError(
      "INVALID_FRAGMENT",
      "Merged extension config fails Convert validation",
      {
        errors: validated.errors,
      },
    );
  }
  const canonicalCandidate = canonicalizeProfile(validated.value);

  // Enforce WCAG 2.1 AA contrast on newly added or modified custom Brand Kits only, so stored
  // fragments predating contrast enforcement remain readable and unchanged pages stay intact.
  const existingSelfPages = new Map(
    state.profile.landingPages
      .filter((lp) => selfPageKeys.has(lp.key))
      .map((lp) => [lp.key, lp] as const),
  );
  const contrastErrors: string[] = [];
  for (const desiredPage of request.desired.landingPages) {
    if (desiredPage.brandKit === undefined || desiredPage.brandKit.mode === "auto_theme") continue;
    const prevPage = existingSelfPages.get(desiredPage.key);
    if (
      prevPage !== undefined &&
      prevPage.brandKit !== undefined &&
      canonicalCompactJson(prevPage.brandKit) === canonicalCompactJson(desiredPage.brandKit)
    ) {
      continue;
    }
    const contrast = validateBrandKitContrast(desiredPage.brandKit);
    if (!contrast.ok) {
      const failing = contrast.pairs
        .filter((pair) => !pair.pass)
        .map((pair) => `${pair.pair} (${pair.ratio.toFixed(2)}:1 < ${pair.required}:1)`)
        .join(", ");
      contrastErrors.push(
        `landing_page "${desiredPage.key}".brandKit: fails WCAG 2.1 AA contrast (>= 4.5:1): ${failing}`,
      );
    }
  }
  if (contrastErrors.length > 0) {
    throw new ExtensionError(
      "INVALID_FRAGMENT",
      "Extension landing page Brand Kit fails WCAG 2.1 AA contrast (>= 4.5:1)",
      {
        errors: contrastErrors,
      },
    );
  }

  const added: string[] = [];
  const updated: string[] = [];
  const removed: string[] = [];
  const unchanged: string[] = [];
  const canonicalDesiredItems: Record<ExtensionResourceDomain, Record<string, unknown>> = {
    blocks: {},
    rulesets: {},
    promoPlacements: {},
    surveyQuestions: {},
    landingPages: {},
  };

  for (const domain of EXTENSION_RESOURCE_DOMAINS) {
    const prefix = DIFF_PREFIX_BY_DOMAIN[domain];
    const currentMap = profileDomainMap(state.profile, domain);
    const nextMap = profileDomainMap(canonicalCandidate, domain);
    const desiredKeys = desiredOwned[domain];
    const desiredSet = new Set(desiredKeys);
    const others = otherOwners[domain];

    for (const key of desiredKeys) {
      const prefixed = `${prefix}:${key}`;
      const before = currentMap.get(key);
      const after = nextMap.get(key);
      canonicalDesiredItems[domain][key] = after;
      if (before === undefined) {
        added.push(prefixed);
      } else if (canonicalCompactJson(before) === canonicalCompactJson(after)) {
        unchanged.push(prefixed);
      } else {
        updated.push(prefixed);
      }
    }

    for (const prevKey of selfOwned[domain]) {
      if (desiredSet.has(prevKey)) continue;
      if (others.has(prevKey)) continue;
      if (currentMap.has(prevKey)) {
        removed.push(`${prefix}:${prevKey}`);
      }
    }
  }

  const diff: ExtensionDiff = {
    added: added.toSorted(compareCodeUnits),
    updated: updated.toSorted(compareCodeUnits),
    removed: removed.toSorted(compareCodeUnits),
    unchanged: unchanged.toSorted(compareCodeUnits),
  };

  const hasDiffChanges =
    diff.added.length > 0 || diff.updated.length > 0 || diff.removed.length > 0;
  const requiresReconsent = existingSelf !== undefined && hasDiffChanges;

  const planHash = sha256Hex(
    canonicalCompactJson({
      schema: ARCHWAY_EXTENSION_SCHEMA_ID,
      host: ARCHWAY_EXTENSION_HOST,
      tenantId: state.tenant.tenant_id,
      baseDigest: state.digest,
      appSlug: request.appSlug,
      version: request.version,
      pinnedSha: request.pinnedSha,
      manifestSha256: request.manifestSha256,
      ownedResources: desiredOwned,
      diff,
      blockers,
      desiredItems: canonicalDesiredItems,
    }),
  );

  return {
    existingSelf,
    ownedResources: desiredOwned,
    blockers,
    diff,
    requiresReconsent,
    planHash,
    mergedProfile: blockers.length === 0 ? canonicalCandidate : null,
  };
}

// ---------------------------------------------------------------------------------------------
// DB Helpers & Public Service Entry Points

const txRole = (options: ServiceTxOptions) =>
  options.switchRole === undefined ? {} : { switchRole: options.switchRole };

async function readInstalledExtensionsInTx(
  client: DbClient,
  tenantId: string,
): Promise<readonly InstalledExtensionRow[]> {
  const res = await client.query<InstalledExtensionRow>(
    `select app_slug, version, pinned_sha, manifest_sha256, plan_hash,
            owned_resources_json, installed_by, installed_at, updated_at
     from convert.installed_app_extensions
     where workspace_id = $1
     order by app_slug asc`,
    [tenantId],
  );
  return res.rows;
}

async function mapTenantError<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof TenantNotFoundError) {
      throw new ExtensionError("TENANT_NOT_FOUND", "tenant not found");
    }
    if (error instanceof ConfigValidationError) {
      throw new ExtensionError("INVALID_FRAGMENT", error.message, { errors: error.errors });
    }
    throw error;
  }
}

export async function listInstalledExtensions(
  pool: pg.Pool,
  tenantId: string,
  options: ServiceTxOptions = {},
): Promise<ListExtensionsResult> {
  return mapTenantError(() =>
    withTenantTransaction(
      pool,
      tenantId,
      async (client) => {
        const tenantRes = await client.query<{ tenant_id: string }>(
          "select workspace_id::text AS tenant_id from convert.tenants where workspace_id = $1",
          [tenantId],
        );
        const tenant = tenantRes.rows[0];
        if (!tenant) {
          throw new TenantNotFoundError(tenantId);
        }
        const rows = await readInstalledExtensionsInTx(client, tenantId);
        return {
          ok: true,
          schema: ARCHWAY_EXTENSION_SCHEMA_ID,
          host: ARCHWAY_EXTENSION_HOST,
          tenantId: tenant.tenant_id,
          extensions: rows.map(rowToInstalledExtension),
        };
      },
      { isolationLevel: "repeatable read", readOnly: true, ...txRole(options) },
    ),
  );
}

export async function inspectAppExtension(
  pool: pg.Pool,
  tenantId: string,
  input: InspectExtensionInput,
  options: ServiceTxOptions = {},
): Promise<InspectExtensionResult> {
  const parsedInput = InspectExtensionRequestSchema.parse(input);
  const desired = parseExtensionFragments(parsedInput.extension.configFragments);
  const pinnedSha = parsedInput.pinnedSha ?? null;

  return mapTenantError(() =>
    withTenantTransaction(
      pool,
      tenantId,
      async (client) => {
        const state = await readCurrentStateInTx(client, tenantId, false);
        const installedRows = await readInstalledExtensionsInTx(client, tenantId);
        const plan = computeExtensionPlan(state, installedRows, {
          appSlug: parsedInput.appSlug,
          version: parsedInput.version,
          pinnedSha,
          manifestSha256: parsedInput.manifestSha256,
          desired,
        });
        return {
          ok: true,
          schema: ARCHWAY_EXTENSION_SCHEMA_ID,
          host: ARCHWAY_EXTENSION_HOST,
          tenantId: state.tenant.tenant_id,
          appSlug: parsedInput.appSlug,
          version: parsedInput.version,
          pinnedSha,
          manifestSha256: parsedInput.manifestSha256,
          installed: plan.existingSelf !== undefined,
          installedVersion: plan.existingSelf?.version ?? null,
          installable: plan.blockers.length === 0,
          requiresReconsent: plan.requiresReconsent,
          planHash: plan.planHash,
          diff: plan.diff,
          blockers: plan.blockers,
          ownedResources: plan.ownedResources,
        };
      },
      { isolationLevel: "repeatable read", readOnly: true, ...txRole(options) },
    ),
  );
}

export async function applyAppExtension(
  pool: pg.Pool,
  tenantId: string,
  input: ApplyExtensionInput,
  options: ApplyExtensionOptions,
): Promise<ApplyExtensionResult> {
  const parsedInput = ApplyExtensionRequestSchema.parse(input);
  const desired = parseExtensionFragments(parsedInput.extension.configFragments);
  const pinnedSha = parsedInput.pinnedSha ?? null;

  return mapTenantError(async () => {
    const actor = validateActor(options.actor);
    return withTenantTransaction(
      pool,
      tenantId,
      async (client) => {
        const state = await readCurrentStateInTx(client, tenantId, true);
        const installedRows = await readInstalledExtensionsInTx(client, tenantId);
        const plan = computeExtensionPlan(state, installedRows, {
          appSlug: parsedInput.appSlug,
          version: parsedInput.version,
          pinnedSha,
          manifestSha256: parsedInput.manifestSha256,
          desired,
        });

        if (
          parsedInput.expectedPlanHash !== undefined &&
          parsedInput.expectedPlanHash !== plan.planHash
        ) {
          throw new ExtensionError(
            "PLAN_HASH_MISMATCH",
            "expectedPlanHash does not match computed extension plan hash",
            {
              expectedPlanHash: parsedInput.expectedPlanHash,
              actualPlanHash: plan.planHash,
            },
          );
        }

        if (plan.blockers.length > 0 || plan.mergedProfile === null) {
          throw new ExtensionError(
            "RESOURCE_KEY_CONFLICT",
            "Extension conflicts with existing tenant or app-owned resources",
            { blockers: plan.blockers },
          );
        }

        const metadataUnchanged =
          plan.existingSelf !== undefined &&
          plan.existingSelf.version === parsedInput.version &&
          plan.existingSelf.pinnedSha === pinnedSha &&
          plan.existingSelf.manifestSha256 === parsedInput.manifestSha256 &&
          canonicalCompactJson(plan.existingSelf.ownedResources) ===
            canonicalCompactJson(plan.ownedResources);

        const profileResult = await persistProfileInTx(client, state, plan.mergedProfile, {
          actor,
          dryRun: false,
          beforeCommit: options.beforeCommit,
        });

        let saved: InstalledAppExtension;
        if (metadataUnchanged && profileResult.noOp && plan.existingSelf !== undefined) {
          saved = plan.existingSelf;
        } else {
          const upsertRes = await client.query<InstalledExtensionRow>(
            `insert into convert.installed_app_extensions
               (workspace_id, app_slug, version, pinned_sha, manifest_sha256, plan_hash,
                owned_resources_json, installed_by)
             values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
             on conflict (workspace_id, app_slug) do update set
               version = excluded.version,
               pinned_sha = excluded.pinned_sha,
               manifest_sha256 = excluded.manifest_sha256,
               plan_hash = excluded.plan_hash,
               owned_resources_json = excluded.owned_resources_json,
               installed_by = excluded.installed_by,
               updated_at = now()
             returning app_slug, version, pinned_sha, manifest_sha256, plan_hash,
                       owned_resources_json, installed_by, installed_at, updated_at`,
            [
              tenantId,
              parsedInput.appSlug,
              parsedInput.version,
              pinnedSha,
              parsedInput.manifestSha256,
              plan.planHash,
              JSON.stringify(plan.ownedResources),
              actor,
            ],
          );
          saved = rowToInstalledExtension(upsertRes.rows[0]!);
        }

        const noOp = metadataUnchanged && profileResult.noOp;
        return {
          ok: true,
          schema: ARCHWAY_EXTENSION_SCHEMA_ID,
          host: ARCHWAY_EXTENSION_HOST,
          tenantId: state.tenant.tenant_id,
          appSlug: saved.appSlug,
          version: saved.version,
          pinnedSha: saved.pinnedSha,
          manifestSha256: saved.manifestSha256,
          planHash: plan.planHash,
          applied: !noOp,
          noOp,
          configVersion: profileResult.version,
          configDigest: profileResult.digest,
          diff: plan.diff,
          ownedResources: saved.ownedResources,
          installedBy: saved.installedBy,
          installedAt: saved.installedAt,
          updatedAt: saved.updatedAt,
        };
      },
      txRole(options),
    );
  });
}

export async function uninstallAppExtension(
  pool: pg.Pool,
  tenantId: string,
  input: UninstallExtensionInput,
  options: UninstallExtensionOptions,
): Promise<UninstallExtensionResult> {
  const parsedInput = UninstallExtensionRequestSchema.parse(input);

  return mapTenantError(async () => {
    const actor = validateActor(options.actor);
    return withTenantTransaction(
      pool,
      tenantId,
      async (client) => {
        const state = await readCurrentStateInTx(client, tenantId, true);
        const installedRows = await readInstalledExtensionsInTx(client, tenantId);
        const selfRow = installedRows.find((r) => r.app_slug === parsedInput.appSlug);

        if (selfRow === undefined) {
          return {
            ok: true,
            schema: ARCHWAY_EXTENSION_SCHEMA_ID,
            host: ARCHWAY_EXTENSION_HOST,
            tenantId: state.tenant.tenant_id,
            appSlug: parsedInput.appSlug,
            uninstalled: false,
            removed: {},
          };
        }

        const selfOwned = normalizeOwnedResources(selfRow.owned_resources_json);

        // Defensive: never remove a key that another extension row also claims.
        const otherOwned: Record<ExtensionResourceDomain, Set<string>> = {
          blocks: new Set(),
          rulesets: new Set(),
          promoPlacements: new Set(),
          surveyQuestions: new Set(),
          landingPages: new Set(),
        };
        for (const row of installedRows) {
          if (row.app_slug === parsedInput.appSlug) continue;
          const owned = normalizeOwnedResources(row.owned_resources_json);
          for (const domain of EXTENSION_RESOURCE_DOMAINS) {
            for (const key of owned[domain]) otherOwned[domain].add(key);
          }
        }

        const removeSet = (domain: ExtensionResourceDomain): Set<string> =>
          new Set(selfOwned[domain].filter((k) => !otherOwned[domain].has(k)));

        const removeBlocks = removeSet("blocks");
        const removeRulesets = removeSet("rulesets");
        const removePromos = removeSet("promoPlacements");
        const removeSurveys = removeSet("surveyQuestions");
        const removePages = removeSet("landingPages");

        const current = state.profile;
        const keptBlocks = current.blocks.filter((b) => !removeBlocks.has(b.key));
        const keptRulesets = current.rulesets.filter((r) => !removeRulesets.has(r.id));
        const currentPromos = current.promoPlacements ?? [];
        const keptPromos = currentPromos.filter((p) => !removePromos.has(p.key));
        const keptSurveys = current.surveys.filter((s) => !removeSurveys.has(s.key));
        const keptPages = current.landingPages.filter((lp) => !removePages.has(lp.key));

        const removedCounts: ExtensionRemovedCounts = {
          blocks: current.blocks.length - keptBlocks.length,
          rulesets: current.rulesets.length - keptRulesets.length,
          promoPlacements: currentPromos.length - keptPromos.length,
          surveyQuestions: current.surveys.length - keptSurveys.length,
          landingPages: current.landingPages.length - keptPages.length,
        };

        const nextProfileCandidate: ConvertProfile = {
          schemaVersion: SCHEMA_VERSION,
          host: current.host,
          rulesets: keptRulesets,
          blocks: keptBlocks,
          ...(keptPromos.length > 0 ? { promoPlacements: keptPromos } : {}),
          surveys: keptSurveys,
          experiments: [...current.experiments],
          landingPages: keptPages,
        };

        const validated = parseConvertProfile(nextProfileCandidate);
        if (!validated.ok) {
          throw new ExtensionError(
            "RESOURCE_DEPENDENCY_CONFLICT",
            "Cannot uninstall extension while other tenant resources reference its owned resources",
            { errors: validated.errors },
          );
        }

        const profileResult = await persistProfileInTx(
          client,
          state,
          canonicalizeProfile(validated.value),
          {
            actor,
            dryRun: false,
            beforeCommit: options.beforeCommit,
          },
        );

        await client.query(
          "delete from convert.installed_app_extensions where workspace_id = $1 and app_slug = $2",
          [tenantId, parsedInput.appSlug],
        );

        return {
          ok: true,
          schema: ARCHWAY_EXTENSION_SCHEMA_ID,
          host: ARCHWAY_EXTENSION_HOST,
          tenantId: state.tenant.tenant_id,
          appSlug: parsedInput.appSlug,
          uninstalled: true,
          configVersion: profileResult.version,
          configDigest: profileResult.digest,
          removed: removedCounts,
        };
      },
      txRole(options),
    );
  });
}
