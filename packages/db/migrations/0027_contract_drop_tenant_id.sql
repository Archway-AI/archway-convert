-- Wave 3B phase 3. Apply only after the 0026 compatibility window and legacy clients are retired.
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;
-- The root emptiness check must see every workspace or fail.
SET LOCAL row_security = off;

LOCK TABLE
  ONLY convert.tenants,
  ONLY convert.experiment_exposures,
  ONLY convert.blocks,
  ONLY convert.config_apply_receipts,
  ONLY convert.config_audit_log,
  ONLY convert.copurchase_edges,
  ONLY convert.copurchase_product_counts,
  ONLY convert.copurchase_variant_counts,
  ONLY convert.events_rollup_daily,
  ONLY convert.experiment_exposures_rollup_daily,
  ONLY convert.experiments,
  ONLY convert.gdpr_redaction_audit,
  ONLY convert.host_connections,
  ONLY convert.hosted_survey_submissions,
  ONLY convert.installed_app_extensions,
  ONLY convert.landing_pages,
  ONLY convert.order_receipts,
  ONLY convert.post_purchase_changeset_ledger,
  ONLY convert.post_purchase_funnel_state,
  ONLY convert.promo_placements,
  ONLY convert.quizzes,
  ONLY convert.redacted_orders,
  ONLY convert.rulesets,
  ONLY convert.survey_impressions,
  ONLY convert.survey_questions,
  ONLY convert.survey_responses,
  ONLY convert.tenant_order_counters
IN ACCESS EXCLUSIVE MODE NOWAIT;

DO $preflight$
DECLARE
  target record;
  relation regclass;
  fk record;
  fk_oid oid;
  legacy_fks oid[] := ARRAY[]::oid[];
  inbound pg_constraint%ROWTYPE;
  retained_constraint record;
  inheritance_link pg_inherits%ROWTYPE;
  idx record;
  replica_identity_index regclass;
  required_trigger record;
  required_function record;
  scope_predicate constant text :=
    '(workspace_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))';
