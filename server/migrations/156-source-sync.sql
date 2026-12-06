-- Product lineage/checkpoints, never authority. Local Git bytes stay in immutable sources.
CREATE TABLE source_sync_connections (
 workspace_id text NOT NULL REFERENCES workspaces(id), id text NOT NULL,
 configuration_hash text NOT NULL, repository_hash text NOT NULL, commit_id text, data jsonb NOT NULL DEFAULT '{}',
 PRIMARY KEY(workspace_id,id)
);
CREATE TABLE source_sync_files (
 workspace_id text NOT NULL, connection_id text NOT NULL, path_hash text NOT NULL,
 repository_hash text NOT NULL, external_path_hash text NOT NULL,
 data jsonb NOT NULL,
 PRIMARY KEY(workspace_id,connection_id,path_hash),
 FOREIGN KEY(workspace_id,connection_id) REFERENCES source_sync_connections(workspace_id,id)
);

-- Permanent deletion authority contains only fixed identity commitments, never original bytes or ref/checkpoint freshness.
-- No FK to resumable checkpoints: deleting a workspace checkpoint must retain its no-reimport fence.
CREATE TABLE source_sync_retirements (
 workspace_id text NOT NULL REFERENCES workspaces(id), id text NOT NULL,
 kind text NOT NULL CHECK(kind IN ('path','connection')), connection_id text NOT NULL,
 configuration_hash text NOT NULL, repository_hash text NOT NULL, path_hash text NOT NULL,
 source_ids text[] NOT NULL, retired_at timestamptz NOT NULL DEFAULT clock_timestamp(), approved_by text NOT NULL,
 PRIMARY KEY(workspace_id,id),
 CHECK((kind='connection' AND path_hash='__all__') OR (kind='path' AND path_hash ~ '^[a-f0-9]{64}$'))
);
