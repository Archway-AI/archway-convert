import { canonicalizeProfile, compareCodeUnits, computeProfileDigest } from "./canonical.ts";
import {
  planProfileDiff,
  type ConfigDomain,
  type ProfileChange,
  type ProfileDiffPlan,
} from "./diff.ts";
import {
  canonicalCompactJson,
  toConvertConfigV1,
  validateConvertConfigV1,
  type ConvertConfigDocumentV1,
} from "./envelope-v1.ts";
import {
  HostBindingSchema,
  parseConvertProfile,
  type ConvertProfile,
  type HostBinding,
} from "./schema.ts";

/**
 * Dual-host portability: swapping only `profile.host` between Shopify and Archway Commerce must leave every other
 * section byte-identical. What cannot be proven lossless by the swap itself (host-namespaced IDs, host-only slot
 * names) is reported as findings for a human or a catalog mapping step.
 */

export type PortabilityFindingCode =
  | "shopify_gid_requires_catalog_mapping"
  | "archway_gid_requires_shopify_mapping"
  | "shopify_extension_target_slot"
  | "shopify_only_host_field"
  | "shopify_host_missing_shop_domain"
  | "secret_slot_reused_across_hosts";

export interface PortabilityFinding {
  readonly code: PortabilityFindingCode;
  readonly severity: "warning" | "info";
  /** JSON path into the swapped profile, e.g. `$.blocks[2].variantId`. */
  readonly path: string;
  readonly message: string;
  readonly value?: string;
}

const PRESERVED_DOMAINS = [
  "blocks",
  "experiments",
  "landingPages",
  "promoPlacements",
  "rulesets",
  "surveys",
] as const satisfies readonly Exclude<ConfigDomain, "host">[];

export type HostPortabilityReport =
  | {
      readonly ok: boolean;
      readonly valid: true;
      readonly sourceAdapter: HostBinding["adapter"];
      readonly targetAdapter: HostBinding["adapter"];
      readonly sourceDigest: string;
      readonly targetDigest: string;
      /** The swapped, canonical profile and its envelope. */
      readonly profile: ConvertProfile;
      readonly envelopeV1: ConvertConfigDocumentV1;
      readonly plan: ProfileDiffPlan;
      /** Every planned change outside `host`; empty means the swap is lossless. */
      readonly nonHostChanges: readonly ProfileChange[];
      readonly preservedDomains: readonly (typeof PRESERVED_DOMAINS)[number][];
      readonly lossless: boolean;
      readonly findings: readonly PortabilityFinding[];
      readonly errors: readonly string[];
    }
  | { readonly ok: false; readonly valid: false; readonly errors: readonly string[] };

const SHOPIFY_GID_RE = /^gid:\/\/shopify\/([A-Za-z]+)\//;
const ARCHWAY_GID_RE = /^gid:\/\/archway\/([A-Za-z]+)\//;
/** Shopify UI extension targets (`purchase.checkout.*`, `purchase.thank-you.*`, `customer-account.*`). */
const SHOPIFY_TARGET_SLOT_RE = /^(?:purchase|customer-account|admin)\.[a-z0-9.-]+$/;

function walkStrings(
  value: unknown,
  path: string,
  visit: (path: string, text: string) => void,
): void {
  if (typeof value === "string") visit(path, value);
  else if (Array.isArray(value))
    value.forEach((item, i) => walkStrings(item, `${path}[${i}]`, visit));
  else if (value !== null && typeof value === "object") {
    for (const [key, nested] of Object.entries(value)) walkStrings(nested, `${path}.${key}`, visit);
  }
}

