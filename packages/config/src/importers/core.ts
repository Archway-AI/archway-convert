import type { z } from "zod";
import { isKnownCurrencyCode, parseDecimalMoneyToMinorUnits } from "../currency.ts";
import {
  BlockSchema,
  HostBindingSchema,
  parseConvertProfile,
  PHONE_VALUE_PATTERNS,
  PromoPlacementSchema,
  RulesetSchema,
  SurveySchema,
  scanForSecretsOrPii,
  type ConvertProfile,
  type HostBinding,
} from "../schema.ts";

export type ImportVendor = "rebuy" | "okendo-surveys" | "pop-convert";

export type ImportWarningCode =
  "secret_scrubbed" | "pii_scrubbed" | "approximated" | "dropped" | "unsupported";

export interface ImportWarning {
  readonly code: ImportWarningCode;
  /** JSON path into the vendor export. Never contains a scrubbed value. */
  readonly path: string;
  readonly message: string;
}

export interface ImportSummary {
  readonly rulesets: number;
  readonly blocks: number;
  readonly promos: number;
  readonly surveys: number;
}

export interface ImportMigrationResult {
  readonly vendor: ImportVendor;
  readonly profile: ConvertProfile;
  readonly summary: ImportSummary;
  readonly warnings: readonly ImportWarning[];
  readonly unmappedFeatures: readonly string[];
}

export interface ImportOptions {
  /** Host binding for the emitted profile. Defaults to a bare Shopify binding. */
  readonly host?: Partial<HostBinding> | undefined;
  /** ISO 4217 currency for money amounts when the export does not name one. Defaults to USD. */
  readonly currencyCode?: string | undefined;
}

/** The vendor export did not match the shape the importer reads. */
export class ImportInputError extends Error {
  readonly vendor: ImportVendor;
  readonly issues: readonly string[];
  constructor(vendor: ImportVendor, issues: readonly string[]) {
    super(`${vendor} export is not in a supported shape: ${issues.slice(0, 5).join("; ")}`);
    this.name = "ImportInputError";
    this.vendor = vendor;
    this.issues = issues;
  }
}

/** The mapped profile failed `parseConvertProfile`. This is an importer bug or an export the importer cannot express. */
export class ImportValidationError extends Error {
  readonly vendor: ImportVendor;
  readonly errors: readonly string[];
  constructor(vendor: ImportVendor, errors: readonly string[]) {
    super(`${vendor} import produced an invalid profile: ${errors.slice(0, 5).join("; ")}`);
    this.name = "ImportValidationError";
    this.vendor = vendor;
    this.errors = errors;
  }
}

export type RulesetInput = z.input<typeof RulesetSchema>;
export type RuleInput = RulesetInput["rules"][number];
export type ConditionInput = RuleInput["conditions"][number];
export type ActionInput = RuleInput["action"];
export type BlockInput = z.input<typeof BlockSchema>;
export type SurveyInput = z.input<typeof SurveySchema>;
export type PromoInput = z.input<typeof PromoPlacementSchema>;

export interface ProfileDraft {
  readonly rulesets: RulesetInput[];
  readonly blocks: BlockInput[];
  readonly surveys: SurveyInput[];
  readonly promoPlacements: PromoInput[];
}

const REDACTED = "[redacted]";
const KEY_MAX = 128;

/** Collects warnings, unmapped features and unique keys for one import run. Deterministic for a given input. */
export class ImportContext {
  readonly warnings: ImportWarning[] = [];
  readonly #unmapped = new Set<string>();
  readonly #keys = new Map<string, Set<string>>();

  readonly vendor: ImportVendor;
  readonly #prefix: string;

  constructor(vendor: ImportVendor, keyPrefix: string) {
    this.vendor = vendor;
    this.#prefix = keyPrefix;
  }

  warn(code: ImportWarningCode, path: string, message: string): void {
    this.warnings.push({ code, path: safePath(path), message });
  }

  unmapped(feature: string, path: string, detail: string): void {
    this.#unmapped.add(feature);
    this.warn("unsupported", path, `${feature} has no Convert equivalent: ${detail}`);
  }

