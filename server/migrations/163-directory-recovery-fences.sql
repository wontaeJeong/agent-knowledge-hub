-- Signed recovery authority records only stable subject hashes, never profiles or event bodies.
CREATE TABLE identity_recovery_fences (
 principal_id text PRIMARY KEY CHECK(principal_id ~ '^[a-f0-9]{64}$'),
 source_active boolean NOT NULL,
 reauthorized boolean NOT NULL DEFAULT false
);
-- A later manual disable invalidates an earlier recovery reauthorization.
CREATE FUNCTION identity_recovery_revoke_override() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
 principal text;
BEGIN
 IF TG_TABLE_NAME='access_principals' THEN
  IF OLD.active AND NOT NEW.active THEN principal := NEW.id; END IF;
 ELSIF TG_TABLE_NAME='identity_event_subjects' THEN
  IF NOT OLD.manual_disabled AND NEW.manual_disabled THEN principal := NEW.principal_id; END IF;
 END IF;
 IF principal IS NOT NULL THEN
  EXECUTE pg_catalog.format('UPDATE %I.identity_recovery_fences SET reauthorized=false WHERE principal_id=$1', TG_TABLE_SCHEMA)
  USING principal;
 END IF;
 RETURN NULL;
END $$;
CREATE TRIGGER identity_recovery_principal_revoke AFTER UPDATE OF active ON access_principals FOR EACH ROW EXECUTE FUNCTION identity_recovery_revoke_override();
CREATE TRIGGER identity_recovery_subject_revoke AFTER UPDATE OF manual_disabled ON identity_event_subjects FOR EACH ROW EXECUTE FUNCTION identity_recovery_revoke_override();

REVOKE ALL ON FUNCTION identity_recovery_revoke_override() FROM PUBLIC;
