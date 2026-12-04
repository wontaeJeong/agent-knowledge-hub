-- Existing attachment retirements have unknown provenance and keep the physical file.
ALTER TABLE operations_erased_artifacts ADD COLUMN purge_lineage jsonb
  CHECK (purge_lineage IS NULL OR
    (artifact_kind='attachment-version' AND jsonb_typeof(purge_lineage)='array'
      AND jsonb_array_length(purge_lineage)>0));

-- The last storage_blobs row is removed by logical retirement. Keep the
-- original byte length with its approved hash until independent host removal.
ALTER TABLE operations_erased_artifacts
  ADD COLUMN purge_size integer CHECK (purge_size IS NULL OR
    (artifact_kind='attachment-version' AND purge_lineage IS NOT NULL
      AND jsonb_array_length(hashes)=1 AND purge_size BETWEEN 1 AND 5242880)),
  ADD COLUMN purge_completed boolean NOT NULL DEFAULT false
    CHECK (NOT purge_completed OR purge_size IS NOT NULL);

-- A retained extraction belongs to one verified target DB and one private
-- directory. Old bindings without filesystem evidence cannot release blob data.
ALTER TABLE operations_recovery_releases
  ADD COLUMN content_required boolean NOT NULL DEFAULT false,
  ADD COLUMN content_verified boolean NOT NULL DEFAULT false,
  ADD COLUMN content_binding jsonb CHECK (content_binding IS NULL OR jsonb_typeof(content_binding)='object');

-- Only an explicit, audited class API release creates this marker. Historical
-- inactive mirrors without a class-specific decision carry no release authority.
ALTER TABLE operations_legal_holds ADD COLUMN class_release_sequence bigint
  CHECK (class_release_sequence IS NULL OR
    (class_release_sequence > 0 AND NOT active AND resource_kind='workspace' AND resource_id=workspace_id));

-- Only the isolated restore initializes these floors. Target-local audit
-- events do not advance the sequence last observed on the bound source.
CREATE TABLE operations_recovery_class_observations (
  workspace_id text NOT NULL REFERENCES workspaces(id),
  mirror_id text NOT NULL,
  source_sequence bigint NOT NULL CHECK (source_sequence >= 0),
  PRIMARY KEY (workspace_id,mirror_id)
);
