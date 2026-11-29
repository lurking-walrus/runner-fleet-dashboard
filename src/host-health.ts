/**
 * What a host reports about itself beyond the meters: the agent's health checks (runner supervisor,
 * egress proxy, Docker daemon) and sustained memory or disk pressure. Stale telemetry is ignored
 * here; the stale_telemetry event already covers a host that stopped reporting.
 */
import { raiseEvent } from "./alerts";
import type { Env } from "./types";

const MAX_CHECKS = 20;
const REALERT_AFTER_MS = 60 * 60_000;
// Samples are taken every ~5 minutes, so this window holds the last two or three.
const MEM_WINDOW_MS = 11 * 60_000;

export interface HostCheck {
  name: string;
  ok: boolean;
  detail: string;
  /** When this check started failing; null while it passes. */
  failing_since: string | null;
}

/** The agent's `checks` field, bounded and with anything malformed dropped. */
export function parseChecks(value: unknown): Omit<HostCheck, "failing_since">[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((c): c is { name: string; ok: boolean; detail?: unknown } => typeof c?.name === "string" && typeof c?.ok === "boolean")
    .slice(0, MAX_CHECKS)
    .map((c) => ({ name: c.name.slice(0, 120), ok: c.ok, detail: typeof c.detail === "string" ? c.detail.slice(0, 200) : "" }));
}

/** Stores a host's latest checks, carrying failing_since across reports. No checks removes the row. */
export async function saveHostChecks(db: D1Database, host: string, value: unknown, now: string) {
  const checks = parseChecks(value);
  if (checks.length === 0) {
    await db.prepare(`DELETE FROM host_checks WHERE host = ?`).bind(host).run();
    return;
  }
  const row = await db.prepare(`SELECT checks_json FROM host_checks WHERE host = ?`).bind(host).first<{ checks_json: string }>();
  const since = new Map((row ? (JSON.parse(row.checks_json) as HostCheck[]) : []).map((c) => [c.name, c.failing_since]));
  const merged: HostCheck[] = checks.map((c) => ({ ...c, failing_since: c.ok ? null : (since.get(c.name) ?? now) }));
  await db
    .prepare(
      `INSERT INTO host_checks (host, checks_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(host) DO UPDATE SET checks_json = excluded.checks_json, updated_at = excluded.updated_at`,
    )
    .bind(host, JSON.stringify(merged), now)
    .run();
}

/** Raises an event unless one of this kind, host and subject was raised in the last hour. */
async function raiseHourly(
  env: Env,
  event: { severity: "warning" | "error"; kind: string; runnerName: string; message: string },
  subject: string,
  now: string,
) {
  const recent = await env.DB.prepare(
    `SELECT 1 FROM events WHERE kind = ?1 AND runner_name = ?2 AND ts > ?3 AND substr(message, 1, length(?4)) = ?4`,
  )
    .bind(event.kind, event.runnerName, new Date(Date.parse(now) - REALERT_AFTER_MS).toISOString(), subject)
    .first();
  if (!recent) await raiseEvent(env, event, now);
}

export async function detectHostIssues(env: Env, now: string) {
  const nowMs = Date.parse(now);
  const freshSince = new Date(nowMs - (Number(env.TELEMETRY_STALE_MINUTES) || 10) * 60_000).toISOString();
  const confirmMs = (Number(env.HEALTH_CHECK_CONFIRM_MINUTES) || 5) * 60_000;
  const memLimit = Number(env.MEM_ALERT_PCT) || 90;
  const diskLimit = Number(env.DISK_ALERT_PCT) || 90;

  const { results: checkRows } = await env.DB.prepare(`SELECT host, checks_json FROM host_checks WHERE updated_at >= ?`)
    .bind(freshSince)
    .all<{ host: string; checks_json: string }>();
  for (const { host, checks_json } of checkRows) {
    for (const c of JSON.parse(checks_json) as HostCheck[]) {
      if (c.ok || !c.failing_since || nowMs - Date.parse(c.failing_since) < confirmMs) continue;
      const subject = `${host}: check ${c.name} failing`;
      const minutes = Math.round((nowMs - Date.parse(c.failing_since)) / 60_000);
      await raiseHourly(
        env,
        { severity: "error", kind: "health_check_failed", runnerName: host, message: `${subject} for ${minutes}m (${c.detail || "no detail"})` },
        subject,
        now,
      );
    }
  }

  const { results: hosts } = await env.DB.prepare(
    `SELECT host, disk_used_gb, disk_total_gb FROM telemetry WHERE updated_at >= ?`,
  )
    .bind(freshSince)
    .all<{ host: string; disk_used_gb: number; disk_total_gb: number }>();
  // Memory must stay high across the whole window: one job's spike is not a problem to report.
  const { results: memRows } = await env.DB.prepare(
    `SELECT host, MIN(mem_pct) AS low, COUNT(*) AS n FROM telemetry_samples WHERE ts >= ? GROUP BY host`,
  )
    .bind(new Date(nowMs - MEM_WINDOW_MS).toISOString())
    .all<{ host: string; low: number; n: number }>();
  const memByHost = new Map(memRows.map((m) => [m.host, m]));

  for (const h of hosts) {
    const mem = memByHost.get(h.host);
    if (mem && mem.n >= 2 && mem.low >= memLimit) {
      const subject = `${h.host}: memory`;
      await raiseHourly(
        env,
        { severity: "warning", kind: "resource_pressure", runnerName: h.host, message: `${subject} at or above ${memLimit}% for the last 10 minutes` },
        subject,
        now,
      );
    }
    const diskPct = h.disk_total_gb > 0 ? (h.disk_used_gb / h.disk_total_gb) * 100 : 0;
    if (diskPct >= diskLimit) {
      const subject = `${h.host}: disk`;
      await raiseHourly(
        env,
        { severity: "warning", kind: "resource_pressure", runnerName: h.host, message: `${subject} ${Math.round(diskPct)}% full` },
        subject,
        now,
      );
    }
  }
}
