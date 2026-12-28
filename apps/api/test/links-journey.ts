// Synthetic Estate checkout. No network listener or external host adapter.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  applyProfile,
  previewPromoDraftLink,
  type PromoDraftLink,
} from "@archwayai/convert-config";
import { provisionTenant, withTenantTransaction } from "@archwayai/convert-db";
import { Secret } from "@archwayai/convert-host";
import { createInMemoryHostPort } from "@archwayai/convert-host/testing";
import { assignExperimentBucket } from "@archwayai/convert-rules-engine";
import pg from "pg";
import { evaluateSmartBar } from "../../../packages/sdk/dist/core/index.js";
import { createApp } from "../src/app.ts";
import {
  SHOPIFY_HMAC_HEADER,
  SHOPIFY_SHOP_DOMAIN_HEADER,
  SHOPIFY_TOPIC_HEADER,
  signShopifyWebhook,
} from "../src/routes/webhooks.ts";
import type { StorefrontPromo } from "../src/routes/promos.ts";

const storefrontHost = "site.store.test";
const experiment = {
  key: "summer",
  name: "Summer bar",
  surface: "landing_page",
  slot: "banner",
  variants: [
    { variantKey: "control", weight: 50, isHoldout: true },
    { variantKey: "treatment", weight: 50, isHoldout: false },
  ],
};
const placement = {
  kind: "promo_bar",
  key: experiment.slot,
  experimentKey: experiment.key,
  messages: ["Summer sale"],
  ctaLabel: "Shop",
  ctaHref: "/products/tee",
};

type Purchase = {
  orderId: string;
  amountMinor: number;
  currency: string;
  cartToken: string;
  lines: Array<{
    productId: string;
    variantId: string;
    quantity: number;
    unitPriceMinor: number;
  }>;
};

function nativeId(kind: "Order" | "Product" | "ProductVariant", value: string) {
  const prefix = "gid://archway/" + kind + "/";
  const suffix = value.startsWith(prefix) ? value.slice(prefix.length) : value;
  assert.match(suffix, /^[0-9A-Za-z][0-9A-Za-z_-]{0,63}$/);
  return prefix + suffix;
}

// Commerce uses compatible webhook headers, but its native identifiers must survive parsing.
function orderBody({ orderId, amountMinor, currency, cartToken, lines }: Purchase) {
  assert.equal(currency, "USD");
  assert.ok(Number.isSafeInteger(amountMinor) && amountMinor > 0);
  assert.ok(lines.length > 0);
  for (const line of lines) {
    assert.ok(Number.isSafeInteger(line.quantity) && line.quantity > 0);
    assert.ok(Number.isSafeInteger(line.unitPriceMinor) && line.unitPriceMinor >= 0);
  }
  assert.equal(
    lines.reduce((sum, line) => sum + line.quantity * line.unitPriceMinor, 0),
    amountMinor,
  );
  return {
    admin_graphql_api_id: nativeId("Order", orderId),
    cart_token: cartToken,
    subtotal_price: (amountMinor / 100).toFixed(2),
    currency,
    created_at: new Date().toISOString(),
    line_items: lines.map((line) => ({
      product_id: nativeId("Product", line.productId),
      variant_id: nativeId("ProductVariant", line.variantId),
      quantity: line.quantity,
    })),
  };
}

