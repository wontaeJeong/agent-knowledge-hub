-- Separate reviewed projections never alter canonical pages or resource ACLs.
CREATE TABLE workflow_audience_publications (
 workspace_id text NOT NULL REFERENCES workspaces(id),
 id text NOT NULL,
 page_id text NOT NULL,
 created_by text NOT NULL,
 mode text NOT NULL CHECK(mode IN ('company','guest','anonymous')),
 status text NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','published','revoked')),
 expires_at timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 data jsonb NOT NULL,
 PRIMARY KEY(workspace_id,id)
);
CREATE INDEX workflow_audience_page ON workflow_audience_publications(workspace_id,page_id);
