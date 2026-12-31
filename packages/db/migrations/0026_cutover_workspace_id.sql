-- Wave 3B Phase 2. Drain application transactions before 0023 and keep
-- traffic gated until this transaction commits and both client versions pass.
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

LOCK TABLE ONLY convert.tenants IN ACCESS EXCLUSIVE MODE;

-- The ledger proves which files ran. Verify that the live pre-cutover objects still
-- support both clients before changing any of them.
DO $preflight$
DECLARE
  expected record;
  service record;
  routine pg_proc%ROWTYPE;
  routine_owner pg_roles%ROWTYPE;
  migration_owner oid := (SELECT relowner FROM pg_class WHERE oid = 'convert.tenants'::regclass);
  caller oid;
  relation oid;
  constraint_name text;
  constraint_definition text;
  incompatible_index regclass;
  scope_helper oid := to_regprocedure('public.archway_tenant_id()');
  tenant_helper oid := to_regprocedure('convert.current_tenant_id()');
  sync_helper oid := to_regprocedure('convert.sync_tenant_workspace_id()');
  lock_helper oid := to_regprocedure('convert.lock_post_purchase_references(uuid,text[])');
  tenant_policy CONSTANT text := '(tenant_id = ( SELECT public.archway_tenant_id() AS archway_tenant_id))';
  definer_path CONSTANT text := 'search_path=pg_catalog, convert, pg_temp';
  invoker_path CONSTANT text := 'search_path=pg_catalog, pg_temp';