BEGIN
  IF (SELECT count(*) FROM pg_class
       WHERE relnamespace = 'convert'::regnamespace AND relkind IN ('r', 'p')) <> 27 THEN
    RAISE EXCEPTION '0027 preflight: unexpected Convert table manifest';
  END IF;

  SELECT i.* INTO inheritance_link
    FROM pg_catalog.pg_inherits i
    JOIN pg_class r ON r.oid IN (i.inhparent, i.inhrelid)
   WHERE r.relnamespace = 'convert'::regnamespace AND r.relkind IN ('r', 'p')
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION '0027 preflight: unexpected Convert inheritance link: % inherits from %',
      inheritance_link.inhrelid::regclass, inheritance_link.inhparent::regclass;
  END IF;

  FOR target IN
    SELECT * FROM (VALUES
      ('blocks', 'blocks_tenant_isolation', 'CASCADE'),
      ('config_apply_receipts', 'tenant_isolation', 'CASCADE'),
      ('config_audit_log', 'config_audit_log_tenant_isolation', 'RESTRICT'),
      ('copurchase_edges', 'copurchase_edges_tenant_isolation', 'CASCADE'),
      ('copurchase_product_counts', 'copurchase_product_counts_tenant_isolation', 'CASCADE'),
      ('copurchase_variant_counts', 'copurchase_variant_counts_tenant_isolation', 'CASCADE'),
      ('events_rollup_daily', 'events_rollup_daily_tenant_isolation', 'CASCADE'),
      ('experiment_exposures', 'experiment_exposures_tenant_isolation', 'CASCADE'),
      ('experiment_exposures_rollup_daily', 'tenant_isolation', 'CASCADE'),
      ('experiments', 'experiments_tenant_isolation', 'CASCADE'),
      ('gdpr_redaction_audit', 'tenant_isolation', 'RESTRICT'),
      ('host_connections', 'host_connections_tenant_isolation', 'CASCADE'),
      ('hosted_survey_submissions', 'tenant_isolation', 'CASCADE'),
      ('installed_app_extensions', 'tenant_isolation', 'CASCADE'),
      ('landing_pages', 'landing_pages_tenant_isolation', 'CASCADE'),
      ('order_receipts', 'order_receipts_tenant_isolation', 'CASCADE'),
      ('post_purchase_changeset_ledger', 'tenant_isolation', 'CASCADE'),
      ('post_purchase_funnel_state', 'tenant_isolation', 'CASCADE'),
      ('promo_placements', 'promo_placements_tenant_isolation', 'CASCADE'),
      ('quizzes', 'tenant_isolation', 'CASCADE'),
      ('redacted_orders', 'tenant_isolation', 'CASCADE'),
      ('rulesets', 'rulesets_tenant_isolation', 'CASCADE'),
      ('survey_impressions', 'survey_impressions_tenant_isolation', 'CASCADE'),
      ('survey_questions', 'survey_questions_tenant_isolation', 'CASCADE'),
      ('survey_responses', 'survey_responses_tenant_isolation', 'CASCADE'),
      ('tenant_order_counters', 'tenant_isolation', 'CASCADE'),
      ('tenants', 'tenants_tenant_isolation', NULL)
    ) AS manifest(table_name, policy_name, delete_action)
  LOOP
    relation := format('convert.%I', target.table_name)::regclass;
    IF NOT EXISTS (
      SELECT 1 FROM pg_class r JOIN pg_attribute a ON a.attrelid = r.oid
       WHERE r.oid = relation AND r.relkind = 'r' AND NOT r.relispartition
         AND r.relrowsecurity AND r.relforcerowsecurity
         AND a.attname = 'workspace_id' AND NOT a.attisdropped
         AND a.atttypid = 'uuid'::regtype AND a.attnotnull
         AND (target.table_name = 'tenants' OR NOT a.atthasdef)
         AND EXISTS (
           SELECT 1 FROM pg_constraint c
            WHERE c.conrelid = a.attrelid AND c.conkey = ARRAY[a.attnum]
              AND c.contype = 'n' AND c.convalidated AND c.conenforced
         )
    ) THEN
      RAISE EXCEPTION '0027 preflight: invalid workspace column or RLS on %', relation;
    END IF;

    IF (SELECT count(*) FROM pg_policy WHERE polrelid = relation) <> 1
       OR NOT EXISTS (
         SELECT 1 FROM pg_policy p
          WHERE p.polrelid = relation AND p.polname = target.policy_name
            AND p.polpermissive AND p.polcmd = '*' AND p.polroles = ARRAY[0::oid]
            AND pg_get_expr(p.polqual, p.polrelid) = scope_predicate
            AND pg_get_expr(p.polwithcheck, p.polrelid) = scope_predicate
       ) THEN
      RAISE EXCEPTION '0027 preflight: invalid workspace policy on %', relation;
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint c
       WHERE c.conrelid = relation AND c.conname = target.table_name || '_workspace_id_eq_tenant_id'
         AND c.contype = 'c' AND c.convalidated AND c.conenforced
         AND pg_get_constraintdef(c.oid) = 'CHECK ((workspace_id = tenant_id))'
    ) THEN
      RAISE EXCEPTION '0027 preflight: invalid identity equality check on %', relation;
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_trigger t
       WHERE t.tgrelid = relation AND t.tgname = 'sync_tenant_workspace_id'
         AND NOT t.tgisinternal AND t.tgenabled = 'O'
         AND t.tgfoid = to_regprocedure('convert.sync_tenant_workspace_id()')
         AND pg_get_triggerdef(t.oid) = format(
           'CREATE TRIGGER sync_tenant_workspace_id BEFORE INSERT OR UPDATE ON %s FOR EACH ROW EXECUTE FUNCTION convert.sync_tenant_workspace_id()',
           relation)
    ) THEN
      RAISE EXCEPTION '0027 preflight: missing or invalid trigger sync_tenant_workspace_id on %', relation;
    END IF;

    IF target.delete_action IS NOT NULL THEN
      FOR fk IN
        SELECT * FROM (VALUES
          ('tenant_id', 'convert.tenants_pkey'::regclass),
          ('workspace_id', 'convert.tenants_workspace_id_key'::regclass)
        ) AS root_keys(column_name, referenced_index)
      LOOP
        SELECT c.oid INTO fk_oid FROM pg_constraint c
         WHERE c.conrelid = relation
           AND c.conname = target.table_name || '_' || fk.column_name || '_fkey'
           AND c.contype = 'f' AND c.convalidated AND c.conenforced
           AND c.conindid = fk.referenced_index
           AND pg_get_constraintdef(c.oid) = format(
             'FOREIGN KEY (%I) REFERENCES convert.tenants(%I) ON DELETE %s',
             fk.column_name, fk.column_name, target.delete_action);
        IF NOT FOUND THEN
          RAISE EXCEPTION '0027 preflight: invalid root FK for %.%', relation, fk.column_name;
        END IF;
        IF fk.column_name = 'tenant_id' THEN
          legacy_fks := array_append(legacy_fks, fk_oid);
        END IF;
      END LOOP;
    END IF;
  END LOOP;

  FOR required_trigger IN
    SELECT table_name, 'mark_snapshot_changed' AS trigger_name, 'AFTER INSERT OR DELETE OR UPDATE' AS events,
           'FOR EACH ROW' AS trigger_scope, 'mark_snapshot_changed' AS function_name, '' AS arguments
      FROM (VALUES ('blocks'), ('experiments'), ('promo_placements'), ('quizzes'), ('rulesets'), ('survey_questions'))
           AS snapshot_tables(table_name)
    UNION ALL
    SELECT * FROM (VALUES
      ('tenants', 'notify_snapshot_changed',
        'AFTER DELETE OR UPDATE OF status, config_version, snapshot_revision',
        'FOR EACH ROW', 'notify_snapshot_changed', ''),
      ('experiment_exposures', 'sync_experiment_exposures_rollup_ins', 'AFTER INSERT',
        'REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT', 'sync_experiment_exposures_rollup_ins', ''),
      ('experiment_exposures', 'sync_experiment_exposures_rollup_upd', 'AFTER UPDATE',
        'REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT', 'sync_experiment_exposures_rollup_upd', ''),
      ('experiment_exposures', 'sync_experiment_exposures_rollup_del', 'AFTER DELETE',
        'REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT', 'sync_experiment_exposures_rollup_del', '')
    ) AS business_triggers
    UNION ALL
    SELECT table_name, 'zz_guard_workspace_insert', 'BEFORE INSERT',
           'FOR EACH ROW', 'guard_workspace_insert', quote_literal(argument)
      FROM (VALUES
        ('tenants', '25001'),
        ('experiment_exposures', '25002'),
        ('survey_impressions', 'survey_impressions'),
        ('survey_responses', '25004'),
        ('hosted_survey_submissions', '25005')
      ) AS insert_guards(table_name, argument)
  LOOP
    relation := format('convert.%I', required_trigger.table_name)::regclass;
    IF NOT EXISTS (
      SELECT 1 FROM pg_trigger t
       WHERE t.tgrelid = relation AND t.tgname = required_trigger.trigger_name
         AND NOT t.tgisinternal AND t.tgenabled = 'O'
         AND t.tgfoid = to_regprocedure(format('convert.%I()', required_trigger.function_name))
         AND pg_get_triggerdef(t.oid) = format(
           'CREATE TRIGGER %I %s ON %s %s EXECUTE FUNCTION convert.%I(%s)',
           required_trigger.trigger_name, required_trigger.events, relation, required_trigger.trigger_scope,
           required_trigger.function_name, required_trigger.arguments)
    ) THEN
      RAISE EXCEPTION '0027 preflight: missing or invalid trigger % on %', required_trigger.trigger_name, relation;
    END IF;
  END LOOP;

  -- SHA-256 of the full, unmodified PG18 pg_get_functiondef with this search_path
  -- after applying 0001 through 0026. CREATE OR REPLACE can preserve the trigger's function OID.
  FOR required_function IN
    SELECT * FROM (VALUES
      ('convert.mark_snapshot_changed()', '31aff0b1f673b106713df6c869239fdededa5214da043281f8e1a10c83b1328b'),
      ('convert.notify_snapshot_changed()', '473077bd42607b95609ed27d71ef1ae83d8fe79b9936bee546b27392ea5a3b98'),
      ('convert.sync_experiment_exposures_rollup_ins()', 'f5c8e160e9170d6cf3b039447a7be646d1ef6e838430740a84264a4333538192'),
      ('convert.sync_experiment_exposures_rollup_upd()', 'c7a50d1764ee8b48249d6e1b79bc88c8eb6f477a1a829e7edb912cba543eacbb'),
      ('convert.sync_experiment_exposures_rollup_del()', 'fdbd984fa02acb79af0b0195656fa44a6fb8172be13003e913312d0fbe4c3687'),
      ('convert.guard_workspace_insert()', 'ff925b334624b6adf7487231d1a09353bc0fb7f71bdec48a7017f49fb6753f7e')
    ) AS functions(signature, definition_sha256)
  LOOP
    IF encode(sha256(convert_to(pg_get_functiondef(to_regprocedure(required_function.signature)), 'UTF8')), 'hex')
         IS DISTINCT FROM required_function.definition_sha256 THEN
      RAISE EXCEPTION '0027 preflight: invalid trigger function %', required_function.signature;
    END IF;
  END LOOP;

  FOR fk IN
    SELECT * FROM (VALUES
      ('experiment_exposures', 'experiments', 'experiment_id', 'experiments_tenant_id_experiment_id_key',
        'uq_convert_experiments_workspace_experiment_id'),
      ('survey_impressions', 'survey_questions', 'survey_id', 'survey_questions_tenant_id_survey_id_key',
        'uq_convert_survey_questions_workspace_survey_id'),
      ('survey_responses', 'survey_questions', 'survey_id', 'survey_questions_tenant_id_survey_id_key',
        'uq_convert_survey_questions_workspace_survey_id')
    ) AS composite_keys(child_table, parent_table, optional_column, legacy_index, workspace_index)
    CROSS JOIN (VALUES ('tenant_id'), ('workspace_id')) AS identity_key(column_name)
  LOOP
    SELECT c.oid INTO fk_oid FROM pg_constraint c
     WHERE c.conrelid = format('convert.%I', fk.child_table)::regclass
       AND c.conname = fk.child_table || '_' || fk.column_name || '_' || fk.optional_column || '_fkey'
       AND c.contype = 'f' AND c.convalidated AND c.conenforced
       AND c.conindid = format('convert.%I',
         CASE fk.column_name WHEN 'tenant_id' THEN fk.legacy_index ELSE fk.workspace_index END)::regclass
       AND pg_get_constraintdef(c.oid) = format(
         'FOREIGN KEY (%I, %I) REFERENCES convert.%I(%I, %I) ON DELETE SET NULL (%I)',
         fk.column_name, fk.optional_column, fk.parent_table, fk.column_name, fk.optional_column, fk.optional_column);
    IF NOT FOUND THEN
      RAISE EXCEPTION '0027 preflight: invalid composite FK on convert.% for %', fk.child_table, fk.column_name;
    END IF;
    IF fk.column_name = 'tenant_id' THEN
      legacy_fks := array_append(legacy_fks, fk_oid);
    END IF;
  END LOOP;

  SELECT c.* INTO inbound FROM pg_constraint c
    JOIN pg_class parent ON parent.oid = c.confrelid
    JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = ANY(c.confkey)
   WHERE c.contype = 'f' AND parent.relnamespace = 'convert'::regnamespace
     AND a.attname = 'tenant_id' AND NOT a.attisdropped
     AND c.oid <> ALL(legacy_fks)
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION '0027 preflight: unexpected legacy FK % on %', inbound.conname, inbound.conrelid::regclass;
  END IF;

  FOR retained_constraint IN
    SELECT c.oid, c.conname, c.conrelid, c.confrelid, c.confdeltype, c.confupdtype,
           CASE c.contype WHEN 'f' THEN 4 ELSE 1 END AS trigger_count
      FROM pg_constraint c
      LEFT JOIN pg_class parent ON parent.oid = c.confrelid
     WHERE (c.contype = 'f' AND c.oid <> ALL(legacy_fks)
            AND 'convert'::regnamespace IN (c.connamespace, parent.relnamespace))
        OR (c.contype = 'u' AND c.condeferrable AND c.connamespace = 'convert'::regnamespace
            AND (c.conrelid, c.conname) <> ('convert.landing_pages'::regclass, 'landing_pages_tenant_id_slug_key'))
  LOOP
    -- The PG18 tgtype masks below identify row-level AFTER INSERT (5), DELETE (9),
    -- UPDATE (17), and INSERT OR UPDATE (21) triggers.
    IF NOT EXISTS (
      SELECT 1
        FROM pg_trigger t
        JOIN pg_proc p ON p.oid = t.tgfoid
       WHERE t.tgisinternal AND t.tgconstraint = retained_constraint.oid
      HAVING count(*) = retained_constraint.trigger_count
         AND count(DISTINCT (t.tgtype, p.proname)) FILTER (
           WHERE t.tgenabled IN ('O', 'A') AND p.pronamespace = 'pg_catalog'::regnamespace
             AND CASE
               WHEN retained_constraint.trigger_count = 1 THEN
                 t.tgtype = 21 AND t.tgrelid = retained_constraint.conrelid
                 AND p.proname = 'unique_key_recheck'
               WHEN t.tgtype = 5 THEN
                 t.tgrelid = retained_constraint.conrelid AND p.proname = 'RI_FKey_check_ins'
               WHEN t.tgtype = 17 AND p.proname = 'RI_FKey_check_upd' THEN
                 t.tgrelid = retained_constraint.conrelid
               WHEN t.tgtype = 9 THEN
                 t.tgrelid = retained_constraint.confrelid AND p.proname = CASE retained_constraint.confdeltype
                   WHEN 'a' THEN 'RI_FKey_noaction_del'
                   WHEN 'r' THEN 'RI_FKey_restrict_del'
                   WHEN 'c' THEN 'RI_FKey_cascade_del'
                   WHEN 'n' THEN 'RI_FKey_setnull_del'
                   WHEN 'd' THEN 'RI_FKey_setdefault_del'
                 END
               WHEN t.tgtype = 17 THEN
                 t.tgrelid = retained_constraint.confrelid AND p.proname = CASE retained_constraint.confupdtype
                   WHEN 'a' THEN 'RI_FKey_noaction_upd'
                   WHEN 'r' THEN 'RI_FKey_restrict_upd'
                   WHEN 'c' THEN 'RI_FKey_cascade_upd'
                   WHEN 'n' THEN 'RI_FKey_setnull_upd'
                   WHEN 'd' THEN 'RI_FKey_setdefault_upd'
                 END
             END
         ) = retained_constraint.trigger_count
    ) THEN
      RAISE EXCEPTION '0027 preflight: invalid internal triggers for constraint % on %',
        retained_constraint.conname, retained_constraint.conrelid::regclass;
    END IF;
  END LOOP;

  -- Check both primary key generations before swapping them.
  FOR idx IN
    SELECT * FROM (VALUES
      ('config_apply_receipts', 'uq_convert_config_apply_receipts_workspace_key', 'workspace_id, idempotency_key'),
      ('copurchase_edges', 'uq_convert_copurchase_edges_workspace_pair', 'workspace_id, source_product_id, target_variant_id'),
      ('copurchase_product_counts', 'uq_convert_copurchase_product_counts_workspace_prod', 'workspace_id, product_id'),
      ('copurchase_variant_counts', 'uq_convert_copurchase_variant_counts_workspace_var', 'workspace_id, variant_id'),
      ('events_rollup_daily', 'uq_convert_events_rollup_daily_workspace_bucket', 'workspace_id, rollup_date, surface, slot, block_key, experiment_key, variant_key, currency_code'),
      ('hosted_survey_submissions', 'uq_convert_hosted_survey_submissions_workspace_jti', 'workspace_id, token_jti'),
      ('installed_app_extensions', 'uq_convert_installed_app_extensions_workspace_slug', 'workspace_id, app_slug'),
      ('order_receipts', 'uq_convert_order_receipts_workspace_order', 'workspace_id, order_id'),
      ('post_purchase_changeset_ledger', 'uq_convert_pp_ledger_workspace_key', 'workspace_id, reference_id, funnel_key, step_key'),
      ('post_purchase_funnel_state', 'uq_convert_pp_funnel_workspace_ref', 'workspace_id, reference_id'),
      ('quizzes', 'uq_convert_quizzes_workspace_key', 'workspace_id, key'),
      ('redacted_orders', 'uq_convert_redacted_orders_workspace_hash', 'workspace_id, order_id_hash'),
      ('tenant_order_counters', 'uq_convert_tenant_order_counters_workspace', 'workspace_id'),
      ('tenants', 'tenants_workspace_id_pkey_idx', 'workspace_id')
    ) AS candidates(table_name, index_name, keys)
  LOOP
    relation := format('convert.%I', idx.table_name)::regclass;
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint c JOIN pg_index i ON i.indexrelid = c.conindid
       WHERE c.conrelid = relation AND c.conname = idx.table_name || '_pkey'
         AND c.contype = 'p' AND c.convalidated AND c.conenforced
         AND i.indrelid = relation AND i.indisprimary AND i.indisvalid
         AND pg_get_constraintdef(c.oid) = format(
           'PRIMARY KEY (%s)', replace(idx.keys, 'workspace_id', 'tenant_id'))
    ) THEN
      RAISE EXCEPTION '0027 preflight: invalid legacy primary key on %', relation;
    END IF;

    IF idx.table_name = 'tenants' AND to_regclass('convert.tenants_workspace_id_pkey_idx') IS NULL THEN
      CONTINUE;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_index i
       WHERE i.indexrelid = to_regclass(format('convert.%I', idx.index_name))
         AND i.indrelid = relation
         AND i.indisvalid AND i.indisready AND i.indislive AND i.indisunique
         AND i.indimmediate AND NOT i.indisprimary
         AND pg_get_indexdef(i.indexrelid) = format(
           'CREATE UNIQUE INDEX %I ON convert.%I USING btree (%s)', idx.index_name, idx.table_name, idx.keys)
         AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = i.indexrelid)
         AND NOT EXISTS (
           SELECT 1 FROM pg_attribute a
            WHERE a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
              AND (NOT a.attnotnull OR NOT EXISTS (
                SELECT 1 FROM pg_constraint c
                 WHERE c.conrelid = a.attrelid AND c.conkey = ARRAY[a.attnum]
                   AND c.contype = 'n' AND c.convalidated AND c.conenforced
              ))
         )
    ) THEN
      RAISE EXCEPTION '0027 preflight: invalid primary key candidate convert.%', idx.index_name;
    END IF;
  END LOOP;

  FOR idx IN
    SELECT * FROM (VALUES
      ('blocks', 'blocks_tenant_id_key_key', 'UNIQUE (tenant_id, key)', true, false),
      ('experiment_exposures', 'experiment_exposures_tenant_id_experiment_key_subject_token_key',
        'UNIQUE (tenant_id, experiment_key, subject_token_hash)', true, false),
      ('experiment_exposures_rollup_daily', 'uq_convert_experiment_exposures_rollup_daily',
        'UNIQUE NULLS NOT DISTINCT (tenant_id, rollup_date, experiment_key, variant_key, currency_code, conversion_currency, unit_verified)', true, true),
      ('experiments', 'experiments_tenant_id_experiment_id_key',
        'UNIQUE (tenant_id, experiment_id)', true, false),
      ('experiments', 'experiments_tenant_id_key_key', 'UNIQUE (tenant_id, key)', true, false),
      ('host_connections', 'host_connections_tenant_id_host_deployment_key',
        'UNIQUE (tenant_id, host, deployment)', true, false),
      ('landing_pages', 'landing_pages_tenant_id_key_key', 'UNIQUE (tenant_id, key)', true, false),
      ('landing_pages', 'landing_pages_tenant_id_slug_key',
        'UNIQUE (tenant_id, slug) DEFERRABLE INITIALLY DEFERRED', false, false),
      ('promo_placements', 'promo_placements_tenant_id_key_key', 'UNIQUE (tenant_id, key)', true, false),
      ('rulesets', 'rulesets_tenant_id_key_key', 'UNIQUE (tenant_id, key)', true, false),
      ('survey_impressions', 'survey_impressions_tenant_id_survey_key_order_id_key',
        'UNIQUE (tenant_id, survey_key, order_id)', true, false),
      ('survey_questions', 'survey_questions_tenant_id_key_key', 'UNIQUE (tenant_id, key)', true, false),
      ('survey_questions', 'survey_questions_tenant_id_survey_id_key',
        'UNIQUE (tenant_id, survey_id)', true, false),
      ('survey_responses', 'survey_responses_tenant_id_survey_key_order_id_key',
        'UNIQUE (tenant_id, survey_key, order_id)', true, false),
      ('tenants', 'tenants_workspace_id_key', 'UNIQUE (workspace_id)', true, false),
      ('tenants', 'tenants_tenant_key_key', 'UNIQUE (tenant_key)', true, false),
      ('landing_pages', 'uq_convert_landing_pages_workspace_slug',
        'UNIQUE (workspace_id, slug) DEFERRABLE INITIALLY DEFERRED', false, false),
      ('experiment_exposures_rollup_daily', 'uq_convert_exp_exposures_rollup_daily_workspace',
        'UNIQUE NULLS NOT DISTINCT (workspace_id, rollup_date, experiment_key, variant_key, currency_code, conversion_currency, unit_verified)',
        true, true)
    ) AS unique_keys(table_name, constraint_name, definition, is_immediate, nulls_not_distinct)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint c JOIN pg_index i ON i.indexrelid = c.conindid
       WHERE c.conrelid = format('convert.%I', idx.table_name)::regclass
         AND c.conname = idx.constraint_name AND c.contype = 'u'
         AND c.conindid = to_regclass(format('convert.%I', idx.constraint_name))
         AND i.indrelid = c.conrelid
         AND c.convalidated AND c.conenforced
         AND pg_get_constraintdef(c.oid) = idx.definition
         AND i.indisunique AND i.indisvalid AND i.indisready AND i.indislive
         AND i.indimmediate = idx.is_immediate AND i.indnullsnotdistinct = idx.nulls_not_distinct
    ) THEN
      RAISE EXCEPTION '0027 preflight: invalid unique constraint % on convert.%', idx.constraint_name, idx.table_name;
    END IF;
  END LOOP;

  -- Keep the 0026 workspace access paths and conflict arbiters, plus the
  -- independent Shopify claim and retention indexes, live before removing their legacy peers.
  FOR idx IN
    SELECT * FROM (VALUES
      ('blocks', 'idx_blocks_enabled_workspace_surface_slot', false,
        '(workspace_id, surface, slot, display_order, key) WHERE enabled'),
      ('config_audit_log', 'idx_convert_config_audit_workspace_applied', false,
        '(workspace_id, applied_at DESC)'),
      ('copurchase_edges', 'idx_convert_copurchase_workspace_lookup', false,
        '(workspace_id, source_product_id, confidence DESC, cooccurrence_count DESC)'),
      ('copurchase_edges', 'idx_convert_copurchase_workspace_target_variant', false,
        '(workspace_id, target_variant_id)'),
      ('experiment_exposures', 'idx_convert_exposures_workspace_exposed', false,
        '(workspace_id, exposed_at DESC)'),
      ('experiment_exposures', 'idx_convert_exposures_workspace_holdout_variants', false,
        '(workspace_id, experiment_key, variant_key) WHERE is_holdout'),
      ('experiment_exposures', 'idx_convert_exposures_workspace_order', false,
        '(workspace_id, order_id) WHERE (order_id IS NOT NULL)'),
      ('experiment_exposures', 'idx_convert_exposures_workspace_unconverted_cart_only', false,
        '(workspace_id, cart_token_hash) WHERE ((converted_at IS NULL) AND (cart_token_hash IS NOT NULL))'),
      ('gdpr_redaction_audit', 'idx_convert_gdpr_redaction_audit_workspace', false,
        '(workspace_id, redacted_at DESC)'),
      ('hosted_survey_submissions', 'idx_convert_hosted_survey_submissions_created', false,
        '(created_at)'),
      ('hosted_survey_submissions', 'idx_convert_hosted_survey_submissions_workspace_order', false,
        '(workspace_id, order_id) WHERE (order_id IS NOT NULL)'),
      ('order_receipts', 'idx_convert_order_receipts_workspace_checkout_token', false,
        '(workspace_id, checkout_token) WHERE (checkout_token IS NOT NULL)'),
      ('order_receipts', 'idx_convert_order_receipts_workspace_order_token', false,
        '(workspace_id, order_token) WHERE (order_token IS NOT NULL)'),
      ('post_purchase_funnel_state', 'idx_convert_pp_funnel_updated', false,
        '(updated_at)'),
      ('post_purchase_funnel_state', 'idx_convert_pp_funnel_workspace_order', false,
        '(workspace_id, order_id) WHERE (order_id IS NOT NULL)'),
      ('post_purchase_funnel_state', 'idx_convert_pp_funnel_workspace_updated', false,
        '(workspace_id, updated_at)'),
      ('post_purchase_changeset_ledger', 'idx_convert_pp_ledger_signed', false,
        '(signed_at)'),
      ('post_purchase_changeset_ledger', 'idx_convert_pp_ledger_workspace_order', false,
        '(workspace_id, order_id) WHERE (order_id IS NOT NULL)'),
      ('post_purchase_changeset_ledger', 'idx_convert_pp_ledger_workspace_signed', false,
        '(workspace_id, signed_at)'),
      ('survey_impressions', 'idx_convert_survey_impressions_impressed', false,
        '(impressed_at)'),
      ('survey_impressions', 'idx_convert_survey_impressions_workspace_impressed', false,
        '(workspace_id, impressed_at DESC)'),
      ('survey_impressions', 'idx_convert_survey_impressions_workspace_order', false,
        '(workspace_id, order_id)'),
      ('survey_responses', 'idx_convert_survey_responses_submitted', false,
        '(submitted_at)'),
      ('survey_responses', 'idx_convert_survey_responses_workspace_backfill', false,
        '(workspace_id, metafield_status, metafield_attempts, submitted_at) WHERE (metafield_status = ANY (ARRAY[''failed''::text, ''pending''::text]))'),
      ('survey_responses', 'idx_convert_survey_responses_workspace_follow_up_backfill', false,
        '(workspace_id, follow_up_metafield_status, follow_up_metafield_attempts, follow_up_submitted_at) WHERE ((follow_up_submitted_at IS NOT NULL) AND (follow_up_metafield_status = ANY (ARRAY[''failed''::text, ''pending''::text])))'),
      ('survey_responses', 'idx_convert_survey_responses_workspace_order', false,
        '(workspace_id, order_id)'),
      ('survey_responses', 'idx_convert_survey_responses_workspace_submitted', false,
        '(workspace_id, submitted_at DESC)'),
      ('experiment_exposures', 'idx_experiment_exposures_workspace_exp_cover', false,
        '(workspace_id, experiment_id, exposed_at DESC) INCLUDE (variant_key, converted_at, attributed_revenue_cents, currency_code, experiment_key, attributed_currency_code, monetary_unit_verified)'),
      ('blocks', 'uq_convert_blocks_workspace_key', true,
        '(workspace_id, key)'),
      ('experiments', 'uq_convert_experiments_workspace_experiment_id', true,
        '(workspace_id, experiment_id)'),
      ('experiments', 'uq_convert_experiments_workspace_key', true,
        '(workspace_id, key)'),
      ('experiment_exposures', 'uq_convert_exposures_workspace_exp_subject', true,
        '(workspace_id, experiment_key, subject_token_hash)'),
      ('host_connections', 'uq_convert_host_connections_shopify_active_shop', true,
        E'(lower(btrim(shop_domain, '' \t\n\r\f\x0B''::text))) WHERE ((host = ''shopify''::text) AND (status = ''active''::text) AND (shop_domain IS NOT NULL))'),
      ('host_connections', 'uq_convert_host_connections_workspace_host_dep', true,
        '(workspace_id, host, deployment)'),
      ('landing_pages', 'uq_convert_landing_pages_workspace_key', true,
        '(workspace_id, key)'),
      ('promo_placements', 'uq_convert_promo_placements_workspace_key', true,
        '(workspace_id, key)'),
      ('rulesets', 'uq_convert_rulesets_workspace_key', true,
        '(workspace_id, key)'),
      ('survey_impressions', 'uq_convert_survey_impressions_workspace_key_order', true,
        '(workspace_id, survey_key, order_id)'),
      ('survey_questions', 'uq_convert_survey_questions_workspace_key', true,
        '(workspace_id, key)'),
      ('survey_questions', 'uq_convert_survey_questions_workspace_survey_id', true,
        '(workspace_id, survey_id)'),
      ('survey_responses', 'uq_convert_survey_responses_workspace_key_order', true,
        '(workspace_id, survey_key, order_id)')
    ) AS retained(table_name, index_name, is_unique, definition)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_index i
       WHERE i.indexrelid = to_regclass(format('convert.%I', idx.index_name))
         AND i.indrelid = format('convert.%I', idx.table_name)::regclass
         AND i.indisvalid AND i.indisready AND i.indislive
         AND i.indisunique = idx.is_unique AND i.indimmediate
         AND pg_get_indexdef(i.indexrelid) = format(
           'CREATE %sINDEX %I ON convert.%I USING btree %s',
           CASE WHEN idx.is_unique THEN 'UNIQUE ' ELSE '' END,
           idx.index_name, idx.table_name, idx.definition)
    ) THEN
      RAISE EXCEPTION '0027 preflight: missing or invalid retained index convert.%', idx.index_name;
    END IF;
  END LOOP;

  FOR idx IN
    SELECT * FROM (VALUES
      ('blocks', 'idx_blocks_enabled_tenant_surface_slot',
        '(tenant_id, surface, slot, display_order, key) WHERE enabled'),
      ('blocks', 'idx_convert_blocks_tenant_surface_slot',
        '(tenant_id, surface, slot, display_order)'),
      ('config_audit_log', 'idx_convert_config_audit_tenant_applied',
        '(tenant_id, applied_at DESC)'),
      ('copurchase_edges', 'idx_convert_copurchase_lookup',
        '(tenant_id, source_product_id, confidence DESC, cooccurrence_count DESC)'),
      ('copurchase_edges', 'idx_convert_copurchase_target_variant',
        '(tenant_id, target_variant_id)'),
      ('experiments', 'idx_convert_experiments_tenant_status',
        '(tenant_id, status)'),
      ('experiment_exposures', 'idx_convert_exposures_holdout_variants',
        '(tenant_id, experiment_key, variant_key) WHERE is_holdout'),
      ('experiment_exposures', 'idx_convert_exposures_tenant_exposed',
        '(tenant_id, exposed_at DESC)'),
      ('experiment_exposures', 'idx_convert_exposures_tenant_order',
        '(tenant_id, order_id) WHERE (order_id IS NOT NULL)'),
      ('experiment_exposures', 'idx_convert_exposures_unconverted_cart',
        '(tenant_id, experiment_key, cart_token_hash) WHERE ((converted_at IS NULL) AND (cart_token_hash IS NOT NULL))'),
      ('experiment_exposures', 'idx_convert_exposures_unconverted_cart_only',
        '(tenant_id, cart_token_hash) WHERE ((converted_at IS NULL) AND (cart_token_hash IS NOT NULL))'),
      ('host_connections', 'idx_convert_host_connections_tenant',
        '(tenant_id)'),
      ('hosted_survey_submissions', 'idx_convert_hosted_survey_submissions_tenant_order',
        '(tenant_id, order_id) WHERE (order_id IS NOT NULL)'),
      ('landing_pages', 'idx_convert_landing_pages_tenant_enabled',
        '(tenant_id, enabled)'),
      ('order_receipts', 'idx_convert_order_receipts_tenant_checkout_token',
        '(tenant_id, checkout_token) WHERE (checkout_token IS NOT NULL)'),
      ('order_receipts', 'idx_convert_order_receipts_tenant_order_token',
        '(tenant_id, order_token) WHERE (order_token IS NOT NULL)'),
      ('post_purchase_funnel_state', 'idx_convert_pp_funnel_tenant_order',
        '(tenant_id, order_id) WHERE (order_id IS NOT NULL)'),
      ('post_purchase_funnel_state', 'idx_convert_pp_funnel_tenant_updated',
        '(tenant_id, updated_at)'),
      ('post_purchase_changeset_ledger', 'idx_convert_pp_ledger_tenant_order',
        '(tenant_id, order_id) WHERE (order_id IS NOT NULL)'),
      ('post_purchase_changeset_ledger', 'idx_convert_pp_ledger_tenant_reference',
        '(tenant_id, reference_id)'),
      ('post_purchase_changeset_ledger', 'idx_convert_pp_ledger_tenant_signed',
        '(tenant_id, signed_at)'),
      ('promo_placements', 'idx_convert_promo_placements_tenant_kind',
        '(tenant_id, kind, enabled)'),
      ('rulesets', 'idx_convert_rulesets_tenant_enabled',
        '(tenant_id, enabled)'),
      ('survey_impressions', 'idx_convert_survey_impressions_tenant_impressed',
        '(tenant_id, impressed_at DESC)'),
      ('survey_impressions', 'idx_convert_survey_impressions_tenant_order',
        '(tenant_id, order_id)'),
      ('survey_responses', 'idx_convert_survey_responses_backfill',
        '(tenant_id, metafield_status, metafield_attempts, submitted_at) WHERE (metafield_status = ANY (ARRAY[''failed''::text, ''pending''::text]))'),
      ('survey_responses', 'idx_convert_survey_responses_follow_up_backfill',
        '(tenant_id, follow_up_metafield_status, follow_up_metafield_attempts, follow_up_submitted_at) WHERE ((follow_up_submitted_at IS NOT NULL) AND (follow_up_metafield_status = ANY (ARRAY[''failed''::text, ''pending''::text])))'),
      ('survey_responses', 'idx_convert_survey_responses_tenant_order',
        '(tenant_id, order_id)'),
      ('survey_responses', 'idx_convert_survey_responses_tenant_submitted',
        '(tenant_id, submitted_at DESC)'),
      ('experiment_exposures', 'idx_experiment_exposures_tenant_exp_cover',
        '(tenant_id, experiment_id, exposed_at DESC) INCLUDE (variant_key, converted_at, attributed_revenue_cents, currency_code, experiment_key, attributed_currency_code, monetary_unit_verified)'),
      ('experiments', 'idx_experiments_live_tenant_surface_slot',
        '(tenant_id, surface, slot, key) WHERE (status = ANY (ARRAY[''running''::text, ''concluded''::text]))'),
      ('promo_placements', 'idx_promo_placements_enabled_tenant_kind',
        '(tenant_id, kind, key) WHERE enabled'),
      ('rulesets', 'idx_rulesets_enabled_tenant_key',
        '(tenant_id, key) WHERE enabled')
    ) AS legacy_indexes(table_name, index_name, definition)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_index i
       WHERE i.indexrelid = to_regclass(format('convert.%I', idx.index_name))
         AND i.indrelid = format('convert.%I', idx.table_name)::regclass
         AND i.indisvalid AND i.indisready AND i.indislive AND NOT i.indisunique
         AND pg_get_indexdef(i.indexrelid) = format(
           'CREATE INDEX %I ON convert.%I USING btree %s', idx.index_name, idx.table_name, idx.definition)
         AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = i.indexrelid)
    ) THEN
      RAISE EXCEPTION '0027 preflight: missing or invalid legacy index convert.%', idx.index_name;
    END IF;
  END LOOP;

  -- All legacy primary and unique indexes being removed contain tenant_id.
  SELECT i.indexrelid::regclass INTO replica_identity_index
    FROM pg_index i
    JOIN pg_class r ON r.oid = i.indrelid
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
   WHERE i.indisreplident AND r.relnamespace = 'convert'::regnamespace
     AND a.attname = 'tenant_id' AND NOT a.attisdropped
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION '0027 preflight: replica identity uses legacy index %', replica_identity_index;
  END IF;

  IF to_regclass('convert.tenants_workspace_id_pkey_idx') IS NULL THEN
    IF (CASE WHEN pg_relation_size('convert.tenants'::regclass, 'main') = 0
          THEN NOT EXISTS (SELECT 1 FROM convert.tenants)
          ELSE false
        END) THEN
      CREATE UNIQUE INDEX tenants_workspace_id_pkey_idx ON convert.tenants (workspace_id);
    ELSE
      RAISE EXCEPTION '0027 preflight: convert.tenants requires a prebuilt primary key index unless its main fork is zero bytes and it has no rows. Run CREATE UNIQUE INDEX CONCURRENTLY tenants_workspace_id_pkey_idx ON convert.tenants (workspace_id) before applying 0027';
    END IF;
  END IF;
