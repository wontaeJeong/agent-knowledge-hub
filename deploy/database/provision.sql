-- Run as bootstrap DBA against the dedicated knowledge DB, in maintenance mode.
-- Pre-create the three LOGIN roles using the site secret manager. No passwords here.
\set ON_ERROR_STOP on
BEGIN;
DO $roles$
BEGIN
  IF current_database() <> 'knowledge' OR current_user <> 'knowledge' THEN
    RAISE EXCEPTION 'dedicated knowledge database and its bootstrap DBA required';
  END IF;
  IF (SELECT count(*) FROM pg_roles r WHERE r.rolname IN
      ('knowledge_app','knowledge_migrator','knowledge_backup') AND r.rolcanlogin
      AND NOT (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls)
      AND NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid)) <> 3 THEN
    RAISE EXCEPTION 'create three independent unprivileged LOGIN roles first';
  END IF;
END
$roles$;
REVOKE ALL ON DATABASE knowledge FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT CONNECT ON DATABASE knowledge TO knowledge_app, knowledge_backup, knowledge_migrator;
GRANT TEMPORARY, CREATE ON DATABASE knowledge TO knowledge_migrator;
GRANT USAGE ON SCHEMA public TO knowledge_app, knowledge_backup, knowledge_migrator;
GRANT CREATE ON SCHEMA public TO knowledge_migrator;
GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO knowledge_backup;

-- Adopt existing application tables, standalone sequences and functions.
-- Extension objects remain owned by PostgreSQL. Never reassign system objects.
SELECT format('ALTER TABLE %s OWNER TO knowledge_migrator', c.oid::regclass)
FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p')
  AND c.relowner='knowledge'::regrole
  AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid='pg_class'::regclass AND d.objid=c.oid AND d.deptype='e')
\gexec
SELECT format('ALTER SEQUENCE %s OWNER TO knowledge_migrator', c.oid::regclass)
FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relkind='S'
  AND c.relowner='knowledge'::regrole
  AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid='pg_class'::regclass AND d.objid=c.oid AND d.deptype='e')
\gexec
SELECT format('ALTER FUNCTION %s OWNER TO knowledge_migrator', p.oid::regprocedure)
FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND p.proowner='knowledge'::regrole
  AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid='pg_proc'::regclass AND d.objid=p.oid AND d.deptype='e')
\gexec
COMMIT;
