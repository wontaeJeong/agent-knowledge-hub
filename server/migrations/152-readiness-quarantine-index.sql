CREATE INDEX operations_quarantine_probe ON operations_tombstones(id)
WHERE id='restore-quarantine';
