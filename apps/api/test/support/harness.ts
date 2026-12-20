import { readFileSync } from "node:fs";
import { applyProfile } from "@archwayai/convert-config";
import { provisionTenant } from "@archwayai/convert-db";
import { Secret, type CatalogVariant } from "@archwayai/convert-host";
import { createInMemoryHostPort, type InMemoryHostPort } from "@archwayai/convert-host/testing";
import type { Hono } from "hono";
import { expect } from "vitest";
import { createTestDb, type TestDb } from "../../../../packages/db/test/support/db.ts";
import { adminTokenMap } from "../../src/admin-auth.ts";
import { createApp, type ApiDeps } from "../../src/app.ts";
import { signPayload } from "../../src/signature.ts";

export const PROVIDER_SECRET = new Secret("provider-secret-for-tests-0123456789");
export const SUBJECT_KEY = new Secret("subject-hash-key-for-tests-0123456789");
export const ADMIN_TOKEN = new Secret("admin-token-for-tests-0123456789abcdef");
export const ADMIN_ACTOR = "ops-bot";
export const adminSessions = adminTokenMap([
  [ADMIN_TOKEN, { actor: ADMIN_ACTOR, allowedTenantIds: "all" }],
]);

export const nowSeconds = (): string => String(Math.floor(Date.now() / 1000));

export interface SignedPostInit {
  readonly secret?: Secret | undefined;
  /** Defaults to now; `null` sends no timestamp header and signs the bare body. */
  readonly timestamp?: string | null | undefined;
  readonly tenantHeader?: string | undefined;
}

/** Asserts the response carries a fresh `X-Archway-Timestamp` and a signature over `<timestamp>.<body>`. */
export async function readSigned(res: Response, secret: Secret = PROVIDER_SECRET): Promise<string> {
  const raw = await res.text();
  const timestamp = res.headers.get("x-archway-timestamp");
  expect(timestamp).toMatch(/^\d+$/);
  expect(Math.abs(Number(timestamp) - Date.now() / 1000)).toBeLessThan(60);
  expect(res.headers.get("x-archway-signature")).toBe(signPayload(secret, raw, timestamp!));
  return raw;
}

export const V = (n: number): string => `gid://shopify/ProductVariant/${1_000_000_000 + n}`;
export const P = (n: number): string => `gid://shopify/Product/${2_000_000_000 + n}`;

/**
 * The merchant pilot profile. Many tenants in one test database share it, and a shop domain may belong to only one
 * active Shopify tenant, so the domain is dropped unless a test names one.
 */
export function loadPilotProfile(shopDomain?: string): Record<string, unknown> {
  const url = new URL("../../../../examples/merchant-pilot.convert-profile.json", import.meta.url);
  const pilot = JSON.parse(readFileSync(url, "utf8")) as { host: Record<string, unknown> };
  const { shopDomain: _shared, ...host } = pilot.host;
  return { ...pilot, host: shopDomain === undefined ? host : { ...host, shopDomain } };
}

export interface Harness {
  readonly db: TestDb;
  readonly hostPort: InMemoryHostPort;
  readonly app: Hono;
  provisionTenant(shopId: string, withPilotProfile: boolean): Promise<string>;
  signedPost(path: string, body: unknown, init?: SignedPostInit): Promise<Response>;
}

export async function createHarness(
  overrides: Partial<ApiDeps> = {},
  extraCatalog: readonly CatalogVariant[] = [],
): Promise<Harness> {
  const db = await createTestDb(8);
  const hostPort = createInMemoryHostPort({
    catalog: [1, 4, 5, 6, 7, 3]
      .map((n) => ({
        variantId: V(n),
        productId: P(n),
        title: `Story ${n}`,
        priceCents: 2000 + n,
        currencyCode: "USD",
        available: n !== 7,
      }))
      .concat(extraCatalog),
  });
  const app = createApp({
    pool: db.pool,
    hostPort,
    subjectHashKey: SUBJECT_KEY,
    resolveAdminSession: adminSessions,
    // In-process requests share one "unknown" client key; suites opt in to limits via overrides.
    rateLimits: false,
    // The in-process client resends identical bytes within one second; replay dedup has its own tests.
    dedupeReplays: false,
    ...(overrides.resolveProviderSecret === undefined ? { providerSecret: PROVIDER_SECRET } : {}),
    ...overrides,
  });
  return {
    db,
    hostPort,
    app,
    async provisionTenant(shopId, withPilotProfile) {
      // A pilot-profile tenant is pre-bound to the profile's shop; the rest stay unbound so a test can bind them first.
      const pilot = loadPilotProfile();
      const pilotShopId = (pilot.host as { shopId: string }).shopId;
      const tenant = await provisionTenant(db.pool, {
        tenantKey: `shop:shopify:shopify:${shopId}`,
        host: "shopify",
        deployment: "shopify",
        ...(withPilotProfile ? { shopId: pilotShopId } : {}),
      });
      if (withPilotProfile) {
        await applyProfile(db.pool, tenant.tenantId, pilot, {
          expectedVersion: 0,
          actor: "test-operator",
        });
      }
      return tenant.tenantId;
    },
    async signedPost(path, body, init = {}) {
      const raw = JSON.stringify(body);
      const timestamp = init.timestamp === undefined ? nowSeconds() : init.timestamp;
      return app.request(path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-archway-signature": signPayload(
            init.secret ?? PROVIDER_SECRET,
            raw,
            timestamp ?? undefined,
          ),
          ...(timestamp !== null ? { "x-archway-timestamp": timestamp } : {}),
          ...(init.tenantHeader !== undefined ? { "x-archway-tenant-id": init.tenantHeader } : {}),
        },
        body: raw,
      });
    },
  };
}
