//   node scripts/load-test.mjs [--requests 300] [--concurrency 25] [--assert-p99-ms 100]
//        [--assert-route-p99-ms offers=80,promos=80,render=100,commerce-render=100] [--json]
// Every response body is parsed and checked against its route contract; a 200 with a wrong body fails the run.
//   node scripts/load-test.mjs --url http://127.0.0.1:8787 --tenant-id <uuid>   (external server)
import { execFileSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
function envP99Budget() {
  const raw = process.env.LOAD_TEST_P99_BUDGET_MS;
  if (raw === undefined || raw === "") return "100";
  if (!/^[1-9][0-9]*$/.test(raw))
    throw new Error("LOAD_TEST_P99_BUDGET_MS must be a positive integer");
  return raw;
}

const { values: flags } = parseArgs({
  options: {
    requests: { type: "string", default: "300" },
    concurrency: { type: "string", default: "25" },
    // LOAD_TEST_P99_BUDGET_MS raises the default for cold shared CI runners; an explicit flag still wins.
    "assert-p99-ms": { type: "string", default: envP99Budget() },
    // Per-route p99 budgets as name=ms pairs; routes not listed use --assert-p99-ms.
    "assert-route-p99-ms": { type: "string", default: "" },
    warmup: { type: "string", default: "10" },
    url: { type: "string" },
    "tenant-id": { type: "string" },
    json: { type: "boolean", default: false },
  },
});

function positiveInt(name, raw) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new Error(`--${name} must be an integer >= 1`);
  return value;
}
const requests = positiveInt("requests", flags.requests);
const concurrency = Math.min(positiveInt("concurrency", flags.concurrency), requests);
const warmup = positiveInt("warmup", flags.warmup);
const p99Budget = Number(flags["assert-p99-ms"]);
if (!Number.isFinite(p99Budget) || p99Budget <= 0)
  throw new Error("--assert-p99-ms must be a positive number");

const ROUTES = ["offers", "promos", "render", "commerce-render"];
const routeBudgets = Object.fromEntries(ROUTES.map((route) => [route, p99Budget]));
for (const pair of flags["assert-route-p99-ms"].split(",").filter(Boolean)) {
  const [route, raw] = pair.split("=");
  const ms = Number(raw);
  if (!ROUTES.includes(route) || !Number.isFinite(ms) || ms <= 0) {
    throw new Error(`--assert-route-p99-ms entries must be <${ROUTES.join("|")}>=<positive ms>`);
  }
  routeBudgets[route] = ms;
}

// Signed requests are replay-protected (identical timestamp + signature is refused), so every payload is unique.
const RUN = randomBytes(4).toString("hex");

const log = (...parts) => {
  if (!flags.json) console.log(...parts);
};
const importDist = (relative) => import(pathToFileURL(join(ROOT, relative)).href);

function findPgBin() {
  const candidates = [
    process.env.PG_BIN,
    "/opt/homebrew/opt/postgresql@18/bin",
    "/usr/local/opt/postgresql@18/bin",
    "/usr/lib/postgresql/18/bin",
  ].filter(Boolean);
  try {
    const found = execFileSync("which", ["postgres"], { encoding: "utf8" }).trim();
    if (found) candidates.push(dirname(realpathSync(found)));
  } catch {}
  return candidates.find(
    (dir) => existsSync(join(dir, "initdb")) && existsSync(join(dir, "pg_ctl")),
  );
}

function freePort() {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
}

