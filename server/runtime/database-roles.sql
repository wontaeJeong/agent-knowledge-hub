-- Applied by the site migrator in the migration transaction, including reruns.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO knowledge_app;
REVOKE INSERT, UPDATE, DELETE ON schema_migrations FROM knowledge_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO knowledge_app;
GRANT EXECUTE ON FUNCTION operations_privileged_product_redaction(text,tid,jsonb) TO knowledge_app;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO knowledge_backup;
GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO knowledge_backup;
GRANT INSERT, UPDATE ON operations_backups TO knowledge_backup;
REVOKE INSERT, UPDATE, DELETE ON operations_backups, operations_recovery_acl, operations_recovery_releases FROM knowledge_app;
