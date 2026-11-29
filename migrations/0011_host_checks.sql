-- Latest health checks each host's agent reported (runner supervisor units, the egress proxy, ...),
-- one row per host. checks_json: [{name, ok, detail, failing_since}].
-- Lives in telemetry.db on AWS (src/aws/store.ts), written with the telemetry snapshot.
CREATE TABLE host_checks (
  host TEXT PRIMARY KEY,
  checks_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