  get unmappedFeatures(): readonly string[] {
    return [...this.#unmapped];
  }

  /** A schema-safe key, unique within `namespace`, that always starts with the vendor prefix. */
  key(namespace: string, ...parts: readonly unknown[]): string {
    const body = parts
      .map((p) => slug(String(p ?? "")))
      .filter(Boolean)
      .join("-");
    const base = `${this.#prefix}-${body || "item"}`.slice(0, KEY_MAX - 4).replace(/-+$/, "");
    const taken = this.#keys.get(namespace) ?? new Set<string>();
    this.#keys.set(namespace, taken);
    let candidate = base;
    for (let n = 2; taken.has(candidate); n++) candidate = `${base}-${n}`;
    taken.add(candidate);
    return candidate;
  }

  /**
   * Returns vendor text safe to store: trimmed, without control or markup characters, cut to `max` code points, and
   * free of secrets and PII. A flagged token becomes `[redacted]`; if the whole string is still flagged it becomes
   * `fallback`. Each redaction records a warning that names the path, never the value.
   */
  text(value: unknown, path: string, max: number, fallback: string): string;
  text(value: unknown, path: string, max: number): string | undefined;
  text(value: unknown, path: string, max: number, fallback?: string): string | undefined {
    if (typeof value !== "string") return fallback;
    let out = value
      .replace(/[\p{Cc}\p{Cf}\u2028\u2029<>]/gu, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (out === "") return fallback;
    if (scanForSecretsOrPii(out).length > 0) {
      const kind = redactionKind(out);
      out = PHONE_VALUE_PATTERNS.reduce((s, re) => s.replace(re, REDACTED), out)
        .split(" ")
        .map((token) => (scanForSecretsOrPii(token).length > 0 ? REDACTED : token))
        .join(" ");
      if (scanForSecretsOrPii(out).length > 0) out = fallback ?? REDACTED;
      this.warn(kind, path, `Removed ${kind === "pii_scrubbed" ? "personal data" : "a secret"}`);
    }
    const points = [...out];
    if (points.length > max) {
      out = points.slice(0, max).join("").trimEnd();
      this.warn("approximated", path, `Text cut to ${max} characters`);
    }
    return out;
  }
}

function redactionKind(text: string): "pii_scrubbed" | "secret_scrubbed" {
  return scanForSecretsOrPii(text).every((f) => f.includes("PII"))
    ? "pii_scrubbed"
    : "secret_scrubbed";
}

function slug(value: string): string {
  return value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

/** Paths are built from vendor keys, so a key that is itself an email or token is masked. */
function safePath(path: string): string {
  return scanForSecretsOrPii(path).length === 0
    ? path
    : path
        .split(".")
        .map((seg) => (scanForSecretsOrPii(seg).length === 0 ? seg : REDACTED))
        .join(".");
}

/**
 * Walks the raw export and records one warning per secret or personal value found, so the report says what the
 * importer dropped. Mapping code never copies a field it did not read, so these values never reach the profile.
 */
export function auditRawExport(ctx: ImportContext, raw: unknown): void {
  const findings = scanForSecretsOrPii(raw);
  const seen = new Set<string>();
  for (const finding of findings) {
    const path = finding.slice(0, finding.indexOf(": ")).replace(/\.key$/, "");
    if (seen.has(path)) continue;
    seen.add(path);
    const pii = finding.includes("PII");
    ctx.warn(
      pii ? "pii_scrubbed" : "secret_scrubbed",
      path,
      pii
        ? "Personal data in the export was not imported"
        : "A credential in the export was not imported; store it in a secret manager and reference it with $secretRef",
    );
  }
}

/**
 * Validates one mapped item against its Convert schema. An item the schema rejects is dropped with a warning, so one
 * odd vendor record cannot sink the whole import.
 */
export function keepValid<T>(
  ctx: ImportContext,
  schema: z.ZodType,
  item: T,
  path: string,
): T | undefined {
  const result = schema.safeParse(item);
  if (result.success) return item;
  const reasons = result.error.issues
    .slice(0, 3)
    .map((i) => `${i.path.join(".") || "item"}: ${i.message}`)
    .join("; ");
  ctx.warn("dropped", path, `Mapped item failed Convert validation (${reasons})`);
  return undefined;
}

export function inRange(value: number | undefined, min: number, max: number): value is number {
  return value !== undefined && Number.isFinite(value) && value >= min && value <= max;
}

/** Vendor type names go into warnings and feature names; keep them short and inert. */
export function safeLabel(value: string): string {
  return value.replace(/[^A-Za-z0-9_ -]/g, "").slice(0, 40) || "unknown";
}

/**
 * Converts a vendor major-unit amount to the currency's ISO-4217 minor units (5000 JPY -> 5000,
 * 12.345 KWD -> 12345, 12.34 USD -> 1234), rounding half up past the currency's exponent. Delegates to the
 * shared `parseDecimalMoneyToMinorUnits`, so importers never assume two decimal places.
 * Throws a RangeError for an unknown currency or an amount that cannot be represented exactly.
 */
export function toMinorUnits(major: number, currencyCode: string): number {
  const minor =
    Number.isFinite(major) && major >= 0
      ? parseDecimalMoneyToMinorUnits(major.toFixed(6), currencyCode, { roundHalfUp: true })
      : undefined;
  if (minor === undefined) {
    throw new RangeError(`Cannot convert ${major} to ${currencyCode} minor units`);
  }
  return minor;
}

/**
 * The export's currency, else `options.currencyCode`, else USD. Fails closed on an unknown ISO-4217 code, because
 * every money amount is scaled by that currency's minor-unit exponent.
 */
export function currencyOf(vendor: ImportVendor, value: unknown, options: ImportOptions): string {
  const raw = typeof value === "string" ? value.trim().toUpperCase() : "";
  const code = /^[A-Z]{3}$/.test(raw) ? raw : (options.currencyCode ?? "USD");
  if (!isKnownCurrencyCode(code)) {
    throw new ImportInputError(vendor, [
      `currency: unknown ISO-4217 currency code "${safeLabel(code)}"`,
    ]);
  }
  return code;
}

export function countryList(values: readonly string[] | undefined): string[] | undefined {
  const out = (values ?? []).map((c) => c.trim().toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c));
  return out.length > 0 ? [...new Set(out)] : undefined;
}

function hostBinding(options: ImportOptions, shopDomain: string | undefined): HostBinding {
  const domain = shopDomain?.trim().toLowerCase();
  return HostBindingSchema.parse({
    adapter: "shopify",
    deployment: "shopify",
    ...(domain && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/.test(domain)
      ? { shopDomain: domain }
      : {}),
    ...options.host,
  });
}

/** Builds, validates and summarises the profile. Throws `ImportValidationError` rather than emit an invalid one. */
export function finishImport(
  ctx: ImportContext,
  draft: ProfileDraft,
  options: ImportOptions,
  shopDomain?: string,
): ImportMigrationResult {
  const candidate = {
    schemaVersion: "1.0.0",
    host: hostBinding(options, shopDomain),
    rulesets: draft.rulesets,
    blocks: draft.blocks,
    surveys: draft.surveys,
    ...(draft.promoPlacements.length > 0 ? { promoPlacements: draft.promoPlacements } : {}),
  };
  const parsed = parseConvertProfile(candidate);
  if (!parsed.ok) throw new ImportValidationError(ctx.vendor, parsed.errors);
  const leaks = scanForSecretsOrPii(parsed.value);
  if (leaks.length > 0) throw new ImportValidationError(ctx.vendor, leaks);
  const profile = parsed.value;
  return {
    vendor: ctx.vendor,
    profile,
    summary: {
      rulesets: profile.rulesets.length,
      blocks: profile.blocks.length,
      promos: profile.promoPlacements?.length ?? 0,
      surveys: profile.surveys.length,
    },
    warnings: ctx.warnings,
    unmappedFeatures: ctx.unmappedFeatures,
  };
}

export function inputIssues(error: {
  issues: readonly { path: PropertyKey[]; message: string }[];
}) {
  return error.issues.map((i) => `${["$", ...i.path.map(String)].join(".")}: ${i.message}`);
}
