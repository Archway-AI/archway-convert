-- Security wave S1: one active Shopify tenant per shop, pg_temp-proof functions, no TEMP for the app role,
-- and an append-only audit trail convert_app cannot erase through tenant deletion.

-- Fail loudly, never silently filtered by RLS, while checking every tenant's connections below.
SET LOCAL row_security = off;

-- C-2. A shop domain may be claimed by at most one active Shopify connection. Refuse to migrate over existing
-- duplicates so an operator resolves the conflict instead of the index build failing with a bare 23505.
DO $$
DECLARE
  v_duplicates pg_catalog.int8;
BEGIN
  SELECT count(*) INTO v_duplicates
    FROM (
      SELECT 1
        FROM convert.host_connections
       WHERE host = 'shopify' AND status = 'active' AND shop_domain IS NOT NULL
       GROUP BY lower(btrim(shop_domain, E' \t\n\r\f\x0B'))
      HAVING count(*) > 1
    ) d;
  IF v_duplicates > 0 THEN
    RAISE EXCEPTION '0013_security_wave_s1: % shop domain(s) are claimed by more than one active Shopify connection; resolve them before migrating', v_duplicates
      USING ERRCODE = '23505';
  END IF;
END
$$;

DROP INDEX IF EXISTS convert.idx_convert_host_connections_shopify_active_shop;
CREATE UNIQUE INDEX IF NOT EXISTS uq_convert_host_connections_shopify_active_shop
  ON convert.host_connections (lower(btrim(shop_domain, E' \t\n\r\f\x0B')))
  WHERE host = 'shopify' AND status = 'active' AND shop_domain IS NOT NULL;

-- C-3. Every function below names pg_temp LAST in search_path and schema-qualifies its types. An omitted pg_temp is
-- searched FIRST for relations and types, so a session holding TEMP could shadow text/uuid with a domain whose CHECK
-- runs its own code inside a SECURITY DEFINER call. `integer`/`bigint` are grammar keywords, so int4/int8 are named.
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
    SELECT t.tenant_id
      FROM convert.host_connections hc
      JOIN convert.tenants t
        ON t.tenant_id = hc.tenant_id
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
  SELECT CASE WHEN count(*) = 1 THEN (pg_catalog.array_agg(tenant_id))[1] ELSE NULL END
    INTO v_tenant_id
    FROM matched;
  RETURN v_tenant_id;
END
$$;

REVOKE ALL ON FUNCTION convert.resolve_active_shopify_tenant(pg_catalog.text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION convert.resolve_active_shopify_tenant(pg_catalog.text) TO convert_app;

CREATE OR REPLACE FUNCTION convert.current_tenant_id() RETURNS pg_catalog.uuid
LANGUAGE sql STABLE PARALLEL SAFE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
  SELECT NULLIF(pg_catalog.current_setting('app.current_tenant_id', true), '')::pg_catalog.uuid
$$;
GRANT EXECUTE ON FUNCTION convert.current_tenant_id() TO convert_app;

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
  PERFORM 1 FROM convert.tenants WHERE tenant_id = p_tenant_id AND status = 'uninstalled';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'redact_tenant_order_receipts: tenant is not uninstalled'
      USING ERRCODE = '42501';
  END IF;
  DELETE FROM convert.order_receipts WHERE tenant_id = p_tenant_id;
  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  INSERT INTO convert.gdpr_redaction_audit (tenant_id, deleted_receipt_count)
  VALUES (p_tenant_id, deleted_count);
  RETURN deleted_count;
END
$$;

REVOKE ALL ON FUNCTION convert.redact_tenant_order_receipts(pg_catalog.uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION convert.redact_tenant_order_receipts(pg_catalog.uuid) TO convert_app;

CREATE OR REPLACE FUNCTION convert.mark_snapshot_changed() RETURNS pg_catalog.trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  revision pg_catalog.int8 := pg_catalog.pg_current_xact_id()::pg_catalog.text::pg_catalog.int8;
BEGIN
  IF TG_OP <> 'DELETE' THEN
    UPDATE convert.tenants SET snapshot_revision = revision
      WHERE tenant_id = NEW.tenant_id AND snapshot_revision <> revision;
  END IF;
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND OLD.tenant_id <> NEW.tenant_id) THEN
    UPDATE convert.tenants SET snapshot_revision = revision
      WHERE tenant_id = OLD.tenant_id AND snapshot_revision <> revision;
  END IF;
  RETURN NULL;
END
$$;

-- C-3. No temporary objects at all for the app role, or for PUBLIC, in this database.
DO $$
BEGIN
  EXECUTE pg_catalog.format('REVOKE TEMP ON DATABASE %I FROM PUBLIC', pg_catalog.current_database());
  EXECUTE pg_catalog.format('REVOKE TEMP ON DATABASE %I FROM convert_app', pg_catalog.current_database());
END
$$;

-- H-9. convert_app never deletes a tenant, and a tenant with audit history cannot be deleted by cascade.
REVOKE DELETE ON convert.tenants FROM convert_app;

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT c.conrelid::pg_catalog.regclass AS tbl, c.conname
      FROM pg_catalog.pg_constraint c
     WHERE c.contype = 'f'
       AND c.confrelid = 'convert.tenants'::pg_catalog.regclass
       AND c.conrelid IN ('convert.config_audit_log'::pg_catalog.regclass,
                          'convert.gdpr_redaction_audit'::pg_catalog.regclass)
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE %s DROP CONSTRAINT %I', r.tbl, r.conname);
  END LOOP;
END
$$;

ALTER TABLE convert.config_audit_log
  ADD CONSTRAINT config_audit_log_tenant_id_fkey
  FOREIGN KEY (tenant_id) REFERENCES convert.tenants(tenant_id) ON DELETE RESTRICT;
ALTER TABLE convert.gdpr_redaction_audit
  ADD CONSTRAINT gdpr_redaction_audit_tenant_id_fkey
  FOREIGN KEY (tenant_id) REFERENCES convert.tenants(tenant_id) ON DELETE RESTRICT;
