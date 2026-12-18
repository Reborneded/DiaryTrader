-- 0004_remove_commit_probe (down)
-- Intentionally does not recreate the temporary diagnostic table.
-- Reapplying 0004 is safe because its up migration uses DROP TABLE IF EXISTS.
SELECT 1;
