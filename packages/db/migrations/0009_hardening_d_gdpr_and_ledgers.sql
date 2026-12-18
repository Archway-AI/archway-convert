-- Hardening PR D: audited GDPR receipt redaction and the post-purchase changeset one-time ledger.
-- Every new table enforces ENABLE + FORCE ROW LEVEL SECURITY with a strict tenant policy.

-- Audit trail of GDPR shop/redact receipt deletions. Written only by the SECURITY DEFINER function below.
CREATE TABLE IF NOT EXISTS convert.gdpr_redaction_audit (
  redaction_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID NOT NULL REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE,
  deleted_receipt_count INTEGER NOT NULL CHECK (deleted_receipt_count >= 0),
  redacted_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE convert.gdpr_redaction_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE convert.gdpr_redaction_audit FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON convert.gdpr_redaction_audit;
CREATE POLICY tenant_isolation ON convert.gdpr_redaction_audit
  USING (tenant_id = convert.current_tenant_id())
  WITH CHECK (tenant_id = convert.current_tenant_id());

GRANT SELECT ON convert.gdpr_redaction_audit TO convert_app;
REVOKE INSERT, UPDATE, DELETE ON convert.gdpr_redaction_audit FROM convert_app;

-- convert_app still cannot DELETE or UPDATE convert.order_receipts (migration 0002). This function is the only
-- path: it runs as the table owner, is bound to the caller's own tenant, and only for an uninstalled tenant.
CREATE OR REPLACE FUNCTION convert.redact_tenant_order_receipts(p_tenant_id uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, convert AS $$
DECLARE
  deleted_count integer;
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

REVOKE ALL ON FUNCTION convert.redact_tenant_order_receipts(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION convert.redact_tenant_order_receipts(uuid) TO convert_app;

-- One-time ledger for /v1/post-purchase/sign-changeset: a (reference, funnel, step) is signed at most once.
CREATE TABLE IF NOT EXISTS convert.post_purchase_changeset_ledger (
  tenant_id    UUID NOT NULL REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE,
  reference_id TEXT NOT NULL,
  funnel_key   TEXT NOT NULL,
  step_key     TEXT NOT NULL,
  signed_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, reference_id, funnel_key, step_key)
);

ALTER TABLE convert.post_purchase_changeset_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE convert.post_purchase_changeset_ledger FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON convert.post_purchase_changeset_ledger;
CREATE POLICY tenant_isolation ON convert.post_purchase_changeset_ledger
  USING (tenant_id = convert.current_tenant_id())
  WITH CHECK (tenant_id = convert.current_tenant_id());

GRANT SELECT, INSERT, DELETE ON convert.post_purchase_changeset_ledger TO convert_app;
REVOKE UPDATE ON convert.post_purchase_changeset_ledger FROM convert_app;
