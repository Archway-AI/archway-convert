import { expectTypeOf, test } from "vitest";
import type { ProvisionTenantInput, TenantRecord } from "../src/rls.ts";

test("TenantRecord exposes strictly typed host union and zero secret fields", () => {
  expectTypeOf<TenantRecord["host"]>().toEqualTypeOf<"shopify" | "commerce">();
  expectTypeOf<ProvisionTenantInput["host"]>().toEqualTypeOf<"shopify" | "commerce">();
  expectTypeOf<TenantRecord>().not.toHaveProperty("accessToken");
  expectTypeOf<TenantRecord>().not.toHaveProperty("webhookSecret");
});