BEGIN
  IF NOT has_schema_privilege(current_user, 'convert', 'USAGE')
     OR NOT has_schema_privilege(current_user, 'convert', 'CREATE') THEN
    RAISE EXCEPTION '0026 preflight: migration role lacks USAGE or CREATE on schema convert'
      USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM pg_namespace n
      CROSS JOIN LATERAL aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a
     WHERE n.nspname = 'convert' AND a.grantee = 0 AND a.privilege_type = 'CREATE'
  ) THEN
    RAISE EXCEPTION '0026 preflight: PUBLIC can create in schema convert';
  END IF;

  FOR service IN SELECT unnest(ARRAY['convert_app', 'convert_shop_lookup', 'convert_workflow_worker']) AS name
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_roles r
       WHERE r.rolname = service.name AND NOT r.rolsuper AND NOT r.rolbypassrls
         AND has_schema_privilege(r.oid, 'convert', 'USAGE')
         AND NOT has_schema_privilege(r.oid, 'convert', 'CREATE')
         AND has_schema_privilege(r.oid, 'public', 'USAGE')
    ) THEN
      RAISE EXCEPTION '0026 preflight: invalid role or schema privileges for %', service.name;
    END IF;
  END LOOP;

  FOR expected IN SELECT * FROM (VALUES
    (scope_helper, 'public.archway_tenant_id()', 'plpgsql', 'uuid', '', 's', 'r', 'search_path=pg_catalog'),
    (tenant_helper, 'convert.current_tenant_id()', 'sql', 'uuid', '', 's', 'r', invoker_path),
    (sync_helper, 'convert.sync_tenant_workspace_id()', 'plpgsql', 'trigger', '', 'v', 'u', 'search_path=pg_catalog'),
    (lock_helper, 'convert.lock_post_purchase_references(uuid,text[])', 'sql', 'void',
      'p_tenant_id uuid, p_reference_ids text[]', 'v', 'u', definer_path)
  ) AS helpers(id, signature, language, result_type, arguments, volatility, parallel, path)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
       WHERE p.oid = expected.id AND p.proowner = migration_owner
         AND p.prokind = 'f' AND NOT p.prosecdef AND NOT p.proisstrict AND NOT p.proleakproof
         AND l.lanname = expected.language
         AND pg_get_function_result(p.oid) = expected.result_type
         AND pg_get_function_arguments(p.oid) = expected.arguments
         AND p.provolatile::text = expected.volatility AND p.proparallel::text = expected.parallel
         AND p.proconfig = ARRAY[expected.path]
    ) THEN
      RAISE EXCEPTION '0026 preflight: invalid helper %', expected.signature;
    END IF;
  END LOOP;

  IF EXISTS (
       SELECT 1 FROM pg_roles r
        WHERE r.rolname IN ('convert_app', 'convert_shop_lookup', 'convert_workflow_worker')
          AND NOT has_function_privilege(r.oid, scope_helper, 'EXECUTE')
     )
     OR NOT has_function_privilege('convert_app', tenant_helper, 'EXECUTE')
     OR NOT has_function_privilege('convert_app', sync_helper, 'EXECUTE')
     OR NOT has_function_privilege(current_user, scope_helper, 'EXECUTE')
     OR NOT has_schema_privilege(current_user, 'public', 'USAGE')
     OR EXISTS (
       SELECT 1 FROM pg_proc p
       CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
       WHERE p.oid = lock_helper AND a.grantee <> p.proowner AND a.privilege_type = 'EXECUTE'
     ) THEN
    RAISE EXCEPTION '0026 preflight: invalid scope, sync, or post-purchase lock helper privileges';
  END IF;

  FOR expected IN SELECT * FROM (VALUES
    ('convert.resolve_active_shopify_tenant(text)', 'p_shop_domain text', 'uuid',
      'convert_shop_lookup', 'convert_shop_lookup_owner', true),
    ('convert.is_shopify_shop_claimed_by_other_tenant(uuid,text)', 'p_tenant_id uuid, p_shop_domain text', 'boolean',
      'convert_app', 'convert_shop_lookup_owner', true),
    ('convert.redact_tenant_order_receipts(uuid)', 'p_tenant_id uuid', 'integer',
      'convert_app', NULL, false),
    ('convert.link_post_purchase_orders(uuid,text[],text[])',
      'p_tenant_id uuid, p_reference_ids text[], p_order_ids text[]', 'integer',
      'convert_app', NULL, false),
    ('convert.purge_expired_post_purchase_rows(timestamptz,integer)',
      'p_cutoff timestamp with time zone, p_batch_limit integer DEFAULT 1000',
      'TABLE(deleted_funnel_rows integer, deleted_ledger_rows integer, skipped boolean, has_more boolean)',
      'convert_workflow_worker', 'convert_retention_owner', true),
    ('convert.purge_expired_survey_answers(integer)', 'p_batch_limit integer DEFAULT 1000', 'integer',
      'convert_workflow_worker', 'convert_retention_owner', true),
    ('convert.redact_tenant_shop_data(uuid)', 'p_tenant_id uuid', 'integer',
      'convert_app', NULL, false),
    ('convert.redact_customer_orders(uuid,text[])', 'p_tenant_id uuid, p_order_ids text[]', 'integer',
      'convert_app', NULL, false),
    ('convert.mark_snapshot_changed()', '', 'trigger', NULL, NULL, false),
    ('convert.notify_snapshot_changed()', '', 'trigger', NULL, NULL, false),
    ('convert.sync_experiment_exposures_rollup_ins()', '', 'trigger', NULL, NULL, false),
    ('convert.sync_experiment_exposures_rollup_upd()', '', 'trigger', NULL, NULL, false),
    ('convert.sync_experiment_exposures_rollup_del()', '', 'trigger', NULL, NULL, false)
  ) AS routines(signature, arguments, result_type, executor, delegated_owner, bypass_policy)
  LOOP
    SELECT p.* INTO routine FROM pg_proc p WHERE p.oid = to_regprocedure(expected.signature);
    IF NOT FOUND OR routine.prokind <> 'f'
       OR routine.prolang <> (SELECT oid FROM pg_language WHERE lanname = 'plpgsql')
       OR pg_get_function_arguments(routine.oid) <> expected.arguments
       OR pg_get_function_result(routine.oid) <> expected.result_type
       OR routine.prosecdef <> (expected.executor IS NOT NULL)
       OR routine.provolatile <> (CASE WHEN expected.delegated_owner = 'convert_shop_lookup_owner'
                                      THEN 's'::"char" ELSE 'v'::"char" END)
       OR routine.proparallel <> 'u' OR routine.proisstrict OR routine.proleakproof
       OR routine.proconfig IS DISTINCT FROM
          (CASE WHEN expected.bypass_policy THEN ARRAY[definer_path, 'row_security=off']
               WHEN routine.prosecdef THEN ARRAY[definer_path]
               ELSE ARRAY[invoker_path] END) THEN
      RAISE EXCEPTION '0026 preflight: invalid function %', expected.signature;
    END IF;

    SELECT r.* INTO STRICT routine_owner FROM pg_roles r WHERE r.oid = routine.proowner;
    IF NOT (
      routine_owner.oid = migration_owner
      OR (routine_owner.rolname IS NOT DISTINCT FROM expected.delegated_owner
          AND NOT routine_owner.rolsuper
          AND (routine_owner.rolname <> 'convert_retention_owner' OR NOT routine_owner.rolcanlogin))
    ) OR (routine.prosecdef AND NOT (routine_owner.rolsuper OR routine_owner.rolbypassrls))
       OR NOT has_schema_privilege(routine_owner.oid, 'convert', 'USAGE') THEN
      RAISE EXCEPTION '0026 preflight: invalid owner % for %', routine_owner.rolname, expected.signature;
    END IF;

    IF NOT pg_has_role(current_user, routine_owner.oid, 'USAGE')
       AND (expected.delegated_owner IS NULL
            OR NOT pg_has_role(session_user, routine_owner.oid, 'SET')
            OR NOT pg_has_role(session_user, current_user, 'SET')
            OR (NOT has_schema_privilege(routine_owner.oid, 'convert', 'CREATE')
                AND NOT has_schema_privilege(current_user, 'convert', 'CREATE WITH GRANT OPTION'))) THEN
      RAISE EXCEPTION '0026 preflight: migration role cannot replace % owned by %',
        expected.signature, routine_owner.rolname USING ERRCODE = '42501';
    END IF;

    -- Triggers retain their 0024 default PUBLIC execution. Each definer has
    -- exactly one service grantee. Check effective privileges for inherited ACLs.
    caller := coalesce(to_regrole(expected.executor)::oid, 0);
    IF NOT EXISTS (
      SELECT 1 FROM aclexplode(coalesce(routine.proacl, acldefault('f', routine.proowner))) a
       WHERE a.grantee = caller AND a.privilege_type = 'EXECUTE'
    ) OR EXISTS (
      SELECT 1 FROM aclexplode(coalesce(routine.proacl, acldefault('f', routine.proowner))) a
       WHERE a.grantee <> routine.proowner AND (a.grantee <> caller OR a.is_grantable)
    ) OR EXISTS (
      SELECT 1 FROM pg_roles r
       WHERE r.rolname IN ('convert_app', 'convert_shop_lookup', 'convert_workflow_worker')
         AND has_function_privilege(r.oid, routine.oid, 'EXECUTE') <> (caller IN (0, r.oid))
    ) THEN
      RAISE EXCEPTION '0026 preflight: invalid EXECUTE grants for %', expected.signature;
    END IF;

    IF expected.executor = 'convert_app'
       AND (NOT has_function_privilege(routine_owner.oid, tenant_helper, 'EXECUTE')
            OR NOT has_function_privilege(routine_owner.oid, scope_helper, 'EXECUTE')
            OR NOT has_schema_privilege(routine_owner.oid, 'public', 'USAGE')) THEN
      RAISE EXCEPTION '0026 preflight: owner % cannot read scope for %', routine_owner.rolname, expected.signature;
    END IF;
    IF routine.proname IN ('link_post_purchase_orders', 'redact_customer_orders')
       AND NOT has_function_privilege(routine_owner.oid, lock_helper, 'EXECUTE') THEN
      RAISE EXCEPTION '0026 preflight: owner % cannot lock post-purchase references for %',
        routine_owner.rolname, expected.signature;
    END IF;

    FOR relation IN
      SELECT to_regclass(t.relation) FROM (VALUES
        ('convert_shop_lookup_owner', 'convert.tenants'),
        ('convert_shop_lookup_owner', 'convert.host_connections'),
        ('purge_expired_post_purchase_rows', 'convert.post_purchase_funnel_state'),
        ('purge_expired_post_purchase_rows', 'convert.post_purchase_changeset_ledger'),
        ('purge_expired_survey_answers', 'convert.survey_responses'),
        ('purge_expired_survey_answers', 'convert.survey_impressions'),
        ('purge_expired_survey_answers', 'convert.hosted_survey_submissions')
      ) AS t(consumer, relation)
      WHERE t.consumer IN (expected.delegated_owner, routine.proname::text)
    LOOP
      IF relation IS NULL OR NOT has_table_privilege(routine_owner.oid, relation, 'SELECT')
         OR (expected.delegated_owner = 'convert_retention_owner'
             AND NOT has_table_privilege(routine_owner.oid, relation, 'DELETE')) THEN
        RAISE EXCEPTION '0026 preflight: invalid table privileges for % on %', expected.signature, relation::regclass;
      END IF;
    END LOOP;
  END LOOP;

  FOR expected IN SELECT * FROM (VALUES
    ('blocks', 'blocks_tenant_isolation'),
    ('config_apply_receipts', 'tenant_isolation'),
    ('config_audit_log', 'config_audit_log_tenant_isolation'),
    ('copurchase_edges', 'copurchase_edges_tenant_isolation'),
    ('copurchase_product_counts', 'copurchase_product_counts_tenant_isolation'),
    ('copurchase_variant_counts', 'copurchase_variant_counts_tenant_isolation'),
    ('events_rollup_daily', 'events_rollup_daily_tenant_isolation'),
    ('experiment_exposures', 'experiment_exposures_tenant_isolation'),
    ('experiment_exposures_rollup_daily', 'tenant_isolation'),
    ('experiments', 'experiments_tenant_isolation'),
    ('gdpr_redaction_audit', 'tenant_isolation'),
    ('host_connections', 'host_connections_tenant_isolation'),
    ('hosted_survey_submissions', 'tenant_isolation'),
    ('installed_app_extensions', 'tenant_isolation'),
    ('landing_pages', 'landing_pages_tenant_isolation'),
    ('order_receipts', 'order_receipts_tenant_isolation'),
    ('post_purchase_changeset_ledger', 'tenant_isolation'),
    ('post_purchase_funnel_state', 'tenant_isolation'),
    ('promo_placements', 'promo_placements_tenant_isolation'),
    ('quizzes', 'tenant_isolation'),
    ('redacted_orders', 'tenant_isolation'),
    ('rulesets', 'rulesets_tenant_isolation'),
    ('survey_impressions', 'survey_impressions_tenant_isolation'),
    ('survey_questions', 'survey_questions_tenant_isolation'),
    ('survey_responses', 'survey_responses_tenant_isolation'),
    ('tenant_order_counters', 'tenant_isolation'),
    ('tenants', 'tenants_tenant_isolation')
  ) AS tables(table_name, policy_name) ORDER BY table_name
  LOOP
    relation := to_regclass(format('convert.%I', expected.table_name));
    IF relation IS NULL THEN
      RAISE EXCEPTION '0026 preflight: missing table convert.%', expected.table_name;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_class c
       WHERE c.oid = relation AND c.relkind = 'r' AND pg_has_role(current_user, c.relowner, 'USAGE')
    ) THEN
      RAISE EXCEPTION '0026 preflight: invalid relation or migration ownership on convert.%', expected.table_name;
    END IF;
    IF expected.table_name <> 'tenants' THEN
      EXECUTE format('LOCK TABLE ONLY convert.%I IN ACCESS EXCLUSIVE MODE', expected.table_name);
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_class c WHERE c.oid = relation AND c.relrowsecurity AND c.relforcerowsecurity
    ) OR (SELECT count(*) FROM pg_policy p WHERE p.polrelid = relation) <> 1
       OR NOT EXISTS (
         SELECT 1 FROM pg_policy p
          WHERE p.polrelid = relation AND p.polname = expected.policy_name
            AND p.polpermissive AND p.polcmd = '*' AND p.polroles = ARRAY[0::oid]
            AND pg_get_expr(p.polqual, relation) = tenant_policy
            AND pg_get_expr(p.polwithcheck, relation) = tenant_policy
       ) THEN
      RAISE EXCEPTION '0026 preflight: invalid RLS policy or flags on convert.%', expected.table_name;
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_trigger t WHERE t.tgrelid = relation AND t.tgname = 'sync_tenant_workspace_id'
        AND t.tgenabled = 'O' AND NOT t.tgisinternal AND t.tgfoid = sync_helper
        AND pg_get_triggerdef(t.oid) = format(
          'CREATE TRIGGER sync_tenant_workspace_id BEFORE INSERT OR UPDATE ON convert.%I FOR EACH ROW '
          'EXECUTE FUNCTION convert.sync_tenant_workspace_id()', expected.table_name
        )
    ) THEN
      RAISE EXCEPTION '0026 preflight: invalid sync trigger on convert.%', expected.table_name;
    END IF;

    IF (SELECT count(*) FROM pg_attribute a
        WHERE a.attrelid = relation AND a.attname IN ('tenant_id', 'workspace_id')
          AND NOT a.attisdropped AND a.atttypid = 'uuid'::regtype AND a.attnotnull
          AND NOT a.atthasdef AND a.attidentity = '' AND a.attgenerated = '') <> 2 THEN
      RAISE EXCEPTION '0026 preflight: invalid UUID columns on convert.%', expected.table_name;
    END IF;

    FOR constraint_name, constraint_definition IN
      SELECT expected.table_name || '_' || c.suffix, c.definition FROM (VALUES
        ('tenant_id_not_null', 'NOT NULL tenant_id'),
        ('workspace_id_not_null1', 'NOT NULL workspace_id'),
        ('workspace_id_eq_tenant_id', 'CHECK ((workspace_id = tenant_id))')
      ) AS c(suffix, definition)
      UNION ALL
      SELECT expected.table_name || '_' || scope_column || '_fkey',
        format('FOREIGN KEY (%I) REFERENCES convert.tenants(%I) ON DELETE %s',
          scope_column, scope_column,
          CASE WHEN expected.table_name IN ('config_audit_log', 'gdpr_redaction_audit')
               THEN 'RESTRICT' ELSE 'CASCADE' END)
       FROM unnest(ARRAY['tenant_id', 'workspace_id']) AS scope_column
      WHERE expected.table_name <> 'tenants'
      UNION ALL
      SELECT expected.table_name || '_tenant_id_' || resource_id || '_fkey',
        format('FOREIGN KEY (tenant_id, %I) REFERENCES convert.%I(tenant_id, %I) ON DELETE SET NULL (%I)',
          resource_id, parent_table, resource_id, resource_id)
      FROM (VALUES
        ('experiment_exposures', 'experiments', 'experiment_id'),
        ('survey_impressions', 'survey_questions', 'survey_id'),
        ('survey_responses', 'survey_questions', 'survey_id')
      ) AS composite(child_table, parent_table, resource_id)
      WHERE child_table = expected.table_name
    LOOP
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint c
         WHERE c.conrelid = relation AND c.conname = constraint_name AND c.convalidated AND c.conenforced
           AND pg_get_constraintdef(c.oid) = constraint_definition
      ) THEN
        RAISE EXCEPTION '0026 preflight: invalid constraint convert.%.%', expected.table_name, constraint_name;
      END IF;
    END LOOP;
  END LOOP;

  IF NOT has_table_privilege('convert_app', 'convert.redacted_orders', 'SELECT') THEN
    RAISE EXCEPTION '0026 preflight: convert_app lacks SELECT on convert.redacted_orders';
  END IF;

  -- The invoker guard probes the impression key with FOR KEY SHARE.
  IF EXISTS (
    SELECT 1 FROM unnest(ARRAY['workspace_id', 'survey_key', 'order_id']) AS key_column
     WHERE NOT pg_catalog.has_column_privilege('convert_app', 'convert.survey_impressions'::regclass, key_column, 'SELECT')
  ) THEN
    RAISE EXCEPTION '0026 preflight: convert_app lacks SELECT on convert.survey_impressions';
  END IF;
  IF NOT pg_catalog.has_any_column_privilege('convert_app', 'convert.survey_impressions'::regclass, 'UPDATE') THEN
    RAISE EXCEPTION '0026 preflight: convert_app lacks UPDATE on convert.survey_impressions';
  END IF;

  -- tgtype encodes row/statement timing and the firing events.
  FOR expected IN
    SELECT table_name, 'mark_snapshot_changed' AS trigger_name, 29 AS trigger_type,
      NULL::name AS old_table, NULL::name AS new_table, ARRAY[]::name[] AS update_columns
    FROM unnest(ARRAY['blocks', 'experiments', 'promo_placements', 'quizzes', 'rulesets', 'survey_questions']) AS table_name
    UNION ALL
    SELECT * FROM (VALUES
      ('tenants', 'notify_snapshot_changed', 25, NULL::name, NULL::name,
        ARRAY['status', 'config_version', 'snapshot_revision']::name[]),
      ('experiment_exposures', 'sync_experiment_exposures_rollup_ins', 4, NULL, 'new_rows', ARRAY[]::name[]),
      ('experiment_exposures', 'sync_experiment_exposures_rollup_upd', 16, 'old_rows', 'new_rows', ARRAY[]::name[]),
      ('experiment_exposures', 'sync_experiment_exposures_rollup_del', 8, 'old_rows', NULL, ARRAY[]::name[])
    ) AS triggers(table_name, trigger_name, trigger_type, old_table, new_table, update_columns)
  LOOP
    relation := to_regclass(format('convert.%I', expected.table_name));
    IF NOT EXISTS (
      SELECT 1 FROM pg_trigger t
       WHERE t.tgrelid = relation AND t.tgname = expected.trigger_name
         AND t.tgenabled = 'O' AND NOT t.tgisinternal
         AND t.tgtype = expected.trigger_type
         AND t.tgfoid = to_regprocedure(format('convert.%I()', expected.trigger_name))
         AND t.tgoldtable IS NOT DISTINCT FROM expected.old_table
         AND t.tgnewtable IS NOT DISTINCT FROM expected.new_table
         AND t.tgconstraint = 0 AND t.tgnargs = 0 AND t.tgqual IS NULL
         AND ARRAY(
           SELECT a.attname FROM unnest(t.tgattr) WITH ORDINALITY AS col(attnum, position)
             JOIN pg_attribute a ON a.attrelid = t.tgrelid AND a.attnum = col.attnum
            ORDER BY col.position
         ) = expected.update_columns
    ) THEN
      RAISE EXCEPTION '0026 preflight: invalid AFTER trigger % on convert.%', expected.trigger_name, expected.table_name;
    END IF;
  END LOOP;

  -- Include the legacy primary keys and unique constraints, the global shop
  -- claim, and every workspace key/lookup introduced by 0024.
  FOR expected IN
    WITH pairs(table_name, legacy_index, workspace_index, suffix, legacy_kind, workspace_kind) AS (VALUES
      ('blocks', 'blocks_tenant_id_key_key', 'uq_convert_blocks_workspace_key', ', key', 'u', 'unique'),
      ('config_apply_receipts', 'config_apply_receipts_pkey', 'uq_convert_config_apply_receipts_workspace_key', ', idempotency_key', 'p', 'unique'),
      ('copurchase_edges', 'copurchase_edges_pkey', 'uq_convert_copurchase_edges_workspace_pair', ', source_product_id, target_variant_id', 'p', 'unique'),
      ('copurchase_product_counts', 'copurchase_product_counts_pkey', 'uq_convert_copurchase_product_counts_workspace_prod', ', product_id', 'p', 'unique'),
      ('copurchase_variant_counts', 'copurchase_variant_counts_pkey', 'uq_convert_copurchase_variant_counts_workspace_var', ', variant_id', 'p', 'unique'),
      ('events_rollup_daily', 'events_rollup_daily_pkey', 'uq_convert_events_rollup_daily_workspace_bucket',
        ', rollup_date, surface, slot, block_key, experiment_key, variant_key, currency_code', 'p', 'unique'),
      ('experiment_exposures', 'experiment_exposures_tenant_id_experiment_key_subject_token_key',
        'uq_convert_exposures_workspace_exp_subject', ', experiment_key, subject_token_hash', 'u', 'unique'),
      ('experiment_exposures_rollup_daily', 'uq_convert_experiment_exposures_rollup_daily',
        'uq_convert_exp_exposures_rollup_daily_workspace',
        ', rollup_date, experiment_key, variant_key, currency_code, conversion_currency, unit_verified', 'nulls-not-distinct', 'nulls-not-distinct'),
      ('experiments', 'experiments_tenant_id_key_key', 'uq_convert_experiments_workspace_key', ', key', 'u', 'unique'),
      ('experiments', 'experiments_tenant_id_experiment_id_key', 'uq_convert_experiments_workspace_experiment_id', ', experiment_id', 'u', 'unique'),
      ('host_connections', 'host_connections_tenant_id_host_deployment_key', 'uq_convert_host_connections_workspace_host_dep', ', host, deployment', 'u', 'unique'),
      ('hosted_survey_submissions', 'hosted_survey_submissions_pkey', 'uq_convert_hosted_survey_submissions_workspace_jti', ', token_jti', 'p', 'unique'),
      ('installed_app_extensions', 'installed_app_extensions_pkey', 'uq_convert_installed_app_extensions_workspace_slug', ', app_slug', 'p', 'unique'),
      ('landing_pages', 'landing_pages_tenant_id_key_key', 'uq_convert_landing_pages_workspace_key', ', key', 'u', 'unique'),
      ('landing_pages', 'landing_pages_tenant_id_slug_key', 'uq_convert_landing_pages_workspace_slug', ', slug', 'deferred', 'deferred'),
      ('order_receipts', 'order_receipts_pkey', 'uq_convert_order_receipts_workspace_order', ', order_id', 'p', 'unique'),
      ('post_purchase_changeset_ledger', 'post_purchase_changeset_ledger_pkey', 'uq_convert_pp_ledger_workspace_key',
        ', reference_id, funnel_key, step_key', 'p', 'unique'),
      ('post_purchase_funnel_state', 'post_purchase_funnel_state_pkey', 'uq_convert_pp_funnel_workspace_ref', ', reference_id', 'p', 'unique'),
      ('promo_placements', 'promo_placements_tenant_id_key_key', 'uq_convert_promo_placements_workspace_key', ', key', 'u', 'unique'),
      ('quizzes', 'quizzes_pkey', 'uq_convert_quizzes_workspace_key', ', key', 'p', 'unique'),
      ('redacted_orders', 'redacted_orders_pkey', 'uq_convert_redacted_orders_workspace_hash', ', order_id_hash', 'p', 'unique'),
      ('rulesets', 'rulesets_tenant_id_key_key', 'uq_convert_rulesets_workspace_key', ', key', 'u', 'unique'),
      ('survey_impressions', 'survey_impressions_tenant_id_survey_key_order_id_key',
        'uq_convert_survey_impressions_workspace_key_order', ', survey_key, order_id', 'u', 'unique'),
      ('survey_questions', 'survey_questions_tenant_id_key_key', 'uq_convert_survey_questions_workspace_key', ', key', 'u', 'unique'),
      ('survey_questions', 'survey_questions_tenant_id_survey_id_key', 'uq_convert_survey_questions_workspace_survey_id', ', survey_id', 'u', 'unique'),
      ('survey_responses', 'survey_responses_tenant_id_survey_key_order_id_key',
        'uq_convert_survey_responses_workspace_key_order', ', survey_key, order_id', 'u', 'unique'),
      ('tenant_order_counters', 'tenant_order_counters_pkey', 'uq_convert_tenant_order_counters_workspace', '', 'p', 'unique'),
      ('tenants', 'tenants_pkey', 'tenants_workspace_id_key', '', 'p', 'u')
    )
    SELECT table_name, legacy_index AS index_name, 'tenant_id' || suffix AS keys, legacy_kind AS kind, '' AS predicate FROM pairs
    UNION ALL
    SELECT table_name, workspace_index, 'workspace_id' || suffix, workspace_kind, '' FROM pairs
    UNION ALL
    SELECT * FROM (VALUES
      ('blocks', 'blocks_pkey', 'block_id', 'p', ''),
      ('config_audit_log', 'config_audit_log_pkey', 'audit_id', 'p', ''),
      ('config_audit_log', 'idx_convert_config_audit_workspace_applied', 'workspace_id, applied_at DESC', 'lookup', ''),
      ('experiment_exposures', 'experiment_exposures_pkey', 'exposure_id', 'p', ''),
      ('experiments', 'experiments_pkey', 'experiment_id', 'p', ''),
      ('gdpr_redaction_audit', 'gdpr_redaction_audit_pkey', 'redaction_id', 'p', ''),
      ('gdpr_redaction_audit', 'idx_convert_gdpr_redaction_audit_workspace', 'workspace_id, redacted_at DESC', 'lookup', ''),
      ('host_connections', 'host_connections_pkey', 'connection_id', 'p', ''),
      ('host_connections', 'uq_convert_host_connections_shopify_active_shop',
        E'lower(btrim(shop_domain, '' \t\n\r\f\x0B''::text))', 'unique',
        ' WHERE ((host = ''shopify''::text) AND (status = ''active''::text) AND (shop_domain IS NOT NULL))'),
      ('landing_pages', 'landing_pages_pkey', 'landing_page_id', 'p', ''),
      ('promo_placements', 'promo_placements_pkey', 'promo_id', 'p', ''),
      ('rulesets', 'rulesets_pkey', 'ruleset_id', 'p', ''),
      ('survey_impressions', 'survey_impressions_pkey', 'impression_id', 'p', ''),
      ('survey_questions', 'survey_questions_pkey', 'survey_id', 'p', ''),
      ('survey_responses', 'survey_responses_pkey', 'response_id', 'p', ''),
      ('tenants', 'tenants_tenant_key_key', 'tenant_key', 'u', '')
    ) AS other_keys(table_name, index_name, keys, kind, predicate)
    ORDER BY table_name, index_name
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
        LEFT JOIN pg_constraint c ON c.conindid = i.indexrelid AND c.conrelid = i.indrelid AND c.contype IN ('p', 'u')
       WHERE ic.relnamespace = 'convert'::regnamespace AND ic.relname = expected.index_name
         AND i.indrelid = to_regclass(format('convert.%I', expected.table_name))
         AND i.indisvalid AND i.indisready AND i.indislive
         AND i.indisunique = (expected.kind <> 'lookup')
         AND i.indisprimary = (expected.kind = 'p')
         AND i.indimmediate = (expected.kind <> 'deferred')
         AND i.indnullsnotdistinct = (expected.kind = 'nulls-not-distinct')
         AND pg_get_indexdef(i.indexrelid) = format('CREATE %sINDEX %I ON convert.%I USING btree (%s)%s%s',
           CASE WHEN expected.kind <> 'lookup' THEN 'UNIQUE ' ELSE '' END, expected.index_name, expected.table_name, expected.keys,
           CASE WHEN expected.kind = 'nulls-not-distinct' THEN ' NULLS NOT DISTINCT' ELSE '' END, expected.predicate)
         AND CASE
           WHEN expected.kind IN ('unique', 'lookup') THEN c.oid IS NULL
           ELSE c.conname = expected.index_name AND c.convalidated AND c.conenforced
             AND c.contype = CASE WHEN expected.kind = 'p' THEN 'p'::"char" ELSE 'u'::"char" END
             AND c.condeferrable = (expected.kind = 'deferred')
             AND c.condeferred = (expected.kind = 'deferred')
         END
    ) THEN
      RAISE EXCEPTION '0026 preflight: invalid index convert.%', expected.index_name;
    END IF;

    -- Column-list inference considers every matching unique key. Key order and
    -- INCLUDE columns do not distinguish an extra index from the expected key.
    -- The post-purchase ledger also uses targetless ON CONFLICT DO NOTHING.
    IF expected.kind NOT IN ('lookup', 'deferred') THEN
      SELECT i.indexrelid::regclass INTO incompatible_index
        FROM pg_index key
        JOIN pg_index i ON i.indrelid = key.indrelid AND i.indexrelid <> key.indexrelid
        LEFT JOIN pg_constraint c ON c.conindid = i.indexrelid AND c.conrelid = i.indrelid AND c.contype IN ('p', 'u', 'x')
       WHERE key.indexrelid = to_regclass(format('convert.%I', expected.index_name))
         AND ((expected.table_name = 'post_purchase_changeset_ledger' AND (i.indisunique OR i.indisexclusion))
              OR (i.indisunique
                  AND i.indkey[0:i.indnkeyatts - 1] @> key.indkey[0:key.indnkeyatts - 1]
                  AND i.indkey[0:i.indnkeyatts - 1] <@ key.indkey[0:key.indnkeyatts - 1]
                  AND pg_get_expr(i.indexprs, i.indrelid) IS NOT DISTINCT FROM pg_get_expr(key.indexprs, key.indrelid)))
         AND (NOT i.indimmediate OR NOT i.indisvalid OR NOT i.indisready OR NOT i.indislive
              OR c.condeferrable OR c.condeferred)
       ORDER BY i.indexrelid
       LIMIT 1;
      IF FOUND THEN
        RAISE EXCEPTION '0026 preflight: incompatible unique arbiter % on convert.%', incompatible_index, expected.table_name;
      END IF;
    END IF;
  END LOOP;
