import { createHmac } from "node:crypto";
import { validateExperimentVariants } from "./experiment-variants.ts";
import type { BucketAssignment, BucketAssignmentInput, ExperimentVariant } from "./types.ts";

export { validateExperimentVariants };

function assertValidField(value: string, label: string): void {
  if (value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  if (value.includes("\0")) {
    throw new Error(`${label} must not contain null bytes`);
  }
}

function domainSeparatedHmac(
  domain: "bucket" | "exposure",
  tenantSecret: string,
  tenantId: string,
  experimentId: string,
  subjectToken: string,
): Buffer {
  assertValidField(tenantSecret, "tenantSecret");
  assertValidField(tenantId, "tenantId");
  assertValidField(experimentId, "experimentId");
  assertValidField(subjectToken, "subjectToken");

  // Domain-labeled, null-delimited framing (with embedded NUL forbidden above) prevents
  // both field-boundary collisions and bucket/exposure hash reuse.
  return createHmac("sha256", tenantSecret)
    .update(`${domain}\0${tenantId}\0${experimentId}\0${subjectToken}`)
    .digest();
}

/**
 * Deterministic HMAC-SHA256 bucketing in [0, 99] using 64-bit unsigned modulus (negligible bias < 1e-17).
 */
export function computeBucket(
  tenantSecret: string,
  tenantId: string,
  experimentId: string,
  subjectToken: string,
): number {
  const digest = domainSeparatedHmac("bucket", tenantSecret, tenantId, experimentId, subjectToken);
  return Number(digest.readBigUInt64BE(0) % 100n);
}

/**
 * Computes a domain-separated pseudonymous HMAC-SHA256 hex digest suitable for deduplicating
 * experiment exposures without storing raw session/cart tokens or leaking bucket hashes.
 */
export function computeExposureHash(
  tenantSecret: string,
  tenantId: string,
  experimentId: string,
  subjectToken: string,
): string {
  return domainSeparatedHmac(
    "exposure",
    tenantSecret,
    tenantId,
    experimentId,
    subjectToken,
  ).toString("hex");
}

/**
 * Walks prevalidated experiment variants whose weights sum to 100 and returns the variant owning `bucket` in [0, 99].
 */
export function pickBucketVariant(
  variants: readonly ExperimentVariant[],
  bucket: number,
): ExperimentVariant {
  let cursor = 0;
  for (const variant of variants) {
    cursor += variant.weight;
    if (bucket < cursor) return variant;
  }
  // Unreachable when weights sum to 100 and bucket is in [0, 99].
  throw new Error(`Bucket ${bucket} fell outside cumulative variant weight ${cursor}`);
}

/**
 * Assigns a session or cart token deterministically to an experiment variant (including `control_holdout`).
 */
export function assignExperimentBucket(input: BucketAssignmentInput): BucketAssignment {
  const { tenantSecret, tenantId, subjectToken, experiment } = input;
  const variantErrors = validateExperimentVariants(experiment.variants);
  if (variantErrors.length > 0) {
    throw new Error(
      `Invalid experiment variants (${experiment.experimentId}): ${variantErrors.join("; ")}`,
    );
  }

  if (experiment.status === "concluded") {
    const winner = experiment.variants.find((v) => v.variantKey === experiment.winnerVariantKey);
    if (!winner) {
      return {
        assigned: false,
        experimentId: experiment.experimentId,
        status: experiment.status,
        reason: "winner_not_found",
      };
    }
    const exposureHash = computeExposureHash(
      tenantSecret,
      tenantId,
      experiment.experimentId,
      subjectToken,
    );
    return {
      assigned: true,
      experimentId: experiment.experimentId,
      variantKey: winner.variantKey,
      isHoldout: winner.isHoldout,
      bucket: 0,
      exposureHash,
      ...(winner.blockKey !== undefined ? { blockKey: winner.blockKey } : {}),
    };
  }

  if (experiment.status !== "running") {
    return {
      assigned: false,
      experimentId: experiment.experimentId,
      status: experiment.status,
      reason: "experiment_not_running",
    };
  }

  const bucket = computeBucket(tenantSecret, tenantId, experiment.experimentId, subjectToken);
  const exposureHash = computeExposureHash(
    tenantSecret,
    tenantId,
    experiment.experimentId,
    subjectToken,
  );

  const variant = pickBucketVariant(experiment.variants, bucket);
  return {
    assigned: true,
    experimentId: experiment.experimentId,
    variantKey: variant.variantKey,
    isHoldout: variant.isHoldout,
    bucket,
    exposureHash,
    ...(variant.blockKey !== undefined ? { blockKey: variant.blockKey } : {}),
  };
}
