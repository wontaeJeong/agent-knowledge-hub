-- Signed recovery authority records only stable subject hashes, never profiles or event bodies.
CREATE TABLE identity_recovery_fences (
 principal_id text PRIMARY KEY CHECK(principal_id ~ '^[a-f0-9]{64}$'),
 source_active boolean NOT NULL,
 reauthorized boolean NOT NULL DEFAULT false
);
-- A later manual disable invalidates an earlier recovery reauthorization.
CREATE FUNCTION identity_recovery_revoke_override() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF TG_TABLE_NAME='access_principals' THEN
  IF OLD.active AND NOT NEW.active THEN UPDATE public.identity_recovery_fences SET reauthorized=false WHERE principal_id=NEW.id; END IF;
 ELSE
  IF NOT OLD.manual_disabled AND NEW.manual_disabled THEN UPDATE public.identity_recovery_fences SET reauthorized=false WHERE principal_id=NEW.principal_id; END IF;
 END IF;
 RETURN NULL;
END $$;
CREATE TRIGGER identity_recovery_principal_revoke AFTER UPDATE OF active ON access_principals FOR EACH ROW EXECUTE FUNCTION identity_recovery_revoke_override();
CREATE TRIGGER identity_recovery_subject_revoke AFTER UPDATE OF manual_disabled ON identity_event_subjects FOR EACH ROW EXECUTE FUNCTION identity_recovery_revoke_override();

REVOKE ALL ON FUNCTION identity_recovery_revoke_override() FROM PUBLIC;
