import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalizeProfile, compareCodeUnits, sortKeysDeep } from "./canonical.ts";
import {
  BlockSchema,
  ExperimentSchema,
  HostBindingSchema,
  LandingPageSchema,
  parseConvertProfile,
  PromoPlacementSchema,
  RulesetSchema,
  scanForSecretsOrPii,
  SCHEMA_VERSION,
  SECRET_SLOT_REF_RE,
  SurveySchema,
  type ConvertProfile,
  type ProfileBlock,
  type ProfileExperiment,
  type ProfileLandingPage,
  type ProfileRuleset,
  type ProfileSurvey,
} from "./schema.ts";

export const CONVERT_CONFIG_SCHEMA_ID = "archway.convert.config.v1" as const;
export const CONVERT_CONFIG_SCHEMA_VERSION = "1" as const;
export const CONVERT_CONFIG_SCHEMA_URI =
  "https://schemas.archwayai.com/config/archway.convert.config.v1.json" as const;
export const LEGACY_CONVERT_PROFILE_ADAPTER = "convert-profile.v1.0.0" as const;

export const MAX_CONFIG_JSON_DEPTH = 32;
export const MAX_CONFIG_JSON_NODES = 10_000;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const REVISION_RE = /^cfg_[0-9a-f]{16}$/;
const PLAN_HASH_RE = /^sha256:[0-9a-f]{64}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export const CONFIG_SECTIONS = [
  "host",
  "rulesets",
  "blocks",
  "promo_placements",
  "surveys",
  "experiments",
  "landing_pages",
] as const;
export type ConfigSection = (typeof CONFIG_SECTIONS)[number];
type KeyedSection = Exclude<ConfigSection, "host">;
const KEYED_SECTIONS = CONFIG_SECTIONS.filter((s): s is KeyedSection => s !== "host");

/** The legacy `convert-profile.json` key for each v1 section. */
const LEGACY_SECTION_KEYS: Record<ConfigSection, string> = {
  host: "host",
  rulesets: "rulesets",
  blocks: "blocks",
  promo_placements: "promoPlacements",
  surveys: "surveys",
  experiments: "experiments",
  landing_pages: "landingPages",
};
/** Legacy host fields whose v1 name differs. */
const LEGACY_HOST_FIELDS: Readonly<Record<string, string>> = {
  secretSlotRef: "secret_slot_ref",
  webhookSecretSlotRef: "webhook_secret_slot_ref",
};
const ENVELOPE_METADATA_KEYS = new Set([
  "schema",
  "schema_version",
  "content_sha256",
  "schemaVersion",
]);

export type ConfigV1ErrorCode =
  | "VALIDATION_FAILED"
  | "INVALID_PRECONDITION"
  | "PRECONDITION_REQUIRED"
  | "TENANT_NOT_FOUND"
  | "REVISION_CONFLICT"
  | "PLAN_HASH_MISMATCH"
  | "IDEMPOTENCY_CONFLICT";

const STATUS_BY_CODE: Record<ConfigV1ErrorCode, 400 | 404 | 409> = {
  VALIDATION_FAILED: 400,
  INVALID_PRECONDITION: 400,
  PRECONDITION_REQUIRED: 400,
  TENANT_NOT_FOUND: 404,
  REVISION_CONFLICT: 409,
  PLAN_HASH_MISMATCH: 409,
  IDEMPOTENCY_CONFLICT: 409,
};

/** A fail-closed config v1 refusal. `status` is the HTTP status every surface maps it to. */
export class ConfigV1Error extends Error {
  readonly code: ConfigV1ErrorCode;
  readonly status: 400 | 404 | 409;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: ConfigV1ErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "ConfigV1Error";
    this.code = code;
    this.status = STATUS_BY_CODE[code];
    this.details = details;
  }
}

// ---------------------------------------------------------------------------------------------
// Schema

export const SecretRefSchema = z.strictObject({
  $secretRef: z
    .string()
    .max(256)
    .regex(
      SECRET_SLOT_REF_RE,
      "$secretRef must be a secret reference URI without '..' (e.g. doppler:project/config:KEY)",
    )
    .refine((v) => scanForSecretsOrPii(v).length === 0, "$secretRef must not embed a secret"),
});
export type SecretRef = z.infer<typeof SecretRefSchema>;

