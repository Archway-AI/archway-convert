# Deploy Convert

Build from the repository root with BuildKit, one target per service: `docker build --target api -t convert-api .` (the default final stage, so a plain `docker build .` also yields the API) and `docker build --target worker -t convert-worker .`. Both share one runtime layer. Run the two services against the same PostgreSQL 18 database.

- **API** uses the default command, `node apps/api/dist/runtime/serve.js`. Route HTTP traffic to port 4420 behind a TLS proxy.
- **Worker** is the `worker` target: its command is `node apps/api/dist/runtime/worker.js` and it sets `HEALTHCHECK NONE`, because the API's `/health` probe would mark it unhealthy. It needs no inbound port. Each replica claims up to its configured concurrency and recovers expired leases.

## Configuration

Inject settings at runtime through your secret manager. Both processes validate the same environment. Keep credentials out of image layers, command arguments and logs.

| Variable                                    | Value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `DATABASE_URL`                              | PostgreSQL connection URL. Use a role subject to row-level security.                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `CONVERT_SUBJECT_HASH_KEY`                  | Stable random key of at least 16 bytes. Changing it changes bucketing and hashes.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `CONVERT_PROVIDER_SECRET`                   | Independent signing secret of at least 16 bytes, shared across tenants (`shared`), or the master for `derived` mode.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `CONVERT_PROVIDER_KEY_MODE`                 | `shared`, `per_tenant` or `derived`. See below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `CONVERT_TENANT_PROVIDER_SECRETS_JSON`      | JSON object of tenant UUID to signing secret (at least 16 bytes each). Required for `per_tenant`.                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `CONVERT_POST_PURCHASE_SIGNING_KEY`         | Dedicated key for post-purchase offers. Without it `/v1/post-purchase/*` returns 503 `post_purchase_not_configured`.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `HOST`, `PORT`                              | Default `127.0.0.1` (`0.0.0.0` in Docker) and `4420`. Port range 0 to 65535, with 0 for ephemeral binding.                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `PG_POOL_MAX`                               | 1 to 100, default 10 per process. Budget connections across replicas and allow headroom for lease renewals.                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `CONVERT_RENDER_TIMEOUT_MS`                 | Optional render budget of 1 to 800 ms.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `CONVERT_WORKER_POLL_MS`                    | Idle delay of 100 to 60000 ms, default 1000.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `CONVERT_WORKER_CONCURRENCY`                | 1 to 32, default 4.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `CONVERT_WORKER_MAX_PER_TENANT_CONCURRENCY` | 1 to 32, default half of `CONVERT_WORKER_CONCURRENCY` (at least 1). A tenant holding this many live runs yields to any tenant below it; it still takes idle slots when no other tenant has work due.                                                                                                                                                                                                                                                                                                                                 |
| `CONVERT_POST_PURCHASE_RETENTION_DAYS`      | Days the worker keeps expired post-purchase funnel state and changeset ledger rows, integer 1 to 365, default 30.                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `CONVERT_POST_PURCHASE_SWEEP_INTERVAL_MS`   | Interval between the worker's post-purchase retention sweeps: 0 disables them, otherwise an integer from 60000 to 86400000, default 3600000 (one hour).                                                                                                                                                                                                                                                                                                                                                                              |
| `CONVERT_TRUSTED_PROXY_HOPS`                | Trusted reverse-proxy hops, integer 0 to 10, default 0. The rate limiter keys on the address the first trusted proxy recorded in `X-Forwarded-For`, and falls back to the socket address when the header is short or malformed.                                                                                                                                                                                                                                                                                                      |
| `CONVERT_RUN_MIGRATIONS`                    | `true` or `false` (default).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `CONVERT_SNAPSHOT_LISTEN_ENABLED`           | `true` or `false` (default). Enables dedicated PostgreSQL `LISTEN convert_snapshot_changed` push invalidation (migration `0020`) so warm snapshot reads skip the per-request revision probe. Gives up strict cross-replica linearizability for the PostgreSQL notification delivery delay while healthy, verifies delivery via a `convert_snapshot_listen_ping` nonce before advertising health and on each heartbeat, and falls back to 1-RTT linearizable probes on disconnect or failed delivery probe.                           |
| `CONVERT_SNAPSHOT_LISTEN_DATABASE_URL`      | Optional direct PostgreSQL URL for `LISTEN` (session-mode or direct DB; falls back to `DATABASE_URL`). Required whenever `DATABASE_URL` routes through PgBouncer transaction pooling (where `LISTEN` registrations are dropped between transactions; the delivery probe detects this and fails safe to 1-RTT probes). Same production TLS rules as `DATABASE_URL`.                                                                                                                                                                   |
| `CONVERT_SNAPSHOT_PROBE_TTL_MS`             | Safety re-probe ceiling in milliseconds when `CONVERT_SNAPSHOT_LISTEN_ENABLED=true`, integer `1000` to `300000`, default `30000`.                                                                                                                                                                                                                                                                                                                                                                                                    |
| `CONVERT_SHOPIFY_CATALOG_BRIDGE_URL`        | Optional origin of the flagship Shopify App S2S catalog bridge (`POST /v1/host/convert/catalog`). Accepts an `https://` origin (no credentials, path, query, or hash) or a loopback `http://127.0.0.1:<port>`, `http://localhost:<port>`, or `http://[::1]:<port>` origin even in production for co-hosted loopback deployments. Requires `SHOPIFY_SHELL_PROVISIONING_SECRET`. When set, `bootConvertApiServer` binds a live `createShopifyShellCatalogHostPort` and starts in production without `CONVERT_ALLOW_UNBOUND_HOST=true`. |

### Upgrade and rollback for migration 0025

Apply every migration through `0025_experiment_profit.sql` before serving either Shopify or Commerce traffic with this release. Profile reads and the analytics overview require the new schema even for conversion-only experiments. A successful `GET /ready` only confirms database connectivity.

1. Run the candidate migrator with the migration role. It commits each file separately. If `0025` aborts, its tables, functions and tracking row roll back together. Leave earlier migrations in place, resolve the failure and retry. Confirm the file is recorded in `public.convert_schema_migrations` and a repeat run applies nothing.
2. Before activating any profit policy, verify a tenant's profile and overview on the new API. If necessary, revert to the application built for `0024` with `CONVERT_RUN_MIGRATIONS=false`. Keep the committed schema. The older migrator rejects the recorded `0025` file because it is absent from that build.
3. Drain older API and config writers before registering the first policy. After activation, use only builds that enforce the profit requirement, including during recovery. An older instance with startup migrations disabled can still show a losing treatment as ready based on conversions alone. If a compatible build is unavailable, suspend profile writes and promotions until service is restored. Keep a compatible retention worker active and direct Commerce webhooks only to the full lifecycle receiver.
4. Validate a backup in a separate database with the required roles. Check that the migration rerun is empty. Use synthetic tenants to verify that a protected loss stays blocked, a profitable treatment can be promoted and customer and shop erasure still remove the corresponding settlements after restart.

### Migration 0020 rollout & exposure rollup reconciliation

