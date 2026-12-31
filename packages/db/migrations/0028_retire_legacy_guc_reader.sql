SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.archway_tenant_id()
RETURNS pg_catalog.uuid
LANGUAGE sql
STABLE
SECURITY INVOKER
PARALLEL RESTRICTED
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT NULLIF(pg_catalog.current_setting('app.workspace_id', true), '')::pg_catalog.uuid
$$;

REVOKE EXECUTE ON FUNCTION public.archway_tenant_id(), convert.current_tenant_id() FROM PUBLIC;

COMMENT ON FUNCTION public.archway_tenant_id() IS
  'Fail-closed tenant scope helper reading only app.workspace_id. The legacy app.current_tenant_id setting is retired and ignored.';

COMMENT ON FUNCTION convert.current_tenant_id() IS
  'Delegates to public.archway_tenant_id() for canonical app.workspace_id scope.';
