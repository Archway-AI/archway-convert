# Archway Convert Database Architecture (PostgreSQL 18)

Archway Convert runs on **PostgreSQL 18+** (using native `uuidv7()`) with checksum-verified forward-only SQL migrations in `packages/db/migrations/` (`0001`..`0027`), least-privilege database roles, and `ENABLE + FORCE ROW LEVEL SECURITY` on all 30 application tables (`27` in schema `convert` + `3` workflow tables in schema `public`).

## Tenant Scope Helper (`public.archway_tenant_id()`)

Migration `0023_rls_tenant_helper_and_comments.sql` defines `public.archway_tenant_id() RETURNS uuid` (`LANGUAGE plpgsql STABLE SECURITY INVOKER PARALLEL RESTRICTED SET search_path = pg_catalog`), updates `convert.current_tenant_id()` to delegate to it (retaining `SET search_path = pg_catalog, pg_temp`), and rewrites all 30 tenant-isolation RLS policies in-place to `(SELECT public.archway_tenant_id())` so PostgreSQL 18 evaluates the tenant scope as an `InitPlan` with zero duplicate permissive policies.

### Strict Dual-GUC Truth Table

During the rolling-upgrade transition from legacy `app.current_tenant_id` to canonical `app.workspace_id`, `public.archway_tenant_id()` enforces a fail-closed, conflict-rejecting truth table (no silent `COALESCE` preference):

| `app.workspace_id`      | `app.current_tenant_id`   | Result                                                                                   |
| ----------------------- | ------------------------- | ---------------------------------------------------------------------------------------- |
| Missing / empty         | Missing / empty           | `NULL` (no rows visible to scoped reads, updates or deletes. Inserts fail with `42501`.) |
| Valid UUID `A`          | Missing / empty           | Returns `A`                                                                              |
| Missing / empty         | Valid UUID `A`            | Returns `A` (rolling-upgrade compatibility)                                              |
| Valid UUID `A`          | Valid UUID `A`            | Returns `A`                                                                              |
| Valid UUID `A`          | Valid UUID `B` (`A <> B`) | Raises `22023` (`conflicting tenant scope GUCs`)                                         |
| Malformed non-empty     | Missing / empty / valid   | Raises `22P02` (`invalid_text_representation`)                                           |
| Missing / empty / valid | Malformed non-empty       | Raises `22P02` (`invalid_text_representation`)                                           |

### Runtime canonical scoping

`packages/db/src/rls.ts` (`withTenantTransaction` and `readTenantRevision`) sets only `app.workspace_id` in the same single-round-trip Simple Query preamble (`is_local = true`) inside explicit transactions, keeping transaction-pooling safety intact across PgBouncer and Neon. The reader remains dual-capable in V5 so older writers and rollback targets continue to work. Retiring the legacy reader is a separate V6 release gate: first inventory and retire legacy writers, readers, pools, and rollback targets across every deployment; verify the canonical-only stage before removing the fallback.

## Least-Privilege Role Model

- **`convert_app`** (`NOLOGIN NOSUPERUSER NOBYPASSRLS`): ordinary tenant-scoped runtime role bound by `FORCE ROW LEVEL SECURITY` on all 30 tables; `TEMP` privilege is revoked from `PUBLIC` and `convert_app`.
- **`convert_workflow_worker`** (`NOLOGIN NOSUPERUSER NOBYPASSRLS`): queue poller role explicitly granted cross-workspace queue access on `public.workflow_runs`, `public.workflow_steps`, and `public.workflow_signals` via the dedicated `workflow_worker_queue` policy.
- **`convert_shop_lookup`** (`NOLOGIN NOSUPERUSER NOBYPASSRLS`): narrow pre-authentication role permitted solely to invoke `convert.resolve_active_shopify_tenant(text)`.

## Identity Preservation & Three-Phase Expand-Contract (`tenant_id` -> `workspace_id`)