const {
  secretSlotRef: _secretSlotRef,
  webhookSecretSlotRef: _webhookSecretSlotRef,
  ...hostShape
} = HostBindingSchema.shape;
const HostV1Schema = z.strictObject({
  ...hostShape,
  secret_slot_ref: SecretRefSchema.nullable().default(null),
  webhook_secret_slot_ref: SecretRefSchema.nullable().default(null),
});
/** Host keys an overlay may name (even to delete them with `null`), per base document format. */
const V1_HOST_KEYS: readonly string[] = Object.keys(HostV1Schema.shape);
const LEGACY_HOST_KEYS: readonly string[] = Object.keys(HostBindingSchema.shape);

const [PromoBarSchema, PromoOverlaySchema] = PromoPlacementSchema.options;
const { campaignsWebhookSlotRef: _campaignsWebhookSlotRef, ...leadCaptureShape } =
  PromoOverlaySchema.shape.leadCapture.unwrap().shape;
const PromoPlacementV1Schema = z.discriminatedUnion("kind", [
  PromoBarSchema,
  z.strictObject({
    ...PromoOverlaySchema.shape,
    leadCapture: z
      .strictObject({
        ...leadCaptureShape,
        campaigns_webhook_secret_ref: SecretRefSchema.optional(),
      })
      .optional(),
  }),
]);

const ResourcesV1Schema = z.strictObject({
  host: HostV1Schema,
  rulesets: z.array(RulesetSchema),
  blocks: z.array(BlockSchema),
  promo_placements: z.array(PromoPlacementV1Schema),
  surveys: z.array(SurveySchema),
  experiments: z.array(ExperimentSchema),
  landing_pages: z.array(LandingPageSchema),
});

const DocumentShape = {
  schema: z.literal(CONVERT_CONFIG_SCHEMA_ID),
  schema_version: z.literal(CONVERT_CONFIG_SCHEMA_VERSION),
  content_sha256: z.string().regex(SHA256_HEX_RE).optional(),
};
const DocumentV1Schema = z.strictObject({ ...DocumentShape, resources: ResourcesV1Schema });
const PartialDocumentV1Schema = z.strictObject({
  ...DocumentShape,
  resources: ResourcesV1Schema.partial(),
});

export type HostV1 = z.infer<typeof HostV1Schema>;
export type PromoPlacementV1 = z.infer<typeof PromoPlacementV1Schema>;
export interface ConvertConfigResourcesV1 {
  readonly host: HostV1;
  readonly rulesets: readonly ProfileRuleset[];
  readonly blocks: readonly ProfileBlock[];
  readonly promo_placements: readonly PromoPlacementV1[];
  readonly surveys: readonly ProfileSurvey[];
  readonly experiments: readonly ProfileExperiment[];
  readonly landing_pages: readonly ProfileLandingPage[];
}
export interface ConvertConfigDocumentV1 {
  readonly schema: typeof CONVERT_CONFIG_SCHEMA_ID;
  readonly schema_version: typeof CONVERT_CONFIG_SCHEMA_VERSION;
  readonly content_sha256: string;
  readonly resources: ConvertConfigResourcesV1;
}

export function generateConvertConfigV1JsonSchema(): Record<string, unknown> {
  const generated = z.toJSONSchema(DocumentV1Schema, {
    target: "draft-2020-12",
    io: "input",
  }) as Record<string, unknown>;
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: CONVERT_CONFIG_SCHEMA_URI,
    title: "Archway Convert Config (archway.convert.config.v1)",
    description:
      "Secret-free, PII-free Archway Convert configuration envelope. content_sha256 is the SHA-256 of the compact, key-sorted JSON of { resources, schema, schema_version }.",
    ...generated,
  };
}

// ---------------------------------------------------------------------------------------------
// Hashing

