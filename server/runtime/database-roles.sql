-- Applied by the site migrator in the migration transaction, including reruns.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO knowledge_app;
REVOKE INSERT, UPDATE, DELETE ON schema_migrations FROM knowledge_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO knowledge_app;
-- Restore --no-acl resets function ACLs even when migrations are recorded.
-- Correct both PUBLIC and any explicit runtime/backup grants on every run.
REVOKE ALL ON FUNCTION public.identity_recovery_revoke_override() FROM PUBLIC, knowledge_app, knowledge_backup CASCADE;
REVOKE ALL ON FUNCTION public.operations_privileged_product_redaction(text,tid,jsonb) FROM PUBLIC, knowledge_app, knowledge_backup CASCADE;
-- Remove any other explicit function grants, including delegated grants. Only
-- the function owner and the app's redaction grant are intended to remain.
DO $recovery_function_acl$
DECLARE signature text; target_role record;
BEGIN
 FOR signature IN SELECT unnest(ARRAY[
   'public.identity_recovery_revoke_override()',
   'public.operations_privileged_product_redaction(text,tid,jsonb)'
 ]) LOOP
  FOR target_role IN
   SELECT DISTINCT r.rolname FROM pg_proc p
   CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
   JOIN pg_roles r ON r.oid=a.grantee
   WHERE p.oid=to_regprocedure(signature) AND a.grantee<>p.proowner AND a.privilege_type='EXECUTE'
  LOOP
   EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I CASCADE', signature, target_role.rolname);
  END LOOP;
 END LOOP;
END
$recovery_function_acl$;
GRANT EXECUTE ON FUNCTION public.operations_privileged_product_redaction(text,tid,jsonb) TO knowledge_app;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO knowledge_backup;
GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO knowledge_backup;
GRANT INSERT, UPDATE ON operations_backups TO knowledge_backup;
REVOKE INSERT, UPDATE, DELETE ON operations_backups, operations_recovery_acl, operations_recovery_releases FROM knowledge_app;
-- Only the isolated recovery owner records and advances signed source observations.
REVOKE ALL PRIVILEGES ON operations_recovery_class_observations FROM knowledge_app;
GRANT SELECT ON operations_recovery_class_observations TO knowledge_app;

-- Only the independent recovery operator can authorize a directory fence.
REVOKE ALL PRIVILEGES ON identity_recovery_fences FROM knowledge_app;
GRANT SELECT ON identity_recovery_fences TO knowledge_app;
