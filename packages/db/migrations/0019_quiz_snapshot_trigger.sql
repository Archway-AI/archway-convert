-- Keep convert.tenants.snapshot_revision current on quiz mutations so WorkspaceSnapshot
-- can serve guided-selling quiz definitions without opening separate repeatable-read transactions.
CREATE OR REPLACE TRIGGER mark_snapshot_changed
  AFTER INSERT OR UPDATE OR DELETE ON convert.quizzes
  FOR EACH ROW EXECUTE FUNCTION convert.mark_snapshot_changed();