END
$preflight$;

ALTER TABLE convert.tenants ALTER COLUMN workspace_id SET DEFAULT pg_catalog.uuidv7();

DROP TRIGGER sync_tenant_workspace_id ON convert.blocks RESTRICT;
DROP TRIGGER sync_tenant_workspace_id ON convert.config_apply_receipts RESTRICT;
DROP TRIGGER sync_tenant_workspace_id ON convert.config_audit_log RESTRICT;
DROP TRIGGER sync_tenant_workspace_id ON convert.copurchase_edges RESTRICT;
DROP TRIGGER sync_tenant_workspace_id ON convert.copurchase_product_counts RESTRICT;
DROP TRIGGER sync_tenant_workspace_id ON convert.copurchase_variant_counts RESTRICT;
DROP TRIGGER sync_tenant_workspace_id ON convert.events_rollup_daily RESTRICT;
DROP TRIGGER sync_tenant_workspace_id ON convert.experiment_exposures RESTRICT;
DROP TRIGGER sync_tenant_workspace_id ON convert.experiment_exposures_rollup_daily RESTRICT;
DROP TRIGGER sync_tenant_workspace_id ON convert.experiments RESTRICT;
DROP TRIGGER sync_tenant_workspace_id ON convert.gdpr_redaction_audit RESTRICT;
DROP TRIGGER sync_tenant_workspace_id ON convert.host_connections RESTRICT;
DROP TRIGGER sync_tenant_workspace_id ON convert.hosted_survey_submissions RESTRICT;
DROP TRIGGER sync_tenant_workspace_id ON convert.installed_app_extensions RESTRICT;
DROP TRIGGER sync_tenant_workspace_id ON convert.landing_pages RESTRICT;
DROP TRIGGER sync_tenant_workspace_id ON convert.order_receipts RESTRICT;
DROP TRIGGER sync_tenant_workspace_id ON convert.post_purchase_changeset_ledger RESTRICT;
DROP TRIGGER sync_tenant_workspace_id ON convert.post_purchase_funnel_state RESTRICT;
DROP TRIGGER sync_tenant_workspace_id ON convert.promo_placements RESTRICT;
DROP TRIGGER sync_tenant_workspace_id ON convert.quizzes RESTRICT;
DROP TRIGGER sync_tenant_workspace_id ON convert.redacted_orders RESTRICT;
DROP TRIGGER sync_tenant_workspace_id ON convert.rulesets RESTRICT;
DROP TRIGGER sync_tenant_workspace_id ON convert.survey_impressions RESTRICT;
DROP TRIGGER sync_tenant_workspace_id ON convert.survey_questions RESTRICT;
DROP TRIGGER sync_tenant_workspace_id ON convert.survey_responses RESTRICT;
DROP TRIGGER sync_tenant_workspace_id ON convert.tenant_order_counters RESTRICT;
DROP TRIGGER sync_tenant_workspace_id ON convert.tenants RESTRICT;
DROP FUNCTION convert.sync_tenant_workspace_id() RESTRICT;

