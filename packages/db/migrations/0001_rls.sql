-- Row-Level Security: the database itself refuses cross-tenant access.
-- The API connects as ros_app (not owner, not superuser), so these policies always apply to it.
-- If a request forgets to set the tenant, current_setting is empty, nullif() makes it NULL,
-- the comparison is never true, and the query returns zero rows (fails closed).

CREATE OR REPLACE FUNCTION app_current_tenant() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('app.tenant_id', true), '')::uuid $$;
--> statement-breakpoint

-- tenants: a request sees only its own row.
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON tenants
  USING (id = app_current_tenant())
  WITH CHECK (id = app_current_tenant());
--> statement-breakpoint

-- Every table that has a tenant_id column.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'subscriptions','branches','stations','staff','dining_tables','table_sessions',
    'menu_categories','menu_items','orders','order_items','kitchen_tickets','events'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())',
      t
    );
  END LOOP;
END $$;
--> statement-breakpoint

-- plans is global reference data: the app may read it, never change it.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON plans FROM ros_app;
--> statement-breakpoint

-- Pre-tenant lookups. The API must find the tenant BEFORE it can set the tenant context,
-- so these two tiny SECURITY DEFINER functions are the only way around RLS, and they return
-- the minimum: ids and status, nothing else. They run as the table owner (ros_admin).
CREATE OR REPLACE FUNCTION app_resolve_tenant(p_slug text)
  RETURNS TABLE (tenant_id uuid, status tenant_status)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$ SELECT id, status FROM tenants WHERE slug = p_slug $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION app_resolve_table_token(p_token text)
  RETURNS TABLE (tenant_id uuid, branch_id uuid, table_id uuid, tenant_status tenant_status)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
    SELECT d.tenant_id, d.branch_id, d.id, t.status
    FROM dining_tables d JOIN tenants t ON t.id = d.tenant_id
    WHERE d.token = p_token AND d.is_active
  $$;
--> statement-breakpoint

REVOKE ALL ON FUNCTION app_resolve_tenant(text) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app_resolve_table_token(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_resolve_tenant(text) TO ros_app;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_resolve_table_token(text) TO ros_app;
