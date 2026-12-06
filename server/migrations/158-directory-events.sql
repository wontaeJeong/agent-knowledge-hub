-- Signed directory-event authority is opt-in, bound to one current namespace Owner.
-- Payloads/signatures/keys are not retained; receipts hold only bounded IDs/digests.
CREATE TABLE identity_event_connections (
 id text PRIMARY KEY, workspace_id text NOT NULL REFERENCES access_spaces(workspace_id),
 namespace_id text NOT NULL REFERENCES access_namespaces(id), configuration_hash text NOT NULL,
 approved_by text NOT NULL REFERENCES access_principals(id), revision integer NOT NULL DEFAULT 1,
 last_sequence bigint NOT NULL DEFAULT 0 CHECK(last_sequence>=0), active boolean NOT NULL DEFAULT false,
 recovery_blocked boolean NOT NULL DEFAULT false
);
CREATE TABLE identity_event_subjects (
 connection_id text NOT NULL REFERENCES identity_event_connections(id),
 principal_id text NOT NULL UNIQUE REFERENCES access_principals(id),
 subject text NOT NULL, last_sequence bigint NOT NULL CHECK(last_sequence>0), active boolean NOT NULL,
 owns_membership boolean NOT NULL, manual_disabled boolean NOT NULL DEFAULT false,
 membership_revoked boolean NOT NULL DEFAULT false,
 PRIMARY KEY(connection_id,subject)
);
CREATE TABLE identity_event_memberships (
 connection_id text NOT NULL REFERENCES identity_event_connections(id),
 principal_id text NOT NULL REFERENCES access_principals(id),
 group_id text NOT NULL REFERENCES access_groups(id), active boolean NOT NULL,
 PRIMARY KEY(principal_id,group_id)
);
CREATE TABLE identity_event_receipts (
 connection_id text NOT NULL REFERENCES identity_event_connections(id), event_id text NOT NULL,
 digest text NOT NULL CHECK(digest ~ '^[a-f0-9]{64}$'), sequence bigint NOT NULL CHECK(sequence>0),
 status text NOT NULL CHECK(status IN ('applied','rejected')), error_code text,
 at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(connection_id,event_id)
);
CREATE UNIQUE INDEX identity_event_applied_sequence ON identity_event_receipts(connection_id,sequence) WHERE status='applied';
-- A manual disable/removal cannot later be mistaken for an event-owned transition.
CREATE FUNCTION identity_event_manual_fence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF current_setting('akh.directory_event',true)='on' THEN RETURN NULL; END IF;
 IF TG_TABLE_NAME='access_principals' THEN
  IF NEW.active IS DISTINCT FROM OLD.active AND NOT NEW.active THEN
   UPDATE identity_event_subjects SET manual_disabled=true WHERE principal_id=NEW.id;
  END IF;
 ELSE
  IF TG_OP='DELETE' OR (OLD.active AND NOT NEW.active) THEN
   UPDATE identity_event_subjects s SET membership_revoked=true FROM identity_event_connections c
   WHERE s.connection_id=c.id AND c.namespace_id=OLD.team_id AND s.principal_id=OLD.principal_id;
  END IF;
 END IF;
 RETURN NULL;
END $$;
CREATE TRIGGER identity_event_principal_fence AFTER UPDATE ON access_principals FOR EACH ROW EXECUTE FUNCTION identity_event_manual_fence();
CREATE TRIGGER identity_event_membership_fence AFTER UPDATE OR DELETE ON access_team_members FOR EACH ROW EXECUTE FUNCTION identity_event_manual_fence();