async function startPostgres() {
  if (process.env.TEST_DATABASE_URL) {
    return { adminUrl: process.env.TEST_DATABASE_URL, stop: () => {} };
  }
  const bin = findPgBin();
  if (!bin) throw new Error("No PostgreSQL 18 binaries found. Set PG_BIN or TEST_DATABASE_URL.");
  const dir = mkdtempSync(join(tmpdir(), "convert-load-pg-"));
  const data = join(dir, "data");
  const port = await freePort();
  try {
    execFileSync(
      join(bin, "initdb"),
      ["-D", data, "-U", "postgres", "--auth=trust", "-E", "UTF8", "--no-sync"],
      { stdio: "pipe" },
    );
    execFileSync(
      join(bin, "pg_ctl"),
      [
        "-D",
        data,
        "-w",
        "-l",
        join(dir, "server.log"),
        "-o",
        `-p ${port} -h 127.0.0.1 -k ${dir} -c fsync=off -c synchronous_commit=off -c full_page_writes=off`,
        "start",
      ],
      { stdio: "pipe" },
    );
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  return {
    adminUrl: `postgres://postgres@127.0.0.1:${port}/postgres`,
    stop: () => {
      try {
        execFileSync(join(bin, "pg_ctl"), ["-D", data, "-m", "immediate", "stop"], {
          stdio: "ignore",
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

const variantGid = (n) => `gid://shopify/ProductVariant/${1_000_000_000 + n}`;
const productGid = (n) => `gid://shopify/Product/${2_000_000_000 + n}`;

async function bootLocal() {
  const pgMod = await import(
    pathToFileURL(join(ROOT, "apps/api/node_modules/pg/lib/index.js")).href
  );
  const pg = pgMod.default;
  const [api, db, config, host, hostTesting] = await Promise.all([
    importDist("apps/api/dist/index.js"),
    importDist("packages/db/dist/index.js"),
    importDist("packages/config/dist/index.js"),
    importDist("packages/host/dist/index.js"),
    importDist("packages/host/dist/testing.js"),
  ]).catch((error) => {
    throw new Error(
      `Build output missing (${error.message}). Run: pnpm --filter "@archwayai/convert-api..." build`,
    );
  });

  const postgres = await startPostgres();
  const dbName = `load_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: postgres.adminUrl });
  // Stopping the throwaway server during teardown emits 57P01 (admin_shutdown) on idle clients; without a
  // listener Node treats it as an unhandled 'error' event and crashes the run after the results are in.
  admin.on("error", () => {});
  let dbCreated = false;
  let pool;
  let server;
  const teardown = async () => {
    await server?.close().catch(() => {});
    await pool?.end().catch(() => {});
    if (dbCreated) {
      await admin.query(`drop database if exists ${dbName} with (force)`).catch(() => {});
    }
    await admin.end().catch(() => {});
    postgres.stop();
  };

  try {
    await admin.connect();
    await admin.query(`create database ${dbName}`);
    dbCreated = true;
    const dbUrl = new URL(postgres.adminUrl);
    dbUrl.pathname = `/${dbName}`;
    pool = new pg.Pool({ connectionString: dbUrl.toString(), max: 16 });
    pool.on("error", () => {});
    await db.migrate(pool);
    const providerSecret = randomBytes(32).toString("hex");
    const subjectKey = randomBytes(32).toString("hex");
    const profileFile = readdirSync(join(ROOT, "examples")).find((name) =>
      name.endsWith(".convert-profile.json"),
    );
    if (!profileFile) throw new Error("No example *.convert-profile.json found under examples/");
    const profile = JSON.parse(readFileSync(join(ROOT, "examples", profileFile), "utf8"));
    // A tenant's shop id is bound at provisioning and the profile may not change it, so provision with the shop it names.
    const shopId = String(profile.host?.shopId ?? "load-test");
    const tenant = await db.provisionTenant(pool, {
      tenantKey: `shop:shopify:shopify:${shopId}`,
      host: "shopify",
      deployment: "shopify",
      shopId,
    });
    await config.applyProfile(pool, tenant.tenantId, profile, {
      expectedVersion: 0,
      actor: "load-test",
    });
    await db.withTenantTransaction(pool, tenant.tenantId, async (client) => {
      const definition = {
        id: "related",
        name: "Related",
        enabled: true,
        version: 1,
        rules: [
          {
            id: "pair",
            match: "all",
            conditions: [{ type: "cart_contains_product", operator: "all", productIds: ["p"] }],
            action: { type: "copurchase" },
          },
        ],
      };
      await client.query(
        `insert into convert.rulesets(workspace_id,key,name,definition_json,enabled) values ($1,'related','Related',$2,true)`,
        [tenant.tenantId, definition],
      );
      await client.query(
        `insert into convert.copurchase_edges(workspace_id,source_product_id,target_product_id,target_variant_id,cooccurrence_count,support,confidence) values ($1,'p','q','live',10,0.2,0.5)`,
        [tenant.tenantId],
      );
    });

    const app = api.createApp({
      // One loopback client would otherwise trip the per-IP storefront limits and flake with 429.
      rateLimits: false,
      pool,
      hostPort: hostTesting.createInMemoryHostPort({
        catalog: [1, 4, 5, 6, 3].map((n) => ({
          variantId: variantGid(n),
          productId: productGid(n),
          title: `Item ${n}`,
          priceCents: 2000 + n,
          currencyCode: "USD",
          available: true,
        })),
      }),
      subjectHashKey: new host.Secret(subjectKey),
      providerSecret: new host.Secret(providerSecret),
      resolveAdminSession: api.adminTokenMap([
        [
          new host.Secret(randomBytes(32).toString("hex")),
          { actor: "load-test", allowedTenantIds: [tenant.tenantId] },
        ],
      ]),
      resolveStorefrontSession: (request) => {
        const auth = request.headers.get("authorization");
        return auth?.startsWith("Bearer storefront:")
          ? { tenantId: auth.slice("Bearer storefront:".length) }
          : null;
      },
    });
    server = await api.serveApi(app, { hostname: "127.0.0.1", port: 0 });
    return {
      origin: `http://127.0.0.1:${server.port}`,
      tenantId: tenant.tenantId,
      providerSecret,
      storefrontAuthorization: `Bearer storefront:${tenant.tenantId}`,
      teardown,
    };
  } catch (error) {
    await teardown();
    throw error;
  }
}

function bootExternal() {
  const origin = flags.url.replace(/\/+$/, "");
  const tenantId = flags["tenant-id"];
  const providerSecret = process.env.LOAD_TEST_PROVIDER_SECRET;
  const storefrontAuthorization = process.env.LOAD_TEST_STOREFRONT_TOKEN;
  if (!tenantId) throw new Error("--url requires --tenant-id");
  if (!providerSecret || !storefrontAuthorization) {
    throw new Error("--url requires LOAD_TEST_PROVIDER_SECRET and LOAD_TEST_STOREFRONT_TOKEN");
  }
  return { origin, tenantId, providerSecret, storefrontAuthorization, teardown: async () => {} };
}

function buildRequest(target, route, index) {
  const json = { "content-type": "application/json" };
  if (route === "offers") {
    return {
      path: "/v1/offers",
      headers: {
        ...json,
        authorization: target.storefrontAuthorization,
        "x-archway-tenant-id": target.tenantId,
      },
      body: JSON.stringify({
        rulesetId: "related",
        context: {
          cart: {
            currencyCode: "USD",
            subtotalCents: 2500,
            lines: [
              { lineId: "a", productId: "p", variantId: "v", quantity: 1, unitPriceCents: 2500 },
            ],
          },
        },
      }),
    };
  }
  if (route === "promos") {
    return {
      path: "/v1/promos",
      headers: {
        ...json,
        authorization: target.storefrontAuthorization,
        "x-archway-tenant-id": target.tenantId,
      },
      body: JSON.stringify({ subjectToken: `visitor_${index}` }),
    };
  }
  if (route === "render") {
    const body = JSON.stringify({
      tenantId: target.tenantId,
      slot: "thank_you_after_details",
      cartToken: `render_${RUN}_${index}`,
      cartLines: [
        {
          lineId: "a",
          productId: productGid(1),
          variantId: variantGid(1),
          quantity: 1,
          unitPriceCents: 3499,
        },
      ],
      subtotalCents: 3499,
      countryCode: "US",
      currencyCode: "USD",
    });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", target.providerSecret)
      .update(`${timestamp}.${body}`)
      .digest("hex");
    return {
      path: "/v1/checkout-blocks/render",
      headers: {
        ...json,
        // Required by per_tenant and derived provider-key modes; accepted (and body-checked) in shared mode.
        "x-archway-tenant-id": target.tenantId,
        "x-archway-timestamp": timestamp,
        "x-archway-signature": `v1=${signature}`,
      },
      body,
    };
  }
  const body = JSON.stringify({
    orgId: target.tenantId,
    clientId: "app_load_test",
    slot: "thank_you_after_details",
    cartToken: `cart_${RUN}_${index}`,
    cartLines: [{ productId: productGid(1), variantId: variantGid(1), quantity: 1 }],
    subtotal: "34.99",
    countryCode: "US",
    currencyCode: "USD",
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", target.providerSecret)
    .update(`${timestamp}.${body}`)
    .digest("hex");
  return {
    path: "/v1/checkout-blocks/commerce-render",
    headers: {
      ...json,
      "x-archway-timestamp": timestamp,
      "x-archway-signature": `v1=${signature}`,
      "x-archway-org-id": target.tenantId,
      "x-archway-client-id": "app_load_test",
    },
    body,
  };
}

const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** Returns a failure description, or `null` when the body honours the route's contract. */
function contractFailure(route, body, target) {
  if (!isRecord(body)) return "body is not a JSON object";
  if (route === "offers") {
    if (body.rulesetId !== "related") return "rulesetId is not related";
    if (!Array.isArray(body.matchedRuleIds) || !body.matchedRuleIds.includes("pair"))
      return "matchedRuleIds lacks the pair rule";
    if (!Array.isArray(body.candidates) || !body.candidates.some((c) => c?.variantId === "live"))
      return "candidates lack the live co-purchase variant";
    return null;
  }
  if (route === "promos") {
    if (!Array.isArray(body.promos)) return "promos is not an array";
    return body.promos.every(
      (p) => isRecord(p) && typeof p.key === "string" && typeof p.kind === "string",
    )
      ? null
      : "a promo lacks key or kind";
  }
  if (route === "render") {
    if (body.contract !== "CHECKOUTBLOCKS1") return `contract is ${JSON.stringify(body.contract)}`;
    if (body.failOpen !== false) return "failOpen is not false";
    if (body.tenantId !== target.tenantId) return "tenantId does not match the request";
    if (body.slot !== "thank_you_after_details") return "slot does not match the request";
    if (!Array.isArray(body.blocks) || body.blocks.length === 0) return "no blocks were rendered";
    return body.blocks.every(
      (b) => isRecord(b) && typeof b.type === "string" && typeof b.blockKey === "string",
    )
      ? null
      : "a block lacks type or blockKey";
  }
  // commerce-render answers with one CHECKOUTBLOCKS1B content block: upsell, banner or experiment holdout.
  if (body.type === "control_holdout") return null;
  if (body.type === "callout_banner") {
    return typeof body.title === "string" && body.title && typeof body.body === "string"
      ? null
      : "callout_banner lacks title or body";
  }
  if (body.type !== "upsell_offer")
    return `unexpected content block type ${JSON.stringify(body.type)}`;
  if (typeof body.heading !== "string" || body.heading.length === 0) return "heading is empty";
  if (typeof body.ctaLabel !== "string" || body.ctaLabel.length === 0) return "ctaLabel is empty";
  if (!Array.isArray(body.variantIds) || body.variantIds.length === 0) return "variantIds is empty";
  return null;
}

async function fire(target, route, index) {
  const req = buildRequest(target, route, index);
  const start = performance.now();
  try {
    const res = await fetch(`${target.origin}${req.path}`, {
      method: "POST",
      headers: req.headers,
      body: req.body,
    });
    const text = await res.text();
    const ms = performance.now() - start;
    if (res.status !== 200) return { route, status: res.status, ms };
    let failure;
    try {
      failure = contractFailure(route, JSON.parse(text), target);
    } catch {
      failure = "body is not valid JSON";
    }
    return { route, status: res.status, ms, ...(failure ? { failure } : {}) };
  } catch {
    return { route, status: 0, ms: performance.now() - start };
  }
}

async function burst(target, count, offset = 0) {
  const results = [];
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < count; i = next++) {
      results.push(await fire(target, ROUTES[(offset + i) % ROUTES.length], offset + i));
    }
  };
  const startedAt = performance.now();
  await Promise.all(Array.from({ length: Math.min(concurrency, count) }, worker));
  return { results, elapsedMs: performance.now() - startedAt };
}

function percentile(sorted, fraction) {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length, Math.max(1, Math.ceil(fraction * sorted.length))) - 1];
}
const round = (value) => Math.round(value * 100) / 100;

function summarize(results, elapsedMs) {
  const stats = (rows) => {
    const sorted = rows.map((row) => row.ms).toSorted((a, b) => a - b);
    return {
      count: rows.length,
      p50Ms: round(percentile(sorted, 0.5)),
      p95Ms: round(percentile(sorted, 0.95)),
      p99Ms: round(percentile(sorted, 0.99)),
      maxMs: round(sorted.at(-1) ?? 0),
    };
  };
  const statuses = {};
  for (const row of results) statuses[row.status] = (statuses[row.status] ?? 0) + 1;
  return {
    requests: results.length,
    concurrency,
    elapsedMs: round(elapsedMs),
    rps: round(results.length / (elapsedMs / 1000)),
    statuses,
    errors: results.filter((row) => row.status !== 200).length,
    contractFailures: Object.entries(
      results.reduce((acc, row) => {
        if (row.failure)
          acc[`${row.route}: ${row.failure}`] = (acc[`${row.route}: ${row.failure}`] ?? 0) + 1;
        return acc;
      }, {}),
    ).map(([reason, count]) => `${count}x ${reason}`),
    overall: stats(results),
    routes: Object.fromEntries(
      ROUTES.map((route) => [route, stats(results.filter((r) => r.route === route))]),
    ),
  };
}

let target;
let exitCode = 0;
try {
  target = flags.url ? bootExternal() : await bootLocal();
  log(`load test target: ${flags.url ? "external server" : "in-process API on throwaway PG18"}`);
  await burst(target, warmup);
  const { results, elapsedMs } = await burst(target, requests, warmup);
  const report = summarize(results, elapsedMs);
  const failures = [];
  if (report.errors > 0) failures.push(`${report.errors} non-200 responses`);
  for (const reason of report.contractFailures) failures.push(`contract violation ${reason}`);
  if (report.overall.p99Ms > p99Budget)
    failures.push(`p99 ${report.overall.p99Ms}ms exceeds budget ${p99Budget}ms`);
  for (const [route, stats] of Object.entries(report.routes)) {
    if (stats.count === 0) failures.push(`${route} received no requests`);
    else if (stats.p99Ms > routeBudgets[route])
      failures.push(`${route} p99 ${stats.p99Ms}ms exceeds budget ${routeBudgets[route]}ms`);
  }
  const full = {
    ...report,
    assertP99Ms: p99Budget,
    routeBudgetsMs: routeBudgets,
    passed: failures.length === 0,
    failures,
  };
  if (flags.json) {
    console.log(JSON.stringify(full));
  } else {
    log(`requests ${report.requests} @ concurrency ${report.concurrency} in ${report.elapsedMs}ms`);
    log(`throughput ${report.rps} req/s   statuses ${JSON.stringify(report.statuses)}`);
    log(
      `overall  p50 ${report.overall.p50Ms}ms  p95 ${report.overall.p95Ms}ms  p99 ${report.overall.p99Ms}ms  max ${report.overall.maxMs}ms`,
    );
    for (const [route, s] of Object.entries(report.routes)) {
      log(
        `  ${route.padEnd(16)} n=${s.count}  p50 ${s.p50Ms}  p95 ${s.p95Ms}  p99 ${s.p99Ms}/${routeBudgets[route]}  max ${s.maxMs}`,
      );
    }
    log(
      failures.length === 0 ? `PASS (p99 budget ${p99Budget}ms)` : `FAIL: ${failures.join("; ")}`,
    );
  }
  if (failures.length > 0) exitCode = 1;
} catch (error) {
  console.error(`load test failed: ${error instanceof Error ? error.message : String(error)}`);
  exitCode = 1;
} finally {
  await target?.teardown();
}
process.exit(exitCode);