END
$preflight$;

-- The earlier migrations can delegate lookup and retention ownership or keep
-- it on a managed BYPASSRLS migrator. Preserve the actual owner and ACL.
DO $replace$
DECLARE
  routine record;
  migration_role name := current_user;
  owner_role name;
  switch_role boolean;
  grant_create boolean;
BEGIN
  FOR routine IN SELECT * FROM (VALUES
    ('convert.resolve_active_shopify_tenant(text)', $definition$
CREATE OR REPLACE FUNCTION convert.resolve_active_shopify_tenant(p_shop_domain pg_catalog.text)
RETURNS pg_catalog.uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, convert, pg_temp
SET row_security = off
AS $$
DECLARE
  v_domain pg_catalog.text := pg_catalog.lower(pg_catalog.btrim(coalesce(p_shop_domain, ''), E' \t\n\r\f\x0B'));
  v_tenant_id pg_catalog.uuid;
BEGIN
  IF v_domain = '' THEN
    RETURN NULL;
  END IF;
  WITH matched AS (
    SELECT t.workspace_id
      FROM convert.host_connections hc
      JOIN convert.tenants t
        ON t.workspace_id = hc.workspace_id
       AND t.host = hc.host
       AND t.deployment = hc.deployment
     WHERE hc.host = 'shopify'
       AND hc.status = 'active'
       AND hc.shop_domain IS NOT NULL
       AND pg_catalog.lower(pg_catalog.btrim(hc.shop_domain, E' \t\n\r\f\x0B')) = v_domain
       AND t.host = 'shopify'
       AND t.status = 'active'
     LIMIT 2
  )
  SELECT CASE WHEN count(*) = 1 THEN (pg_catalog.array_agg(workspace_id))[1] ELSE NULL END
    INTO v_tenant_id
    FROM matched;
  RETURN v_tenant_id;
END
$$
$definition$),
    ('convert.is_shopify_shop_claimed_by_other_tenant(uuid,text)', $definition$
CREATE OR REPLACE FUNCTION convert.is_shopify_shop_claimed_by_other_tenant(
  p_tenant_id pg_catalog.uuid,
  p_shop_domain pg_catalog.text
)
RETURNS pg_catalog.bool
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, convert, pg_temp
SET row_security = off
AS $$
DECLARE
  v_domain pg_catalog.text := pg_catalog.lower(pg_catalog.btrim(coalesce(p_shop_domain, ''), E' \t\n\r\f\x0B'));
BEGIN
  IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM convert.current_tenant_id() THEN
    RAISE EXCEPTION 'is_shopify_shop_claimed_by_other_tenant: tenant does not match the current tenant scope'
      USING ERRCODE = '42501';
  END IF;
  IF v_domain = '' THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1
      FROM convert.host_connections hc
      JOIN convert.tenants t
        ON t.workspace_id = hc.workspace_id
       AND t.host = hc.host
       AND t.deployment = hc.deployment
     WHERE hc.host = 'shopify'
       AND hc.status = 'active'
       AND hc.shop_domain IS NOT NULL
       AND pg_catalog.lower(pg_catalog.btrim(hc.shop_domain, E' \t\n\r\f\x0B')) = v_domain
       AND t.host = 'shopify'
       AND t.status = 'active'
       AND t.workspace_id <> p_tenant_id
  );
END
$$
$definition$),
    ('convert.purge_expired_post_purchase_rows(timestamptz,integer)', $definition$
CREATE OR REPLACE FUNCTION convert.purge_expired_post_purchase_rows(
  p_cutoff pg_catalog.timestamptz,
  p_batch_limit pg_catalog.int4 DEFAULT 1000
)
RETURNS TABLE (
  deleted_funnel_rows pg_catalog.int4,
  deleted_ledger_rows pg_catalog.int4,
  skipped pg_catalog.bool,
  has_more pg_catalog.bool
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, convert, pg_temp
SET row_security = off
AS $$
DECLARE
  v_tenants pg_catalog.uuid[] := '{}';
  v_references pg_catalog.text[] := '{}';
  v_funnel_rows pg_catalog.int4 := 0;
  v_ledger_rows pg_catalog.int4 := 0;
  v_funnel pg_catalog.int4;
  v_ledger pg_catalog.int4;
  v_has_more pg_catalog.bool := false;
  v_skipped_busy pg_catalog.bool := false;
  v_locked_tenants pg_catalog.uuid[] := '{}';
  v_busy_tenants pg_catalog.uuid[] := '{}';
  v_deleted_funnel pg_catalog.int4 := 0;
  v_deleted_ledger pg_catalog.int4 := 0;
  c record;
BEGIN
  IF p_cutoff IS NULL OR p_cutoff > pg_catalog.now() - pg_catalog.make_interval(hours => 24) THEN
    RAISE EXCEPTION 'purge_expired_post_purchase_rows: the cutoff must be at least 24 hours in the past'
      USING ERRCODE = '22023';
  END IF;
  IF p_batch_limit IS NULL OR p_batch_limit < 1 OR p_batch_limit > 10000 THEN
    RAISE EXCEPTION 'purge_expired_post_purchase_rows: the batch limit must be between 1 and 10000'
      USING ERRCODE = '22023';
  END IF;
  IF NOT pg_catalog.pg_try_advisory_xact_lock(7918450319) THEN
    RETURN QUERY SELECT 0::pg_catalog.int4, 0::pg_catalog.int4, true, false;
    RETURN;
  END IF;

  FOR c IN
    SELECT e.workspace_id, e.reference_id
      FROM (SELECT x.workspace_id, x.reference_id FROM convert.post_purchase_funnel_state x
             WHERE x.updated_at < p_cutoff
            UNION
            SELECT x.workspace_id, x.reference_id FROM convert.post_purchase_changeset_ledger x
             WHERE x.signed_at < p_cutoff) e
     CROSS JOIN LATERAL (
       SELECT pg_catalog.min(x.updated_at) AS oldest,
              coalesce(pg_catalog.bool_or(x.updated_at >= p_cutoff), false) AS recent
         FROM convert.post_purchase_funnel_state x
        WHERE x.workspace_id = e.workspace_id AND x.reference_id = e.reference_id) f
     CROSS JOIN LATERAL (
       SELECT pg_catalog.min(x.signed_at) AS oldest,
              coalesce(pg_catalog.bool_or(x.signed_at >= p_cutoff), false) AS recent
         FROM convert.post_purchase_changeset_ledger x
        WHERE x.workspace_id = e.workspace_id AND x.reference_id = e.reference_id) l
     WHERE NOT f.recent AND NOT l.recent
     ORDER BY LEAST(f.oldest, l.oldest), e.workspace_id, e.reference_id
  LOOP
    IF c.workspace_id = ANY (v_busy_tenants) THEN
      v_skipped_busy := true;
      CONTINUE;
    END IF;
    IF c.workspace_id <> ALL (v_locked_tenants) THEN
      IF NOT pg_catalog.pg_try_advisory_xact_lock_shared(
               pg_catalog.hashtextextended('convert.post_purchase_tenant:' || c.workspace_id::pg_catalog.text, 0)) THEN
        v_busy_tenants := v_busy_tenants || c.workspace_id;
        v_skipped_busy := true;
        CONTINUE;
      END IF;
      v_locked_tenants := v_locked_tenants || c.workspace_id;
    END IF;
    IF NOT pg_catalog.pg_try_advisory_xact_lock(
             pg_catalog.hashtextextended(c.workspace_id::pg_catalog.text || ':' || c.reference_id, 0)) THEN
      v_skipped_busy := true;
      CONTINUE;
    END IF;
    -- A fresh snapshot, taken under the lock: a step committed after the scan keeps the purchase.
    CONTINUE WHEN EXISTS (SELECT 1 FROM convert.post_purchase_funnel_state x
                           WHERE x.workspace_id = c.workspace_id AND x.reference_id = c.reference_id
                             AND x.updated_at >= p_cutoff)
               OR EXISTS (SELECT 1 FROM convert.post_purchase_changeset_ledger x
                           WHERE x.workspace_id = c.workspace_id AND x.reference_id = c.reference_id
                             AND x.signed_at >= p_cutoff);
    SELECT pg_catalog.count(*)::pg_catalog.int4 INTO v_funnel FROM convert.post_purchase_funnel_state x
     WHERE x.workspace_id = c.workspace_id AND x.reference_id = c.reference_id;
    SELECT pg_catalog.count(*)::pg_catalog.int4 INTO v_ledger FROM convert.post_purchase_changeset_ledger x
     WHERE x.workspace_id = c.workspace_id AND x.reference_id = c.reference_id;
    CONTINUE WHEN v_funnel + v_ledger = 0;
    IF pg_catalog.cardinality(v_references) > 0
       AND (v_funnel_rows + v_funnel > p_batch_limit OR v_ledger_rows + v_ledger > p_batch_limit) THEN
      v_has_more := true;
      EXIT;
    END IF;
    v_tenants := v_tenants || c.workspace_id;
    v_references := v_references || c.reference_id;
    v_funnel_rows := v_funnel_rows + v_funnel;
    v_ledger_rows := v_ledger_rows + v_ledger;
  END LOOP;

  IF pg_catalog.cardinality(v_references) > 0 THEN
    DELETE FROM convert.post_purchase_changeset_ledger l
     USING ROWS FROM (pg_catalog.unnest(v_tenants), pg_catalog.unnest(v_references))
           AS d(workspace_id, reference_id)
     WHERE l.workspace_id = d.workspace_id AND l.reference_id = d.reference_id;
    GET DIAGNOSTICS v_deleted_ledger = ROW_COUNT;
    DELETE FROM convert.post_purchase_funnel_state f
     USING ROWS FROM (pg_catalog.unnest(v_tenants), pg_catalog.unnest(v_references))
           AS d(workspace_id, reference_id)
     WHERE f.workspace_id = d.workspace_id AND f.reference_id = d.reference_id;
    GET DIAGNOSTICS v_deleted_funnel = ROW_COUNT;
  END IF;

  RETURN QUERY SELECT v_deleted_funnel, v_deleted_ledger, false, v_has_more OR v_skipped_busy;
END
$$
$definition$),
    ('convert.purge_expired_survey_answers(integer)', $definition$
CREATE OR REPLACE FUNCTION convert.purge_expired_survey_answers(p_batch_limit pg_catalog.int4 DEFAULT 1000)
RETURNS pg_catalog.int4
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, convert, pg_temp
SET row_security = off
AS $$
DECLARE
  v_cutoff CONSTANT pg_catalog.timestamptz := pg_catalog.now() - pg_catalog.make_interval(months => 13);
  v_count pg_catalog.int4;
  v_total pg_catalog.int4 := 0;
BEGIN
  IF p_batch_limit IS NULL OR p_batch_limit < 1 OR p_batch_limit > 10000 THEN
    RAISE EXCEPTION 'purge_expired_survey_answers: the batch limit must be between 1 and 10000'
      USING ERRCODE = '22023';
  END IF;

  DELETE FROM convert.survey_responses WHERE response_id IN (
    SELECT response_id FROM convert.survey_responses WHERE submitted_at < v_cutoff
     ORDER BY submitted_at LIMIT p_batch_limit);
  GET DIAGNOSTICS v_total = ROW_COUNT;

  DELETE FROM convert.survey_impressions WHERE impression_id IN (
    SELECT impression_id FROM convert.survey_impressions WHERE impressed_at < v_cutoff
     ORDER BY impressed_at LIMIT p_batch_limit);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  DELETE FROM convert.hosted_survey_submissions WHERE (workspace_id, token_jti) IN (
    SELECT workspace_id, token_jti FROM convert.hosted_survey_submissions WHERE created_at < v_cutoff
     ORDER BY created_at LIMIT p_batch_limit);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_total + v_count;
END
$$
$definition$)
  ) AS definitions(signature, ddl)
  LOOP
    SELECT pg_catalog.pg_get_userbyid(p.proowner) INTO STRICT owner_role
    FROM pg_catalog.pg_proc p
    WHERE p.oid = routine.signature::pg_catalog.regprocedure;

    switch_role := NOT pg_catalog.pg_has_role(migration_role, owner_role, 'USAGE');
    grant_create := switch_role AND NOT pg_catalog.has_schema_privilege(owner_role, 'convert', 'CREATE');
    IF switch_role THEN
      IF NOT pg_catalog.pg_has_role(session_user, owner_role, 'SET') THEN
        RAISE EXCEPTION '0026: migration role cannot replace % owned by %', routine.signature, owner_role
          USING ERRCODE = '42501';
      END IF;
      IF grant_create THEN
        EXECUTE pg_catalog.format('GRANT CREATE ON SCHEMA convert TO %I', owner_role);
      END IF;
      EXECUTE pg_catalog.format('SET LOCAL ROLE %I', owner_role);
    END IF;

    EXECUTE routine.ddl;

    IF switch_role THEN
      EXECUTE pg_catalog.format('SET LOCAL ROLE %I', migration_role);
      IF grant_create THEN
        EXECUTE pg_catalog.format('REVOKE CREATE ON SCHEMA convert FROM %I', owner_role);
      END IF;
    END IF;
  END LOOP;
