-- Runs once, the first time the Postgres container creates its data directory.
-- The app connects as ros_app. It is not a superuser, does not own the tables and
-- cannot bypass Row-Level Security, so a missing WHERE clause in code returns nothing.

CREATE ROLE ros_app LOGIN PASSWORD 'ros_app_password'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;

GRANT CONNECT ON DATABASE ros TO ros_app;
GRANT USAGE ON SCHEMA public TO ros_app;

-- Tables, sequences and functions created later by ros_admin (the migration user)
-- are usable by ros_app. Restrictions for global tables are in the RLS migration.
ALTER DEFAULT PRIVILEGES FOR ROLE ros_admin IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ros_app;
ALTER DEFAULT PRIVILEGES FOR ROLE ros_admin IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO ros_app;
