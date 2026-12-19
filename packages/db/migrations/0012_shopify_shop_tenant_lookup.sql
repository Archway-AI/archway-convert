-- Multi-tenant Shopify post-purchase: resolve the one active Shopify tenant for a verified shop domain.
-- A checkout_post_purchase extension has no merchant settings, so one bundle serves every installed shop and the
-- API resolves the tenant from the shop named in Shopify's signed input token.

-- The lookup below reads FORCE RLS tables as its owner, so the owner must bypass RLS. Refuse a restricted migration
-- role up front rather than install a function that could never answer.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION '0012_shopify_shop_tenant_lookup: the migration role must be SUPERUSER or BYPASSRLS'
      USING ERRCODE = '42501';
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_convert_host_connections_shopify_active_shop
  ON convert.host_connections (lower(shop_domain))
  WHERE host = 'shopify' AND status = 'active' AND shop_domain IS NOT NULL;

-- convert_app cannot read convert.tenants or convert.host_connections without a tenant scope (FORCE RLS). This
-- read-only function is the only cross-tenant path: it answers one shop with one tenant id, and fails closed (NULL)
-- on empty input, no match, or an ambiguous shop claimed by two or more active Shopify tenants.
-- row_security = off makes an owner that ever loses SUPERUSER/BYPASSRLS raise an RLS error instead of silently
-- answering NULL for every shop. Whitespace trimming matches JavaScript trim() for ASCII (E'\v' is not an escape).
CREATE OR REPLACE FUNCTION convert.resolve_active_shopify_tenant(p_shop_domain text)
RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, convert
SET row_security = off
AS $$
DECLARE
  v_domain text := lower(btrim(coalesce(p_shop_domain, ''), E' \t\n\r\f\x0B'));
  v_tenant_id uuid;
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
       AND lower(hc.shop_domain) = v_domain
       AND t.host = 'shopify'
       AND t.status = 'active'
     LIMIT 2
  )
  SELECT CASE WHEN count(*) = 1 THEN (array_agg(tenant_id))[1] ELSE NULL END
    INTO v_tenant_id
    FROM matched;
  RETURN v_tenant_id;
END
$$;

REVOKE ALL ON FUNCTION convert.resolve_active_shopify_tenant(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION convert.resolve_active_shopify_tenant(text) TO convert_app;