ALTER TABLE convert.experiment_exposures DROP CONSTRAINT experiment_exposures_tenant_id_experiment_id_fkey RESTRICT;
ALTER TABLE convert.survey_impressions DROP CONSTRAINT survey_impressions_tenant_id_survey_id_fkey RESTRICT;
ALTER TABLE convert.survey_responses DROP CONSTRAINT survey_responses_tenant_id_survey_id_fkey RESTRICT;

ALTER TABLE convert.blocks DROP CONSTRAINT blocks_tenant_id_fkey RESTRICT;
ALTER TABLE convert.config_apply_receipts DROP CONSTRAINT config_apply_receipts_tenant_id_fkey RESTRICT;
ALTER TABLE convert.config_audit_log DROP CONSTRAINT config_audit_log_tenant_id_fkey RESTRICT;
ALTER TABLE convert.copurchase_edges DROP CONSTRAINT copurchase_edges_tenant_id_fkey RESTRICT;
ALTER TABLE convert.copurchase_product_counts DROP CONSTRAINT copurchase_product_counts_tenant_id_fkey RESTRICT;
ALTER TABLE convert.copurchase_variant_counts DROP CONSTRAINT copurchase_variant_counts_tenant_id_fkey RESTRICT;
ALTER TABLE convert.events_rollup_daily DROP CONSTRAINT events_rollup_daily_tenant_id_fkey RESTRICT;
ALTER TABLE convert.experiment_exposures DROP CONSTRAINT experiment_exposures_tenant_id_fkey RESTRICT;
ALTER TABLE convert.experiment_exposures_rollup_daily DROP CONSTRAINT experiment_exposures_rollup_daily_tenant_id_fkey RESTRICT;
ALTER TABLE convert.experiments DROP CONSTRAINT experiments_tenant_id_fkey RESTRICT;
ALTER TABLE convert.gdpr_redaction_audit DROP CONSTRAINT gdpr_redaction_audit_tenant_id_fkey RESTRICT;
ALTER TABLE convert.host_connections DROP CONSTRAINT host_connections_tenant_id_fkey RESTRICT;
ALTER TABLE convert.hosted_survey_submissions DROP CONSTRAINT hosted_survey_submissions_tenant_id_fkey RESTRICT;
ALTER TABLE convert.installed_app_extensions DROP CONSTRAINT installed_app_extensions_tenant_id_fkey RESTRICT;
ALTER TABLE convert.landing_pages DROP CONSTRAINT landing_pages_tenant_id_fkey RESTRICT;
ALTER TABLE convert.order_receipts DROP CONSTRAINT order_receipts_tenant_id_fkey RESTRICT;
ALTER TABLE convert.post_purchase_changeset_ledger DROP CONSTRAINT post_purchase_changeset_ledger_tenant_id_fkey RESTRICT;
ALTER TABLE convert.post_purchase_funnel_state DROP CONSTRAINT post_purchase_funnel_state_tenant_id_fkey RESTRICT;
ALTER TABLE convert.promo_placements DROP CONSTRAINT promo_placements_tenant_id_fkey RESTRICT;
ALTER TABLE convert.quizzes DROP CONSTRAINT quizzes_tenant_id_fkey RESTRICT;
ALTER TABLE convert.redacted_orders DROP CONSTRAINT redacted_orders_tenant_id_fkey RESTRICT;
ALTER TABLE convert.rulesets DROP CONSTRAINT rulesets_tenant_id_fkey RESTRICT;
ALTER TABLE convert.survey_impressions DROP CONSTRAINT survey_impressions_tenant_id_fkey RESTRICT;
ALTER TABLE convert.survey_questions DROP CONSTRAINT survey_questions_tenant_id_fkey RESTRICT;
ALTER TABLE convert.survey_responses DROP CONSTRAINT survey_responses_tenant_id_fkey RESTRICT;
ALTER TABLE convert.tenant_order_counters DROP CONSTRAINT tenant_order_counters_tenant_id_fkey RESTRICT;

