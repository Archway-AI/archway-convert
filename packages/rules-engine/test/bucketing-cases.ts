import { expect, it } from "vitest";
import type { ExperimentDefinition } from "../src/types.ts";

const RUNNING_EXPERIMENT: ExperimentDefinition = {
  experimentId: "exp_thankyou_upsell_v1",
  status: "running",
  variants: [
    { variantKey: "control", weight: 50, isHoldout: true },
    { variantKey: "monetize_upsell", weight: 50, isHoldout: false },
  ],
};

export function bucketCases({
  assignExperimentBucket,
  computeBucket,
  validateExperimentVariants,
}: Pick<
  typeof import("../src/bucketing.ts"),
  "assignExperimentBucket" | "computeBucket" | "validateExperimentVariants"
>) {
  const secret = "test-only-ephemeral-hmac-key-not-a-secret";

  it("produces sticky, deterministic buckets in [0, 99]", () => {
    const b1 = computeBucket(secret, "tenant-a", "exp-1", "cart-tok-123");
    const b2 = computeBucket(secret, "tenant-a", "exp-1", "cart-tok-123");
    expect(b1).toBe(b2);
    expect(Number.isInteger(b1)).toBe(true);
    expect(b1).toBeGreaterThanOrEqual(0);
    expect(b1).toBeLessThan(100);
  });

  it("avoids concatenation boundary collisions between tenantId, experimentId, and subjectToken", () => {
    const a = computeBucket(secret, "ab", "c", "d");
    const b = computeBucket(secret, "a", "bc", "d");
    // Domain-separated inputs hash independently.
    expect(a).not.toBe(b);
  });

  it("distributes 10,000 sessions uniformly across a 50/50 split with control_holdout", () => {
    let controlCount = 0;
    let treatmentCount = 0;

    for (let i = 0; i < 10_000; i++) {
      const assignment = assignExperimentBucket({
        tenantSecret: secret,
        tenantId: "tenant-1",
        subjectToken: `cart_${i}`,
        experiment: RUNNING_EXPERIMENT,
      });
      expect(assignment.assigned).toBe(true);
      if (assignment.assigned) {
        if (assignment.variantKey === "control") {
          expect(assignment.isHoldout).toBe(true);
          controlCount++;
        } else {
          expect(assignment.variantKey).toBe("monetize_upsell");
          expect(assignment.isHoldout).toBe(false);
          treatmentCount++;
        }
      }
    }

    expect(controlCount).toBeGreaterThan(4700);
    expect(controlCount).toBeLessThan(5300);
    expect(controlCount + treatmentCount).toBe(10_000);
  });

  it("routes concluded experiments with winnerVariantKey to 100% winner and skips draft/paused", () => {
    const concluded = assignExperimentBucket({
      tenantSecret: secret,
      tenantId: "tenant-1",
      subjectToken: "cart_any",
      experiment: {
        ...RUNNING_EXPERIMENT,
        status: "concluded",
        winnerVariantKey: "monetize_upsell",
      },
    });
    expect(concluded.assigned).toBe(true);
    if (concluded.assigned) {
      expect(concluded.variantKey).toBe("monetize_upsell");
      expect(concluded.isHoldout).toBe(false);
    }

    const paused = assignExperimentBucket({
      tenantSecret: secret,
      tenantId: "tenant-1",
      subjectToken: "cart_any",
      experiment: {
        ...RUNNING_EXPERIMENT,
        status: "paused",
      },
    });
    expect(paused.assigned).toBe(false);
  });

  it("validates variant weights sum to 100 and rejects invalid inputs or empty secrets", () => {
    expect(
      validateExperimentVariants([
        { variantKey: "control", weight: 40, isHoldout: true },
        { variantKey: "v1", weight: 50, isHoldout: false },
      ]).length,
    ).toBeGreaterThan(0);

    expect(
      validateExperimentVariants([
        { variantKey: "dup", weight: 50, isHoldout: true },
        { variantKey: "dup", weight: 50, isHoldout: false },
      ]).length,
    ).toBeGreaterThan(0);

    expect(() => computeBucket("", "t", "e", "s")).toThrow(/secret/i);
    expect(() => computeBucket(secret, "", "e", "s")).toThrow(/tenantId/i);
    expect(() => computeBucket(secret, "t\0x", "e", "s")).toThrow(/null/i);
  });
}
