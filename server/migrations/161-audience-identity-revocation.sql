-- Task18 is an explicit prerequisite. Do not edit its applied migration136.
-- Manual principal disable must not let later reactivation revive old guest cookies.
CREATE FUNCTION revoke_disabled_audience_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.active AND NOT NEW.active THEN
  DELETE FROM workflow_audience_sessions WHERE principal_id=NEW.id;
 END IF;
 RETURN NULL;
END $$;
CREATE TRIGGER audience_identity_disable AFTER UPDATE OF active ON access_principals
 FOR EACH ROW EXECUTE FUNCTION revoke_disabled_audience_identity();

-- Retire any credentials created before the lifecycle paths were composed.
DELETE FROM workflow_audience_sessions s WHERE
 EXISTS(SELECT 1 FROM access_principals p WHERE p.id=s.principal_id AND NOT p.active)
 OR EXISTS(SELECT 1 FROM identity_event_subjects p JOIN identity_event_connections c ON c.id=p.connection_id
   WHERE p.principal_id=s.principal_id AND (NOT p.active OR p.manual_disabled OR NOT c.active OR c.recovery_blocked));
