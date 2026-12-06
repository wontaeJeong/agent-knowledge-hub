-- Applied by the site migrator in the migration transaction, including reruns.
-- Unknown same-name function definitions or owners block role reapplication.
DO $recovery_function_identity$
DECLARE fn record;
BEGIN
 FOR fn IN SELECT p.* FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) p.pronamespace
   WHERE ((p.proname OPERATOR(pg_catalog.=) 'identity_recovery_revoke_override' AND p.pronargs OPERATOR(pg_catalog.=) 0)
     OR (p.proname OPERATOR(pg_catalog.=) 'operations_privileged_product_redaction' AND p.proargtypes OPERATOR(pg_catalog.=) '25 27 3802'::pg_catalog.oidvector))
     AND pg_catalog.left(n.nspname,3) OPERATOR(pg_catalog.<>) 'pg_' AND n.nspname OPERATOR(pg_catalog.<>) 'information_schema'
 LOOP
  IF NOT coalesce(fn.proowner OPERATOR(pg_catalog.=) current_user::pg_catalog.regrole AND fn.prokind OPERATOR(pg_catalog.=) 'f' AND fn.prosecdef
    AND fn.prolang OPERATOR(pg_catalog.=) (SELECT oid FROM pg_catalog.pg_language WHERE lanname OPERATOR(pg_catalog.=) 'plpgsql') AND
    CASE WHEN fn.proname OPERATOR(pg_catalog.=) 'identity_recovery_revoke_override' THEN
      fn.prorettype OPERATOR(pg_catalog.=) 'pg_catalog.trigger'::pg_catalog.regtype AND fn.proconfig OPERATOR(pg_catalog.=) ARRAY['search_path=pg_catalog']::pg_catalog.text[]
      AND pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(fn.prosrc,'UTF8')),'hex') OPERATOR(pg_catalog.=) ANY(ARRAY[
        '79035eb747c64ea44185ce729ce610e74fa6a0487449fcf9d177b49fccbb5c81',
        'd4d9a076ca6d71dd8538e8fc17b38edfcb9f3ca34f882c2794a72b61b554020c'])
    ELSE fn.prorettype OPERATOR(pg_catalog.=) 'pg_catalog.void'::pg_catalog.regtype AND fn.proconfig OPERATOR(pg_catalog.=) ARRAY['search_path=pg_catalog, public']::pg_catalog.text[]
      AND pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(fn.prosrc,'UTF8')),'hex') OPERATOR(pg_catalog.=) ANY(ARRAY[
        '47ed15746611845c0e301d48615b316b78be6d07694c412a37237506b94ba5aa',
        '77bd0fb2e7b5df1d4afcaea75981c23bcae2ae3077b478d28c91a4e72f68ac22']) END,false)
    THEN RAISE EXCEPTION 'RECOVERY_FUNCTION_IDENTITY_UNSAFE'; END IF;
 END LOOP;
 IF pg_catalog.current_schema() IS NULL OR
   pg_catalog.to_regprocedure(pg_catalog.format('%I.identity_recovery_revoke_override()',pg_catalog.current_schema())) IS NULL OR
   pg_catalog.to_regprocedure(pg_catalog.format('%I.operations_privileged_product_redaction(text,tid,jsonb)',pg_catalog.current_schema())) IS NULL
 THEN RAISE EXCEPTION 'RECOVERY_FUNCTION_MISSING'; END IF;
 IF (SELECT pg_catalog.count(*) FROM
   (VALUES ('access_principals','identity_recovery_principal_revoke','active'),
           ('identity_event_subjects','identity_recovery_subject_revoke','manual_disabled')) AS required(table_name,trigger_name,column_name)
   JOIN pg_catalog.pg_namespace n ON n.nspname OPERATOR(pg_catalog.=) pg_catalog.current_schema()
   JOIN pg_catalog.pg_class c ON c.relnamespace OPERATOR(pg_catalog.=) n.oid AND c.relname OPERATOR(pg_catalog.=) required.table_name AND c.relkind OPERATOR(pg_catalog.=) ANY(ARRAY['r','p']::pg_catalog."char"[])
   JOIN pg_catalog.pg_attribute a ON a.attrelid OPERATOR(pg_catalog.=) c.oid AND a.attname OPERATOR(pg_catalog.=) required.column_name AND a.attnum OPERATOR(pg_catalog.>) 0 AND NOT a.attisdropped
   JOIN pg_catalog.pg_trigger t ON t.tgrelid OPERATOR(pg_catalog.=) c.oid AND t.tgname OPERATOR(pg_catalog.=) required.trigger_name
   WHERE NOT t.tgisinternal AND t.tgenabled OPERATOR(pg_catalog.=) ANY(ARRAY['O','A']::pg_catalog."char"[]) AND t.tgtype OPERATOR(pg_catalog.=) 17
     AND t.tgqual IS NULL AND t.tgnargs OPERATOR(pg_catalog.=) 0 AND t.tgattr::pg_catalog.text OPERATOR(pg_catalog.=) a.attnum::pg_catalog.text
     AND t.tgfoid OPERATOR(pg_catalog.=) pg_catalog.to_regprocedure(pg_catalog.format('%I.identity_recovery_revoke_override()',pg_catalog.current_schema())))  OPERATOR(pg_catalog.<>)  2
 THEN RAISE EXCEPTION 'RECOVERY_TRIGGER_UNSAFE'; END IF;
END
$recovery_function_identity$;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO knowledge_app;
REVOKE INSERT, UPDATE, DELETE ON schema_migrations FROM knowledge_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO knowledge_app;

-- Remove default PUBLIC and direct/delegated grants on all validated copies.
DO $recovery_function_acl$
DECLARE signature text; target_role record;
BEGIN
 FOR signature IN
  SELECT CASE WHEN p.proname OPERATOR(pg_catalog.=) 'identity_recovery_revoke_override'
    THEN pg_catalog.format('%I.%I()',n.nspname,p.proname)
    ELSE pg_catalog.format('%I.%I(text,tid,jsonb)',n.nspname,p.proname) END
  FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) p.pronamespace
  WHERE ((p.proname OPERATOR(pg_catalog.=) 'identity_recovery_revoke_override' AND p.pronargs OPERATOR(pg_catalog.=) 0)
    OR (p.proname OPERATOR(pg_catalog.=) 'operations_privileged_product_redaction' AND p.proargtypes OPERATOR(pg_catalog.=) '25 27 3802'::pg_catalog.oidvector))
    AND pg_catalog.left(n.nspname,3) OPERATOR(pg_catalog.<>) 'pg_' AND n.nspname OPERATOR(pg_catalog.<>) 'information_schema'
 LOOP
  EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, knowledge_app, knowledge_backup CASCADE', signature);
  FOR target_role IN
   SELECT DISTINCT r.rolname FROM pg_catalog.pg_proc p
   CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(p.proacl,pg_catalog.acldefault('f',p.proowner))) a
   JOIN pg_catalog.pg_roles r ON r.oid OPERATOR(pg_catalog.=) a.grantee
   WHERE p.oid OPERATOR(pg_catalog.=) pg_catalog.to_regprocedure(signature) AND a.grantee OPERATOR(pg_catalog.<>) p.proowner AND a.privilege_type OPERATOR(pg_catalog.=) 'EXECUTE'
  LOOP
   EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM %I CASCADE', signature, target_role.rolname);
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
