-- Only completed organization runs own these private input fingerprints.
ALTER TABLE import_runs ADD COLUMN processed_inputs jsonb, ADD COLUMN processed_at timestamptz;

CREATE FUNCTION import_comparison_hash(parts jsonb) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT encode(sha256(convert_to(parts::text,'UTF8')),'hex')
$$;

CREATE FUNCTION import_comparison_keys(ns text, r jsonb)
RETURNS TABLE(message_key text, file_key text, possible_key text, revision_hash text)
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  WITH fields AS (
    SELECT r->'anchor' AS a, r->>'externalId' AS external_id,
      CASE WHEN r->>'scopedMessageId'='true' THEN r->>'conversationId'
           WHEN r->>'conversationId' IN (r->'anchor'->>'entry', r->'anchor'->>'fileName')
           THEN '' ELSE coalesce(r->>'conversationId','') END AS conversation
  )
  SELECT CASE WHEN ns <> '' AND conversation <> '' AND coalesce(r->>'scopedMessageId','true')='true' AND external_id IS NOT NULL AND external_id <>
    concat(a->>'sha256',':',a->>'entry',':',a->>'location')
    THEN 'm:' || import_comparison_hash(jsonb_build_array(ns,conversation,external_id)) END,
    'f:' || import_comparison_hash(jsonb_build_array(ns,a->>'sha256',
      CASE WHEN a->>'entry'=a->>'fileName' THEN '' ELSE a->>'entry' END,a->>'location',r->>'contentHash',r->>'author')),
    CASE WHEN ns <> '' THEN 'w:' || import_comparison_hash(jsonb_build_array(ns,conversation,r->>'author',r->>'occurredRaw',r->>'text',r->>'event')) END,
    import_comparison_hash(jsonb_build_array(r->>'contentHash',r->>'author',r->>'threadId'))
  FROM fields
$$;

CREATE FUNCTION import_processed_inputs(ns text, records jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT coalesce(jsonb_object_agg(k.key,c.revision_hash ORDER BY input.ord),'{}'::jsonb)
  FROM jsonb_array_elements(records) WITH ORDINALITY AS input(r,ord)
  CROSS JOIN LATERAL import_comparison_keys(ns,r) c
  CROSS JOIN LATERAL unnest(ARRAY[c.message_key,c.file_key,c.possible_key]) k(key)
  WHERE k.key IS NOT NULL
$$;

UPDATE import_runs r SET processed_at=r.created_at,
  processed_inputs=CASE WHEN i.revision=r.input_revision AND jsonb_typeof(i.parsed->'records')='array'
    THEN import_processed_inputs(coalesce(i.selection->>'namespace',''),i.parsed->'records')
    -- An older selection may have been replaced. Keep only tentative matches
    -- attested by the completed run; preflight observations alone prove nothing.
    ELSE (SELECT coalesce(jsonb_object_agg('r:' || x.id,'?'::text),'{}'::jsonb) FROM (
      SELECT jsonb_path_query(r.result,'$.topics[*].statements[*].recordId') #>> '{}' AS id
      UNION SELECT jsonb_path_query(r.result,'$.excluded[*].recordId') #>> '{}'
    ) x WHERE x.id IS NOT NULL) END
FROM imports i WHERE r.workspace_id=i.workspace_id AND r.import_id=i.id AND r.principal_id=i.principal_id
  AND i.status<>'erased' AND r.result IS NOT NULL AND r.mode='model'
  AND r.status IN ('review_ready','no_changes','proposed');
-- Old and new workers commit results through this same transition. Legal
-- erasure clears the receipt with the result, independent of its row projection.
CREATE FUNCTION record_import_processed_inputs() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.result IS NULL THEN
    NEW.processed_inputs := NULL;
    NEW.processed_at := NULL;
  ELSIF NEW.mode='model' AND NEW.status IN ('review_ready','no_changes')
      AND NEW.processed_at IS NULL THEN
    SELECT import_processed_inputs(coalesce(i.selection->>'namespace',''),i.parsed->'records'),clock_timestamp()
      INTO NEW.processed_inputs,NEW.processed_at FROM imports i
      WHERE i.workspace_id=NEW.workspace_id AND i.id=NEW.import_id AND i.principal_id=NEW.principal_id
      AND i.revision=NEW.input_revision AND i.status<>'erased' AND jsonb_typeof(i.parsed->'records')='array';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER import_processed_result BEFORE INSERT OR UPDATE OF result ON import_runs
FOR EACH ROW EXECUTE FUNCTION record_import_processed_inputs();

CREATE INDEX import_runs_processed_owner ON import_runs(workspace_id,principal_id,processed_at DESC)
  WHERE processed_inputs IS NOT NULL;
CREATE INDEX import_runs_processed_keys ON import_runs USING gin(processed_inputs) WHERE processed_inputs IS NOT NULL;
