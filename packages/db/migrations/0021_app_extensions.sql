-- Phase 3 (archway.extension.v1): tenant-scoped installed app extension ownership ledger under PG18 FORCE RLS.
-- Tracks each installed extension's version, manifest digest, reviewed plan hash, and owned resource keys so
-- upgrades and uninstalls only ever mutate resources owned by that app_slug, with zero collateral damage to
-- merchant-authored or sibling-app resources.

CREATE TABLE IF NOT EXISTS convert.installed_app_extensions (
  tenant_id            pg_catalog.uuid NOT NULL REFERENCES convert.tenants(tenant_id) ON DELETE CASCADE,
  app_slug             pg_catalog.text NOT NULL CHECK (app_slug ~ '^[a-z][a-z0-9_-]{1,63}$'),
  version              pg_catalog.text NOT NULL CHECK (pg_catalog.char_length(version) BETWEEN 1 AND 128),
  pinned_sha           pg_catalog.text CHECK (pinned_sha IS NULL OR pinned_sha ~ '^[0-9a-f]{40}$'),
  manifest_sha256      pg_catalog.text NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
  plan_hash            pg_catalog.text NOT NULL CHECK (plan_hash ~ '^[0-9a-f]{64}$'),
  owned_resources_json pg_catalog.jsonb NOT NULL DEFAULT '{}'::pg_catalog.jsonb
    CHECK (pg_catalog.jsonb_typeof(owned_resources_json) = 'object'),
  installed_by         pg_catalog.text NOT NULL CHECK (pg_catalog.char_length(installed_by) BETWEEN 1 AND 128),
  installed_at         pg_catalog.timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at           pg_catalog.timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, app_slug)
);

ALTER TABLE convert.installed_app_extensions ENABLE ROW LEVEL SECURITY;
ALTER TABLE convert.installed_app_extensions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON convert.installed_app_extensions;
CREATE POLICY tenant_isolation ON convert.installed_app_extensions
  USING (tenant_id = convert.current_tenant_id())
  WITH CHECK (tenant_id = convert.current_tenant_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON convert.installed_app_extensions TO convert_app;