ALTER TABLE convert.blocks DROP CONSTRAINT blocks_workspace_id_eq_tenant_id RESTRICT;
ALTER TABLE convert.config_apply_receipts DROP CONSTRAINT config_apply_receipts_workspace_id_eq_tenant_id RESTRICT;
ALTER TABLE convert.config_audit_log DROP CONSTRAINT config_audit_log_workspace_id_eq_tenant_id RESTRICT;
ALTER TABLE convert.copurchase_edges DROP CONSTRAINT copurchase_edges_workspace_id_eq_tenant_id RESTRICT;
ALTER TABLE convert.copurchase_product_counts DROP CONSTRAINT copurchase_product_counts_workspace_id_eq_tenant_id RESTRICT;
ALTER TABLE convert.copurchase_variant_counts DROP CONSTRAINT copurchase_variant_counts_workspace_id_eq_tenant_id RESTRICT;
ALTER TABLE convert.events_rollup_daily DROP CONSTRAINT events_rollup_daily_workspace_id_eq_tenant_id RESTRICT;
ALTER TABLE convert.experiment_exposures DROP CONSTRAINT experiment_exposures_workspace_id_eq_tenant_id RESTRICT;
ALTER TABLE convert.experiment_exposures_rollup_daily DROP CONSTRAINT experiment_exposures_rollup_daily_workspace_id_eq_tenant_id RESTRICT;
ALTER TABLE convert.experiments DROP CONSTRAINT experiments_workspace_id_eq_tenant_id RESTRICT;
ALTER TABLE convert.gdpr_redaction_audit DROP CONSTRAINT gdpr_redaction_audit_workspace_id_eq_tenant_id RESTRICT;
ALTER TABLE convert.host_connections DROP CONSTRAINT host_connections_workspace_id_eq_tenant_id RESTRICT;
ALTER TABLE convert.hosted_survey_submissions DROP CONSTRAINT hosted_survey_submissions_workspace_id_eq_tenant_id RESTRICT;
ALTER TABLE convert.installed_app_extensions DROP CONSTRAINT installed_app_extensions_workspace_id_eq_tenant_id RESTRICT;
ALTER TABLE convert.landing_pages DROP CONSTRAINT landing_pages_workspace_id_eq_tenant_id RESTRICT;
ALTER TABLE convert.order_receipts DROP CONSTRAINT order_receipts_workspace_id_eq_tenant_id RESTRICT;
ALTER TABLE convert.post_purchase_changeset_ledger DROP CONSTRAINT post_purchase_changeset_ledger_workspace_id_eq_tenant_id RESTRICT;
ALTER TABLE convert.post_purchase_funnel_state DROP CONSTRAINT post_purchase_funnel_state_workspace_id_eq_tenant_id RESTRICT;
ALTER TABLE convert.promo_placements DROP CONSTRAINT promo_placements_workspace_id_eq_tenant_id RESTRICT;
ALTER TABLE convert.quizzes DROP CONSTRAINT quizzes_workspace_id_eq_tenant_id RESTRICT;
ALTER TABLE convert.redacted_orders DROP CONSTRAINT redacted_orders_workspace_id_eq_tenant_id RESTRICT;
ALTER TABLE convert.rulesets DROP CONSTRAINT rulesets_workspace_id_eq_tenant_id RESTRICT;
ALTER TABLE convert.survey_impressions DROP CONSTRAINT survey_impressions_workspace_id_eq_tenant_id RESTRICT;
ALTER TABLE convert.survey_questions DROP CONSTRAINT survey_questions_workspace_id_eq_tenant_id RESTRICT;
ALTER TABLE convert.survey_responses DROP CONSTRAINT survey_responses_workspace_id_eq_tenant_id RESTRICT;
ALTER TABLE convert.tenant_order_counters DROP CONSTRAINT tenant_order_counters_workspace_id_eq_tenant_id RESTRICT;
ALTER TABLE convert.tenants DROP CONSTRAINT tenants_workspace_id_eq_tenant_id RESTRICT;

