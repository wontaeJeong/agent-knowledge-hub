-- Shared human drafting is separate from owner-only workflow_drafts.
CREATE TABLE workflow_shared_rooms (
  workspace_id text NOT NULL REFERENCES workspaces(id),
  id text NOT NULL,
  page_id text NOT NULL,
  creator_id text NOT NULL,
  revision integer NOT NULL DEFAULT 1,
  data jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(workspace_id,id)
);
CREATE INDEX workflow_shared_rooms_page ON workflow_shared_rooms(workspace_id,page_id);
CREATE TABLE workflow_shared_presence (
  workspace_id text NOT NULL,
  room_id text NOT NULL,
  id uuid NOT NULL,
  principal_id text NOT NULL,
  session_id text NOT NULL,
  expires_at timestamptz NOT NULL,
  rate_second bigint NOT NULL DEFAULT 0,
  rate_count integer NOT NULL DEFAULT 0,
  PRIMARY KEY(workspace_id,id),
  FOREIGN KEY(workspace_id,room_id) REFERENCES workflow_shared_rooms(workspace_id,id) ON DELETE CASCADE
);
CREATE INDEX workflow_shared_presence_room ON workflow_shared_presence(workspace_id,room_id);