Migrations `0001..0026` are frozen. The runner checks each recorded checksum, rejects missing files and commits each migration file in its own transaction.

The migration sequence preserves receipt deduplication, notified workspace IDs and the exact `tenantId` bytes used by `convert-kernel` for experiment assignment and exposure hashing. By the end of the sequence, all 27 Convert tables use `workspace_id` for that UUID. The public workflow tables keep their existing text workspace identity and queue policies.

1. **Expand in `0024_expand_workspace_id.sql`.** The file takes locks starting with `convert.tenants`, adds the new columns, backfills them in a single transaction and validates non-null, equality and the 26 workspace references to the tenant root. It creates workspace keys alongside the legacy keys. It retains a tenant-column RLS predicate. The five-second lock timeout applies to each lock acquisition. Acquired locks are held until commit. Allow for the full backfill, validation and index builds in the window.
2. **Cut over in `0026_cutover_workspace_id.sql`.** The live catalog preflight checks role grants, routines, policies, synchronization triggers, UUID constraints and keys before changing any object. All Convert policies then read `workspace_id = (SELECT public.archway_tenant_id())`. Application SQL and stored routines use workspace columns. Customer redaction keeps the exposure row lock order introduced by `0025_redaction_exposure_lock_order.sql`. Three composite workspace foreign keys keep exposure and survey history when a parent is deleted by clearing only `experiment_id` or `survey_id`. The legacy constraints and keys still serve existing clients. Both slug constraints are initially deferred. Receipt and rollup arbiters retain their existing deduplication and NULL behavior.
3. **Contract in `0027_contract_drop_tenant_id.sql`.** Attach workspace keys to the 13 child primary keys and the root primary key. Drop the legacy columns, constraints, indexes and synchronization triggers. Only the root supplies a UUIDv7 default. Keep the workspace UNIQUE key backing the 26 root foreign keys, the five insert guards and the public tenant identifiers. GUC writer and reader changes have their own later releases.

During coexistence, `sync_tenant_workspace_id` fills the omitted UUID before RLS checks. The root alone generates a UUIDv7 when both fields are omitted. On update, a one-sided change synchronizes both fields. Two changed unequal UUIDs fail with `22023`. A scoped move to another workspace fails the RLS write check.

On `tenants`, `experiment_exposures`, `survey_impressions`, `survey_responses` and `hosted_survey_submissions`, `zz_guard_workspace_insert` runs after synchronization and protects simultaneous first inserts before conflict arbitration.

The exposure guard takes one transaction advisory lock per workspace and experiment. Legacy and workspace writers use the same synchronized UUID and visit experiments in `COLLATE "C"` order. This protects concurrent first inserts of the same subject while unrelated experiments can proceed independently. Different subjects in one experiment still wait for each other. A bulk insert spanning 30 experiments and 10,500 rows needs 30 exposure guards. The application's separate large-batch and rollup locks still apply.

The survey impression guard first tries `FOR KEY SHARE NOWAIT` on the existing key and returns early if it locks the row. An absent or busy key takes a transaction advisory lock by workspace, survey key and order ID. Both checkout generations acquire those keys in survey-then-order order, and checkout retains its 20 ms lock timeout.

The other three guards take a transaction advisory lock by table and workspace. Allow only scoped writers. The guards also run after contraction. The separate co-purchase transaction lock still protects receipt ingestion against concurrent redaction and replay.

### Controlled expansion and cutover window

Use the `0026` release artifact for the controlled cutover and the dual-client smoke-test window. Verify that its packaged `migrations/` directory ends at `0026_cutover_workspace_id.sql`. The runner applies every pending migration from the artifact.

