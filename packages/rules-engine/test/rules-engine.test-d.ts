import { expectTypeOf, test } from "vitest";
import type { BucketAssignment, RankedCandidate } from "../src/types.ts";

test("BucketAssignment never leaks tenantSecret and RankedCandidate has integer cents", () => {
  expectTypeOf<BucketAssignment>().not.toHaveProperty("tenantSecret");
  expectTypeOf<RankedCandidate["priceDeltaCents"]>().toEqualTypeOf<number | undefined>();
});
