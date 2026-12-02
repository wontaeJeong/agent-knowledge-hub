CREATE TABLE refinement_authority_policies (
  workspace_id text NOT NULL REFERENCES workspaces(id), domain text NOT NULL,
  revision integer NOT NULL CHECK (revision>0), classes text[] NOT NULL CHECK (
    cardinality(classes)=4 AND classes @> ARRAY['official-policy','team-decision','experiment','opinion']::text[]
  ),
  exception_rule text NOT NULL, reviewer_id text NOT NULL REFERENCES access_principals(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(workspace_id,domain,revision)
);
CREATE TABLE refinement_authority_sources (
  workspace_id text NOT NULL, domain text NOT NULL, revision integer NOT NULL,
  source_id text NOT NULL, source_hash text NOT NULL CHECK(source_hash ~ '^[a-f0-9]{64}$'),
  evidence_class text NOT NULL CHECK(evidence_class IN ('official-policy','team-decision','experiment','opinion')),
  PRIMARY KEY(workspace_id,domain,revision,source_id),
  FOREIGN KEY(workspace_id,domain,revision) REFERENCES refinement_authority_policies(workspace_id,domain,revision) ON DELETE CASCADE,
  FOREIGN KEY(workspace_id,source_id) REFERENCES sources(workspace_id,id) ON DELETE CASCADE
);
CREATE INDEX refinement_authority_source_revisions ON refinement_authority_sources(workspace_id,domain,source_id,revision DESC);
CREATE TRIGGER refinement_authority_policy_immutable BEFORE UPDATE ON refinement_authority_policies FOR EACH ROW EXECUTE FUNCTION refinement_immutable();
CREATE TRIGGER refinement_authority_source_immutable BEFORE UPDATE ON refinement_authority_sources FOR EACH ROW EXECUTE FUNCTION refinement_immutable();
