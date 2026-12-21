import { canonicalizeProfile, compareCodeUnits, computeProfileDigest } from "./canonical.ts";
import { parseConvertProfile, type ConvertProfile } from "./schema.ts";

export type ConfigDomain =
  "promoPlacements" | "host" | "rulesets" | "blocks" | "surveys" | "experiments" | "landingPages";

export interface ProfileFieldChange {
  readonly field: string;
  readonly before: unknown;
  readonly after: unknown;
}

export interface ProfileChange {
  readonly domain: ConfigDomain;
  readonly key: string;
  readonly action: "add" | "update" | "remove";
  readonly changedFields?: readonly string[] | undefined;
  readonly fieldChanges?: readonly ProfileFieldChange[] | undefined;
}

export interface ProfileDiffSummary {
  readonly added: number;
  readonly updated: number;
  readonly removed: number;
  readonly unchanged: number;
}

export interface ProfileDiffPlan {
  readonly valid: boolean;
  readonly validationErrors: readonly string[];
  readonly hasChanges: boolean;
  readonly currentDigest: string | null;
  readonly desiredDigest: string | null;
  readonly summary: ProfileDiffSummary;
  readonly changes: readonly ProfileChange[];
}

function stableJson(value: unknown): string {
  return JSON.stringify(value);
}

function changedTopLevelFields(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): Required<Pick<ProfileChange, "changedFields" | "fieldChanges">> {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const fieldChanges = [...keys]
    .toSorted(compareCodeUnits)
    .filter((key) => stableJson(before[key]) !== stableJson(after[key]))
    .map((field) => ({ field, before: before[field], after: after[field] }));
  return { changedFields: fieldChanges.map(({ field }) => field), fieldChanges };
}

function diffKeyedCollection<T extends Record<string, unknown>>(
  domain: ConfigDomain,
  currentItems: readonly T[],
  desiredItems: readonly T[],
  getKey: (item: T) => string,
  changes: ProfileChange[],
): { added: number; updated: number; removed: number; unchanged: number } {
  const currentMap = new Map<string, T>();
  for (const item of currentItems) {
    currentMap.set(getKey(item), item);
  }
  const desiredMap = new Map<string, T>();
  for (const item of desiredItems) {
    desiredMap.set(getKey(item), item);
  }

  let added = 0;
  let updated = 0;
  let removed = 0;
  let unchanged = 0;

  const allKeys = [...new Set([...currentMap.keys(), ...desiredMap.keys()])].toSorted(
    compareCodeUnits,
  );

  for (const key of allKeys) {
    const before = currentMap.get(key);
    const after = desiredMap.get(key);
    if (!before && after) {
      added++;
      changes.push({ domain, key, action: "add" });
    } else if (before && !after) {
      removed++;
      changes.push({ domain, key, action: "remove" });
    } else if (before && after) {
      if (stableJson(before) === stableJson(after)) {
        unchanged++;
      } else {
        updated++;
        changes.push({
          domain,
          key,
          action: "update",
          ...changedTopLevelFields(before, after),
        });
      }
    }
  }

  return { added, updated, removed, unchanged };
}

/**
 * Pure, non-mutating dry-run diff/plan between `current` and `desiredInput`.
 */
export function planProfileDiff(
  current: ConvertProfile | null,
  desiredInput: unknown,
): ProfileDiffPlan {
  const parsed = parseConvertProfile(desiredInput);
  if (!parsed.ok) {
    return {
      valid: false,
      validationErrors: parsed.errors,
      hasChanges: false,
      currentDigest: current ? computeProfileDigest(current) : null,
      desiredDigest: null,
      summary: { added: 0, updated: 0, removed: 0, unchanged: 0 },
      changes: [],
    };
  }

  const canonicalCurrent = current ? canonicalizeProfile(current) : null;
  const canonicalDesired = canonicalizeProfile(parsed.value);
  const currentDigest = canonicalCurrent ? computeProfileDigest(canonicalCurrent) : null;
  const desiredDigest = computeProfileDigest(canonicalDesired);

  const changes: ProfileChange[] = [];
  let added = 0;
  let updated = 0;
  let removed = 0;
  let unchanged = 0;

  // Compare host binding
  if (!canonicalCurrent) {
    added++;
    changes.push({ domain: "host", key: "host", action: "add" });
  } else if (stableJson(canonicalCurrent.host) !== stableJson(canonicalDesired.host)) {
    updated++;
    changes.push({
      domain: "host",
      key: "host",
      action: "update",
      ...changedTopLevelFields(
        canonicalCurrent.host as Record<string, unknown>,
        canonicalDesired.host as Record<string, unknown>,
      ),
    });
  } else {
    unchanged++;
  }

  const collections = [
    diffKeyedCollection(
      "promoPlacements",
      canonicalCurrent?.promoPlacements ?? [],
      canonicalDesired.promoPlacements ?? [],
      (item) => String(item["key"]),
      changes,
    ),
    diffKeyedCollection(
      "blocks",
      (canonicalCurrent?.blocks ?? []) as unknown as Record<string, unknown>[],
      canonicalDesired.blocks as unknown as Record<string, unknown>[],
      (item) => String(item["key"]),
      changes,
    ),
    diffKeyedCollection(
      "experiments",
      (canonicalCurrent?.experiments ?? []) as unknown as Record<string, unknown>[],
      canonicalDesired.experiments as unknown as Record<string, unknown>[],
      (item) => String(item["key"]),
      changes,
    ),
    diffKeyedCollection(
      "landingPages",
      (canonicalCurrent?.landingPages ?? []) as unknown as Record<string, unknown>[],
      canonicalDesired.landingPages as unknown as Record<string, unknown>[],
      (item) => String(item["key"]),
      changes,
    ),
    diffKeyedCollection(
      "rulesets",
      (canonicalCurrent?.rulesets ?? []) as unknown as Record<string, unknown>[],
      canonicalDesired.rulesets as unknown as Record<string, unknown>[],
      (item) => String(item["id"]),
      changes,
    ),
    diffKeyedCollection(
      "surveys",
      (canonicalCurrent?.surveys ?? []) as unknown as Record<string, unknown>[],
      canonicalDesired.surveys as unknown as Record<string, unknown>[],
      (item) => String(item["key"]),
      changes,
    ),
  ];

  for (const counts of collections) {
    added += counts.added;
    updated += counts.updated;
    removed += counts.removed;
    unchanged += counts.unchanged;
  }

  const orderedChanges = changes.toSorted((a, b) => {
    const d = compareCodeUnits(a.domain, b.domain);
    return d !== 0 ? d : compareCodeUnits(a.key, b.key);
  });

  return {
    valid: true,
    validationErrors: [],
    hasChanges: added + updated + removed > 0,
    currentDigest,
    desiredDigest,
    summary: { added, updated, removed, unchanged },
    changes: orderedChanges,
  };
}