- Migration `0020_wave2_listen_and_exposure_rollups.sql` is a prerequisite for the upgrade through `0025` (`loadAnalyticsOverview` and `shop/redact` query `convert.experiment_exposures_rollup_daily`, and `CONVERT_RUN_MIGRATIONS` defaults to `false`).
- Migration `0020` sets `SET LOCAL lock_timeout = '10s'` and `SET LOCAL row_security = off` (matching migration `0008`). It **requires a `SUPERUSER` or `BYPASSRLS` migration role**; deployments using `CONVERT_RUN_MIGRATIONS=true` with a restricted `convert_app` role in `DATABASE_URL` will fail loudly here and should run migrations out-of-band with the migration role.
- Migration `0020` locks `convert.tenants` first, then acquires `SHARE ROW EXCLUSIVE` on `convert.experiment_exposures` (matching live `purgeShop` and `redact_customer_orders` order). Exposure writes can queue for up to `10s` while waiting to acquire the lock, plus the backfill duration (~`75 ms` per 100k exposures / ~`0.75 s` per 1M exposures on local NVMe PG18). If migration `0020` or the rebuild transaction below rolls back on `55P03` (lock timeout) or `40P01` (deadlock with a concurrent `shop/redact` holding a tenant row `FOR UPDATE`), retry it cleanly.
- **Drift symptoms & repair:** An owner `TRUNCATE` of `convert.experiment_exposures` bypasses `AFTER DELETE` triggers. If rollup counts ever drift below raw rows, subsequent deletions (including privacy redactions) can fail the `CHECK (exposures >= 0)` constraint with SQLSTATE `23514`. To check for drift or repair under a migration role (`SUPERUSER`/`BYPASSRLS`), run:

```sql
-- Drift check (must return 0 rows):
WITH raw AS (
  SELECT tenant_id,
         (exposed_at AT TIME ZONE 'UTC')::date AS rollup_date,
         experiment_key, variant_key, currency_code,
         CASE WHEN converted_at IS NOT NULL THEN coalesce(attributed_currency_code, currency_code) END AS conversion_currency,
         CASE WHEN converted_at IS NOT NULL THEN monetary_unit_verified ELSE true END AS unit_verified,
         count(*)::bigint AS exposures,
         count(converted_at)::bigint AS orders,
         coalesce(sum(attributed_revenue_cents) FILTER (WHERE converted_at IS NOT NULL), 0)::numeric AS revenue_cents,
         coalesce(sum(attributed_revenue_cents::numeric * attributed_revenue_cents) FILTER (WHERE converted_at IS NOT NULL), 0)::numeric AS sum_sq_revenue_cents
  FROM convert.experiment_exposures
  GROUP BY 1, 2, 3, 4, 5, 6, 7
)
SELECT coalesce(r.tenant_id, d.tenant_id) AS tenant_id, coalesce(r.experiment_key, d.experiment_key) AS experiment_key,
       r.exposures AS raw_exposures, d.exposures AS rollup_exposures
FROM raw r
FULL OUTER JOIN (SELECT * FROM convert.experiment_exposures_rollup_daily WHERE exposures > 0) d
  ON r.tenant_id = d.tenant_id AND r.rollup_date = d.rollup_date AND r.experiment_key = d.experiment_key
 AND r.variant_key = d.variant_key AND r.currency_code IS NOT DISTINCT FROM d.currency_code
 AND r.conversion_currency IS NOT DISTINCT FROM d.conversion_currency AND r.unit_verified = d.unit_verified
WHERE r.exposures IS DISTINCT FROM d.exposures OR r.orders IS DISTINCT FROM d.orders
   OR r.revenue_cents IS DISTINCT FROM d.revenue_cents OR r.sum_sq_revenue_cents IS DISTINCT FROM d.sum_sq_revenue_cents;

-- Atomic rebuild (run as migration role):
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL row_security = off;
LOCK TABLE convert.experiment_exposures IN SHARE ROW EXCLUSIVE MODE;
DELETE FROM convert.experiment_exposures_rollup_daily;
INSERT INTO convert.experiment_exposures_rollup_daily (
  tenant_id, rollup_date, experiment_key, variant_key, currency_code, conversion_currency,
  unit_verified, exposures, orders, revenue_cents, sum_sq_revenue_cents
)
SELECT e.tenant_id, (e.exposed_at AT TIME ZONE 'UTC')::date, e.experiment_key, e.variant_key, e.currency_code,
       CASE WHEN e.converted_at IS NOT NULL THEN coalesce(e.attributed_currency_code, e.currency_code) END,
       CASE WHEN e.converted_at IS NOT NULL THEN e.monetary_unit_verified ELSE true END,
       count(*)::bigint, count(e.converted_at)::bigint,
       coalesce(sum(e.attributed_revenue_cents) FILTER (WHERE e.converted_at IS NOT NULL), 0)::numeric,
       coalesce(sum(e.attributed_revenue_cents::numeric * e.attributed_revenue_cents) FILTER (WHERE e.converted_at IS NOT NULL), 0)::numeric
FROM convert.experiment_exposures e
GROUP BY 1, 2, 3, 4, 5, 6, 7;
COMMIT;
```

### Provider signing keys

`CONVERT_PROVIDER_KEY_MODE` selects how `X-Archway-Signature` is verified. The mode defaults to `shared`, or to `per_tenant` when `CONVERT_TENANT_PROVIDER_SECRETS_JSON` is set without `CONVERT_PROVIDER_SECRET`.

- **`shared`** (pilot default). One `CONVERT_PROVIDER_SECRET` verifies every tenant. `CONVERT_TENANT_PROVIDER_SECRETS_JSON` must be unset.
- **`per_tenant`**. Each request is verified with the secret mapped to its `X-Archway-Tenant-Id`. A tenant missing from the map, or signing with another tenant's key, gets 401.
- **`derived`**. A tenant's key is `HMAC-SHA256(CONVERT_PROVIDER_SECRET, "archway-convert-provider-v1:" + tenantId)` as 64 hex characters, so only the master is stored. Entries in `CONVERT_TENANT_PROVIDER_SECRETS_JSON` override the derived key for that tenant. Give each tenant its derived key and keep the master private.

#### Signature versions

The API accepts two signature versions in `X-Archway-Signature`:

- **`v1=<hex>`**. `HMAC-SHA256(secret, timestamp + "." + body)`, or of the body alone when the request has no timestamp. It binds the body and timestamp only.
- **`v2=<hex>`**. `HMAC-SHA256(secret, input)`, where `input` joins these lines with `\n`: `request`, the HTTP method in upper case, the request path, the tenant scope, the timestamp, then the raw body. The tenant scope is the lower-cased `X-Archway-Tenant-Id` header, or the body's `tenantId` when the header is absent. Commerce routes use the organization id. `v2` requires `X-Archway-Timestamp`.

Prefer `v2`: a `v2` signature is valid only for the route, method and tenant it was made for. The API signs each response in the version the request used. A `v2` response signature uses the same input with `response` as the first line. `signPayloadV2` and `verifySignatureV2` implement both directions.

Signed requests are also replay-protected. The replay key is the tenant, timestamp and signature, so a signature replayed inside the tolerance window returns 401 `replayed_request` on any route. The guard is per process, so a client must sign each retry afresh. It holds at most 4,096 live entries per tenant and 50,000 in total, and it never evicts a live entry. When a window is full the API returns 503 `replay_guard_saturated` with `Retry-After: 5`.

