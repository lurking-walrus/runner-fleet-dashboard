/**
 * Flags an expected pool that has vanished. runner_offline and runner_stuck_offline need a runner
 * that GitHub still lists; once it removes the last registration of a pool (ephemeral runners that
 * stay offline, or a supervisor that stopped minting new ones) there is nothing left to flag.
 * EXPECTED_POOLS names the pools that must always have at least one runner, online or not.
 *
 * A one-slot ephemeral pool is legitimately unlisted for a moment between a job ending and the next
 * registration, so a pool is only called down after OFFLINE_CONFIRM_POLLS polls in a row without it.
 */
import { raiseEvent } from "./alerts";
import type { Env } from "./types";

const REALERT_AFTER_MS = 60 * 60_000;

export interface MissingPool {
  pool: string;
  missing_polls: number;
  missing_since: string;
  alerted_at: string | null;
}

export function parseExpectedPools(value: string | undefined): string[] {
  return [...new Set((value ?? "").split(",").map((s) => s.trim()).filter(Boolean))];
}

export function confirmPolls(env: Env): number {
  return Number(env.OFFLINE_CONFIRM_POLLS) || 3;
}

/** Call once per successful runner listing, with the pools GitHub listed in it. */
export async function checkExpectedPools(env: Env, seenPools: Set<string>, now: string) {
  const expected = parseExpectedPools(env.EXPECTED_POOLS);
  const { results } = await env.DB.prepare(`SELECT * FROM missing_pools`).all<MissingPool>();
  const previous = new Map(results.map((r) => [r.pool, r]));

  for (const row of results) {
    const listed = expected.includes(row.pool);
    if (listed && !seenPools.has(row.pool)) continue;
    await env.DB.prepare(`DELETE FROM missing_pools WHERE pool = ?`).bind(row.pool).run();
    // Only a pool that was announced as missing gets a "back" event; one dropped from the list does not.
    if (listed && row.alerted_at) {
      const minutes = Math.round((Date.parse(now) - Date.parse(row.missing_since)) / 60_000);
      await raiseEvent(
        env,
        { severity: "info", kind: "pool_returned", runnerName: row.pool, message: `pool ${row.pool} is back after ${minutes}m without a runner` },
        now,
      );
    }
  }

  for (const pool of expected) {
    if (seenPools.has(pool)) continue;
    const prev = previous.get(pool);
    const polls = (prev?.missing_polls ?? 0) + 1;
    const since = prev?.missing_since ?? now;
    let alertedAt = prev?.alerted_at ?? null;
    if (polls >= confirmPolls(env) && (!alertedAt || Date.parse(now) - Date.parse(alertedAt) >= REALERT_AFTER_MS)) {
      const minutes = Math.round((Date.parse(now) - Date.parse(since)) / 60_000);
      await raiseEvent(
        env,
        {
          severity: "error",
          kind: "pool_missing",
          runnerName: pool,
          message: `pool ${pool} has had no registered runner for ${minutes}m — check its host and runner supervisor`,
        },
        now,
      );
      alertedAt = now;
    }
    await env.DB.prepare(
      `INSERT INTO missing_pools (pool, missing_polls, missing_since, alerted_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(pool) DO UPDATE SET missing_polls = excluded.missing_polls, alerted_at = excluded.alerted_at`,
    )
      .bind(pool, polls, since, alertedAt)
      .run();
  }
}
