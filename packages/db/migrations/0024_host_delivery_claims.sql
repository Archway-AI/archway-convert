-- Store only a digest of the host-kit delivery key or signed privacy body. The claim
-- nonce prevents an expired attempt from releasing or completing a newer lease.
CREATE TABLE convert.host_delivery_claims (
  tenant_id uuid NOT NULL REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE,
  key_digest text NOT NULL CHECK (key_digest ~ '^[0-9a-f]{64}$'),
  claim_id uuid NOT NULL,
  claimed_at timestamptz NOT NULL DEFAULT now(),
  completed boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id, key_digest)
);
ALTER TABLE convert.host_delivery_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE convert.host_delivery_claims FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON convert.host_delivery_claims
  USING (tenant_id = convert.current_tenant_id())
  WITH CHECK (tenant_id = convert.current_tenant_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON convert.host_delivery_claims TO convert_app;