END
$replace$;

CREATE OR REPLACE FUNCTION convert.redact_tenant_order_receipts(p_tenant_id pg_catalog.uuid)
RETURNS pg_catalog.int4
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, convert, pg_temp AS $$
DECLARE
  deleted_count pg_catalog.int4;
BEGIN
  IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM convert.current_tenant_id() THEN
    RAISE EXCEPTION 'redact_tenant_order_receipts: tenant does not match the current tenant scope'
      USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM convert.tenants WHERE workspace_id = p_tenant_id AND status = 'uninstalled';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'redact_tenant_order_receipts: tenant is not uninstalled'
      USING ERRCODE = '42501';
  END IF;
  DELETE FROM convert.order_receipts WHERE workspace_id = p_tenant_id;
  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  INSERT INTO convert.gdpr_redaction_audit (workspace_id, deleted_receipt_count)
  VALUES (p_tenant_id, deleted_count);
  RETURN deleted_count;
END
$$;

CREATE OR REPLACE FUNCTION convert.link_post_purchase_orders(
  p_tenant_id pg_catalog.uuid,
  p_reference_ids pg_catalog.text[],
  p_order_ids pg_catalog.text[]
)
RETURNS pg_catalog.int4
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, convert, pg_temp AS $$
DECLARE
  v_count pg_catalog.int4;
  v_total pg_catalog.int4 := 0;
