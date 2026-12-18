import { readFileSync } from "node:fs";
import { applyProfile } from "@archwayai/convert-config";
import { provisionTenant, type TenantRecord } from "@archwayai/convert-db";
import type pg from "pg";

export const PILOT_PROFILE_PATH = new URL(
  "../../../../examples/merchant-pilot.convert-profile.json",
  import.meta.url,
);

export function loadPilotProfile(): Record<string, unknown> {
  return JSON.parse(readFileSync(PILOT_PROFILE_PATH, "utf8")) as Record<string, unknown>;
}

export async function provisionPilotTenant(pool: pg.Pool, shopId: string): Promise<TenantRecord> {
  // Pre-bound to the shop the pilot profile names, so later applies of that profile keep the binding.
  const pilot = loadPilotProfile();
  const tenant = await provisionTenant(pool, {
    tenantKey: `shop:shopify:shopify:${shopId}`,
    host: "shopify",
    deployment: "shopify",
    shopId: (pilot.host as { shopId: string }).shopId,
  });
  await applyProfile(pool, tenant.tenantId, pilot, {
    expectedVersion: 0,
    actor: "test-operator",
  });
  return tenant;
}
