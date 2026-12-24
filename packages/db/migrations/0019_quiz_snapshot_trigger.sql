-- Keep convert.tenants.snapshot_revision current on quiz mutations so WorkspaceSnapshot
-- can serve guided-selling quiz definitions without opening separate repeatable-read transactions.
CREATE OR REPLACE TRIGGER mark_snapshot_changed
  AFTER INSERT OR UPDATE OR DELETE ON convert.quizzes
  FOR EACH ROW EXECUTE FUNCTION convert.mark_snapshot_changed();

-- Bump every tenant's snapshot_revision so any API instance started before 0019 ran
-- invalidates its pre-trigger WorkspaceSnapshot instead of holding stale quizzes.
SET LOCAL row_security = off;
UPDATE convert.tenants
  SET snapshot_revision = pg_current_xact_id()::text::bigint;
