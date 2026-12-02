-- Keep the released routing status and recipient snapshot intact for old readers.
ALTER TABLE question_feedback_work
 ADD COLUMN assignee_id text,
 ADD COLUMN batch_id text,
 ADD COLUMN reason text;
CREATE INDEX question_feedback_linked ON question_feedback_work(workspace_id,batch_id) WHERE batch_id IS NOT NULL;

-- The same publication transaction covers interactive, scheduled and legacy writers.
-- A replay reuses the existing receipt. Feedback is never marked published on approval.
CREATE FUNCTION notify_feedback_publication() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO workflow_notifications(workspace_id,id,principal_id,page_id,version,kind,data,event_key)
 SELECT w.workspace_id,gen_random_uuid()::text,f.principal_id,w.page_id,(NEW.result->'versions'->>w.page_id)::integer,
 'feedback-published',jsonb_build_object('feedbackId',f.id),
 jsonb_build_array('feedback-published',f.id,w.page_id,w.page_version,NEW.batch_id)::text
 FROM question_feedback_work w JOIN question_feedback f ON f.workspace_id=w.workspace_id AND f.id=w.feedback_id
 WHERE w.workspace_id=NEW.workspace_id AND w.batch_id=NEW.batch_id AND (NEW.result->'versions'->>w.page_id)::integer>w.page_version
 ORDER BY f.principal_id,w.feedback_id,w.page_id ON CONFLICT DO NOTHING;
 RETURN NEW;
END $$;
CREATE TRIGGER question_feedback_on_publication AFTER INSERT ON publications FOR EACH ROW EXECUTE FUNCTION notify_feedback_publication();