1. Verify the deployed and rollback API and worker image digests, their source revisions and the production ledger with checksums. Confirm every eligible legacy order writer has `0022` and takes the co-purchase lock in a separate statement before reading exclusions. Retire earlier writers. Verify the release controller can hold new clients back and prevent old or rollback pods from running migrations on restart.
2. Rehearse the actual starting ledger at production volume and under the deployed client timeouts. Budget for lock waits, backfill and index build time, WAL, free space, replica lag and buffer capacity. Rehearse same-workspace impression batches with the existing 20 ms lock timeout. Check persisted impressions because checkout can recover from a rolled-back impression savepoint. Approve a traffic pause or prove buffering meets deadlines. Provision one current migrator with a session-pinned connection, table ownership, authority to bypass FORCE RLS for backfill and ownership or SET authority for routines. Disable runtime migrations on all API and worker images.
3. Pause or buffer ingress and consumers. Drain active and idle-in-transaction clients and jobs, including sessions between setting scope and taking their first Convert relation lock. A repeatable-read snapshot from before the backfill can miss rows after the workspace policy becomes current. Idle pooled connections outside transactions can be reused. Keep admission closed through the `0026` commit. Concurrent first inserts remain exposed after expansion until the cutover guard commits.
4. Apply the migrations with the runner from the `0026` release artifact. A failed file rolls back its DDL and ledger record together. Earlier files stay committed. Keep admission closed, identify the holder or timeout source for `55P03`, `40P01` or `57014`, and resume with the same artifact after resolving it. Analyze affected tables and verify the `0026` checksum, RLS policies, guards, references and indexes. Connectivity-based readiness alone cannot establish schema readiness.
5. Smoke-test both image versions under their runtime roles before reopening API and worker admission. Monitor lock waits, query errors, queue age, duplicate claims, erased order re-entry and exposure rollup parity as traffic resumes.

For application rollback, pause affected traffic, redeploy the verified compatible image with `CONVERT_RUN_MIGRATIONS=false`, smoke-test it against the committed schema, then resume consumers and ingress. Keep the database forward-only. An old migrator rejects ledger entries it cannot find locally. Leave Phase 2 compatibility in place until the Phase 3 exit criteria are met.

### Contraction release hold and recovery

Use the `0027` image only for fresh installs or a separately approved contraction window. Before using it on an existing deployment, prebuild `tenants_workspace_id_pkey_idx` concurrently and retire all legacy clients and rollback targets.

1. Hold merge and deployment for separate release approval. Verify the compatible dual-GUC builds and `0026` are deployed everywhere. Record the migration checksums, image digests and the last eligible rollback time. Inventory external SQL, scheduled and paused work, long-lived workers and recovery images. Retire every client and rollback image that references the physical `tenant_id` columns. Verify the rollback window has closed and recycle pools from those images.
2. Record a restorable pre-`0027` recovery point and rehearse its restore on an isolated PostgreSQL 18 copy at representative volume. Include the full database, roles, grants and migration ledger. Verify per-workspace counts and UUIDs, rollup parity and old approved client access on the restored copy. Record how to reconcile writes after the recovery point before reopening traffic.
3. Rehearse the migration with a release migrator that can bypass FORCE RLS for the root emptiness check. Before the contraction window, use a separate session to run `CREATE UNIQUE INDEX CONCURRENTLY tenants_workspace_id_pkey_idx ON convert.tenants (workspace_id)` outside an explicit transaction. A failed build can leave an invalid index. Inspect the catalog and clear that invalid build before retrying preparation. The migration verifies the prebuilt index. It builds the index during migration only if `convert.tenants` has a zero-byte main fork and no rows. An empty table with allocated heap pages still requires the prebuild. Budget the concurrent build and its WAL separately from the exclusive window.
4. Pause or buffer traffic and drain long transactions, including prepared and idle-in-transaction work. Check replica lag and enforce the migrator's advisory-lock deadline and a whole-attempt deadline separately. Run one session-pinned current migrator. `0027` asks for all 27 exclusive table locks with `NOWAIT`, beginning with `tenants` and `experiment_exposures`. Each later lock acquisition is bounded by the five-second lock timeout. Require the interval from the first table lock through commit to stay below five seconds or the stricter service budget.
5. On `55P03` or another pre-commit failure, verify the prior catalog and ledger. Find the blocker or catalog discrepancy and retry the full migration after resolving it. If commit status is uncertain, check the ledger checksum and catalog before retrying. Before reopening traffic, verify the 27 workspace columns, matching UUIDs and counts, workspace FK bindings, RLS, receipt deduplication, retention and snapshot invalidation under deployed roles.
6. After commit, pause traffic if verification fails. Use a compatible forward fix when possible. If the old schema is required, restore the pre-`0027` backup or recover to the recorded point in a separate database. Verify the restored database and reconcile intervening writes before switching traffic and rolling back clients. Keep runtime migrations disabled on older images. Editing the ledger or adding new UUIDs cannot restore the previous database state.

