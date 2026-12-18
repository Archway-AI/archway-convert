-- archway.convert.config.v1: idempotent apply receipts. A live apply that carries an idempotency key records its
-- receipt here in the same transaction as the config write, so a retry replays the receipt instead of writing twice.
CREATE TABLE IF NOT EXISTS convert.config_apply_receipts (
  tenant_id       UUID NOT NULL REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 128),
  request_hash    TEXT NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  plan_hash       TEXT NOT NULL CHECK (plan_hash ~ '^sha256:[0-9a-f]{64}$'),
  before_revision TEXT NOT NULL CHECK (before_revision ~ '^cfg_[0-9a-f]{16}$'),
  after_revision  TEXT NOT NULL CHECK (after_revision ~ '^cfg_[0-9a-f]{16}$'),
  actor           TEXT NOT NULL,
  receipt_json    JSONB NOT NULL CHECK (jsonb_typeof(receipt_json) = 'object'),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, idempotency_key)
);

ALTER TABLE convert.config_apply_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE convert.config_apply_receipts FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON convert.config_apply_receipts;
CREATE POLICY tenant_isolation ON convert.config_apply_receipts
  USING (tenant_id = convert.current_tenant_id())
  WITH CHECK (tenant_id = convert.current_tenant_id());

-- Append-only for the runtime role.
GRANT SELECT, INSERT ON convert.config_apply_receipts TO convert_app;
REVOKE UPDATE, DELETE ON convert.config_apply_receipts FROM convert_app;
