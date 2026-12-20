CREATE TABLE IF NOT EXISTS snapshots (
  id TEXT PRIMARY KEY NOT NULL,
  since INTEGER NOT NULL,
  at INTEGER NOT NULL CHECK (at >= since),
  domains TEXT NOT NULL CHECK (json_type(domains) = 'object'),
  total INTEGER NOT NULL CHECK (total >= 0),
  dropped INTEGER NOT NULL CHECK (dropped >= 0),
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1))
) STRICT;
CREATE INDEX IF NOT EXISTS snapshots_at ON snapshots(at);
CREATE INDEX IF NOT EXISTS pending ON snapshots(at) WHERE archived = 0;