BEGIN
  IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM convert.current_tenant_id() THEN
    RAISE EXCEPTION 'link_post_purchase_orders: tenant does not match the current tenant scope'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(pg_catalog.cardinality(p_reference_ids), 0) <> coalesce(pg_catalog.cardinality(p_order_ids), 0) THEN
    RAISE EXCEPTION 'link_post_purchase_orders: one order id per reference'
      USING ERRCODE = '22023';
  END IF;
  IF coalesce(pg_catalog.cardinality(p_reference_ids), 0) = 0 THEN
    RETURN 0;
  END IF;
  -- Level 1, then level 2, then level 3 of the lock order above.
  PERFORM 1 FROM convert.tenants WHERE workspace_id = p_tenant_id FOR KEY SHARE;
  PERFORM pg_catalog.pg_advisory_xact_lock_shared(
    pg_catalog.hashtextextended('convert.post_purchase_tenant:' || p_tenant_id::pg_catalog.text, 0));
  PERFORM convert.lock_post_purchase_references(p_tenant_id, p_reference_ids);
  -- One order per reference: the first non-blank pair wins, so a repeated token never links two orders at once.
  UPDATE convert.post_purchase_changeset_ledger l
     SET order_id = k.order_id
    FROM (SELECT DISTINCT ON (u.reference_id) u.reference_id, pg_catalog.btrim(u.order_id, E' \t\n\r\f\x0B') AS order_id
            FROM unnest(p_reference_ids, p_order_ids) WITH ORDINALITY AS u(reference_id, order_id, n)
           WHERE pg_catalog.btrim(u.reference_id, E' \t\n\r\f\x0B') <> '' AND pg_catalog.btrim(u.order_id, E' \t\n\r\f\x0B') <> ''
           ORDER BY u.reference_id, u.n) k
   WHERE l.workspace_id = p_tenant_id AND l.reference_id = k.reference_id
     AND (l.order_id IS NULL OR pg_catalog.btrim(l.order_id, E' \t\n\r\f\x0B') = '');
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;
  UPDATE convert.post_purchase_funnel_state f
     SET order_id = k.order_id, updated_at = pg_catalog.now()
    FROM (SELECT DISTINCT ON (u.reference_id) u.reference_id, pg_catalog.btrim(u.order_id, E' \t\n\r\f\x0B') AS order_id
            FROM unnest(p_reference_ids, p_order_ids) WITH ORDINALITY AS u(reference_id, order_id, n)
           WHERE pg_catalog.btrim(u.reference_id, E' \t\n\r\f\x0B') <> '' AND pg_catalog.btrim(u.order_id, E' \t\n\r\f\x0B') <> ''
           ORDER BY u.reference_id, u.n) k
   WHERE f.workspace_id = p_tenant_id AND f.reference_id = k.reference_id
     AND (f.order_id IS NULL OR pg_catalog.btrim(f.order_id, E' \t\n\r\f\x0B') = '');
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;
  RETURN v_total;
END
$$;

CREATE OR REPLACE FUNCTION convert.redact_tenant_shop_data(p_tenant_id pg_catalog.uuid)
RETURNS pg_catalog.int4
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, convert, pg_temp AS $$
DECLARE
  v_count pg_catalog.int4;
  v_total pg_catalog.int4 := 0;
BEGIN
  IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM convert.current_tenant_id() THEN
    RAISE EXCEPTION 'redact_tenant_shop_data: tenant does not match the current tenant scope'
      USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM convert.tenants WHERE workspace_id = p_tenant_id AND status = 'uninstalled';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'redact_tenant_shop_data: tenant is not uninstalled'
      USING ERRCODE = '42501';
  END IF;
  DELETE FROM convert.config_apply_receipts WHERE workspace_id = p_tenant_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;
  DELETE FROM convert.redacted_orders WHERE workspace_id = p_tenant_id;
  IF pg_catalog.to_regclass('public.workflow_runs') IS NOT NULL THEN
    DELETE FROM public.workflow_runs WHERE workspace_id = p_tenant_id::pg_catalog.text;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    v_total := v_total + v_count;
  END IF;
  UPDATE convert.config_audit_log
     SET actor = 'redacted', profile_digest = 'redacted', summary_json = '{"redacted": true}'::pg_catalog.jsonb
   WHERE workspace_id = p_tenant_id
     AND (actor IS DISTINCT FROM 'redacted'
          OR profile_digest IS DISTINCT FROM 'redacted'
          OR summary_json IS DISTINCT FROM '{"redacted": true}'::pg_catalog.jsonb);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;
  RETURN v_total;
END
$$;

CREATE OR REPLACE FUNCTION convert.redact_customer_orders(
  p_tenant_id pg_catalog.uuid,
  p_order_ids pg_catalog.text[]
)
RETURNS pg_catalog.int4
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, convert, pg_temp AS $$
DECLARE
  v_order_ids pg_catalog.text[];
  v_references pg_catalog.text[];
  v_tokens pg_catalog.text[];
  v_locked pg_catalog.text[];
  v_count pg_catalog.int4;
  v_receipts pg_catalog.int4;
  v_total pg_catalog.int4 := 0;
BEGIN
  IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM convert.current_tenant_id() THEN
    RAISE EXCEPTION 'redact_customer_orders: tenant does not match the current tenant scope'
      USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM convert.tenants WHERE workspace_id = p_tenant_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'redact_customer_orders: unknown tenant'
      USING ERRCODE = '42501';
  END IF;
  IF coalesce(pg_catalog.cardinality(p_order_ids), 0) > 1000 THEN
    RAISE EXCEPTION 'redact_customer_orders: at most 1000 order ids per call'
      USING ERRCODE = '22023';
  END IF;
  SELECT pg_catalog.array_agg(DISTINCT o.id)
    INTO v_order_ids
    FROM pg_catalog.unnest(p_order_ids) AS o(id)
   WHERE o.id IS NOT NULL AND pg_catalog.btrim(o.id, E' \t\n\r\f\x0B') <> '';
  IF v_order_ids IS NULL THEN
    RETURN 0;
  END IF;

  -- Level 2, before the co-purchase lock and any row lock: shop/redact deletes the same rows under its exclusive one.
  PERFORM pg_catalog.pg_advisory_xact_lock_shared(
    pg_catalog.hashtextextended('convert.post_purchase_tenant:' || p_tenant_id::pg_catalog.text, 0));

  -- The co-purchase lock order ingestion, rebuilds and metric refreshes take (packages/host/src/copurchase.ts).
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('convert.copurchase:' || p_tenant_id::pg_catalog.text, 0));

  -- Record opaque SHA-256 exclusion digests for both raw and canonical Shopify GID forms before erasing rows.
  INSERT INTO convert.redacted_orders (workspace_id, order_id_hash)
  SELECT p_tenant_id,
         pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(k.key, 'UTF8')), 'hex')
    FROM (
      SELECT o.id AS key
        FROM pg_catalog.unnest(v_order_ids) AS o(id)
      UNION
      SELECT 'gid://shopify/Order/' || o.id AS key
        FROM pg_catalog.unnest(v_order_ids) AS o(id)
       WHERE o.id ~ '^[1-9][0-9]{0,19}$'
      UNION
      SELECT pg_catalog.substr(o.id, 21) AS key
        FROM pg_catalog.unnest(v_order_ids) AS o(id)
       WHERE o.id ~ '^gid://shopify/Order/[1-9][0-9]{0,19}$'
    ) k
  ON CONFLICT (workspace_id, order_id_hash) DO NOTHING;

  DELETE FROM convert.survey_responses
   WHERE workspace_id = p_tenant_id AND order_id = ANY (v_order_ids);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;
  DELETE FROM convert.survey_impressions
   WHERE workspace_id = p_tenant_id AND order_id = ANY (v_order_ids);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;
  DELETE FROM convert.hosted_survey_submissions
   WHERE workspace_id = p_tenant_id AND order_id = ANY (v_order_ids);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;
  -- Match the exposure lock order used by renders and attribution to avoid deadlocks.
  WITH locked AS MATERIALIZED (
    SELECT exposure_id
      FROM convert.experiment_exposures
     WHERE workspace_id = p_tenant_id AND order_id = ANY (v_order_ids)
     ORDER BY experiment_key COLLATE "C", subject_token_hash COLLATE "C"
     FOR UPDATE
  )
  DELETE FROM convert.experiment_exposures AS e
   USING locked
   WHERE e.workspace_id = p_tenant_id AND e.exposure_id = locked.exposure_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  v_locked := '{}';
  LOOP
    SELECT pg_catalog.array_agg(DISTINCT t.token)
      INTO v_tokens
      FROM convert.order_receipts r
     CROSS JOIN LATERAL (VALUES (r.checkout_token), (r.order_token)) AS t(token)
     WHERE r.workspace_id = p_tenant_id AND r.order_id = ANY (v_order_ids) AND t.token IS NOT NULL;
    SELECT pg_catalog.array_agg(DISTINCT m.id)
      INTO v_references
      FROM (
        SELECT o.id FROM pg_catalog.unnest(v_order_ids) AS o(id)
        UNION ALL
        SELECT t.id FROM pg_catalog.unnest(coalesce(v_tokens, '{}')) AS t(id)
        UNION ALL
        SELECT l.reference_id FROM convert.post_purchase_changeset_ledger l
         WHERE l.workspace_id = p_tenant_id AND l.order_id = ANY (v_order_ids)
        UNION ALL
        SELECT f.reference_id FROM convert.post_purchase_funnel_state f
         WHERE f.workspace_id = p_tenant_id AND f.order_id = ANY (v_order_ids)
      ) m(id);
    EXIT WHEN v_references <@ v_locked;
    PERFORM convert.lock_post_purchase_references(p_tenant_id, v_references);
    v_locked := v_locked || v_references;
  END LOOP;

  DELETE FROM convert.order_receipts
   WHERE workspace_id = p_tenant_id AND order_id = ANY (v_order_ids);
  GET DIAGNOSTICS v_receipts = ROW_COUNT;
  v_total := v_total + v_receipts;

  -- Ledger rows first, then funnel rows, the order every post-purchase writer and the retention purge use.
  DELETE FROM convert.post_purchase_changeset_ledger
   WHERE workspace_id = p_tenant_id AND reference_id = ANY (v_references);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;
  DELETE FROM convert.post_purchase_funnel_state
   WHERE workspace_id = p_tenant_id AND reference_id = ANY (v_references);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  IF v_receipts > 0 THEN
    INSERT INTO convert.tenant_order_counters AS c
      (workspace_id, order_count, next_copurchase_refresh_at_order, copurchase_rebuild_required)
    SELECT p_tenant_id, n, n + 1, true
      FROM (SELECT pg_catalog.count(*) AS n FROM convert.order_receipts WHERE workspace_id = p_tenant_id) remaining
    ON CONFLICT (workspace_id) DO UPDATE
       SET order_count = excluded.order_count,
           next_copurchase_refresh_at_order = excluded.next_copurchase_refresh_at_order,
           copurchase_rebuild_required = true,
           updated_at = pg_catalog.now();
    DELETE FROM convert.copurchase_edges WHERE workspace_id = p_tenant_id;
    DELETE FROM convert.copurchase_product_counts WHERE workspace_id = p_tenant_id;
    DELETE FROM convert.copurchase_variant_counts WHERE workspace_id = p_tenant_id;
  END IF;

  INSERT INTO convert.gdpr_redaction_audit (workspace_id, deleted_receipt_count, redaction_kind)
  VALUES (p_tenant_id, v_receipts, 'customer');
  RETURN v_total;
END
$$;

CREATE OR REPLACE FUNCTION convert.mark_snapshot_changed() RETURNS pg_catalog.trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  revision pg_catalog.int8 := pg_catalog.pg_current_xact_id()::pg_catalog.text::pg_catalog.int8;
BEGIN
  IF TG_OP <> 'DELETE' THEN
    UPDATE convert.tenants SET snapshot_revision = revision
      WHERE workspace_id = NEW.workspace_id AND snapshot_revision <> revision;
  END IF;
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND OLD.workspace_id <> NEW.workspace_id) THEN
    UPDATE convert.tenants SET snapshot_revision = revision
      WHERE workspace_id = OLD.workspace_id AND snapshot_revision <> revision;
  END IF;
  RETURN NULL;