ALTER TABLE convert.blocks DROP CONSTRAINT blocks_tenant_id_key_key RESTRICT;
ALTER TABLE convert.experiment_exposures DROP CONSTRAINT experiment_exposures_tenant_id_experiment_key_subject_token_key RESTRICT;
ALTER TABLE convert.experiment_exposures_rollup_daily DROP CONSTRAINT uq_convert_experiment_exposures_rollup_daily RESTRICT;
ALTER TABLE convert.experiments DROP CONSTRAINT experiments_tenant_id_experiment_id_key RESTRICT;
ALTER TABLE convert.experiments DROP CONSTRAINT experiments_tenant_id_key_key RESTRICT;
ALTER TABLE convert.host_connections DROP CONSTRAINT host_connections_tenant_id_host_deployment_key RESTRICT;
ALTER TABLE convert.landing_pages DROP CONSTRAINT landing_pages_tenant_id_key_key RESTRICT;
ALTER TABLE convert.landing_pages DROP CONSTRAINT landing_pages_tenant_id_slug_key RESTRICT;
ALTER TABLE convert.promo_placements DROP CONSTRAINT promo_placements_tenant_id_key_key RESTRICT;
ALTER TABLE convert.rulesets DROP CONSTRAINT rulesets_tenant_id_key_key RESTRICT;
ALTER TABLE convert.survey_impressions DROP CONSTRAINT survey_impressions_tenant_id_survey_key_order_id_key RESTRICT;
ALTER TABLE convert.survey_questions DROP CONSTRAINT survey_questions_tenant_id_key_key RESTRICT;
ALTER TABLE convert.survey_questions DROP CONSTRAINT survey_questions_tenant_id_survey_id_key RESTRICT;
ALTER TABLE convert.survey_responses DROP CONSTRAINT survey_responses_tenant_id_survey_key_order_id_key RESTRICT;

