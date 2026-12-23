import { createHash } from "node:crypto";
import type { ConvertProfile, ProfileBlock } from "./schema.ts";

export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sortKeysDeep(item));
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .toSorted(([a], [b]) => compareCodeUnits(a, b));
    const sorted: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      sorted[k] = sortKeysDeep(v);
    }
    return sorted;
  }
  return value;
}

function canonicalizeBlock(block: ProfileBlock): ProfileBlock {
  if (block.blockType === "smart_cart_progress_bar") {
    return {
      ...block,
      tiers: block.tiers.toSorted((a, b) => a.thresholdCents - b.thresholdCents),
    };
  }
  if (block.blockType === "upsell_offer" && block.mode === "new_checkout") {
    const { mode: _defaultMode, ...rest } = block;
    return rest;
  }
  return block;
}

/**
 * Returns a strictly canonicalized ConvertProfile with locale-independent UTF-16 code-unit
 * ordering for all keys and resource arrays, ensuring cross-host digest determinism and
 * idempotent `export` -> `apply` no-op round trips.
 */
export function canonicalizeProfile(profile: ConvertProfile): ConvertProfile {
  const normalized: ConvertProfile = {
    schemaVersion: profile.schemaVersion,
    host: {
      ...profile.host,
      scopes: [...new Set(profile.host.scopes)].toSorted(compareCodeUnits),
    },
    rulesets: profile.rulesets.toSorted((a, b) => compareCodeUnits(a.id, b.id)),
    blocks: profile.blocks
      .map((block) => canonicalizeBlock(block))
      .toSorted((a, b) => {
        const s = compareCodeUnits(a.surface, b.surface);
        if (s !== 0) return s;
        const slot = compareCodeUnits(a.slot, b.slot);
        if (slot !== 0) return slot;
        const order = a.displayOrder - b.displayOrder;
        if (order !== 0) return order;
        return compareCodeUnits(a.key, b.key);
      }),
    // Database defaults make omitted and empty lists equivalent. Preserve legacy digests.
    ...(profile.promoPlacements?.length
      ? {
          promoPlacements: profile.promoPlacements.toSorted((a, b) =>
            compareCodeUnits(a.key, b.key),
          ),
        }
      : {}),
    surveys: profile.surveys
      .map(
        ({
          incentive,
          followUpQuestions,
          excludeOrderTags,
          questionType,
          targetCountries,
          targetProductIds,
          ...survey
        }) => ({
          ...survey,
          ...(incentive ? { incentive } : {}),
          ...(questionType && questionType !== "single_choice" ? { questionType } : {}),
          ...(targetCountries?.length
            ? { targetCountries: [...new Set(targetCountries)].toSorted(compareCodeUnits) }
            : {}),
          ...(targetProductIds?.length
            ? { targetProductIds: [...new Set(targetProductIds)].toSorted(compareCodeUnits) }
            : {}),
          ...(followUpQuestions?.length
            ? {
                followUpQuestions: followUpQuestions
                  .filter(
                    (q, i) =>
                      followUpQuestions.findIndex(
                        (o) => o.parentOptionKey === q.parentOptionKey,
                      ) === i,
                  )
                  .toSorted((a, b) => compareCodeUnits(a.parentOptionKey, b.parentOptionKey)),
              }
            : {}),
          ...(excludeOrderTags?.length
            ? { excludeOrderTags: [...new Set(excludeOrderTags)].toSorted(compareCodeUnits) }
            : {}),
        }),
      )
      .toSorted((a, b) => compareCodeUnits(a.key, b.key)),
    experiments: profile.experiments
      .map(({ guardrails, ...experiment }) => ({
        ...experiment,
        ...(guardrails && Object.keys(guardrails).length ? { guardrails } : {}),
      }))
      .toSorted((a, b) => compareCodeUnits(a.key, b.key)),
    landingPages: profile.landingPages
      .map((page) => ({
        ...page,
        targeting: {
          ...(page.targeting.utmSources !== undefined
            ? { utmSources: [...new Set(page.targeting.utmSources)].toSorted(compareCodeUnits) }
            : {}),
          ...(page.targeting.utmCampaigns !== undefined
            ? {
                utmCampaigns: [...new Set(page.targeting.utmCampaigns)].toSorted(compareCodeUnits),
              }
            : {}),
          ...(page.targeting.countries !== undefined
            ? { countries: [...new Set(page.targeting.countries)].toSorted(compareCodeUnits) }
            : {}),
          ...(page.targeting.customerTags !== undefined
            ? {
                customerTags: [...new Set(page.targeting.customerTags)].toSorted(compareCodeUnits),
              }
            : {}),
        },
      }))
      .toSorted((a, b) => compareCodeUnits(a.key, b.key)),
  };

  return sortKeysDeep(normalized) as ConvertProfile;
}

export function serializeCanonicalProfile(profile: ConvertProfile): string {
  return `${JSON.stringify(canonicalizeProfile(profile), null, 2)}\n`;
}

export function computeProfileDigest(profile: ConvertProfile): string {
  return createHash("sha256").update(serializeCanonicalProfile(profile)).digest("hex");
}