END
$$;

CREATE OR REPLACE FUNCTION convert.notify_snapshot_changed() RETURNS pg_catalog.trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM pg_catalog.pg_notify('convert_snapshot_changed', OLD.workspace_id::pg_catalog.text);
  ELSE
    PERFORM pg_catalog.pg_notify('convert_snapshot_changed', NEW.workspace_id::pg_catalog.text);
  END IF;
  RETURN NULL;
END
$$;

CREATE OR REPLACE FUNCTION convert.sync_experiment_exposures_rollup_ins() RETURNS pg_catalog.trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_key_count pg_catalog.int8 := 0;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM new_rows) THEN
    RETURN NULL;
  END IF;

  SELECT pg_catalog.count(*) INTO v_key_count
  FROM (
    SELECT DISTINCT
      e.workspace_id,
      e.experiment_key,
      pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date AS cohort_date
    FROM new_rows e
  ) d;

  IF v_key_count > 64 THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        'convert.rollup_tenant:' || pg_catalog.lower(t.workspace_id::pg_catalog.text),
        0::pg_catalog.int8
      )
    )
    FROM (SELECT DISTINCT e.workspace_id FROM new_rows e ORDER BY e.workspace_id) t;
  ELSE
    PERFORM pg_catalog.pg_advisory_xact_lock_shared(
      pg_catalog.hashtextextended(
        'convert.rollup_tenant:' || pg_catalog.lower(t.workspace_id::pg_catalog.text),
        0::pg_catalog.int8
      )
    )
    FROM (SELECT DISTINCT e.workspace_id FROM new_rows e ORDER BY e.workspace_id) t;

    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        'convert.rollup:' || pg_catalog.lower(d.workspace_id::pg_catalog.text) || ':' || d.experiment_key || ':' || d.cohort_day,
        0::pg_catalog.int8
      )
    )
    FROM (
      SELECT k.workspace_id, k.experiment_key, k.cohort_day
      FROM (
        SELECT DISTINCT
          e.workspace_id,
          e.experiment_key,
          pg_catalog.to_char(pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date, 'YYYY-MM-DD') AS cohort_day
        FROM new_rows e
      ) k
      ORDER BY k.workspace_id, k.experiment_key COLLATE "C", k.cohort_day
    ) d;
  END IF;

  INSERT INTO convert.experiment_exposures_rollup_daily (
    workspace_id, rollup_date, experiment_key, variant_key, currency_code, conversion_currency,
    unit_verified, exposures, orders, revenue_cents, sum_sq_revenue_cents
  )
  SELECT
    s.workspace_id,
    s.rollup_date,
    s.experiment_key,
    s.variant_key,
    s.currency_code,
    s.conversion_currency,
    s.unit_verified,
    s.exposures,
    s.orders,
    s.revenue_cents,
    s.sum_sq_revenue_cents
  FROM (
    SELECT
      e.workspace_id,
      pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date AS rollup_date,
      e.experiment_key,
      e.variant_key,
      e.currency_code,
      CASE WHEN e.converted_at IS NOT NULL
           THEN coalesce(e.attributed_currency_code, e.currency_code) END AS conversion_currency,
      CASE WHEN e.converted_at IS NOT NULL THEN e.monetary_unit_verified ELSE true END AS unit_verified,
      pg_catalog.count(*)::pg_catalog.int8 AS exposures,
      pg_catalog.count(e.converted_at)::pg_catalog.int8 AS orders,
      coalesce(
        pg_catalog.sum(e.attributed_revenue_cents) FILTER (WHERE e.converted_at IS NOT NULL),
        0
      )::pg_catalog.numeric AS revenue_cents,
      coalesce(
        pg_catalog.sum(
          e.attributed_revenue_cents::pg_catalog.numeric * e.attributed_revenue_cents::pg_catalog.numeric
        ) FILTER (WHERE e.converted_at IS NOT NULL),
        0
      )::pg_catalog.numeric AS sum_sq_revenue_cents
    FROM new_rows e
    GROUP BY 1, 2, 3, 4, 5, 6, 7
  ) s
  ORDER BY
    s.workspace_id,
    s.rollup_date,
    s.experiment_key COLLATE "C",
    s.variant_key COLLATE "C",
    s.currency_code COLLATE "C" NULLS FIRST,
    s.conversion_currency COLLATE "C" NULLS FIRST,
    s.unit_verified
  ON CONFLICT ON CONSTRAINT uq_convert_exp_exposures_rollup_daily_workspace
  DO UPDATE SET
    exposures = convert.experiment_exposures_rollup_daily.exposures + EXCLUDED.exposures,
    orders = convert.experiment_exposures_rollup_daily.orders + EXCLUDED.orders,
    revenue_cents = convert.experiment_exposures_rollup_daily.revenue_cents + EXCLUDED.revenue_cents,
    sum_sq_revenue_cents = convert.experiment_exposures_rollup_daily.sum_sq_revenue_cents + EXCLUDED.sum_sq_revenue_cents;
  RETURN NULL;
END
$$;

CREATE OR REPLACE FUNCTION convert.sync_experiment_exposures_rollup_upd() RETURNS pg_catalog.trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_has_deltas pg_catalog.bool := false;
  v_key_count  pg_catalog.int8 := 0;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM new_rows) THEN
    RETURN NULL;
  END IF;

  -- Skip advisory locking and rollup writes completely for updates that leave every rollup bucket unchanged (e.g. order_id-only backfills).
  SELECT EXISTS (
    SELECT 1
    FROM (
      SELECT
        e.workspace_id,
        pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date AS rollup_date,
        e.experiment_key,
        e.variant_key,
        e.currency_code,
        CASE WHEN e.converted_at IS NOT NULL
             THEN coalesce(e.attributed_currency_code, e.currency_code) END AS conversion_currency,
        CASE WHEN e.converted_at IS NOT NULL THEN e.monetary_unit_verified ELSE true END AS unit_verified,
        (-1)::pg_catalog.int8 AS d_exposures,
        (CASE WHEN e.converted_at IS NOT NULL THEN -1 ELSE 0 END)::pg_catalog.int8 AS d_orders,
        (CASE WHEN e.converted_at IS NOT NULL AND e.attributed_revenue_cents IS NOT NULL
              THEN -(e.attributed_revenue_cents::pg_catalog.numeric) ELSE 0::pg_catalog.numeric END) AS d_revenue,
        (CASE WHEN e.converted_at IS NOT NULL AND e.attributed_revenue_cents IS NOT NULL
              THEN -(e.attributed_revenue_cents::pg_catalog.numeric * e.attributed_revenue_cents::pg_catalog.numeric)
              ELSE 0::pg_catalog.numeric END) AS d_squares
      FROM old_rows e
      UNION ALL
      SELECT
        e.workspace_id,
        pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date AS rollup_date,
        e.experiment_key,
        e.variant_key,
        e.currency_code,
        CASE WHEN e.converted_at IS NOT NULL
             THEN coalesce(e.attributed_currency_code, e.currency_code) END AS conversion_currency,
        CASE WHEN e.converted_at IS NOT NULL THEN e.monetary_unit_verified ELSE true END AS unit_verified,
        1::pg_catalog.int8 AS d_exposures,
        (CASE WHEN e.converted_at IS NOT NULL THEN 1 ELSE 0 END)::pg_catalog.int8 AS d_orders,
        (CASE WHEN e.converted_at IS NOT NULL AND e.attributed_revenue_cents IS NOT NULL
              THEN e.attributed_revenue_cents::pg_catalog.numeric ELSE 0::pg_catalog.numeric END) AS d_revenue,
        (CASE WHEN e.converted_at IS NOT NULL AND e.attributed_revenue_cents IS NOT NULL
              THEN e.attributed_revenue_cents::pg_catalog.numeric * e.attributed_revenue_cents::pg_catalog.numeric
              ELSE 0::pg_catalog.numeric END) AS d_squares
      FROM new_rows e
    ) s
    GROUP BY
      s.workspace_id,
      s.rollup_date,
      s.experiment_key,
      s.variant_key,
      s.currency_code,
      s.conversion_currency,
      s.unit_verified
    HAVING pg_catalog.sum(d_exposures) <> 0
        OR pg_catalog.sum(d_orders) <> 0
        OR pg_catalog.sum(d_revenue) <> 0
        OR pg_catalog.sum(d_squares) <> 0
  ) INTO v_has_deltas;

  IF NOT v_has_deltas THEN
    RETURN NULL;
  END IF;

  SELECT pg_catalog.count(*) INTO v_key_count
  FROM (
    SELECT e.workspace_id, e.experiment_key, pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date AS cohort_date
    FROM old_rows e
    UNION
    SELECT e.workspace_id, e.experiment_key, pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date AS cohort_date
    FROM new_rows e
  ) d;

  IF v_key_count > 64 THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        'convert.rollup_tenant:' || pg_catalog.lower(t.workspace_id::pg_catalog.text),
        0::pg_catalog.int8
      )
    )
    FROM (
      SELECT k.workspace_id
      FROM (SELECT e.workspace_id FROM old_rows e UNION SELECT e.workspace_id FROM new_rows e) k
      ORDER BY k.workspace_id
    ) t;
  ELSE
    PERFORM pg_catalog.pg_advisory_xact_lock_shared(
      pg_catalog.hashtextextended(
        'convert.rollup_tenant:' || pg_catalog.lower(t.workspace_id::pg_catalog.text),
        0::pg_catalog.int8
      )
    )
    FROM (
      SELECT k.workspace_id
      FROM (SELECT e.workspace_id FROM old_rows e UNION SELECT e.workspace_id FROM new_rows e) k
      ORDER BY k.workspace_id
    ) t;

    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        'convert.rollup:' || pg_catalog.lower(d.workspace_id::pg_catalog.text) || ':' || d.experiment_key || ':' || d.cohort_day,
        0::pg_catalog.int8
      )
    )
    FROM (
      SELECT k.workspace_id, k.experiment_key, k.cohort_day
      FROM (
        SELECT
          e.workspace_id,
          e.experiment_key,
          pg_catalog.to_char(pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date, 'YYYY-MM-DD') AS cohort_day
        FROM old_rows e
        UNION
        SELECT
          e.workspace_id,
          e.experiment_key,
          pg_catalog.to_char(pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date, 'YYYY-MM-DD') AS cohort_day
        FROM new_rows e
      ) k
      ORDER BY k.workspace_id, k.experiment_key COLLATE "C", k.cohort_day
    ) d;
  END IF;

  -- Seed any new destination buckets missing from the rollup table so the sorted FOR UPDATE below locks all buckets uniformly.
  INSERT INTO convert.experiment_exposures_rollup_daily (
    workspace_id, rollup_date, experiment_key, variant_key, currency_code, conversion_currency,
    unit_verified, exposures, orders, revenue_cents, sum_sq_revenue_cents
  )
  SELECT
    s.workspace_id,
    s.rollup_date,
    s.experiment_key,
    s.variant_key,
    s.currency_code,
    s.conversion_currency,
    s.unit_verified,
    0::pg_catalog.int8,
    0::pg_catalog.int8,
    0::pg_catalog.numeric,
    0::pg_catalog.numeric
  FROM (
    SELECT DISTINCT
      e.workspace_id,
      pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date AS rollup_date,
      e.experiment_key,
      e.variant_key,
      e.currency_code,
      CASE WHEN e.converted_at IS NOT NULL
           THEN coalesce(e.attributed_currency_code, e.currency_code) END AS conversion_currency,
      CASE WHEN e.converted_at IS NOT NULL THEN e.monetary_unit_verified ELSE true END AS unit_verified
    FROM new_rows e
    WHERE NOT EXISTS (
      SELECT 1
        FROM convert.experiment_exposures_rollup_daily r
       WHERE r.workspace_id = e.workspace_id
         AND r.rollup_date = pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date
         AND r.experiment_key = e.experiment_key
         AND r.variant_key = e.variant_key
         AND r.currency_code IS NOT DISTINCT FROM e.currency_code
         AND r.conversion_currency IS NOT DISTINCT FROM (
           CASE WHEN e.converted_at IS NOT NULL
                THEN coalesce(e.attributed_currency_code, e.currency_code) END
         )
         AND r.unit_verified = (
           CASE WHEN e.converted_at IS NOT NULL THEN e.monetary_unit_verified ELSE true END
         )
    )
  ) s
  ORDER BY
    s.workspace_id,
    s.rollup_date,
    s.experiment_key COLLATE "C",
    s.variant_key COLLATE "C",
    s.currency_code COLLATE "C" NULLS FIRST,
    s.conversion_currency COLLATE "C" NULLS FIRST,
    s.unit_verified
  ON CONFLICT ON CONSTRAINT uq_convert_exp_exposures_rollup_daily_workspace DO NOTHING;

  WITH deltas AS (
    SELECT
      workspace_id, rollup_date, experiment_key, variant_key, currency_code, conversion_currency, unit_verified,
      pg_catalog.sum(d_exposures)::pg_catalog.int8 AS d_exposures,
      pg_catalog.sum(d_orders)::pg_catalog.int8 AS d_orders,
      pg_catalog.sum(d_revenue)::pg_catalog.numeric AS d_revenue,
      pg_catalog.sum(d_squares)::pg_catalog.numeric AS d_squares
    FROM (
      SELECT
        e.workspace_id,
        pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date AS rollup_date,
        e.experiment_key,
        e.variant_key,
        e.currency_code,
        CASE WHEN e.converted_at IS NOT NULL
             THEN coalesce(e.attributed_currency_code, e.currency_code) END AS conversion_currency,
        CASE WHEN e.converted_at IS NOT NULL THEN e.monetary_unit_verified ELSE true END AS unit_verified,
        (-1)::pg_catalog.int8 AS d_exposures,
        (CASE WHEN e.converted_at IS NOT NULL THEN -1 ELSE 0 END)::pg_catalog.int8 AS d_orders,
        (CASE WHEN e.converted_at IS NOT NULL AND e.attributed_revenue_cents IS NOT NULL
              THEN -(e.attributed_revenue_cents::pg_catalog.numeric) ELSE 0::pg_catalog.numeric END) AS d_revenue,
        (CASE WHEN e.converted_at IS NOT NULL AND e.attributed_revenue_cents IS NOT NULL
              THEN -(e.attributed_revenue_cents::pg_catalog.numeric * e.attributed_revenue_cents::pg_catalog.numeric)
              ELSE 0::pg_catalog.numeric END) AS d_squares
      FROM old_rows e
      UNION ALL
      SELECT
        e.workspace_id,
        pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date AS rollup_date,
        e.experiment_key,
        e.variant_key,
        e.currency_code,
        CASE WHEN e.converted_at IS NOT NULL
             THEN coalesce(e.attributed_currency_code, e.currency_code) END AS conversion_currency,
        CASE WHEN e.converted_at IS NOT NULL THEN e.monetary_unit_verified ELSE true END AS unit_verified,
        1::pg_catalog.int8 AS d_exposures,
        (CASE WHEN e.converted_at IS NOT NULL THEN 1 ELSE 0 END)::pg_catalog.int8 AS d_orders,
        (CASE WHEN e.converted_at IS NOT NULL AND e.attributed_revenue_cents IS NOT NULL
              THEN e.attributed_revenue_cents::pg_catalog.numeric ELSE 0::pg_catalog.numeric END) AS d_revenue,
        (CASE WHEN e.converted_at IS NOT NULL AND e.attributed_revenue_cents IS NOT NULL
              THEN e.attributed_revenue_cents::pg_catalog.numeric * e.attributed_revenue_cents::pg_catalog.numeric
              ELSE 0::pg_catalog.numeric END) AS d_squares
      FROM new_rows e
    ) s
    GROUP BY
      s.workspace_id,
      s.rollup_date,
      s.experiment_key,
      s.variant_key,
      s.currency_code,
      s.conversion_currency,
      s.unit_verified
    HAVING pg_catalog.sum(d_exposures) <> 0
        OR pg_catalog.sum(d_orders) <> 0
        OR pg_catalog.sum(d_revenue) <> 0
        OR pg_catalog.sum(d_squares) <> 0
  ), locked AS (
    SELECT
      r.workspace_id,
      r.rollup_date,
      r.experiment_key,
      r.variant_key,
      r.currency_code,
      r.conversion_currency,
      r.unit_verified,
      d.d_exposures,
      d.d_orders,
      d.d_revenue,
      d.d_squares
    FROM convert.experiment_exposures_rollup_daily r
    JOIN deltas d
      ON r.workspace_id = d.workspace_id
     AND r.rollup_date = d.rollup_date
     AND r.experiment_key = d.experiment_key
     AND r.variant_key = d.variant_key
     AND r.currency_code IS NOT DISTINCT FROM d.currency_code
     AND r.conversion_currency IS NOT DISTINCT FROM d.conversion_currency
     AND r.unit_verified = d.unit_verified
    ORDER BY
      r.workspace_id,
      r.rollup_date,
      r.experiment_key COLLATE "C",
      r.variant_key COLLATE "C",
      r.currency_code COLLATE "C" NULLS FIRST,
      r.conversion_currency COLLATE "C" NULLS FIRST,
      r.unit_verified
    FOR UPDATE OF r
  )
  UPDATE convert.experiment_exposures_rollup_daily r
     SET exposures = r.exposures + l.d_exposures,
         orders = r.orders + l.d_orders,
         revenue_cents = r.revenue_cents + l.d_revenue,
         sum_sq_revenue_cents = r.sum_sq_revenue_cents + l.d_squares
    FROM locked l
   WHERE r.workspace_id = l.workspace_id
     AND r.rollup_date = l.rollup_date
     AND r.experiment_key = l.experiment_key
     AND r.variant_key = l.variant_key
     AND r.currency_code IS NOT DISTINCT FROM l.currency_code
     AND r.conversion_currency IS NOT DISTINCT FROM l.conversion_currency
     AND r.unit_verified = l.unit_verified;

  RETURN NULL;
