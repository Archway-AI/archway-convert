import { expectTypeOf, test } from "vitest";
import type { ConvertProfile } from "../src/schema.ts";

test("ConvertProfile host binding exposes only secret slot references and never raw tokens", () => {
  expectTypeOf<ConvertProfile["host"]>().not.toHaveProperty("accessToken");
  expectTypeOf<ConvertProfile["host"]>().not.toHaveProperty("webhookSecret");
  expectTypeOf<ConvertProfile["schemaVersion"]>().toEqualTypeOf<"1.0.0">();
});