ALTER TABLE convert.config_apply_receipts DROP CONSTRAINT config_apply_receipts_pkey RESTRICT;
ALTER TABLE convert.config_apply_receipts ADD CONSTRAINT config_apply_receipts_pkey
  PRIMARY KEY USING INDEX uq_convert_config_apply_receipts_workspace_key;

ALTER TABLE convert.copurchase_edges DROP CONSTRAINT copurchase_edges_pkey RESTRICT;
ALTER TABLE convert.copurchase_edges ADD CONSTRAINT copurchase_edges_pkey
  PRIMARY KEY USING INDEX uq_convert_copurchase_edges_workspace_pair;

ALTER TABLE convert.copurchase_product_counts DROP CONSTRAINT copurchase_product_counts_pkey RESTRICT;
ALTER TABLE convert.copurchase_product_counts ADD CONSTRAINT copurchase_product_counts_pkey
  PRIMARY KEY USING INDEX uq_convert_copurchase_product_counts_workspace_prod;

ALTER TABLE convert.copurchase_variant_counts DROP CONSTRAINT copurchase_variant_counts_pkey RESTRICT;
ALTER TABLE convert.copurchase_variant_counts ADD CONSTRAINT copurchase_variant_counts_pkey
  PRIMARY KEY USING INDEX uq_convert_copurchase_variant_counts_workspace_var;

ALTER TABLE convert.events_rollup_daily DROP CONSTRAINT events_rollup_daily_pkey RESTRICT;
ALTER TABLE convert.events_rollup_daily ADD CONSTRAINT events_rollup_daily_pkey
  PRIMARY KEY USING INDEX uq_convert_events_rollup_daily_workspace_bucket;

ALTER TABLE convert.hosted_survey_submissions DROP CONSTRAINT hosted_survey_submissions_pkey RESTRICT;
ALTER TABLE convert.hosted_survey_submissions ADD CONSTRAINT hosted_survey_submissions_pkey
  PRIMARY KEY USING INDEX uq_convert_hosted_survey_submissions_workspace_jti;

ALTER TABLE convert.installed_app_extensions DROP CONSTRAINT installed_app_extensions_pkey RESTRICT;
ALTER TABLE convert.installed_app_extensions ADD CONSTRAINT installed_app_extensions_pkey
  PRIMARY KEY USING INDEX uq_convert_installed_app_extensions_workspace_slug;

ALTER TABLE convert.order_receipts DROP CONSTRAINT order_receipts_pkey RESTRICT;
ALTER TABLE convert.order_receipts ADD CONSTRAINT order_receipts_pkey
  PRIMARY KEY USING INDEX uq_convert_order_receipts_workspace_order;

ALTER TABLE convert.post_purchase_changeset_ledger DROP CONSTRAINT post_purchase_changeset_ledger_pkey RESTRICT;
ALTER TABLE convert.post_purchase_changeset_ledger ADD CONSTRAINT post_purchase_changeset_ledger_pkey
  PRIMARY KEY USING INDEX uq_convert_pp_ledger_workspace_key;

ALTER TABLE convert.post_purchase_funnel_state DROP CONSTRAINT post_purchase_funnel_state_pkey RESTRICT;
ALTER TABLE convert.post_purchase_funnel_state ADD CONSTRAINT post_purchase_funnel_state_pkey
  PRIMARY KEY USING INDEX uq_convert_pp_funnel_workspace_ref;

ALTER TABLE convert.quizzes DROP CONSTRAINT quizzes_pkey RESTRICT;
ALTER TABLE convert.quizzes ADD CONSTRAINT quizzes_pkey
  PRIMARY KEY USING INDEX uq_convert_quizzes_workspace_key;

ALTER TABLE convert.redacted_orders DROP CONSTRAINT redacted_orders_pkey RESTRICT;
ALTER TABLE convert.redacted_orders ADD CONSTRAINT redacted_orders_pkey
  PRIMARY KEY USING INDEX uq_convert_redacted_orders_workspace_hash;

ALTER TABLE convert.tenant_order_counters DROP CONSTRAINT tenant_order_counters_pkey RESTRICT;
ALTER TABLE convert.tenant_order_counters ADD CONSTRAINT tenant_order_counters_pkey
  PRIMARY KEY USING INDEX uq_convert_tenant_order_counters_workspace;

ALTER TABLE convert.tenants DROP CONSTRAINT tenants_pkey RESTRICT;
ALTER TABLE convert.tenants ADD CONSTRAINT tenants_pkey
  PRIMARY KEY USING INDEX tenants_workspace_id_pkey_idx;

DROP INDEX convert.idx_blocks_enabled_tenant_surface_slot RESTRICT;
DROP INDEX convert.idx_convert_blocks_tenant_surface_slot RESTRICT;
DROP INDEX convert.idx_convert_config_audit_tenant_applied RESTRICT;
DROP INDEX convert.idx_convert_copurchase_lookup RESTRICT;
DROP INDEX convert.idx_convert_copurchase_target_variant RESTRICT;
DROP INDEX convert.idx_convert_experiments_tenant_status RESTRICT;
DROP INDEX convert.idx_convert_exposures_holdout_variants RESTRICT;
DROP INDEX convert.idx_convert_exposures_tenant_exposed RESTRICT;
DROP INDEX convert.idx_convert_exposures_tenant_order RESTRICT;
DROP INDEX convert.idx_convert_exposures_unconverted_cart RESTRICT;
DROP INDEX convert.idx_convert_exposures_unconverted_cart_only RESTRICT;
DROP INDEX convert.idx_convert_host_connections_tenant RESTRICT;
DROP INDEX convert.idx_convert_hosted_survey_submissions_tenant_order RESTRICT;
DROP INDEX convert.idx_convert_landing_pages_tenant_enabled RESTRICT;
DROP INDEX convert.idx_convert_order_receipts_tenant_checkout_token RESTRICT;
DROP INDEX convert.idx_convert_order_receipts_tenant_order_token RESTRICT;
DROP INDEX convert.idx_convert_pp_funnel_tenant_order RESTRICT;
DROP INDEX convert.idx_convert_pp_funnel_tenant_updated RESTRICT;
DROP INDEX convert.idx_convert_pp_ledger_tenant_order RESTRICT;
DROP INDEX convert.idx_convert_pp_ledger_tenant_reference RESTRICT;
DROP INDEX convert.idx_convert_pp_ledger_tenant_signed RESTRICT;
DROP INDEX convert.idx_convert_promo_placements_tenant_kind RESTRICT;
DROP INDEX convert.idx_convert_rulesets_tenant_enabled RESTRICT;
DROP INDEX convert.idx_convert_survey_impressions_tenant_impressed RESTRICT;
DROP INDEX convert.idx_convert_survey_impressions_tenant_order RESTRICT;
DROP INDEX convert.idx_convert_survey_responses_backfill RESTRICT;
DROP INDEX convert.idx_convert_survey_responses_follow_up_backfill RESTRICT;
DROP INDEX convert.idx_convert_survey_responses_tenant_order RESTRICT;
DROP INDEX convert.idx_convert_survey_responses_tenant_submitted RESTRICT;
DROP INDEX convert.idx_experiment_exposures_tenant_exp_cover RESTRICT;
DROP INDEX convert.idx_experiments_live_tenant_surface_slot RESTRICT;
DROP INDEX convert.idx_promo_placements_enabled_tenant_kind RESTRICT;
DROP INDEX convert.idx_rulesets_enabled_tenant_key RESTRICT;

-- PostgreSQL drops local indexes and constraints that depend on a dropped
-- column even with RESTRICT. The legacy NOT NULLs are the last allowed dependents.
DO $dependencies$
DECLARE
  dependent text;