### Production hardening

With `NODE_ENV=production` (set by the image):

- `CONVERT_SUBJECT_HASH_KEY`, every provider secret, `CONVERT_STOREFRONT_SESSION_SECRET`, `CONVERT_POST_PURCHASE_SIGNING_KEY`, `CONVERT_APPROVAL_SIGNING_KEY`, `SHOPIFY_SHELL_PROVISIONING_SECRET` and every admin token must be at least 32 bytes.
- A `DATABASE_URL` host other than `localhost`, `127.0.0.1` or `::1` must carry `sslmode=require`, `verify-ca` or `verify-full`. Set `CONVERT_DATABASE_SSL_OPTIONAL=true` only for a private network that terminates TLS elsewhere.
- `bootConvertApiServer` refuses to start without an injected `hostPort` unless you configure the installed Commerce host below or `CONVERT_SHOPIFY_CATALOG_BRIDGE_URL` with `SHOPIFY_SHELL_PROVISIONING_SECRET`. Set `CONVERT_ALLOW_UNBOUND_HOST=true` only for an API that deliberately has no host grant.
- Pooled connections carry `statement_timeout` of 30 s and `idle_in_transaction_session_timeout` of 15 s.
- `GET /v1/metrics` requires an admin with `allowedTenantIds: "all"`.
- The `api` target defines a `HEALTHCHECK` on `/health`; the `worker` target defines none. On SIGTERM or SIGINT a 10 s grace timer forces exit if draining stalls. Failures log only the error class and code.
- Migrations record a SHA-256 in `public.convert_schema_migrations`. A change to an applied file fails startup with `MigrationChecksumError`. Databases migrated earlier are pinned on first run.

