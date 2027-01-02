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
-- Data usage: one row per router counting segment (a boot, or a counter reset)
-- in an accounting period. Each row holds that segment's latest totals.
CREATE TABLE IF NOT EXISTS usage (
  period TEXT NOT NULL CHECK (period GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  segment TEXT NOT NULL,
  at INTEGER NOT NULL,
  rx INTEGER NOT NULL CHECK (rx >= 0),
  tx INTEGER NOT NULL CHECK (tx >= 0),
  PRIMARY KEY (period, segment)
) STRICT;
-- Throughput backup: 5-minute interface rates (bytes/s) for gap fill after a reboot.
CREATE TABLE IF NOT EXISTS throughput (
  dev TEXT NOT NULL,
  ts INTEGER NOT NULL CHECK (ts >= 0),
  rx REAL NOT NULL CHECK (rx >= 0),
  tx REAL NOT NULL CHECK (tx >= 0),
  PRIMARY KEY (dev, ts)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_throughput_ts ON throughput(ts);