BEGIN
  SELECT pg_describe_object(d.classid, d.objid, d.objsubid) INTO dependent
    FROM pg_depend d
    JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
    JOIN pg_class r ON r.oid = a.attrelid
    LEFT JOIN pg_constraint c ON d.classid = 'pg_constraint'::regclass AND c.oid = d.objid
   WHERE d.refclassid = 'pg_class'::regclass AND r.relnamespace = 'convert'::regnamespace
     AND a.attname = 'tenant_id' AND NOT a.attisdropped
     AND NOT coalesce(c.contype = 'n' AND c.conrelid = r.oid, false)
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION '0027 contraction: unplanned tenant_id dependency %', dependent;
  END IF;
END
$dependencies$;

ALTER TABLE convert.blocks DROP COLUMN tenant_id RESTRICT;
ALTER TABLE convert.config_apply_receipts DROP COLUMN tenant_id RESTRICT;
ALTER TABLE convert.config_audit_log DROP COLUMN tenant_id RESTRICT;
ALTER TABLE convert.copurchase_edges DROP COLUMN tenant_id RESTRICT;
ALTER TABLE convert.copurchase_product_counts DROP COLUMN tenant_id RESTRICT;
ALTER TABLE convert.copurchase_variant_counts DROP COLUMN tenant_id RESTRICT;
ALTER TABLE convert.events_rollup_daily DROP COLUMN tenant_id RESTRICT;
ALTER TABLE convert.experiment_exposures DROP COLUMN tenant_id RESTRICT;
ALTER TABLE convert.experiment_exposures_rollup_daily DROP COLUMN tenant_id RESTRICT;
ALTER TABLE convert.experiments DROP COLUMN tenant_id RESTRICT;
ALTER TABLE convert.gdpr_redaction_audit DROP COLUMN tenant_id RESTRICT;
ALTER TABLE convert.host_connections DROP COLUMN tenant_id RESTRICT;
ALTER TABLE convert.hosted_survey_submissions DROP COLUMN tenant_id RESTRICT;
ALTER TABLE convert.installed_app_extensions DROP COLUMN tenant_id RESTRICT;
ALTER TABLE convert.landing_pages DROP COLUMN tenant_id RESTRICT;
ALTER TABLE convert.order_receipts DROP COLUMN tenant_id RESTRICT;
ALTER TABLE convert.post_purchase_changeset_ledger DROP COLUMN tenant_id RESTRICT;
ALTER TABLE convert.post_purchase_funnel_state DROP COLUMN tenant_id RESTRICT;
ALTER TABLE convert.promo_placements DROP COLUMN tenant_id RESTRICT;
ALTER TABLE convert.quizzes DROP COLUMN tenant_id RESTRICT;
ALTER TABLE convert.redacted_orders DROP COLUMN tenant_id RESTRICT;
ALTER TABLE convert.rulesets DROP COLUMN tenant_id RESTRICT;
ALTER TABLE convert.survey_impressions DROP COLUMN tenant_id RESTRICT;
ALTER TABLE convert.survey_questions DROP COLUMN tenant_id RESTRICT;
ALTER TABLE convert.survey_responses DROP COLUMN tenant_id RESTRICT;
ALTER TABLE convert.tenant_order_counters DROP COLUMN tenant_id RESTRICT;
ALTER TABLE convert.tenants DROP COLUMN tenant_id RESTRICT;

COMMENT ON TABLE convert.tenants IS 'Root tenant registry keyed by workspace UUID, with host binding, status, and snapshot revision.';
COMMENT ON TABLE convert.order_receipts IS 'Append-only ingested order line receipts keyed by (workspace_id, order_id) for attribution and co-purchase.';
COMMENT ON COLUMN convert.blocks.workspace_id IS 'Workspace UUID referencing convert.tenants(workspace_id).';
COMMENT ON COLUMN convert.config_apply_receipts.workspace_id IS 'Workspace UUID referencing convert.tenants(workspace_id).';
COMMENT ON COLUMN convert.config_audit_log.workspace_id IS 'Workspace UUID referencing convert.tenants(workspace_id).';
COMMENT ON COLUMN convert.copurchase_edges.workspace_id IS 'Workspace UUID referencing convert.tenants(workspace_id).';
COMMENT ON COLUMN convert.copurchase_product_counts.workspace_id IS 'Workspace UUID referencing convert.tenants(workspace_id).';
COMMENT ON COLUMN convert.copurchase_variant_counts.workspace_id IS 'Workspace UUID referencing convert.tenants(workspace_id).';
COMMENT ON COLUMN convert.events_rollup_daily.workspace_id IS 'Workspace UUID referencing convert.tenants(workspace_id).';
COMMENT ON COLUMN convert.experiment_exposures.workspace_id IS 'Workspace UUID referencing convert.tenants(workspace_id).';
COMMENT ON COLUMN convert.experiment_exposures_rollup_daily.workspace_id IS 'Workspace UUID referencing convert.tenants(workspace_id).';
COMMENT ON COLUMN convert.experiments.workspace_id IS 'Workspace UUID referencing convert.tenants(workspace_id).';
COMMENT ON COLUMN convert.gdpr_redaction_audit.workspace_id IS 'Workspace UUID referencing convert.tenants(workspace_id).';
COMMENT ON COLUMN convert.host_connections.workspace_id IS 'Workspace UUID referencing convert.tenants(workspace_id).';
COMMENT ON COLUMN convert.hosted_survey_submissions.workspace_id IS 'Workspace UUID referencing convert.tenants(workspace_id).';
COMMENT ON COLUMN convert.installed_app_extensions.workspace_id IS 'Workspace UUID referencing convert.tenants(workspace_id).';
COMMENT ON COLUMN convert.landing_pages.workspace_id IS 'Workspace UUID referencing convert.tenants(workspace_id).';
COMMENT ON COLUMN convert.order_receipts.workspace_id IS 'Workspace UUID referencing convert.tenants(workspace_id).';
COMMENT ON COLUMN convert.post_purchase_changeset_ledger.workspace_id IS 'Workspace UUID referencing convert.tenants(workspace_id).';
COMMENT ON COLUMN convert.post_purchase_funnel_state.workspace_id IS 'Workspace UUID referencing convert.tenants(workspace_id).';
COMMENT ON COLUMN convert.promo_placements.workspace_id IS 'Workspace UUID referencing convert.tenants(workspace_id).';
COMMENT ON COLUMN convert.quizzes.workspace_id IS 'Workspace UUID referencing convert.tenants(workspace_id).';
COMMENT ON COLUMN convert.redacted_orders.workspace_id IS 'Workspace UUID referencing convert.tenants(workspace_id).';
COMMENT ON COLUMN convert.rulesets.workspace_id IS 'Workspace UUID referencing convert.tenants(workspace_id).';
COMMENT ON COLUMN convert.survey_impressions.workspace_id IS 'Workspace UUID referencing convert.tenants(workspace_id).';
COMMENT ON COLUMN convert.survey_questions.workspace_id IS 'Workspace UUID referencing convert.tenants(workspace_id).';
COMMENT ON COLUMN convert.survey_responses.workspace_id IS 'Workspace UUID referencing convert.tenants(workspace_id).';
COMMENT ON COLUMN convert.tenant_order_counters.workspace_id IS 'Workspace UUID referencing convert.tenants(workspace_id).';
COMMENT ON COLUMN convert.tenants.workspace_id IS 'Stable workspace UUID. New workspaces default to UUIDv7.';

DO $postflight$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_attribute a JOIN pg_class r ON r.oid = a.attrelid
     WHERE r.relnamespace = 'convert'::regnamespace AND a.attname = 'tenant_id' AND NOT a.attisdropped
  ) OR EXISTS (
    SELECT 1 FROM pg_trigger t JOIN pg_class r ON r.oid = t.tgrelid
     WHERE r.relnamespace = 'convert'::regnamespace AND t.tgname = 'sync_tenant_workspace_id'
  ) OR to_regprocedure('convert.sync_tenant_workspace_id()') IS NOT NULL THEN
    RAISE EXCEPTION '0027 postflight: legacy identity bridge remains';
  END IF;

  IF (SELECT count(*) FROM pg_index i
        JOIN pg_class r ON r.oid = i.indrelid
        JOIN pg_attribute a ON a.attrelid = r.oid AND a.attnum = i.indkey[0]
       WHERE r.relnamespace = 'convert'::regnamespace AND a.attname = 'workspace_id'
         AND i.indisprimary AND i.indisvalid) <> 14
     OR (SELECT count(*) FROM pg_constraint
          WHERE contype = 'f' AND confrelid = 'convert.tenants'::regclass
            AND conindid = 'convert.tenants_workspace_id_key'::regclass
            AND connamespace = 'convert'::regnamespace AND convalidated AND conenforced) <> 26 THEN
    RAISE EXCEPTION '0027 postflight: workspace primary key or root FK manifest changed';
  END IF;
END
$postflight$;
