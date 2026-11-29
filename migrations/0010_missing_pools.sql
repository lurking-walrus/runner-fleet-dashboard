-- Expected pools (the EXPECTED_POOLS setting) for which GitHub currently lists no runner at all. A row
-- exists only while the pool is missing: GitHub removes ephemeral runners that stay offline, and the
-- runners table is pruned to match, so without this a dead pool just leaves the page.
CREATE TABLE missing_pools (
  pool TEXT PRIMARY KEY,
  missing_polls INTEGER NOT NULL, -- consecutive polls without a runner
  missing_since TEXT NOT NULL,    -- the first of those polls
  alerted_at TEXT                 -- last pool_missing event; NULL until OFFLINE_CONFIRM_POLLS is reached
);