function collectFindings(source: ConvertProfile, target: ConvertProfile): PortabilityFinding[] {
  const findings: PortabilityFinding[] = [];
  const to = target.host.adapter;
  const from = source.host.adapter;
  const { host: _host, ...sections } = target;

  walkStrings(sections, "$", (path, text) => {
    const shopify = SHOPIFY_GID_RE.exec(text);
    if (shopify && to === "commerce") {
      findings.push({
        code: "shopify_gid_requires_catalog_mapping",
        severity: "warning",
        path,
        value: text,
        message: `Shopify ${shopify[1]} ID must map to an Archway Commerce catalog ID before go-live`,
      });
    }
    const archway = ARCHWAY_GID_RE.exec(text);
    if (archway && to === "shopify") {
      findings.push({
        code: "archway_gid_requires_shopify_mapping",
        severity: "warning",
        path,
        value: text,
        message: `Archway ${archway[1]} ID must map to a Shopify ID before go-live`,
      });
    }
    if (to === "commerce" && path.endsWith(".slot") && SHOPIFY_TARGET_SLOT_RE.test(text)) {
      findings.push({
        code: "shopify_extension_target_slot",
        severity: "warning",
        path,
        value: text,
        message:
          "Slot names a Shopify UI extension target; confirm the Commerce storefront renders it",
      });
    }
  });

  if (to === "commerce" && target.host.checkoutBlockProviderId !== undefined) {
    findings.push({
      code: "shopify_only_host_field",
      severity: "info",
      path: "$.host.checkoutBlockProviderId",
      value: target.host.checkoutBlockProviderId,
      message: "checkoutBlockProviderId names a Shopify checkout extension provider",
    });
  }
  if (to === "shopify" && target.host.shopDomain === undefined) {
    findings.push({
      code: "shopify_host_missing_shop_domain",
      severity: "warning",
      path: "$.host.shopDomain",
      message: "Shopify host has no <shop>.myshopify.com domain bound",
    });
  }
  if (from !== to) {
    for (const field of ["secretSlotRef", "webhookSecretSlotRef"] as const) {
      const ref = target.host[field];
      if (ref !== undefined && ref === source.host[field]) {
        findings.push({
          code: "secret_slot_reused_across_hosts",
          severity: "warning",
          path: `$.host.${field}`,
          value: ref,
          message: `${field} is shared by the ${from} and ${to} hosts; give each host its own secret slot`,
        });
      }
    }
  }
  return findings.toSorted(
    (a, b) => compareCodeUnits(a.path, b.path) || compareCodeUnits(a.code, b.code),
  );
}

function withoutHost(doc: ConvertConfigDocumentV1): string {
  const { host: _host, ...rest } = doc.resources;
  return canonicalCompactJson(rest);
}

/**
 * Swaps only `profile.host` for `targetHost`, re-validates the whole profile, and proves with `planProfileDiff` and
 * the v1 envelope that nothing outside `host` changed. `ok` means valid and lossless; findings never block.
 */
export function verifyHostPortability(
  profile: unknown,
  targetHost: unknown,
): HostPortabilityReport {
  const source = parseConvertProfile(profile);
  const host = HostBindingSchema.safeParse(targetHost);
  const errors = [
    ...(source.ok ? [] : source.errors.map((e) => `profile: ${e}`)),
    ...(host.success
      ? []
      : host.error.issues.map(
          (i) => `targetHost${i.path.length ? `.${i.path.join(".")}` : ""}: ${i.message}`,
        )),
  ];
  if (!source.ok || !host.success) return { ok: false, valid: false, errors };

  const original = canonicalizeProfile(source.value);
  const swapped = parseConvertProfile({ ...original, host: host.data });
  if (!swapped.ok) {
    return { ok: false, valid: false, errors: swapped.errors.map((e) => `(after host swap) ${e}`) };
  }
  const target = canonicalizeProfile(swapped.value);
  const plan = planProfileDiff(original, target);
  const nonHostChanges = plan.changes.filter((change) => change.domain !== "host");
  const sourceEnvelope = toConvertConfigV1(original);
  const envelopeV1 = toConvertConfigV1(target);
  const envelopeCheck = validateConvertConfigV1(envelopeV1);
  const sectionsEqual = withoutHost(sourceEnvelope) === withoutHost(envelopeV1);
  const lossless =
    plan.valid && nonHostChanges.length === 0 && sectionsEqual && envelopeCheck.valid;
  const reportErrors = [
    ...plan.validationErrors,
    ...(envelopeCheck.valid ? [] : envelopeCheck.errors.map((e) => `(envelope) ${e}`)),
    ...nonHostChanges.map((c) => `${c.domain}.${c.key}: ${c.action} outside host`),
    ...(sectionsEqual ? [] : ["envelope resources outside host differ after the swap"]),
  ];

  return {
    ok: lossless,
    valid: true,
    sourceAdapter: original.host.adapter,
    targetAdapter: target.host.adapter,
    sourceDigest: computeProfileDigest(original),
    targetDigest: computeProfileDigest(target),
    profile: target,
    envelopeV1,
    plan,
    nonHostChanges,
    preservedDomains: PRESERVED_DOMAINS.filter(
      (domain) => !nonHostChanges.some((c) => c.domain === domain),
    ),
    lossless,
    findings: collectFindings(original, target),
    errors: reportErrors,
  };
}