export function canonicalCompactJson(value: unknown): string {
  return JSON.stringify(sortKeysDeep(value));
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function contentSha256(resources: unknown): string {
  return sha256Hex(
    canonicalCompactJson({
      resources,
      schema: CONVERT_CONFIG_SCHEMA_ID,
      schema_version: CONVERT_CONFIG_SCHEMA_VERSION,
    }),
  );
}

export function revisionOf(contentSha: string): string {
  return `cfg_${contentSha.slice(0, 16)}`;
}

/** Accepts `cfg_<16 hex>` with or without surrounding ETag quotes; `null` when malformed. */
export function parseExpectedRevisionValue(raw: string): string | null {
  const trimmed = raw.trim();
  const unquoted =
    trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
      ? trimmed.slice(1, -1)
      : trimmed;
  return REVISION_RE.test(unquoted) ? unquoted : null;
}

export function parsePlanHashValue(raw: string): string | null {
  const trimmed = raw.trim();
  return PLAN_HASH_RE.test(trimmed) ? trimmed : null;
}

// ---------------------------------------------------------------------------------------------
// Adapters

const toRef = (value: string | undefined): SecretRef | null =>
  value === undefined ? null : { $secretRef: value };

type Promo = NonNullable<ConvertProfile["promoPlacements"]>[number];

function promoToV1(promo: Promo): PromoPlacementV1 {
  if (promo.kind !== "promo_overlay" || !promo.leadCapture) return promo;
  const { campaignsWebhookSlotRef, ...lead } = promo.leadCapture;
  return {
    ...promo,
    leadCapture: {
      ...lead,
      ...(campaignsWebhookSlotRef === undefined
        ? {}
        : { campaigns_webhook_secret_ref: { $secretRef: campaignsWebhookSlotRef } }),
    },
  };
}

function promoFromV1(promo: PromoPlacementV1): Promo {
  if (promo.kind !== "promo_overlay" || !promo.leadCapture) return promo;
  const { campaigns_webhook_secret_ref, ...lead } = promo.leadCapture;
  return {
    ...promo,
    leadCapture: {
      ...lead,
      ...(campaigns_webhook_secret_ref
        ? { campaignsWebhookSlotRef: campaigns_webhook_secret_ref.$secretRef }
        : {}),
    },
  };
}

function resourcesFromCanonicalProfile(profile: ConvertProfile): ConvertConfigResourcesV1 {
  const { secretSlotRef, webhookSecretSlotRef, ...host } = profile.host;
  return sortKeysDeep({
    host: {
      ...host,
      secret_slot_ref: toRef(secretSlotRef),
      webhook_secret_slot_ref: toRef(webhookSecretSlotRef),
    },
    rulesets: profile.rulesets,
    blocks: profile.blocks,
    promo_placements: (profile.promoPlacements ?? []).map(promoToV1),
    surveys: profile.surveys,
    experiments: profile.experiments,
    landing_pages: profile.landingPages,
  }) as ConvertConfigResourcesV1;
}

function documentOf(resources: ConvertConfigResourcesV1): ConvertConfigDocumentV1 {
  return {
    schema: CONVERT_CONFIG_SCHEMA_ID,
    schema_version: CONVERT_CONFIG_SCHEMA_VERSION,
    content_sha256: contentSha256(resources),
    resources,
  };
}

/** Lossless: `fromConvertConfigV1(toConvertConfigV1(p))` deep-equals `canonicalizeProfile(p)`. */
export function toConvertConfigV1(profile: ConvertProfile): ConvertConfigDocumentV1 {
  return documentOf(resourcesFromCanonicalProfile(canonicalizeProfile(profile)));
}

function profileFromResources(resources: ConvertConfigResourcesV1): ConvertProfile {
  const { secret_slot_ref, webhook_secret_slot_ref, ...host } = resources.host;
  const promos = resources.promo_placements.map(promoFromV1);
  return {
    schemaVersion: SCHEMA_VERSION,
    host: {
      ...host,
      ...(secret_slot_ref ? { secretSlotRef: secret_slot_ref.$secretRef } : {}),
      ...(webhook_secret_slot_ref
        ? { webhookSecretSlotRef: webhook_secret_slot_ref.$secretRef }
        : {}),
    },
    rulesets: [...resources.rulesets],
    blocks: [...resources.blocks],
    ...(promos.length ? { promoPlacements: promos } : {}),
    surveys: [...resources.surveys],
    experiments: [...resources.experiments],
    landingPages: [...resources.landing_pages],
  };
}

export function fromConvertConfigV1(doc: ConvertConfigDocumentV1): ConvertProfile {
  return canonicalizeProfile(profileFromResources(doc.resources));
}

export function configRevision(doc: ConvertConfigDocumentV1): string {
  return revisionOf(doc.content_sha256);
}

// ---------------------------------------------------------------------------------------------
// Untrusted JSON guards

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/** Iterative, so hostile nesting cannot exhaust the stack; stops at the first node over a bound. */
export function jsonShapeErrors(value: unknown, label = "$"): string[] {
  const errors: string[] = [];
  const stack: Array<{ value: unknown; path: string; depth: number }> = [
    { value, path: label, depth: 0 },
  ];
  let nodes = 0;
  while (stack.length > 0) {
    const { value: node, path, depth } = stack.pop()!;
    if (++nodes > MAX_CONFIG_JSON_NODES) {
      errors.push(`${label}: JSON exceeds ${MAX_CONFIG_JSON_NODES} nodes`);
      return errors;
    }
    if (depth > MAX_CONFIG_JSON_DEPTH) {
      errors.push(`${path}: JSON nesting exceeds ${MAX_CONFIG_JSON_DEPTH} levels`);
      return errors;
    }
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) {
        stack.push({ value: node[i], path: `${path}[${i}]`, depth: depth + 1 });
      }
    } else if (node !== null && typeof node === "object") {
      if (!isPlainObject(node)) {
        errors.push(`${path}: only plain JSON objects are accepted`);
        continue;
      }
      for (const key of Object.keys(node)) {
        if (FORBIDDEN_KEYS.has(key)) {
          errors.push(`${path}: forbidden key "${key}"`);
          continue;
        }
        stack.push({ value: node[key], path: `${path}.${key}`, depth: depth + 1 });
      }
    } else if (
      typeof node !== "string" &&
      typeof node !== "boolean" &&
      node !== null &&
      !(typeof node === "number" && Number.isFinite(node))
    ) {
      errors.push(`${path}: not a JSON value`);
    }
  }
  return errors;
}

