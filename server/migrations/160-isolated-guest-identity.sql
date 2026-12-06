-- Guest identity is not a product membership or a generic application session.
CREATE TABLE workflow_audience_sessions (
 workspace_id text NOT NULL REFERENCES workspaces(id),
 id text NOT NULL,
 page_id text NOT NULL,
 publication_id text NOT NULL,
 principal_id text NOT NULL,
 kind text NOT NULL CHECK(kind IN ('login','session')),
 expires_at timestamptz NOT NULL,
 data jsonb NOT NULL,
 PRIMARY KEY(workspace_id,id)
);
CREATE INDEX workflow_audience_session_expiry ON workflow_audience_sessions(expires_at);
