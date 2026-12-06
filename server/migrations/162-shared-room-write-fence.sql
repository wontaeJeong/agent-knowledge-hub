-- Reject writers that do not implement attachment revalidation, including
-- requests admitted before this migration committed. Old room rows remain
-- readable and may be updated by the current server without gaining evidence.
CREATE FUNCTION require_shared_room_write_fence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' OR (OLD.data->'content') IS DISTINCT FROM (NEW.data->'content')
      OR (OLD.data->'crdtState') IS DISTINCT FROM (NEW.data->'crdtState') THEN
    IF current_setting('akh.shared_room_fence', true) IS DISTINCT FROM '1' THEN
      RAISE EXCEPTION 'SHARED_ROOM_FENCE_REQUIRED';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER shared_room_write_fence BEFORE INSERT OR UPDATE ON workflow_shared_rooms
  FOR EACH ROW EXECUTE FUNCTION require_shared_room_write_fence();