export async function prepareTreatment({
  workspaceId: tenantId,
  visitorId,
  cartToken,
  reserve,
  activate,
  databaseUrl,
}: {
  workspaceId: string;
  visitorId: string;
  cartToken: string;
  reserve: PromoDraftLink;
  activate(id: string): Promise<{
    id: string;
    external_id: string | null;
    short_url: string;
    url: string;
    revision: number;
    active: boolean;
    track: boolean;
  }>;
  databaseUrl: string;
}) {
  assert.ok(
    typeof cartToken === "string" &&
      cartToken.trim() &&
      cartToken.length <= 256 &&
      !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(cartToken),
    "cart_required",
  );
  const target = new URL(databaseUrl);
  assert.ok(
    ["postgres:", "postgresql:"].includes(target.protocol) &&
      target.hostname === "127.0.0.1" &&
      target.port &&
      !target.search &&
      target.username === "convert_fixture" &&
      target.pathname === "/links_convert",
    "Expected the dedicated loopback Convert database",
  );
  async function usingPool<T>(run: (pool: pg.Pool) => Promise<T>) {
    const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
    try {
      return await run(pool);
    } finally {
      await pool.end();
    }
  }
  const draft = {
    schemaVersion: "1.0.0",
    host: { adapter: "commerce", deployment: "pilot", shopDomain: storefrontHost },
    experiments: [{ ...experiment, status: "draft" }],
    promoPlacements: [placement],
  };
  const { link, preview } = await previewPromoDraftLink(
    { workspaceId: tenantId, storefrontHost },
    draft,
    placement.key,
    reserve,
  );
  const destination = "https://" + storefrontHost + placement.ctaHref;
  const route = await activate(link.id);
  assert.equal(route.active, true);
  assert.equal(route.track, false);
  assert.equal(route.id, link.id);
  assert.equal(route.external_id, link.reference);
  assert.equal(route.short_url, link.shortUrl);
  assert.equal(route.url, destination);
  assert.equal(route.revision, 2);

  // Vary only the fixture key. Commerce owns the cart token throughout the journey.
  const controlToken = "holdout-" + visitorId;
  function fixtureKey() {
    for (let i = 0; i < 256; i++) {
      const tenantSecret = randomUUID();
      const bucket = (subjectToken: string) =>
        assignExperimentBucket({
          tenantId,
          tenantSecret,
          subjectToken,
          experiment: {
            experimentId: experiment.key,
            status: "running",
            variants: experiment.variants,
          },
        });
      const treatment = bucket(cartToken),
        control = bucket(controlToken);
      if (treatment.assigned && !treatment.isHoldout && control.assigned && control.isHoldout) {
        return new Secret(tenantSecret);
      }
    }
    throw new Error("Unable to prepare treatment and holdout");
  }

  const subjectHashKey = fixtureKey();
  const hostPort = createInMemoryHostPort();
  const otherTenantId = randomUUID();
  function storefront(pool: pg.Pool, token: string, workspace = tenantId) {
    return createApp({
      pool,
      hostPort,
      subjectHashKey,
      providerSecret: new Secret(randomUUID()),
      resolveAdminSession: () => null,
      resolveStorefrontSession: () => ({
        tenantId: workspace,
        promoCart: { token, currencyCode: "USD", subtotalCents: 0 },
      }),
    });
  }
  const { html, impression } = await usingPool(async (pool) => {
    const { rows } = await pool.query(`
      SELECT current_user = 'convert_fixture' AND NOT rolsuper AND NOT rolbypassrls
        AND NOT has_database_privilege(current_database(), 'CREATE')
        AND row_security_active('convert.experiment_exposures') AS restricted
      FROM pg_roles WHERE rolname = current_user
    `);
    assert.equal(rows[0]?.restricted, true, "Expected a restricted Convert fixture after setup");
    await provisionTenant(pool, {
      tenantId,
      tenantKey: "shop:commerce:pilot:" + tenantId,
      host: "commerce",
      deployment: "pilot",
    });
    await provisionTenant(pool, {
      tenantId: otherTenantId,
      tenantKey: "shop:commerce:pilot:" + otherTenantId,
      host: "commerce",
      deployment: "pilot",
    });
    await applyProfile(
      pool,
      tenantId,
      {
        ...draft,
        experiments: [{ ...experiment, status: "running" }],
        promoPlacements: [preview],
      },
      { expectedVersion: 0, actor: "links-pilot" },
    );
    const app = storefront(pool, cartToken);
    async function promos(subjectToken?: string) {
      const response = await app.request("/v1/promos", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "promo_bar", subjectToken }),
      });
      assert.equal(response.status, 200);
      const result = (await response.json()) as { promos: StorefrontPromo[] };
      return result.promos;
    }
    assert.deepEqual(await promos(), []);
    assert.deepEqual(await promos(controlToken), []);
    const bars = await promos(cartToken);
    assert.equal(bars.length, 1);
    const bar = bars[0];
    assert.ok(bar?.kind === "promo_bar");
    assert.deepEqual(bar.config.experiment, {
      experimentId: experiment.key,
      variantKey: "treatment",
    });
    const shown = evaluateSmartBar(bar.config, { context: { pathname: "/offer" } });
    assert.ok(shown.visible);
    assert.equal(shown.ctaHref, link.shortUrl);
    assert.equal(shown.ctaLabel, placement.ctaLabel);
    return {
      html: `<a href="${shown.ctaHref}">${shown.ctaLabel}</a>`,
      impression: { key: bar.config.key, ...bar.config.experiment },
    };
  });

  // The browser calls this after visibility, never during the preview.
  async function expose() {
    await usingPool(async (pool) => {
      const post = (token: string, workspace = tenantId, tenantHeader = workspace) =>
        storefront(pool, token, workspace).request("/v1/promos/impression", {
          method: "POST",
          headers: { "content-type": "application/json", "x-tenant-id": tenantHeader },
          body: JSON.stringify(impression),
        });
      assert.equal((await post(cartToken, otherTenantId, tenantId)).status, 403);
      assert.equal((await post(cartToken, otherTenantId)).status, 409);
      assert.equal((await post(controlToken)).status, 409);
      for (const recorded of [true, false]) {
        const response = await post(cartToken);
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { recorded });
      }
    });
  }

  async function convert(purchase: Purchase, direct: Purchase) {
    assert.ok(purchase.cartToken === cartToken, "cart_mismatch");
    assert.ok(direct.cartToken && direct.cartToken !== cartToken);
    const { amountMinor, currency } = purchase;
    const order = orderBody(purchase);
    const orderId = order.admin_graphql_api_id;
    const unrelated = orderBody(direct);
    const cartless = {
      ...unrelated,
      cart_token: undefined,
      admin_graphql_api_id: nativeId("Order", randomUUID()),
    };
    await usingPool(async (pool) => {
      const secret = new Secret(randomUUID());
      const app = createApp({
        pool,
        hostPort,
        subjectHashKey,
        providerSecret: new Secret(randomUUID()),
        resolveAdminSession: () => null,
        webhooks: {
          resolveCommerceWebhookTenant: ({ shopDomain }) => {
            if (shopDomain === storefrontHost) return { tenantId, secret, proof: "header_only" };
            if (shopDomain === "inactive.store.test")
              return { tenantId: otherTenantId, secret, proof: "header_only" };
            return null;
          },
        },
      });
      async function deliver(input: object, shopDomain = storefrontHost, expectedStatus = 200) {
        const body = JSON.stringify(input);
        const response = await app.request("/v1/webhooks/commerce", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [SHOPIFY_TOPIC_HEADER]: "orders/create",
            [SHOPIFY_SHOP_DOMAIN_HEADER]: shopDomain,
            [SHOPIFY_HMAC_HEADER]: signShopifyWebhook(secret, body),
          },
          body,
        });
        assert.equal(response.status, expectedStatus);
        return (await response.json()) as { outcome: string; attributed?: number };
      }
      assert.equal((await deliver(order, "inactive.store.test")).outcome, "ignored_wrong_host");
      hostPort.setOrderOwnership("not_found");
      assert.equal((await deliver(order)).outcome, "ignored_foreign_order");
      hostPort.setOrderOwnership("unavailable");
      assert.equal((await deliver(order, storefrontHost, 500)).outcome, "handler_failed");
      hostPort.setOrderOwnership("confirmed");
      await withTenantTransaction(pool, tenantId, async (client) => {
        const receipts = await client.query("select 1 from convert.order_receipts");
        assert.equal(receipts.rowCount, 0);
      });
      console.log(
        "Commerce webhook skipped the uninstalled tenant and foreign order. Unavailable ownership returned 500 with no receipt.",
      );
      // Exercise both controls while the matching impression is still eligible.
      for (const input of [unrelated, cartless]) {
        const outcome = await deliver(input);
        assert.equal(outcome.outcome, "processed");
        assert.equal(outcome.attributed, 0);
        assert.equal((await deliver(input)).outcome, "duplicate");
        assert.equal(hostPort.events.length, 0);
        await withTenantTransaction(pool, tenantId, async (client) => {
          const exposure = await client.query(
            `select order_id, converted_at from convert.experiment_exposures
             where workspace_id=$1 and experiment_key=$2`,
            [tenantId, experiment.key],
          );
          assert.deepEqual(exposure.rows, [{ order_id: null, converted_at: null }]);
          const rollup = await client.query(
            `select impressions::int, orders_count::int, attributed_revenue_cents::int as cents
             from convert.events_rollup_daily where workspace_id=$1 and experiment_key=$2`,
            [tenantId, experiment.key],
          );
          assert.deepEqual(rollup.rows, [{ impressions: 1, orders_count: 0, cents: 0 }]);
        });
      }
      console.log(
        "Convert processed the direct order and a cartless control twice each. No attribution or host event. One unconverted impression.",
      );
      const first = await deliver(order);
      assert.equal(first.outcome, "processed");
      assert.equal(first.attributed, 1);
      assert.equal((await deliver(order)).outcome, "duplicate");
      assert.equal(hostPort.events.length, 1);
      assert.equal(hostPort.events[0]?.eventName, "checkout_experiment_attributed");
      assert.deepEqual(hostPort.events[0]?.properties, {
        experimentKey: experiment.key,
        variantKey: "treatment",
        holdout: false,
        orderId,
        attributedRevenueCents: amountMinor,
        currencyCode: currency,
      });
      await withTenantTransaction(pool, tenantId, async (client) => {
        const receipts = await client.query(
          "select order_id, lines_json, subtotal_cents::text as cents, currency_code from convert.order_receipts where workspace_id=$1 and order_id=$2",
          [tenantId, orderId],
        );
        assert.deepEqual(receipts.rows, [
          {
            order_id: orderId,
            lines_json: order.line_items.map(({ product_id, variant_id }) => ({
              productId: product_id,
              variantId: variant_id,
            })),
            cents: String(amountMinor),
            currency_code: currency,
          },
        ]);
        const rows = await client.query(
          `select variant_key, is_holdout, order_id, attributed_revenue_cents::text as cents,
           converted_at is not null as converted from convert.experiment_exposures
           where workspace_id = $1 and experiment_key = $2`,
          [tenantId, experiment.key],
        );
        assert.deepEqual(rows.rows, [
          {
            variant_key: "treatment",
            is_holdout: false,
            order_id: orderId,
            cents: String(amountMinor),
            converted: true,
          },
        ]);
        const totals = await client.query(
          `select impressions::int, orders_count::int, attributed_revenue_cents::text as cents
           from convert.events_rollup_daily
           where workspace_id = $1 and experiment_key = $2`,
          [tenantId, experiment.key],
        );
        assert.deepEqual(totals.rows, [
          { impressions: 1, orders_count: 1, cents: String(amountMinor) },
        ]);
      });
      await withTenantTransaction(pool, otherTenantId, async (client) => {
        for (const table of ["experiment_exposures", "order_receipts", "events_rollup_daily"]) {
          const rows = await client.query("select 1 from convert." + table);
          assert.equal(rows.rowCount, 0);
        }
      });
    });
  }

  return {
    link,
    destination,
    html,
    expose,
    convert,
  };
}