Choose exactly one admin mode: one of the two static modes below, or [Archway Console OIDC](#archway-console-oidc-multi-store). Each static bearer token must be unique, contain no whitespace and have at least 16 bytes.

- Set `CONVERT_ADMIN_TOKEN` and `CONVERT_ADMIN_TENANT_IDS` (comma-separated tenant UUIDs or `all`). `CONVERT_ADMIN_ACTOR` defaults to `admin`.
- Set `CONVERT_ADMIN_TOKENS_JSON` to a nonempty JSON array of objects with `token`, `actor` and `allowedTenantIds` (a nonempty UUID array or the string `"all"`). Each entry may also set `actorKind` to `"person"` or `"agent"`. The default is `"person"`. Each entry may also set `scopes`, a nonempty list of unique values from `config:read`, `config:write`, `experiments:promote` and `breakglass:force`. A token without `scopes` keeps every scope. The API enforces a `scopes` list exactly. Config, debug and MCP reads need `config:read`. Live config applies need `config:write`. Promotion needs `experiments:promote`. A `force: true` request needs `breakglass:force`.

### Archway Console OIDC (multi-store)

Convert API and Convert Admin can accept user tokens from Archway Console in place of static admin tokens. Leave `CONSOLE_OIDC_ENABLED` unset or `false` until you provision the Console OAuth client, its resource binding and `CONSOLE_OIDC_STORE_BINDINGS_JSON`.

Set the same values on both services:

| Variable                             | Value                                                                                                                                                                                               |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CONSOLE_OIDC_ENABLED`               | `true` enables Console OIDC. Unset, empty or `false` leaves it disabled. Any other value is invalid and fails closed.                                                                               |
| `CONSOLE_OIDC_ISSUER`                | Exact Console origin, with no path or trailing slash.                                                                                                                                               |
| `CONSOLE_OIDC_AUDIENCE`              | Exact `resourceUri` that Console registers for Convert, with no trailing slash.                                                                                                                     |
| `CONSOLE_OIDC_CLIENT_ID`             | OAuth client ID that Console issues for Convert.                                                                                                                                                    |
| `CONSOLE_OIDC_JWKS_URL`              | Optional key set URL on the issuer's origin. Default `${CONSOLE_OIDC_ISSUER}/.well-known/jwks.json`.                                                                                                |
| `CONSOLE_OIDC_MAX_TOKEN_TTL_SECONDS` | Longest accepted token lifetime, integer 60 to 3600, default 3600.                                                                                                                                  |
| `CONSOLE_OIDC_STORE_BINDINGS_JSON`   | Nonempty JSON array of objects with `orgId`, `storeId` and `tenantId`. Add one entry per store. `storeId` is the Console store UUID and `tenantId` is the Convert tenant UUID. Each pair is unique. |
| `CONSOLE_OIDC_ALLOW_LOOPBACK_HTTP`   | `true` permits loopback `http:` URLs with an explicit port for local development. Production ignores it.                                                                                            |

`CONSOLE_OIDC_ENABLED` is matched exactly. Unset, an empty string (`""`) and `false` leave Console OIDC disabled, and `true` enables it. Any other value, such as `TRUE`, `1` or `yes`, is invalid: the API refuses to start, and Admin Studio returns 503 from its JSON endpoints and renders an error with no preview or live data on its pages.

Console OIDC and static admin tokens are mutually exclusive. When `CONSOLE_OIDC_ENABLED=true`, unset `CONVERT_ADMIN_TOKEN`, `CONVERT_ADMIN_ACTOR`, `CONVERT_ADMIN_TENANT_IDS` and `CONVERT_ADMIN_TOKENS_JSON`. If any of them has a value, the API refuses to start and the admin returns 503. `convert-worker` validates the same runtime environment as `convert-api`, so apply the same OIDC and static token settings to both.

#### Token contract

Console issues `RS256` access tokens with type `at+jwt`. Convert verifies each signature against the issuer's key set, `${CONSOLE_OIDC_ISSUER}/.well-known/jwks.json` by default, over DNS-pinned HTTPS. It then checks these claims:

- `aud` is a string or an array that contains `CONSOLE_OIDC_AUDIENCE`. Better Auth appends `${issuer}/api/auth/oauth2/userinfo` when the client requests the `openid` scope, and Convert accepts that array.
- `azp` or `client_id` is present, and each one present equals `CONSOLE_OIDC_CLIENT_ID`.
- `iat` and `exp` are present, and the lifetime is at most `CONSOLE_OIDC_MAX_TOKEN_TTL_SECONDS`.
- `org_id` names the Console organization, and `org_role` is `owner` or `admin`.
- `actor_kind` is `"person"`.
- `store_id` is the canonical lowercase UUID of the selected store. The pair of `org_id` and `store_id` must have a binding.
- `store_role`, when present, is `owner` or `admin`. A lower store role is refused even when `org_role` is `owner`.

#### Active store selection

- When an organization has one active installed store, Console emits its `store_id` automatically.
- When an organization has several active stores, the user must select the active store in Console.
- When the selection is missing, invalid, expired or not installed, Console omits `store_id`. Convert then refuses the request:
  - API, MCP and Admin JSON endpoints return HTTP 403 with `{"error":"store_selection_required"}`.
  - Admin Studio pages render an alert that asks the user to select a store in Archway Console, with no preview or live data. The Configuration page shows the same request as a status message.
- Other roles, such as `member` and `viewer`, get 403 `forbidden`.

#### Audience and launch URL

Convert Studio forwards the verified bearer token to Convert API. Both services must therefore share one `CONSOLE_OIDC_AUDIENCE`, equal to the `resourceUri` of the `convert` entry in Console's `CONSOLE_OAUTH_APP_RESOURCES_JSON`. Console permits one `convert` entry per organization. When `launchUrl` is configured, Console requires it to share the origin of `resourceUri`.

When Convert Studio (`https://convert.archwayai.com`) and Convert API (`https://api.convert.archwayai.com`) run on separate subdomains:

1. Set both `resourceUri` and `launchUrl` in Console to `https://convert.archwayai.com`.
2. Set `CONSOLE_OIDC_AUDIENCE=https://convert.archwayai.com` on both Convert Studio and Convert API.
3. Set `CONVERT_API_URL=https://api.convert.archwayai.com` on Convert Studio.

The two URLs differ on purpose. `CONSOLE_OIDC_AUDIENCE` is the OAuth audience: it matches Console's `resourceUri` and `launchUrl`, and stays on the Studio origin even for Convert API. `CONVERT_API_URL` is the upstream base URL that Convert Studio calls. It must be a public `https:` URL. Without it, reports return 503 `api_unconfigured`.

Two optional Convert Studio settings control the configuration endpoints:

- `CONVERT_CONFIG_APPLY_URL` enables config apply. Set it to `https://api.convert.archwayai.com/v1/config/apply`. When it is unset, the Configuration page is read-only.
- `CONVERT_CONFIG_EXPORT_URL` overrides the endpoint for reading the live profile. By default Convert Studio derives it from `CONVERT_CONFIG_APPLY_URL` when set, or else from `CONVERT_API_URL`, which gives `https://api.convert.archwayai.com/v1/config/export` in this example. The activity log reads `/v1/config/audit` next to that endpoint, so an override must end in `/export`.

You can also serve both behind one origin with path routing.

#### Standalone browser sign-in (`CONVERT_SIGN_IN_COOKIE_KEYS`)

Set `CONVERT_SIGN_IN_COOKIE_KEYS` on Convert Studio to enable standalone browser OIDC PKCE sign-in without a gateway proxy injecting `Authorization` headers. Supply one or more comma-separated base64 keys of at least 32 random bytes each (`openssl rand -base64 32`). The first key seals new session and pending-sign-in cookies; every listed key opens existing cookies during rotation.

- Requires `CONSOLE_OIDC_ENABLED=true`, valid `CONSOLE_OIDC_*` settings, and a canonical `CONVERT_ADMIN_ORIGIN`. Any malformed or incomplete combination fails closed with HTTP 503 `console_oidc_unconfigured`.
- Register `${CONVERT_ADMIN_ORIGIN}${CONVERT_ADMIN_BASE_PATH}/auth/callback` as the OAuth client's redirect URI in Archway Console.
- Browser navigation starts at `GET /auth/start`, returns to `GET /auth/callback` (which seals the verified access token in an HttpOnly AES-256-GCM cookie), and signs out via same-origin `POST /auth/sign-out`.
- Sending both an `Authorization` header and a Console session cookie on the same request is refused with HTTP 401 `dual_credentials_rejected`. When `CONVERT_SIGN_IN_COOKIE_KEYS` is unset, `/auth/*` returns 404 and existing gateway or Shopify App Bridge flows are unchanged.

### Agent principals and human approval

An `agent` principal can never use `force: true`. Every live write from an agent also needs a single-use approval token. Live writes are `convert_config_apply` with `dry_run: false`, `POST /v1/config/apply` and `PUT /v1/config/apply` without a dry run, and both promote-winner paths.

A person mints the approval token with `mintHumanApprovalToken` from `@archwayai/convert-api`. The approval token binds one tenant and one exact change:

- A config apply binds `expectedRevision`, `planHash` and `prune`.
- A legacy `PUT /v1/config/apply` binds its v1 plan with `prune: true`.
- A promotion binds the experiment, the winner and the given precondition.

An approval token lasts at most 900 seconds. The API refuses it when `approvedBy` equals the agent's actor. Agents send it as `approval_token` in MCP arguments or as the `X-Archway-Approval-Token` header.

Set `CONVERT_APPROVAL_SIGNING_KEY` to verify approval tokens. The key needs at least 16 bytes, and at least 32 bytes in production. Without the key the API refuses every agent write with `human_approval_required`, which the HTTP routes return as 403.

Each process keeps its own set of consumed approval token IDs. Route the writes for one approval token to one replica, or keep approval token lifetimes short.

### Remote MCP origins

Set `CONVERT_MCP_ALLOWED_ORIGINS` to a comma-separated list of exact `https:` origins. The default is an empty list. `POST /v1/mcp` refuses a request whose `Origin` header is not in the list with 403 `forbidden_origin`.

`POST /v1/mcp` refuses a body without `Content-Type: application/json` with 415. When a request sends `Accept`, a range must admit `application/json`, or the API returns 406. A range with a media type parameter other than `charset=utf-8` does not admit `application/json`.

### Admin console origin and framing

Set `CONVERT_ADMIN_ORIGIN` to the exact `http:` or `https:` origin that browsers use to reach the admin console, such as `https://admin.example.com`. Production requires it. Without it, the admin refuses every browser `POST` that sends an `Origin` header, including `/api/config/plan` and `/api/config/apply`, with 403. The admin never derives the origin from `X-Forwarded-Host` in production. Outside production it falls back to the request host.

Set `CONVERT_ADMIN_BASE_PATH` when the admin runs below a path, such as `/modules/convert` inside the Shopify app. Set the same value when you build and when you start the admin: `CONVERT_ADMIN_BASE_PATH=/modules/convert pnpm --filter @archwayai/convert-admin build`. Next writes the path into links and browser requests at build time. The admin refuses to start when the two values differ.

Set `CONVERT_ADMIN_FRAME_ANCESTORS` to a comma-separated or space-separated list of `https:` origins that may embed the admin in a frame. Loopback `http:` origins also work outside production. The admin drops invalid entries. In embedded mode the admin also allows the `CONVERT_CONSOLE_URL` origin. When the list is empty, the admin allows no framing.

For a single Commerce binding, set all four of `COMMERCE_ORG_ID` (the provisioned Convert tenant UUID), `COMMERCE_CLIENT_ID`, `COMMERCE_CLIENT_SECRET` (at least 16 bytes) and `COMMERCE_SHOP_DOMAIN` (hostname only). The client secret verifies Commerce renders and webhooks. Use a distinct secret per shop.

### Bind a previously installed Commerce shop

The four fields above verify inbound messages. They do not grant outbound API access. For a shop already installed through a trusted consent service, configure the API and worker with the same installation. Run them as separate processes with a dedicated database and workflow queue for that shop. The host-kit fetch router belongs to one process. Use a separate deployment for the Shopify shell.

1. [Run migrations through `0025`](#upgrade-and-rollback-for-migration-0025). Check that the Convert tenant matches `COMMERCE_ORG_ID`, host `commerce`, the deployment host, the OAuth client ID and the host-kit tenant key from `tenantKeyToString({kind:"stopgap",host:"commerce",deployment,clientId})`. The active connection must match this tenant, host, deployment and the shop's permanent `*.myshopify.com` routing name. Never create or reactivate an installation based on an inbound webhook.
2. Supply four HTTPS origins without trailing slashes, credentials, paths, query or fragment. `COMMERCE_HOST_ORIGIN` serves the Commerce Admin API. Its host including any port is the deployment. `CONVERT_APP_ORIGIN` identifies this Convert service. `CONVERT_CUSTODY_ORIGIN` serves host-kit's HTTP secret manager. `CONVERT_DISPATCH_ORIGIN` must be a merchant-authorized HTTPS service for private privacy requests, survey data and events, reachable under the pinned sink's address policy.
3. Provide a dedicated read-only `CONVERT_CUSTODY_TOKEN` and a separate `CONVERT_DISPATCH_SECRET`, each at least 32 bytes. The consent service must have stored the current non-expiring token with host-kit's `SecretManagerTokenCustody`, default prefix, the verified tenant key and app `convert`. The API and worker refuse startup for an active shop missing a matching grant with `read_orders` and `read_products`. Metafield writes also need appropriate write consent. Keep per-shop webhook credentials through the erasure window. Missing fields, a shadow process or a simultaneous Shopify binding fail startup. Do not grant the runtime write access to the secret manager.
4. Register `POST /v1/webhooks/commerce` for `orders/create`, `customers/data_request`, `customers/redact`, `app/uninstalled` and `shop/redact`. Delivery and signed-body digests in `convert.host_delivery_claims` survive restarts. Claims expire after five minutes if unfinished. Completed claims and first-seen times remain until shop erasure. Alert on `commerce_lifecycle_refused` and failed deliveries. An active grant keeps the installation alive. Shop erasure requires independent confirmation of the removed grant. The approval service stores a JSON payload with exactly `tenantId` and `grantId` in the separate secret `convert/redaction-approval/<tenant UUID>`. The runtime reads this record and the current grant again during handling. Never derive approval from the webhook or a failed probe.
5. Configure the dispatcher to verify sink v2 signatures and reject nonce reuse as described below. Return 2xx only after durable acceptance. Treat delivery as at least once and honor downstream erasure requirements. Verify each handler on a disposable test tenant before switching on traffic.

| Signed POST path on the dispatcher | Payload and required behavior                                                                                                                                                                        |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/v1/convert/events`               | Accept the `archway.event.v1` envelope once per tenant and event ID.                                                                                                                                 |
| `/v1/convert/privacy`              | Route `tenantId`, `customerId`, optional `dataRequestId`, `ordersRequested` and `webhookId` to the merchant's privacy workflow. Resolve the actual records. A failed handoff causes a webhook retry. |
| `/v1/convert/survey-pages`         | Store each `SurveyExportPage` once by tenant ID, export ID and page index. Rows may include customer text.                                                                                           |
| `/v1/convert/survey-complete`      | Commit only after checking page and row counts. The opaque export reference is `exportId`.                                                                                                           |

These are integration contracts. The images do not contain the consent service, secret manager, dispatcher or approval service. Keep each downstream destination within its approved data scope. The standalone binding serves an existing installation. For a new installation or custom host, inject an authorized `hostPort` and matching OAuth and webhook adapters into the boot functions. For custom exports, inject a `surveyExportSink` into `bootConvertWorker` that returns an opaque reference. The worker fails an export whose reference is empty, longer than 256 characters, or holds control characters, credentials, secrets or PII. An export over 100,000 rows fails before any row reaches the sink. With a `surveyExportPageSink`, the worker reads the export's ordered response IDs in one repeatable-read snapshot first, so a row committed later can neither push the export over the cap after pages have gone out nor shift rows between pages. Before each page and before `complete` it rechecks that the tenant is active, and stops without calling the sink again when it is not. A response erased by `customers/redact` mid-export is left out. Keep live backfills and exports off queues consumed by unconfigured workers, which will fail those jobs. Workflow runs store only static error messages and SQLSTATE codes, never driver or connection text.

### Shopify shell provisioning bridge

Set `SHOPIFY_SHELL_PROVISIONING_SECRET` to let the flagship Shopify App (`https://growthkit.archwayai.com`) provision and retire Shopify tenants itself. The key needs at least 16 bytes after trimming whitespace, and at least 32 bytes in production. Store the same value only in the Shopify App's secret store. Without the key, every `/v1/host/shopify/shell/*` path returns 404. The bridge needs no static admin token and works alongside `SHOPIFY_ADMIN_SESSION_AUTH_ENABLED=true` and `CONSOLE_OIDC_ENABLED=true`.

The Shopify App sends `POST` requests with `Content-Type: application/json` and a body of at most 64 KiB (2 MiB + 4 KiB for `/order-event`, accommodating a 1 MiB inner JSON payload under quote/backslash escaping). Each request carries three headers:

- `X-Archway-Timestamp`: Unix seconds, within 300 seconds of the server clock.
- `X-Archway-Nonce`: 32 to 128 lowercase hex characters, fresh for every request.
- `X-Archway-Signature`: `v2=<hex>`, the HMAC-SHA256 of `["shopify-shell-bridge-v1", "POST", pathname, timestamp, nonce, rawBody].join("\n")`. Use `signShopifyShellBridgePayload` from `@archwayai/convert-api`.

Each process refuses a repeated request inside the window with 401 `replayed_request`, and answers 503 `replay_guard_saturated` with `Retry-After: 5` when it holds 50,000 live requests. Every response is `Cache-Control: private, no-store`.

| Route                 | Body                                                            | Effect                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------------- | --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/provision`          | `shopDomain`, `shopId`, `scopes`, optional `displayName`        | Creates or reactivates the shop's tenant (the same UUIDv8 an OAuth install derives, or an existing tenant with the same tenant key) and its active connection. The Shopify Admin session token works at once. A domain held by another shop returns 409.                                                                                                                                                                                                                                                        |
| `/uninstall`          | `shopDomain`, `shopId`                                          | Marks the tenant `uninstalled` and its connection `disconnected`. Admin session tokens for the shop return 403 at once.                                                                                                                                                                                                                                                                                                                                                                                         |
| `/redact-shop`        | `shopDomain`, `shopId`, `confirmedNotLive`                      | Runs the same purge as `shop/redact`. With `confirmedNotLive: false` it refuses a tenant that is not uninstalled with 409 `shop_is_active`, so a delayed redaction cannot purge a shop that reinstalled.                                                                                                                                                                                                                                                                                                        |
| `/redact-customer`    | `shopDomain`, `shopId`, `ordersToRedact` (at most 10,000)       | Runs the same erasure as `customers/redact` and returns `deletedRows`. Send order IDs as strings so IDs above 2^53 stay exact.                                                                                                                                                                                                                                                                                                                                                                                  |
| `/storefront-session` | `shopDomain`, optional `tenantId`, `subjectToken`, `ttlSeconds` | Mints a `v1.` storefront session token for the shop's active tenant. See below.                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `/order-event`        | `shopDomain`, `shopId`, `topic`, `body`, optional `webhookId`   | Verifies Shopify order ownership via `confirmOrderOwnership` (`503 order_ownership_unavailable` on transient lookup failure; `200 ignored_foreign_order` when the store does not own the order), then records the verified `orders/paid` or `orders/create` webhook under the active tenant's RLS scope (order receipt, co-purchase edges, and experiment attribution). Answers `processed`, `duplicate`, `skipped_unknown_tenant`, `skipped_inactive_tenant`, `ignored_malformed`, or `ignored_foreign_order`. |

`shopDomain` must be a lowercase `*.myshopify.com` host and `shopId` the numeric Shopify shop ID. Uninstall and both redactions answer 200 `skipped_unknown_tenant` for a shop Convert never provisioned. Every call is safe to repeat.

`POST /v1/host/shopify/shell/storefront-session` lets the Shopify App hand storefront surfaces a credential without holding the storefront signing key. Convert signs with `CONVERT_STOREFRONT_SESSION_SECRET`; set it alongside `SHOPIFY_SHELL_PROVISIONING_SECRET`, or the route returns 503 `storefront_session_not_configured`. The body takes `shopDomain`, an optional lowercase `tenantId` to cross-check, an optional `subjectToken` (plain text, at most 256 characters) and an optional `ttlSeconds` from 60 to 3600 (default 900). A shop with no active installed tenant returns 404 `unknown_tenant`, a `tenantId` that differs returns 403 `tenant_mismatch`, and a bad body returns 400. Success returns `{ "status": "minted", "token", "tenantId", "expiresAtIso" }`. The token is scoped to `storefront` and works as a bearer on `/v1/offers`, `/v1/promos` and, when enabled, `/v1/quizzes`.

### Order timing and experiment lift

Both hosts must send the original order creation time in `created_at` with a UTC offset or `Z`. Missing, invalid or timezone-free timestamps fail order validation. The Shopify shell returns `ignored_malformed` without writing a receipt. Never substitute a payment, webhook or retry timestamp.

Attribution requires order creation strictly after the recorded exposure. A tied millisecond, an older purchase and a delayed payment on an existing order earn no credit. Receipts, co-purchase counts and erasure links still follow normal processing for valid orders. Timestamp precision and clock skew can undercount close purchases. A Thank You page needs a distinct later purchase to demonstrate conversion. The initial order total cannot measure an amendment or refund.

This rule applies to new deliveries. Existing exposure records and rollups are unchanged. Before promoting a winner, reconcile historical results or start a fresh experiment key if the original order may have been counted after the fact.

## Require contribution profit before promotion

After migration `0025`, register each profit goal before starting the experiment. A tenant and experiment key with no policy still uses conversion checks alone. Gross revenue, conversion lift and a significant result each say nothing about profit. The Shopify bridge and Commerce order endpoint deliver receipts. Neither supplies a settled refund or cost feed.

Use a trusted settlement writer outside the application role. Bind the transaction to the tenant with `SELECT set_config('app.current_tenant_id', $1, true)` and take the tenant row lock first with `SELECT tenant_id FROM convert.tenants WHERE tenant_id=$1 FOR UPDATE`. Use bound parameters for each statement. Register an ISO currency, a maximum settlement age in seconds and a minimum probability of improving on the control. Choose these for the merchant's data cadence and decision criteria. The policy survives profile removal and is erased during full shop redaction.

```sql
INSERT INTO convert.experiment_profit_policies
  (tenant_id, experiment_key, currency_code, max_age_seconds, min_win_probability)
VALUES ($1, $2, $3, $4, $5);
```

Reconcile each attributed receipt to one cumulative snapshot in the same currency and integer minor units. Gross merchandise revenue less merchant-funded discounts must equal the receipt subtotal. Deduplicate refund transaction IDs upstream and include all line costs, including gifts. Use zero only for a verified zero. Omit an unsettled order. To withdraw a previously supplied cost, write a newer snapshot with NULL cost of goods. Both cases block promotion. The `as_of` time is the earliest confirmed coverage time across costs and refunds. Never refresh it merely because a job ran. Apply a batch in a single tenant transaction.

```sql
INSERT INTO convert.order_profit
  (tenant_id, order_id, currency_code, gross_cents, discount_cents, refunded_cents, cogs_cents, as_of)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
ON CONFLICT (tenant_id, order_id) DO UPDATE SET
  currency_code = excluded.currency_code, gross_cents = excluded.gross_cents,
  discount_cents = excluded.discount_cents, refunded_cents = excluded.refunded_cents,
  cogs_cents = excluded.cogs_cents, as_of = excluded.as_of;
```

An identical snapshot is a no-op. The writer must reconcile conflicting timestamps, future observations and decreases in cumulative refunds before retrying. Receipt erasure or expiry also removes its snapshot.

Overview and the promotion plan expose `profit` for protected treatments. The server rechecks the last 30 days at promotion, even with `force`. It requires the existing conversion and traffic checks, complete fresh matching settlements, positive treatment contribution and positive projected incremental contribution at the policy threshold. A profile import cannot declare a new protected winner. Contribution is merchandise subtotal less cumulative refunds and cost of goods. It excludes overhead, fees, shipping and future refunds. The estimate uses the recorded conversion per exposure. It does not measure lifetime value. A later refund does not automatically reverse an earlier promotion. Review subsequent settlements and restore the saved running profile with the current version if needed.

## Optional integrations

- Set `CONVERT_STOREFRONT_SESSION_SECRET` to a separate random signing key of at least 16 bytes. Issue a short-lived token server-side with `signStorefrontSessionToken`. Pass it as a bearer token or `X-Archway-Storefront-Token` on storefront requests. Without this key, offers, promos and lead capture return 401.
- Hosted surveys are off by default and `/v1/surveys/hosted/*` returns 404. Set `CONVERT_ENABLE_HOSTED_SURVEYS=true` (`true` or `false` only) together with `CONVERT_HOSTED_SURVEY_SIGNING_SECRET`, a separate key of at least 32 bytes after trimming whitespace in every environment because the link signer refuses shorter keys. Startup fails when the flag is on and the key is missing. Surveys come from the tenant's published `convert.survey_questions`, and each single-use link is claimed, then answered, in `convert.hosted_survey_submissions` (migration `0017`, FORCE RLS). A failed store releases the claim so the shopper can retry; a stored answer is never released. `customers/redact` erases the hosted answers recorded against the listed orders, and `shop/redact` empties the table.
- Guided-selling quizzes are off by default and `/v1/quizzes/*` returns 404. Set `CONVERT_ENABLE_QUIZZES=true` (`true` or `false` only); startup fails unless `CONVERT_STOREFRONT_SESSION_SECRET` is also set. A quiz is the tenant's enabled row in `convert.quizzes` (migration `0017`, FORCE RLS), validated on every read, and its ruleset comes from the tenant's active published profile. The profile has no quiz section yet, so seed `convert.quizzes` under the tenant's own scope until config apply writes it.
- Inject `CONVERT_LEAD_TARGETS_JSON` from secret storage as a nonempty array of objects with `tenantId`, `slotRef`, `url` and `secret`. Each tenant and slot pair must be unique. Use the placement's `campaignsWebhookSlotRef`, an HTTPS endpoint and a separate signing key of at least 16 bytes. A missing mapping returns 503. Confirm delivery upstream before retrying a timeout.
- Every delivery from a host outbound sink (`createArchwayCampaignsSink`, `createArchwayPixelSink` and any client from `createPinnedSinkClient` in `packages/host/src/sinks/http-guard.ts`) carries `x-archway-timestamp`, `x-archway-signature: sha256=<hex>` over `timestamp + "." + body`, a fresh `x-archway-nonce` of 32 hex characters, and `x-archway-signature-v2: v2=<hex>`. The promo lead relay to `CONVERT_LEAD_TARGETS_JSON` targets is a separate contract: it sends only `x-archway-timestamp` and `x-archway-signature`, with no nonce or v2 signature. The v2 HMAC-SHA256 input joins these lines with `\n`: `POST`, the exact sink URL (origin, path and query), the timestamp, the nonce, then the raw body. Verify v2 with `verifySinkSignatureV2` from `@archwayai/convert-host`, which refuses a timestamp more than 300 seconds off. Refuse a nonce already seen within that window. A sink signing key must have at least 32 bytes after trimming whitespace.
- Supply an `oauthHandler` to `bootConvertApiServer` to serve `/oauth/start` and `/oauth/callback`. Bind host-specific receivers through `webhooks`. The default has no OAuth handlers. The installed Commerce host binds a full receiver. The lightweight order resolver alone returns 503 for signed privacy and lifecycle topics.
- The standalone order resolver requires an active tenant and a matching active host connection. The receiver rechecks both when writing the order receipt. Before rollout, backfill any missing connection for a verified active installation using its authoritative host and deployment. Leave disconnected and redacted tenants alone.
- Keep a durable mapping from the authenticated host tenant key to the Convert tenant ID. New OAuth installs derive a stable UUIDv8 from the verified key, so a fresh consent can recover an interrupted install or failed `onInstalled` update under tenant RLS. For existing random IDs, restore any missing resolver binding from trusted records before retrying. Convert refuses a conflicting key or tenant ID and never searches across tenants. Grant custody must support conditional writes and operate independently of the Convert connection pool. A grant may survive a failed database commit, which requires a fresh consent.
- For shop redaction, supply `shopRedactionApproval` to look up an independently confirmed tenant and grant ID. A failed host probe alone cannot authorize a purge. Missing or stale approval leaves shop data intact and requests a retry. Shopify sends `shop/redact` 48 hours after an uninstall, when custody may have released the token or the token may have expired. Convert then purges only a tenant already marked uninstalled, with an approval for that tenant, and only while no newer grant is held. `shop/redact` empties every tenant operational table and deletes order receipts, config apply receipts and the tenant's workflow runs through the audited `convert.redact_tenant_order_receipts` and `convert.redact_tenant_shop_data` functions. Both run only for an uninstalled tenant. Two append-only compliance tables keep rows: `convert.config_audit_log` keeps each row's ID, tenant, versions and time as evidence that a change happened, and `convert.redact_tenant_shop_data` overwrites its merchant-identifying fields (`actor` and `profile_digest` become `redacted`, and `summary_json` becomes `{"redacted": true}`, dropping experiment and variant keys). `convert.gdpr_redaction_audit` holds only counts and times. The runtime role still cannot update or delete either table. It also clears the tenant's display name, shop ID and config digest. The tenant key stays, so a repeated delivery and a reinstall still find the tenant. The runtime role still cannot delete or update receipts directly.
- `customers/redact` always erases Convert's own rows for the listed orders: survey responses and impressions, hosted survey answers, exposures, order receipts and post-purchase state.
- Each listed order is matched as both `gid://shopify/Order/<id>` and the bare numeric `<id>` that older rows used. An entry that is not a numeric ID or order GID, or that holds control or bidi characters, is ignored.
- Numeric IDs are read digit for digit from the signed body, so IDs above 2^53 never collide.
- Post-purchase funnel state and changeset ledger rows are keyed by Shopify's checkout reference (`initialPurchase.referenceId`).
- A post-purchase row is linked to its order when the caller supplies `orderId`, or when an `orders/create` webhook supplies a `checkout_token` or `token` that matches the reference. Convert stores these as `checkout_token` and `order_token` on `order_receipts`. Whichever arrives second does the linking, under the same per-purchase lock, so neither order of arrival leaves a row unlinked.
- Blank references and blank order IDs are never linked, and a blank order ID is never stored.
- Redaction removes every post-purchase row recorded under a listed order, whose reference is a listed order, or whose reference is the checkout token or order token of an erased receipt. It also removes all rows that share that reference.
- Two advisory locks coordinate post-purchase state: a tenant post-purchase lock, and a per-purchase lock keyed by tenant and reference. Every writer takes its locks in the same order, so they cannot deadlock with each other: the `convert.tenants` row, the tenant post-purchase lock, the per-purchase lock, then ledger rows before funnel rows.
  - The post-purchase API (`offer` and `sign-changeset`) locks the tenant row `FOR SHARE` and requires an active tenant, so an uninstalled or paused shop never gains funnel state or a signed changeset. It then takes the tenant lock shared and the purchase lock exclusive.
  - The `orders/create` linker (`convert.link_post_purchase_orders`) and `customers/redact` (`convert.redact_customer_orders`), both replaced by migration `0016`, lock the tenant row `FOR KEY SHARE`, then take the tenant lock shared and the lock of each purchase they touch, in sorted order. `customers/redact` locks every purchase it erases before deleting any post-purchase row, including one matched only by its order ID or by a listed order ID used as its reference, with no receipt. It reads that set again under the locks and locks any purchase linked to those orders meanwhile.
  - `shop/redact` locks the tenant row `FOR UPDATE`, then takes the tenant lock exclusive. That one advisory lock covers every purchase, so its lock use does not grow with the size of the shop. It waits for in-flight writers and retention batches of that tenant to finish, and keeps new ones out until it commits.
  - The retention sweep and workflow only try the tenant lock (shared) and the purchase lock (exclusive). They never wait for either.
- Post-purchase rows written before migration `0015` have no order ID, and receipts written before it have no checkout token. `customers/redact` cannot match such a row. The retention sweep below erases it once it expires, and `shop/redact` erases it with the rest of the tenant's post-purchase state.
- Every worker sweeps expired post-purchase rows across all tenants: when it starts, then every `CONVERT_POST_PURCHASE_SWEEP_INTERVAL_MS`. A row expires `CONVERT_POST_PURCHASE_RETENTION_DAYS` (default 30) days after its last change: `updated_at` for funnel state, `signed_at` for the ledger. The sweep covers unlinked rows written before `0015` and expired rows written after it, linked or not.
- The sweep deletes whole purchases, never single rows. A purchase (one `reference_id` of one tenant) is expired only when every funnel row and every ledger step it has is older than the cutoff. One recent ledger step keeps all of its older steps and its funnel row. A purchase leaves both tables in the same transaction, ledger rows first, so the sweep never leaves a live purchase half purged.
- Each purchase is deleted under the shared tenant lock and its per-purchase lock, and the sweep never waits for either. While `shop/redact` holds a tenant's lock, the sweep skips that whole tenant and goes on to the others. A purchase whose own lock is held is skipped alone. Both are retried at a later sweep. After taking the lock, the sweep checks the purchase again and counts its rows, so a step committed after the scan keeps it. Only those live counts decide where a batch ends: a purchase refreshed or deleted after the scan is passed over and the scan moves on, so it neither ends the batch early nor reports an expired purchase left behind.
- The sweep calls `convert.purge_expired_post_purchase_rows` (migration `0016`) in batches, oldest purchase first, up to 10 batches per sweep. Each batch runs in a transaction with a 5 second lock timeout and a 15 second statement timeout. A batch takes whole purchases while its funnel rows and its ledger rows each stay within 1000. Its first purchase is always taken, even when that purchase alone has more ledger rows. The sweep runs another batch only while an expired purchase is left behind and the last batch deleted something.
- The database refuses any cutoff less than 24 elapsed hours old (`22023`), whatever the caller asks for, so no sweep can purge a live checkout's ledger row and reopen a replay window. The floor counts elapsed hours, not calendar days, because a calendar day lasts only 23 hours across a spring-forward change. The worker and the workflow compute their cutoffs as `retentionDays * 24` elapsed hours for the same reason. The database also refuses a batch limit outside 1 to 10000.
- One sweep batch runs at a time across all worker replicas. A replica that finds another replica's batch running skips that round at once instead of waiting.
- `CONVERT_POST_PURCHASE_SWEEP_INTERVAL_MS` accepts 0 or 60000 to 86400000. Code that calls `createConvertWorker` directly may pass `postPurchaseSweepIntervalMs` as low as 1000, for tests and tooling. A failed sweep logs only `{"service":"convert-worker","error":"retention_sweep_failed"}` and retries at the next interval.
- The same sweep deletes survey answers, survey views and hosted survey submissions 13 months after they were recorded, through `convert.purge_expired_survey_answers` (migration `0018`). The period is fixed in the database. `0018` follows the ownership rules of `0016`, and `convert_retention_owner` also gets read and delete on those three tables. A failure logs `survey_retention_sweep_failed` and does not stop the post-purchase sweep. Setting `CONVERT_POST_PURCHASE_SWEEP_INTERVAL_MS` to 0 turns both off.
- Order receipts have an independent retention sweep from migration `0023`. The worker runs it at startup and at the configured interval. A zero post-purchase interval still runs order retention hourly. Each transaction expires at most 1,000 receipts for the oldest tenant, with a maximum of 1,000 transactions per sweep. PostgreSQL compares `received_at` to its transaction clock minus 13 calendar months in UTC. A late first delivery starts its own period. Older records become eligible at that cutoff and disappear on a successful sweep. Monitor the age of the oldest receipt and `order_retention_sweep_failed`. If a backlog develops, run `runOrderReceiptRetentionSweep` under the worker role until it reports zero and independently verify the oldest remaining receipt.
- Expiry removes receipt lines and tokens, surveys, impressions, hosted submissions and experiment exposures linked by order ID, and post-purchase rows linked by order or checkout references. It invalidates co-purchase counts and edges for a rebuild. The audit records kind `retention` and a count. Exclusion digests suppress delayed orders until shop erasure. Treat digests as sensitive and preserve them during recovery. Before reopening a restored database, replay erasures after the backup, reconcile exclusions, run expiry and verify that replay of an erased order writes no receipt. Account for backups, unlinked post-purchase data and any exports separately.
- Follow the [upgrade and rollback procedure for migration 0025](#upgrade-and-rollback-for-migration-0025). Keep the retention and delivery migrations in place. The existing two-argument redaction function remains compatible.
- To clean one tenant on demand, start the `purge_expired_post_purchase_state` workflow with `startPurgeExpiredPostPurchaseState` from `@archwayai/convert-host`. It takes `tenantId`, `runKey` (the idempotency key), `retentionDays` (1 to 365, default 30), `batchLimit` (1 to 10000, default 1000) and `dryRun` (default `false`). It runs as `convert_app`, so forced row-level security limits it to that tenant, and it accepts active, paused and uninstalled tenants. The cutoff comes from the database clock, in elapsed hours. It follows the sweep's rules: whole purchases only, the same batch limit and first-purchase rule, and the same two locks. A busy purchase is skipped rather than waited on. While `shop/redact` holds the tenant's lock, a run deletes nothing and returns at once with `hasMore` set to `true`. A dry run takes the same locks and counts exactly what a run would delete. The run returns `dryRun`, `retentionDays`, `cutoffIso`, `deletedFunnelRows`, `deletedLedgerRows` and `hasMore`. `hasMore` is also `true` when an expired purchase was left behind, either one checked under its lock that would overflow the batch, or one skipped while busy. A purchase refreshed after the scan never sets it. Start another run with a new `runKey` while `hasMore` is `true`. A run that deletes rows is a side-effect step: if the worker is interrupted after the delete commits, the run halts as `unknown_interrupted` and never deletes a second batch. Invalid input fails with the static message `Invalid purge_expired_post_purchase_state input`.
- Erased receipts reset the tenant order counter to the receipts that remain.
- Erased receipts also drop the tenant's co-purchase counts and edges and set `copurchase_rebuild_required` on `convert.tenant_order_counters`.
- While `copurchase_rebuild_required` is set, the next `orders/create` webhook delivery, fresh or duplicate, or an explicit `rebuildCopurchaseMatrix` run, does a full rebuild from the surviving receipts and clears the flag.
- `customers/redact` runs through `convert.redact_customer_orders`, which records a `customer` row in `convert.gdpr_redaction_audit`.
- `onCustomerRedact` is an optional extra hook for the host's own records. `createNoPiiPrivacyHandlers()` supplies one that only records the request.
- `customers/data_request` is refused unless the host supplies `onDataRequest`.
- A normal uninstall keeps its disconnected connection, so the shop can reinstall.
- An optional `reconcileFunctions` hook must be tenant-scoped, bounded and idempotent. It must plan only during dry runs and await all host writes for live applies. Convert holds the tenant row lock until completion. A hook failure returns 502 with `function_sync_failed` and rolls back the local apply. Retry with the same expected version and digest. On conflict, re-read current settings first. Host changes may survive a failed transaction. Reconcile the host from its actual state on every attempt. No live function adapter is enabled by default.

## Rollout and shutdown

1. Start one instance with `CONVERT_RUN_MIGRATIONS=true` and the required DDL privileges before serving traffic. Convert applies pending SQL under an advisory lock. Verify the [migration 0025 rollout](#upgrade-and-rollback-for-migration-0025) before enabling traffic. Use the default `false` for subsequent starts.
2. Start one worker before scaling out. Migration `0015` creates the workflow tables and puts them under forced row-level security. A worker on a database without `0015` still creates them on startup. Grant the worker's login role `convert_workflow_worker`, which may claim runs across every tenant, and `convert_app`. Grant the API's login role `convert_app` and `convert_shop_lookup`. Tenant-scoped reads, signals and cancels run as `convert_app`, which sees only its own tenant's runs. Each worker gives a tenant at most `maxPerTenantConcurrency` live claims, default half its concurrency, before it claims any other tenant's due run first. Migration `0016` grants `convert_workflow_worker` `EXECUTE` on `convert.purge_expired_post_purchase_rows`, so the worker's login role needs no new grant for the retention sweep.
3. Probe `GET /health` for API liveness (200) and `GET /ready` for database connectivity (200 or 503). Readiness does not verify migrations. Monitor worker startup logs, queue age and failed runs separately.
4. Send SIGTERM or SIGINT and allow enough termination time for the longest request or job. Both processes drain before closing their pools. Inspect interrupted side effects before retrying.