## Schema Snapshot and Live PG18 Contract Gates

- **Canonical schema snapshot**: `packages/db/migrations/schema.sql` is a deterministic PostgreSQL 18 `pg_dump --schema-only --no-owner --no-privileges --exclude-table=public.convert_schema_migrations` output stripped of volatile PG18 headers (`--` comments, `\restrict`/`\unrestrict`, session timeout `SET` lines, `pg_attver`). `packages/db/src/migrate.ts` ignores `schema.sql`.
- **Live PG18 contract gate**: `packages/db/test/pg-contract-gate.test.ts` verifies under `convert_app` (`NOSUPERUSER NOBYPASSRLS`) on live PostgreSQL 18:
  - Two-tenant isolation via dual-write, canonical-only (`app.workspace_id`), and legacy-only (`app.current_tenant_id`) scopes.
  - Fail-closed behavior when both GUCs are unset (`0` rows / `42501`).
  - Conflict rejection (`22023`) when `app.workspace_id <> app.current_tenant_id`.
  - Malformed UUID rejection (`22P02`) on either GUC without short-circuiting.
  - Single-backend physical connection reuse (`max: 1`) across commits, rollbacks, and `ROLLBACK TO SAVEPOINT`.
  - Complete `COMMENT ON TABLE` coverage across all 30 Convert tables, preserved `workflow_worker_queue` policies, and zero drift against `packages/db/migrations/schema.sql`.
- **Live PG18 Wave 3B expand-contract parity gate**: `packages/db/test/wave3b-expand-contract.test.ts` verifies under `convert_app` (`NOSUPERUSER NOBYPASSRLS`) on live PostgreSQL 18:
  - All 27 `convert.*` tables carry `workspace_id uuid NOT NULL`, validated `CHECK (workspace_id = tenant_id)`, `sync_tenant_workspace_id` trigger, column comments, matching FKs (`24` `CASCADE` + `2` `RESTRICT`), parallel Phase-2 indexes, and single authoritative non-`OR` RLS policies, while all 3 `public.workflow_*` tables remain untouched.
  - Mixed-version writer/reader parity: old writers (`tenant_id` only), new writers (`workspace_id` only), dual writers, bidirectional `ON CONFLICT` deduplication on `convert.order_receipts`, conflicting write rejection (`22023`), and cross-tenant update rejection (`42501`).
  - Populated staged and single-run upgrades through `0024` verify backfill, exact UUID preservation, preserved `FORCE RLS` and empty reruns.
- **Live cutover rehearsal**: `packages/db/test/wave3b-cutover.test.ts` overlaps legacy-only and dual-scope clients on separate sessions. It verifies first-insert arbitration, rollback of a winning insert, optional-parent deletion, and committed notifications. It also captures the paused snapshot failure and checks that the current runner can resume after a failed file.

- **Live contraction rehearsal** in `packages/db/test/wave3b-contract.test.ts` applies `0027` to both an empty install and two fully populated workspaces. It verifies rollback under lock contention and a late failure, observes the 27 locks before commit, compares the resulting catalog and rows, and checks scoped access and key behavior.
