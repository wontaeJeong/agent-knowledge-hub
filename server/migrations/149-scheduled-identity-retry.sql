ALTER TABLE scheduled_publications ADD COLUMN retry_at timestamptz;
CREATE INDEX scheduled_publication_retry_due
  ON scheduled_publications ((COALESCE(retry_at,due_at)),id) WHERE status='scheduled';
