import type { ExperimentVariant } from "./types.ts";

/**
 * Validates that experiment variants have unique keys, integer weights in [0, 100],
 * and total weight strictly equal to 100.
 */
export function validateExperimentVariants(
  variants: readonly ExperimentVariant[],
): readonly string[] {
  const errors: string[] = [];
  if (variants.length === 0) {
    errors.push("experiment must define at least one variant");
    return errors;
  }

  const seen = new Set<string>();
  let totalWeight = 0;

  for (let i = 0; i < variants.length; i++) {
    const variant = variants[i]!;
    if (!variant.variantKey.trim()) {
      errors.push(`variants[${i}].variantKey must be non-empty`);
    } else if (seen.has(variant.variantKey)) {
      errors.push(`duplicate variantKey "${variant.variantKey}"`);
    } else {
      seen.add(variant.variantKey);
    }

    if (!Number.isInteger(variant.weight) || variant.weight < 0 || variant.weight > 100) {
      errors.push(`variants[${i}].weight must be an integer between 0 and 100`);
    } else {
      totalWeight += variant.weight;
    }
  }

  if (totalWeight !== 100) {
    errors.push(`variant weights must sum to 100 (got ${totalWeight})`);
  }

  return errors;
}
