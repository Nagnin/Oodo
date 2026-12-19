#!/bin/sh
set -eu

export ADMIN_PASSWORD="$(cat /run/secrets/postgres_admin_password)"
export MIGRATOR_PASSWORD="$(cat /run/secrets/db_migrator_password)"
export APP_PASSWORD="$(cat /run/secrets/db_app_password)"

if [ "${#ADMIN_PASSWORD}" -lt 32 ] || [ "${#MIGRATOR_PASSWORD}" -lt 32 ] || [ "${#APP_PASSWORD}" -lt 32 ]; then
  echo "PostgreSQL passwords must be at least 32 characters" >&2
  exit 1
fi
if [ "$ADMIN_PASSWORD" = "$MIGRATOR_PASSWORD" ] || [ "$ADMIN_PASSWORD" = "$APP_PASSWORD" ] || [ "$MIGRATOR_PASSWORD" = "$APP_PASSWORD" ]; then
  echo "PostgreSQL role passwords must be different" >&2
  exit 1
fi

psql \
  --username "$POSTGRES_USER" \
  --dbname "$POSTGRES_DB" \
  --set ON_ERROR_STOP=1 <<'SQL'
\getenv admin_role POSTGRES_USER
\getenv admin_password ADMIN_PASSWORD
\getenv migrator_password MIGRATOR_PASSWORD
\getenv app_password APP_PASSWORD
ALTER ROLE :"admin_role" PASSWORD :'admin_password';
CREATE ROLE oodo_migrator LOGIN PASSWORD :'migrator_password'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
CREATE ROLE oodo_app LOGIN PASSWORD :'app_password'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;

ALTER DATABASE oodo OWNER TO oodo_migrator;
REVOKE ALL ON DATABASE oodo FROM PUBLIC;
GRANT CONNECT ON DATABASE oodo TO oodo_app;

\connect oodo
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO oodo_app;
ALTER DEFAULT PRIVILEGES FOR ROLE oodo_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO oodo_app;
ALTER DEFAULT PRIVILEGES FOR ROLE oodo_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO oodo_app;

DO $$
DECLARE
  existing_table record;
BEGIN
  FOR existing_table IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
    EXECUTE format('ALTER TABLE public.%I OWNER TO oodo_migrator', existing_table.tablename);
  END LOOP;
END
$$;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO oodo_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO oodo_app;
SQL
