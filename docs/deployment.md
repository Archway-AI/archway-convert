# Deploy Convert

Build once from the repository root with BuildKit (`docker build -t convert .`). Run two services from that image against the same PostgreSQL 18 database.

- **API** uses the default command, `node apps/api/dist/runtime/serve.js`. Route HTTP traffic to port 4420 behind a TLS proxy.
- **Worker** overrides the command with `node apps/api/dist/runtime/worker.js`. It needs no inbound port. Each replica claims up to its configured concurrency and recovers expired leases.

## Configuration

Inject settings at runtime through your secret manager. Both processes validate the same environment. Keep credentials out of image layers, command arguments and logs.

| Variable                     | Value                                                                                                    |
| ---------------------------- | -------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`               | PostgreSQL connection URL. Use a role subject to row-level security.                                     |
| `CONVERT_SUBJECT_HASH_KEY`   | Stable random key of at least 16 bytes. Changing it changes bucketing and hashes.                        |
| `CONVERT_PROVIDER_SECRET`    | Independent signing secret of at least 16 bytes, shared across tenants.                                  |
| `HOST`, `PORT`               | Default `127.0.0.1` (`0.0.0.0` in Docker) and `4420`. Port range 0–65535, with 0 for ephemeral binding.  |
| `PG_POOL_MAX`                | 1–100, default 10 per process. Budget connections across replicas and allow headroom for lease renewals. |
| `CONVERT_RENDER_TIMEOUT_MS`  | Optional render budget of 1–800 ms.                                                                      |
| `CONVERT_WORKER_POLL_MS`     | Idle delay of 100–60000 ms, default 1000.                                                                |
| `CONVERT_WORKER_CONCURRENCY` | 1–32, default 4.                                                                                         |
| `CONVERT_RUN_MIGRATIONS`     | `true` or `false` (default).                                                                             |

Choose exactly one admin mode. Each bearer token must be unique, contain no whitespace and have at least 16 bytes.

- Set `CONVERT_ADMIN_TOKEN` and `CONVERT_ADMIN_TENANT_IDS` (comma-separated tenant UUIDs or `all`). `CONVERT_ADMIN_ACTOR` defaults to `admin`.
- Set `CONVERT_ADMIN_TOKENS_JSON` to a nonempty JSON array of objects with `token`, `actor` and `allowedTenantIds` (a nonempty UUID array or the string `"all"`).

For a single Commerce binding, set all four of `COMMERCE_ORG_ID` (the provisioned Convert tenant UUID), `COMMERCE_CLIENT_ID`, `COMMERCE_CLIENT_SECRET` (at least 16 bytes) and `COMMERCE_SHOP_DOMAIN` (hostname only). The client secret verifies Commerce renders and webhooks. Use a distinct secret per shop.

Standalone processes have no outbound host grant or survey destination. For live host operations, inject an authorized `hostPort` into the boot functions. For exports, inject a `surveyExportSink` into `bootConvertWorker` that returns an opaque reference. Keep live backfills and exports off queues consumed by unconfigured workers, which will fail those jobs.

## Rollout and shutdown

1. Start one instance with `CONVERT_RUN_MIGRATIONS=true` and the required DDL privileges before serving traffic. Convert applies pending SQL under an advisory lock. Use the default `false` for subsequent starts.
2. Start one worker before scaling out. Every worker ensures the workflow tables and indexes on startup, independently of the migration flag. Grant its role the required schema privileges.
3. Probe `GET /health` for API liveness (200) and `GET /ready` for database connectivity (200 or 503). Readiness does not verify migrations. Monitor worker startup logs, queue age and failed runs separately.
4. Send SIGTERM or SIGINT and allow enough termination time for the longest request or job. Both processes drain before closing their pools. Inspect interrupted side effects before retrying.
