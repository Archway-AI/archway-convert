// Flash-sale burst load test for the Convert API. Zero external dependencies.
//
//   node scripts/load-test.mjs [--requests 300] [--concurrency 25] [--assert-p99-ms 100] [--json]
//   node scripts/load-test.mjs --url http://127.0.0.1:8787 --tenant-id <uuid>   (external server)
//
// Local mode boots serveApi(createApp(...)) in-process on a throwaway PostgreSQL 18 server (TEST_DATABASE_URL,
// local PG18 binaries via PG_BIN, or a Homebrew/apt install), applies every migration, provisions one synthetic
// tenant with the example profile, and tears everything down. Needs `pnpm --filter "@archwayai/convert-api..." build`.
//
// External mode (--url) sends the same bursts to a running server. Credentials come from the environment only:
//   LOAD_TEST_PROVIDER_SECRET        signs commerce-render requests
//   LOAD_TEST_STOREFRONT_TOKEN       full Authorization header value for /v1/offers and /v1/promos
import { execFileSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { values: flags } = parseArgs({
  options: {
    requests: { type: "string", default: "300" },
    concurrency: { type: "string", default: "25" },
    "assert-p99-ms": { type: "string", default: "100" },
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
  } catch {
    // postgres is not on PATH; the fixed candidates above still apply.
  }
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

/** Boots the in-process app on a throwaway database. Returns the target and a teardown function. */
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
    await db.migrate(pool);
    // Per-run random secrets: nothing sensitive is committed or reused between runs.
    const providerSecret = randomBytes(32).toString("hex");
    const subjectKey = randomBytes(32).toString("hex");
    const tenant = await db.provisionTenant(pool, {
      tenantKey: "shop:shopify:shopify:load-test",
      host: "shopify",
      deployment: "shopify",
      shopId: "load-test",
    });
    const profileFile = readdirSync(join(ROOT, "examples")).find((name) =>
      name.endsWith(".convert-profile.json"),
    );
    if (!profileFile) throw new Error("No example *.convert-profile.json found under examples/");
    const profile = JSON.parse(readFileSync(join(ROOT, "examples", profileFile), "utf8"));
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
        `insert into convert.rulesets(tenant_id,key,name,definition_json,enabled) values ($1,'related','Related',$2,true)`,
        [tenant.tenantId, definition],
      );
      await client.query(
        `insert into convert.copurchase_edges(tenant_id,source_product_id,target_product_id,target_variant_id,cooccurrence_count,support,confidence) values ($1,'p','q','live',10,0.2,0.5)`,
        [tenant.tenantId],
      );
    });

    const app = api.createApp({
      // One localhost client would otherwise trip the per-IP storefront buckets; this measures API/PG throughput.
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

/** Builds one request for the named route. Signed commerce requests get a fresh timestamp each call. */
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
  const body = JSON.stringify({
    orgId: target.tenantId,
    clientId: "app_load_test",
    slot: "thank_you_after_details",
    cartToken: `cart_${index}`,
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

const ROUTES = ["offers", "promos", "commerce-render"];

async function fire(target, route, index) {
  const req = buildRequest(target, route, index);
  const start = performance.now();
  try {
    const res = await fetch(`${target.origin}${req.path}`, {
      method: "POST",
      headers: req.headers,
      body: req.body,
    });
    await res.arrayBuffer();
    return { route, status: res.status, ms: performance.now() - start };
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
  const { results, elapsedMs } = await burst(target, requests);
  const report = summarize(results, elapsedMs);
  const failures = [];
  if (report.errors > 0) failures.push(`${report.errors} non-200 responses`);
  if (report.overall.p99Ms > p99Budget)
    failures.push(`p99 ${report.overall.p99Ms}ms exceeds budget ${p99Budget}ms`);
  const full = { ...report, assertP99Ms: p99Budget, passed: failures.length === 0, failures };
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
        `  ${route.padEnd(16)} n=${s.count}  p50 ${s.p50Ms}  p95 ${s.p95Ms}  p99 ${s.p99Ms}  max ${s.maxMs}`,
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