END
$$;

CREATE OR REPLACE FUNCTION convert.sync_experiment_exposures_rollup_del() RETURNS pg_catalog.trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_key_count pg_catalog.int8 := 0;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM old_rows) THEN
    RETURN NULL;
  END IF;

  SELECT pg_catalog.count(*) INTO v_key_count
  FROM (
    SELECT DISTINCT
      e.workspace_id,
      e.experiment_key,
      pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date AS cohort_date
    FROM old_rows e
  ) d;

  IF v_key_count > 64 THEN
    -- Bulk deletes (such as shop/redact spanning 10k+ experiment-days) acquire one exclusive tenant rollup lock
    -- instead of thousands of per-day advisory locks that could exhaust PostgreSQL's shared lock table (53200).
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        'convert.rollup_tenant:' || pg_catalog.lower(t.workspace_id::pg_catalog.text),
        0::pg_catalog.int8
      )
    )
    FROM (SELECT DISTINCT e.workspace_id FROM old_rows e ORDER BY e.workspace_id) t;
  ELSE
    PERFORM pg_catalog.pg_advisory_xact_lock_shared(
      pg_catalog.hashtextextended(
        'convert.rollup_tenant:' || pg_catalog.lower(t.workspace_id::pg_catalog.text),
        0::pg_catalog.int8
      )
    )
    FROM (SELECT DISTINCT e.workspace_id FROM old_rows e ORDER BY e.workspace_id) t;

    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        'convert.rollup:' || pg_catalog.lower(d.workspace_id::pg_catalog.text) || ':' || d.experiment_key || ':' || d.cohort_day,
        0::pg_catalog.int8
      )
    )
    FROM (
      SELECT k.workspace_id, k.experiment_key, k.cohort_day
      FROM (
        SELECT DISTINCT
          e.workspace_id,
          e.experiment_key,
          pg_catalog.to_char(pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date, 'YYYY-MM-DD') AS cohort_day
        FROM old_rows e
      ) k
      ORDER BY k.workspace_id, k.experiment_key COLLATE "C", k.cohort_day
    ) d;
  END IF;

  WITH deltas AS (
    SELECT
      e.workspace_id,
      pg_catalog.timezone('UTC', e.exposed_at)::pg_catalog.date AS rollup_date,
      e.experiment_key,
      e.variant_key,
      e.currency_code,
      CASE WHEN e.converted_at IS NOT NULL
           THEN coalesce(e.attributed_currency_code, e.currency_code) END AS conversion_currency,
      CASE WHEN e.converted_at IS NOT NULL THEN e.monetary_unit_verified ELSE true END AS unit_verified,
      pg_catalog.count(*)::pg_catalog.int8 AS d_exposures,
      pg_catalog.count(e.converted_at)::pg_catalog.int8 AS d_orders,
      coalesce(
        pg_catalog.sum(e.attributed_revenue_cents) FILTER (WHERE e.converted_at IS NOT NULL),
        0
      )::pg_catalog.numeric AS d_revenue,
      coalesce(
        pg_catalog.sum(
          e.attributed_revenue_cents::pg_catalog.numeric * e.attributed_revenue_cents::pg_catalog.numeric
        ) FILTER (WHERE e.converted_at IS NOT NULL),
        0
      )::pg_catalog.numeric AS d_squares
    FROM old_rows e
    GROUP BY 1, 2, 3, 4, 5, 6, 7
  ), locked AS (
    SELECT
      r.workspace_id,
      r.rollup_date,
      r.experiment_key,
      r.variant_key,
      r.currency_code,
      r.conversion_currency,
      r.unit_verified,
      d.d_exposures,
      d.d_orders,
      d.d_revenue,
      d.d_squares
    FROM convert.experiment_exposures_rollup_daily r
    JOIN deltas d
      ON r.workspace_id = d.workspace_id
     AND r.rollup_date = d.rollup_date
     AND r.experiment_key = d.experiment_key
     AND r.variant_key = d.variant_key
     AND r.currency_code IS NOT DISTINCT FROM d.currency_code
     AND r.conversion_currency IS NOT DISTINCT FROM d.conversion_currency
     AND r.unit_verified = d.unit_verified
    ORDER BY
      r.workspace_id,
      r.rollup_date,
      r.experiment_key COLLATE "C",
      r.variant_key COLLATE "C",
      r.currency_code COLLATE "C" NULLS FIRST,
      r.conversion_currency COLLATE "C" NULLS FIRST,
      r.unit_verified
    FOR UPDATE OF r
  )
  UPDATE convert.experiment_exposures_rollup_daily r
     SET exposures = r.exposures - l.d_exposures,
         orders = r.orders - l.d_orders,
         revenue_cents = r.revenue_cents - l.d_revenue,
         sum_sq_revenue_cents = r.sum_sq_revenue_cents - l.d_squares
    FROM locked l
   WHERE r.workspace_id = l.workspace_id
     AND r.rollup_date = l.rollup_date
     AND r.experiment_key = l.experiment_key
     AND r.variant_key = l.variant_key
     AND r.currency_code IS NOT DISTINCT FROM l.currency_code
     AND r.conversion_currency IS NOT DISTINCT FROM l.conversion_currency
     AND r.unit_verified = l.unit_verified;

  RETURN NULL;
END
$$;

-- Keep the existing policy identities, roles and commands.

