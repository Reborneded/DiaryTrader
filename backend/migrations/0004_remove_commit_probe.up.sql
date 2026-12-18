-- 0004_remove_commit_probe
-- Removes the temporary diagnostic table introduced by 0003_commit_probe.
-- This is a forward-only cleanup: rolling back this migration must not
-- recreate a test-only table. The preceding 0003 down migration remains
-- responsible for dropping the table when the entire schema history is rolled back.

DROP TABLE IF EXISTS app.commit_probe;