/** RFC 7396 JSON Merge Patch: objects merge recursively, `null` deletes, anything else replaces. */
function mergePatch(target: unknown, patch: unknown): unknown {
  if (!isPlainObject(patch)) return patch;
  const result: Record<string, unknown> = isPlainObject(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete result[key];
    else result[key] = mergePatch(result[key], value);
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// Validation

export interface ConvertConfigValidationOptions {
  /** A JSON Merge Patch applied to the input document before validation. */
  readonly overlay?: Record<string, unknown> | null | undefined;
  /** Allows omitted `resources` sections (non-destructive diff/apply). */
  readonly partial?: boolean | undefined;
}

export type PartialResourcesV1 = Partial<ConvertConfigResourcesV1>;

export type ConvertConfigValidationResult =
  | {
      readonly valid: true;
      readonly errors: readonly [];
      readonly schema: typeof CONVERT_CONFIG_SCHEMA_ID;
      readonly schema_version: typeof CONVERT_CONFIG_SCHEMA_VERSION;
      readonly adapted_from: typeof LEGACY_CONVERT_PROFILE_ADAPTER | null;
      readonly overlay_applied: boolean;
      readonly specified_sections: readonly ConfigSection[];
      /**
       * Sorted v1 host fields the caller explicitly wrote (including explicit `null`s and keys an overlay deleted),
       * so an omitted `secret_slot_ref` stays distinguishable from `secret_slot_ref: null`. Empty without `host`.
       */
      readonly specified_host_fields: readonly string[];
      /** Canonical form of every specified section. */
      readonly resources: PartialResourcesV1;
      /** The complete document, when every section is specified. */
      readonly document: ConvertConfigDocumentV1 | null;
      readonly revision: string | null;
      readonly content_sha256: string | null;
    }
  | {
      readonly valid: false;
      readonly errors: readonly string[];
      readonly adapted_from: typeof LEGACY_CONVERT_PROFILE_ADAPTER | null;
    };

type Parsed =
  | { ok: true; resources: PartialResourcesV1; sections: ConfigSection[] }
  | { ok: false; errors: string[] };

const PLACEHOLDER_HOST: HostV1 = {
  adapter: "commerce",
  deployment: "placeholder",
  apiVersion: "",
  scopes: [],
  secret_slot_ref: null,
  webhook_secret_slot_ref: null,
};

/** Canonicalizes each specified section independently, exactly as a full document would be. */
function canonicalSections(
  resources: PartialResourcesV1,
  sections: readonly ConfigSection[],
): PartialResourcesV1 {
  const full = resourcesFromCanonicalProfile(
    canonicalizeProfile(
      profileFromResources({
        host: resources.host ?? PLACEHOLDER_HOST,
        rulesets: resources.rulesets ?? [],
        blocks: resources.blocks ?? [],
        promo_placements: resources.promo_placements ?? [],
        surveys: resources.surveys ?? [],
        experiments: resources.experiments ?? [],
        landing_pages: resources.landing_pages ?? [],
      }),
    ),
  );
  const picked: Record<string, unknown> = {};
  for (const section of sections) picked[section] = full[section];
  return picked as PartialResourcesV1;
}

function zodErrors(error: z.ZodError, prefix: string[] = []): string[] {
  return error.issues.map((issue) => {
    const path = [...prefix, ...issue.path.map(String)];
    return `${path.length ? path.join(".") : "$"}: ${issue.message}`;
  });
}

function parseEnvelope(input: Record<string, unknown>, partial: boolean): Parsed {
  const parsed = (partial ? PartialDocumentV1Schema : DocumentV1Schema).safeParse(input);
  if (!parsed.success) return { ok: false, errors: zodErrors(parsed.error) };
  const resources = parsed.data.resources as PartialResourcesV1;
  const sections = CONFIG_SECTIONS.filter((s) => resources[s] !== undefined);
  return { ok: true, resources: canonicalSections(resources, sections), sections };
}

/**
 * A legacy profile is complete by definition (its schema defaults every list), but a partial plan only manages
 * the sections the raw input actually names, exactly as an equivalent v1 document would.
 */
function parseLegacy(input: Record<string, unknown>, partial: boolean): Parsed {
  const parsed = parseConvertProfile(input);
  if (!parsed.ok) return { ok: false, errors: [...parsed.errors] };
  const full = resourcesFromCanonicalProfile(canonicalizeProfile(parsed.value));
  const sections = partial
    ? CONFIG_SECTIONS.filter((s) => Object.hasOwn(input, LEGACY_SECTION_KEYS[s]))
    : [...CONFIG_SECTIONS];
  const picked: Record<string, unknown> = {};
  for (const section of sections) picked[section] = full[section];
  return { ok: true, resources: picked as PartialResourcesV1, sections };
}

function isLegacyProfile(input: Record<string, unknown>): boolean {
  return input["schema"] === undefined && input["schemaVersion"] !== undefined;
}

function parseDocument(input: Record<string, unknown>, partial: boolean): Parsed {
  if (isLegacyProfile(input)) return parseLegacy(input, partial);
  if (input["schema"] !== CONVERT_CONFIG_SCHEMA_ID) {
    return {
      ok: false,
      errors: [`schema: expected "${CONVERT_CONFIG_SCHEMA_ID}" or a legacy convert-profile.json`],
    };
  }
  const parsed = parseEnvelope(input, partial);
  if (!parsed.ok) return parsed;
  if (parsed.sections.length === CONFIG_SECTIONS.length) {
    const full = parseConvertProfile(
      profileFromResources(parsed.resources as ConvertConfigResourcesV1),
    );
    if (!full.ok) return { ok: false, errors: [...full.errors] };
  }
  return parsed;
}

/**
 * An overlay only patches configuration: `resources` sections of a v1 document, or the known domains of a legacy
 * profile. It never rewrites envelope metadata or the digest, and unknown keys fail even when their value is `null`.
 */
function overlayErrors(overlay: Record<string, unknown>, legacy: boolean): string[] {
  const errors: string[] = [];
  const allowed: readonly string[] = legacy ? Object.values(LEGACY_SECTION_KEYS) : ["resources"];
  for (const key of Object.keys(overlay)) {
    if (ENVELOPE_METADATA_KEYS.has(key)) {
      errors.push(`$overlay.${key}: an overlay cannot rewrite envelope metadata or the digest`);
    } else if (!allowed.includes(key)) {
      errors.push(`$overlay.${key}: unknown overlay key (allowed: ${allowed.join(", ")})`);
    }
  }
  if (!legacy && Object.hasOwn(overlay, "resources")) {
    const resources = overlay["resources"];
    if (!isPlainObject(resources)) {
      errors.push("$overlay.resources: must be a JSON object");
    } else {
      for (const key of Object.keys(resources)) {
        if (!(CONFIG_SECTIONS as readonly string[]).includes(key)) {
          errors.push(
            `$overlay.resources.${key}: unknown resource section (allowed: ${CONFIG_SECTIONS.join(", ")})`,
          );
        }
      }
    }
  }
  const host = rawHostOf(overlay, legacy);
  if (host !== null) {
    const allowedHost = legacy ? LEGACY_HOST_KEYS : V1_HOST_KEYS;
    const path = legacy ? "$overlay.host" : "$overlay.resources.host";
    for (const key of Object.keys(host)) {
      if (!allowedHost.includes(key)) {
        errors.push(`${path}.${key}: unknown host key (allowed: ${allowedHost.join(", ")})`);
      }
    }
  }
  return errors;
}

function rawHostOf(document: unknown, legacy: boolean): Record<string, unknown> | null {
  if (!isPlainObject(document)) return null;
  const host = legacy
    ? document["host"]
    : isPlainObject(document["resources"])
      ? document["resources"]["host"]
      : undefined;
  return isPlainObject(host) ? host : null;
}

/**
 * The v1 host fields the caller actually wrote, before schema defaults: every key of the (post-overlay) host
 * input, plus every host key the overlay touched, including the ones it deleted with `null`.
 */
function specifiedHostFields(
  merged: Record<string, unknown>,
  overlay: Record<string, unknown> | null,
  legacy: boolean,
): ReadonlySet<string> {
  const fields = new Set<string>();
  for (const host of [rawHostOf(merged, legacy), rawHostOf(overlay, legacy)]) {
    for (const key of Object.keys(host ?? {})) {
      fields.add(legacy ? (LEGACY_HOST_FIELDS[key] ?? key) : key);
    }
  }
  return fields;
}

/**
 * Validates an `archway.convert.config.v1` envelope or a legacy `convert-profile.json`, optionally after merging
 * an overlay. Raw input is bounded, prototype-safe, and secret/PII scanned before any schema work.
 */
export function validateConvertConfigV1(
  input: unknown,
  options: ConvertConfigValidationOptions = {},
): ConvertConfigValidationResult {
  const overlay = options.overlay ?? null;
  const fail = (errors: readonly string[], adapted: boolean): ConvertConfigValidationResult => ({
    valid: false,
    errors: [...new Set(errors)],
    adapted_from: adapted ? LEGACY_CONVERT_PROFILE_ADAPTER : null,
  });

  const shapeErrors = [
    ...jsonShapeErrors(input, "$"),
    ...(overlay === null ? [] : jsonShapeErrors(overlay, "$overlay")),
  ];
  if (!isPlainObject(input)) shapeErrors.push("$: config must be a JSON object");
  if (overlay !== null && !isPlainObject(overlay)) {
    shapeErrors.push("$overlay: overlay must be a JSON object");
  }
  if (shapeErrors.length > 0 || !isPlainObject(input)) return fail(shapeErrors, false);

  const legacy = isLegacyProfile(input);
  const securityErrors = [
    ...scanForSecretsOrPii(input),
    ...(overlay === null ? [] : scanForSecretsOrPii(overlay, "$overlay")),
  ];
  if (securityErrors.length > 0) return fail(securityErrors, legacy);
  if (overlay !== null) {
    const invalidOverlay = overlayErrors(overlay, legacy);
    if (invalidOverlay.length > 0) return fail(invalidOverlay, legacy);
  }

  const partial = options.partial === true;
  const base = parseDocument(input, partial);
  if (!base.ok) return fail(base.errors, legacy);

  const claimed = input["content_sha256"];
  if (typeof claimed === "string") {
    const actual = contentSha256(base.resources);
    if (claimed !== actual) {
      return fail(
        [`content_sha256: mismatch (document claims ${claimed}, content hashes to ${actual})`],
        legacy,
      );
    }
  }

  let result = base;
  let merged: Record<string, unknown> = input;
  if (overlay !== null) {
    const { content_sha256: _ignored, ...unhashed } = input;
    merged = mergePatch(unhashed, overlay) as Record<string, unknown>;
    const mergedErrors = scanForSecretsOrPii(merged);
    if (mergedErrors.length > 0) return fail(mergedErrors, legacy);
    const overlaid = parseDocument(merged, partial);
    if (!overlaid.ok)
      return fail(
        overlaid.errors.map((e) => `(after overlay) ${e}`),
        legacy,
      );
    result = overlaid;
  }

  const complete = result.sections.length === CONFIG_SECTIONS.length;
  const document = complete ? documentOf(result.resources as ConvertConfigResourcesV1) : null;
  return {
    valid: true,
    errors: [],
    schema: CONVERT_CONFIG_SCHEMA_ID,
    schema_version: CONVERT_CONFIG_SCHEMA_VERSION,
    adapted_from: legacy ? LEGACY_CONVERT_PROFILE_ADAPTER : null,
    overlay_applied: overlay !== null,
    specified_sections: result.sections,
    specified_host_fields: result.sections.includes("host")
      ? [...specifiedHostFields(merged, overlay, legacy)].toSorted(compareCodeUnits)
      : [],
    resources: result.resources,
    document,
    revision: document ? configRevision(document) : null,
    content_sha256: document?.content_sha256 ?? null,
  };
}

// ---------------------------------------------------------------------------------------------
// Diff

export type ConfigOperationAction = "create" | "update" | "delete" | "unchanged";

export interface ConfigOperation {
  /** `host` or `<section>:<key>`. */
  readonly resource: string;
  readonly action: ConfigOperationAction;
  readonly before: unknown;
  readonly after: unknown;
}

export interface ConvertConfigDiffPlan {
  readonly schema: typeof CONVERT_CONFIG_SCHEMA_ID;
  readonly schema_version: typeof CONVERT_CONFIG_SCHEMA_VERSION;
  readonly adapted_from: typeof LEGACY_CONVERT_PROFILE_ADAPTER | null;
  readonly prune: boolean;
  readonly base_revision: string;
  readonly desired_revision: string;
  readonly plan_hash: string;
  readonly in_sync: boolean;
  readonly has_changes: boolean;
  readonly summary: {
    readonly create: number;
    readonly update: number;
    readonly delete: number;
    readonly unchanged: number;
  };
  readonly risk: { readonly level: "low" | "medium" | "high"; readonly reasons: readonly string[] };
  readonly operations: readonly ConfigOperation[];
  readonly specified_sections: readonly ConfigSection[];
  /** Host fields the desired input explicitly wrote; see `ConvertConfigValidationResult.specified_host_fields`. */
  readonly specified_host_fields: readonly string[];
  /** Current resources that the desired document does not mention and that were kept because `prune` is off. */
  readonly unmanaged: readonly string[];
  readonly desired: {
    readonly schema: typeof CONVERT_CONFIG_SCHEMA_ID;
    readonly schema_version: typeof CONVERT_CONFIG_SCHEMA_VERSION;
    readonly resources: PartialResourcesV1;
  };
  readonly effective_desired: ConvertConfigDocumentV1;
}

export interface DiffConvertConfigOptions {
  readonly overlay?: Record<string, unknown> | null | undefined;
  /** Delete current keys that a specified section omits. Defaults to false. */
  readonly prune?: boolean | undefined;
}

type Keyed = { readonly id?: string; readonly key?: string };
const itemKey = (section: KeyedSection, item: Keyed): string =>
  (section === "rulesets" ? item.id : item.key) ?? "";

/**
 * `prune` replaces the host binding wholesale. Otherwise only the fields the caller wrote overwrite the current
 * binding: an explicit `null` clears a secret ref, and a field an overlay deleted is removed.
 */
function effectiveHost(
  current: HostV1,
  desired: HostV1 | undefined,
  specified: ReadonlySet<string>,
  prune: boolean,
): HostV1 {
  if (desired === undefined) return current;
  if (prune) return desired;
  const next: Record<string, unknown> = { ...current };
  for (const field of specified) {
    const value = (desired as Record<string, unknown>)[field];
    if (value === undefined) delete next[field];
    else next[field] = value;
  }
  return next as HostV1;
}

/** Throws `ConfigV1Error` (`VALIDATION_FAILED`) when the desired or effective document is invalid. */
export function diffConvertConfigV1(
  current: ConvertConfigDocumentV1,
  desiredInput: unknown,
  options: DiffConvertConfigOptions = {},
): ConvertConfigDiffPlan {
  const prune = options.prune === true;
  const validation = validateConvertConfigV1(desiredInput, {
    overlay: options.overlay ?? null,
    partial: true,
  });
  if (!validation.valid) {
    throw new ConfigV1Error("VALIDATION_FAILED", "desired config is invalid", {
      errors: validation.errors,
    });
  }
  const desired = validation.resources;

  const unmanaged: string[] = [];
  const effectiveRaw: Record<string, unknown> = {
    host: effectiveHost(
      current.resources.host,
      desired.host,
      new Set(validation.specified_host_fields),
      prune,
    ),
  };
  for (const section of KEYED_SECTIONS) {
    const currentItems = current.resources[section] as readonly Keyed[];
    const desiredItems = desired[section] as readonly Keyed[] | undefined;
    if (desiredItems === undefined) {
      effectiveRaw[section] = currentItems;
      for (const item of currentItems) unmanaged.push(`${section}:${itemKey(section, item)}`);
      continue;
    }
    if (prune) {
      effectiveRaw[section] = desiredItems;
      continue;
    }
    const mentioned = new Set(desiredItems.map((item) => itemKey(section, item)));
    const kept = currentItems.filter((item) => !mentioned.has(itemKey(section, item)));
    for (const item of kept) unmanaged.push(`${section}:${itemKey(section, item)}`);
    effectiveRaw[section] = [...kept, ...desiredItems];
  }

  const effectiveProfile = parseConvertProfile(
    profileFromResources(effectiveRaw as unknown as ConvertConfigResourcesV1),
  );
  if (!effectiveProfile.ok) {
    throw new ConfigV1Error("VALIDATION_FAILED", "effective desired config is invalid", {
      errors: effectiveProfile.errors,
    });
  }
  const effective = toConvertConfigV1(effectiveProfile.value);

  const operations: ConfigOperation[] = [];
  const op = (resource: string, before: unknown, after: unknown) => {
    const action: ConfigOperationAction =
      before === undefined
        ? "create"
        : after === undefined
          ? "delete"
          : canonicalCompactJson(before) === canonicalCompactJson(after)
            ? "unchanged"
            : "update";
    operations.push({ resource, action, before: before ?? null, after: after ?? null });
  };
  op("host", current.resources.host, effective.resources.host);
  for (const section of KEYED_SECTIONS) {
    const before = new Map(
      (current.resources[section] as readonly Keyed[]).map((i) => [itemKey(section, i), i]),
    );
    const after = new Map(
      (effective.resources[section] as readonly Keyed[]).map((i) => [itemKey(section, i), i]),
    );
    const keys = [...new Set([...before.keys(), ...after.keys()])].toSorted(compareCodeUnits);
    for (const key of keys) op(`${section}:${key}`, before.get(key), after.get(key));
  }

  const summary = { create: 0, update: 0, delete: 0, unchanged: 0 };
  for (const o of operations) summary[o.action]++;
  const risk = assessRisk(operations);
  const base_revision = configRevision(current);
  const desired_revision = configRevision(effective);
  const plan_hash = `sha256:${sha256Hex(
    canonicalCompactJson({ base_revision, desired_revision, prune, operations }),
  )}`;
  const has_changes = summary.create + summary.update + summary.delete > 0;

  return {
    schema: CONVERT_CONFIG_SCHEMA_ID,
    schema_version: CONVERT_CONFIG_SCHEMA_VERSION,
    adapted_from: validation.adapted_from,
    prune,
    base_revision,
    desired_revision,
    plan_hash,
    in_sync: !has_changes,
    has_changes,
    summary,
    risk,
    operations,
    specified_sections: validation.specified_sections,
    specified_host_fields: validation.specified_host_fields,
    unmanaged,
    desired: {
      schema: CONVERT_CONFIG_SCHEMA_ID,
      schema_version: CONVERT_CONFIG_SCHEMA_VERSION,
      resources: desired,
    },
    effective_desired: effective,
  };
}

const isRunning = (value: unknown): boolean =>
  (value as { status?: unknown } | null)?.status === "running";

function assessRisk(operations: readonly ConfigOperation[]): ConvertConfigDiffPlan["risk"] {
  const high: string[] = [];
  const medium: string[] = [];
  for (const o of operations) {
    if (o.action === "unchanged") continue;
    if (o.action === "delete") high.push(`deletes ${o.resource}`);
    if (o.resource.startsWith("experiments:") && (isRunning(o.before) || isRunning(o.after))) {
      high.push(`changes running experiment ${o.resource.slice("experiments:".length)}`);
    }
    if (o.resource === "host") medium.push("updates the host binding");
    else if (o.action === "update") medium.push(`updates ${o.resource}`);
  }
  if (high.length) return { level: "high", reasons: [...new Set(high)] };
  if (medium.length) return { level: "medium", reasons: medium };
  return { level: "low", reasons: [] };
}