ALTER POLICY blocks_tenant_isolation ON convert.blocks
  USING (workspace_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (workspace_id = (SELECT public.archway_tenant_id()));

ALTER POLICY tenant_isolation ON convert.config_apply_receipts
  USING (workspace_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (workspace_id = (SELECT public.archway_tenant_id()));

ALTER POLICY config_audit_log_tenant_isolation ON convert.config_audit_log
  USING (workspace_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (workspace_id = (SELECT public.archway_tenant_id()));

ALTER POLICY copurchase_edges_tenant_isolation ON convert.copurchase_edges
  USING (workspace_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (workspace_id = (SELECT public.archway_tenant_id()));

ALTER POLICY copurchase_product_counts_tenant_isolation ON convert.copurchase_product_counts
  USING (workspace_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (workspace_id = (SELECT public.archway_tenant_id()));

ALTER POLICY copurchase_variant_counts_tenant_isolation ON convert.copurchase_variant_counts
  USING (workspace_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (workspace_id = (SELECT public.archway_tenant_id()));

ALTER POLICY events_rollup_daily_tenant_isolation ON convert.events_rollup_daily
  USING (workspace_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (workspace_id = (SELECT public.archway_tenant_id()));

ALTER POLICY experiment_exposures_tenant_isolation ON convert.experiment_exposures
  USING (workspace_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (workspace_id = (SELECT public.archway_tenant_id()));

ALTER POLICY tenant_isolation ON convert.experiment_exposures_rollup_daily
  USING (workspace_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (workspace_id = (SELECT public.archway_tenant_id()));

ALTER POLICY experiments_tenant_isolation ON convert.experiments
  USING (workspace_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (workspace_id = (SELECT public.archway_tenant_id()));

ALTER POLICY tenant_isolation ON convert.gdpr_redaction_audit
  USING (workspace_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (workspace_id = (SELECT public.archway_tenant_id()));

ALTER POLICY host_connections_tenant_isolation ON convert.host_connections
  USING (workspace_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (workspace_id = (SELECT public.archway_tenant_id()));

ALTER POLICY tenant_isolation ON convert.hosted_survey_submissions
  USING (workspace_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (workspace_id = (SELECT public.archway_tenant_id()));

ALTER POLICY tenant_isolation ON convert.installed_app_extensions
  USING (workspace_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (workspace_id = (SELECT public.archway_tenant_id()));

ALTER POLICY landing_pages_tenant_isolation ON convert.landing_pages
  USING (workspace_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (workspace_id = (SELECT public.archway_tenant_id()));

ALTER POLICY order_receipts_tenant_isolation ON convert.order_receipts
  USING (workspace_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (workspace_id = (SELECT public.archway_tenant_id()));

ALTER POLICY tenant_isolation ON convert.post_purchase_changeset_ledger
  USING (workspace_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (workspace_id = (SELECT public.archway_tenant_id()));

ALTER POLICY tenant_isolation ON convert.post_purchase_funnel_state
  USING (workspace_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (workspace_id = (SELECT public.archway_tenant_id()));

ALTER POLICY promo_placements_tenant_isolation ON convert.promo_placements
  USING (workspace_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (workspace_id = (SELECT public.archway_tenant_id()));

ALTER POLICY tenant_isolation ON convert.quizzes
  USING (workspace_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (workspace_id = (SELECT public.archway_tenant_id()));

ALTER POLICY tenant_isolation ON convert.redacted_orders
  USING (workspace_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (workspace_id = (SELECT public.archway_tenant_id()));

ALTER POLICY rulesets_tenant_isolation ON convert.rulesets
  USING (workspace_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (workspace_id = (SELECT public.archway_tenant_id()));

ALTER POLICY survey_impressions_tenant_isolation ON convert.survey_impressions
  USING (workspace_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (workspace_id = (SELECT public.archway_tenant_id()));

ALTER POLICY survey_questions_tenant_isolation ON convert.survey_questions
  USING (workspace_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (workspace_id = (SELECT public.archway_tenant_id()));

ALTER POLICY survey_responses_tenant_isolation ON convert.survey_responses
  USING (workspace_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (workspace_id = (SELECT public.archway_tenant_id()));

ALTER POLICY tenant_isolation ON convert.tenant_order_counters
  USING (workspace_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (workspace_id = (SELECT public.archway_tenant_id()));

ALTER POLICY tenants_tenant_isolation ON convert.tenants
  USING (workspace_id = (SELECT public.archway_tenant_id()))
  WITH CHECK (workspace_id = (SELECT public.archway_tenant_id()));

-- The legacy references remain live throughout the mixed-writer window.

ALTER TABLE convert.experiment_exposures
  ADD CONSTRAINT experiment_exposures_workspace_id_experiment_id_fkey
  FOREIGN KEY (workspace_id, experiment_id) REFERENCES convert.experiments(workspace_id, experiment_id)
  ON DELETE SET NULL (experiment_id) NOT VALID;
ALTER TABLE convert.experiment_exposures VALIDATE CONSTRAINT experiment_exposures_workspace_id_experiment_id_fkey;

ALTER TABLE convert.survey_impressions
  ADD CONSTRAINT survey_impressions_workspace_id_survey_id_fkey
  FOREIGN KEY (workspace_id, survey_id) REFERENCES convert.survey_questions(workspace_id, survey_id)
  ON DELETE SET NULL (survey_id) NOT VALID;
ALTER TABLE convert.survey_impressions VALIDATE CONSTRAINT survey_impressions_workspace_id_survey_id_fkey;

ALTER TABLE convert.survey_responses
  ADD CONSTRAINT survey_responses_workspace_id_survey_id_fkey
  FOREIGN KEY (workspace_id, survey_id) REFERENCES convert.survey_questions(workspace_id, survey_id)
  ON DELETE SET NULL (survey_id) NOT VALID;
ALTER TABLE convert.survey_responses VALIDATE CONSTRAINT survey_responses_workspace_id_survey_id_fkey;

-- Sync fills workspace_id before this trigger runs. Serialize first inserts
-- before either legacy or workspace ON CONFLICT arbitration. Impressions use
-- a namespaced bigint key per claim so unrelated checkout orders can overlap.
-- The other guarded tables use separate two-integer lock classes.
CREATE FUNCTION convert.guard_workspace_insert() RETURNS pg_catalog.trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
  IF NEW.workspace_id = public.archway_tenant_id() THEN
    IF TG_ARGV[0] = 'survey_impressions' THEN
      BEGIN
        PERFORM 1
          FROM convert.survey_impressions
         WHERE workspace_id = NEW.workspace_id
           AND survey_key = NEW.survey_key
           AND order_id = NEW.order_id
         FOR KEY SHARE NOWAIT;
        IF FOUND THEN
          RETURN NEW;
        END IF;
      EXCEPTION
        WHEN lock_not_available THEN
          -- A concurrent delete or key update holds the row lock. Serialize the claim below.
          NULL;
      END;
      PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
        'convert.survey_impressions:' ||
        pg_catalog.jsonb_build_array(NEW.workspace_id, NEW.survey_key, NEW.order_id)::pg_catalog.text, 0));
    ELSIF TG_ARGV[0] = '25002' THEN
      -- Both exposure writers visit experiments in "C" order. One guard per experiment
      -- lets unrelated promos proceed and keeps bulk lock usage independent of subject count.
      PERFORM pg_catalog.pg_advisory_xact_lock(
        TG_ARGV[0]::pg_catalog.int4,
        pg_catalog.hashtext(NEW.workspace_id::pg_catalog.text || ':' || NEW.experiment_key));
    ELSE
      PERFORM pg_catalog.pg_advisory_xact_lock(
        TG_ARGV[0]::pg_catalog.int4, pg_catalog.hashtext(NEW.workspace_id::pg_catalog.text));
    END IF;
  END IF;
  RETURN NEW;
END
$$;

REVOKE ALL ON FUNCTION convert.guard_workspace_insert() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION convert.guard_workspace_insert() TO convert_app;

CREATE TRIGGER zz_guard_workspace_insert
  BEFORE INSERT ON convert.tenants
  FOR EACH ROW EXECUTE FUNCTION convert.guard_workspace_insert('25001');

CREATE TRIGGER zz_guard_workspace_insert
  BEFORE INSERT ON convert.experiment_exposures
  FOR EACH ROW EXECUTE FUNCTION convert.guard_workspace_insert('25002');

CREATE TRIGGER zz_guard_workspace_insert
  BEFORE INSERT ON convert.survey_impressions
  FOR EACH ROW EXECUTE FUNCTION convert.guard_workspace_insert('survey_impressions');

CREATE TRIGGER zz_guard_workspace_insert
  BEFORE INSERT ON convert.survey_responses
  FOR EACH ROW EXECUTE FUNCTION convert.guard_workspace_insert('25004');

CREATE TRIGGER zz_guard_workspace_insert
  BEFORE INSERT ON convert.hosted_survey_submissions
  FOR EACH ROW EXECUTE FUNCTION convert.guard_workspace_insert('25005');

-- Loose holdout walks and index-only experiment-window aggregation.
CREATE INDEX idx_convert_exposures_workspace_holdout_variants
  ON convert.experiment_exposures (workspace_id, experiment_key, variant_key) WHERE is_holdout;

CREATE INDEX idx_experiment_exposures_workspace_exp_cover
  ON convert.experiment_exposures (workspace_id, experiment_id, exposed_at DESC)
  INCLUDE (variant_key, converted_at, attributed_revenue_cents, currency_code, experiment_key,
           attributed_currency_code, monetary_unit_verified);

-- Keep the selective access paths for scoped reads under workspace RLS.
CREATE INDEX idx_blocks_enabled_workspace_surface_slot
  ON convert.blocks (workspace_id, surface, slot, display_order, key)
  WHERE enabled;

CREATE INDEX idx_convert_copurchase_workspace_lookup
  ON convert.copurchase_edges (workspace_id, source_product_id, confidence DESC, cooccurrence_count DESC);

CREATE INDEX idx_convert_copurchase_workspace_target_variant
  ON convert.copurchase_edges (workspace_id, target_variant_id);

CREATE INDEX idx_convert_exposures_workspace_exposed
  ON convert.experiment_exposures (workspace_id, exposed_at DESC);

CREATE INDEX idx_convert_exposures_workspace_order
  ON convert.experiment_exposures (workspace_id, order_id)
  WHERE (order_id IS NOT NULL);

CREATE INDEX idx_convert_exposures_workspace_unconverted_cart_only
  ON convert.experiment_exposures (workspace_id, cart_token_hash)
  WHERE (converted_at IS NULL AND cart_token_hash IS NOT NULL);

CREATE INDEX idx_convert_hosted_survey_submissions_workspace_order
  ON convert.hosted_survey_submissions (workspace_id, order_id)
  WHERE (order_id IS NOT NULL);

CREATE INDEX idx_convert_order_receipts_workspace_checkout_token
  ON convert.order_receipts (workspace_id, checkout_token)
  WHERE (checkout_token IS NOT NULL);

CREATE INDEX idx_convert_order_receipts_workspace_order_token
  ON convert.order_receipts (workspace_id, order_token)
  WHERE (order_token IS NOT NULL);

CREATE INDEX idx_convert_pp_funnel_workspace_order
  ON convert.post_purchase_funnel_state (workspace_id, order_id)
  WHERE (order_id IS NOT NULL);

CREATE INDEX idx_convert_pp_funnel_workspace_updated
  ON convert.post_purchase_funnel_state (workspace_id, updated_at);

CREATE INDEX idx_convert_pp_ledger_workspace_order
  ON convert.post_purchase_changeset_ledger (workspace_id, order_id)
  WHERE (order_id IS NOT NULL);

CREATE INDEX idx_convert_pp_ledger_workspace_signed
  ON convert.post_purchase_changeset_ledger (workspace_id, signed_at);

CREATE INDEX idx_convert_survey_impressions_workspace_impressed
  ON convert.survey_impressions (workspace_id, impressed_at DESC);

CREATE INDEX idx_convert_survey_impressions_workspace_order
  ON convert.survey_impressions (workspace_id, order_id);

CREATE INDEX idx_convert_survey_responses_workspace_backfill
  ON convert.survey_responses (workspace_id, metafield_status, metafield_attempts, submitted_at)
  WHERE (metafield_status IN ('failed', 'pending'));

CREATE INDEX idx_convert_survey_responses_workspace_follow_up_backfill
  ON convert.survey_responses (workspace_id, follow_up_metafield_status, follow_up_metafield_attempts, follow_up_submitted_at)
  WHERE (follow_up_submitted_at IS NOT NULL AND follow_up_metafield_status IN ('failed', 'pending'));

CREATE INDEX idx_convert_survey_responses_workspace_order
  ON convert.survey_responses (workspace_id, order_id);

CREATE INDEX idx_convert_survey_responses_workspace_submitted
  ON convert.survey_responses (workspace_id, submitted_at DESC);
