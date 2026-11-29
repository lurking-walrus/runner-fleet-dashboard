import { afterEach, describe, expect, it, vi } from "vitest";
import { checkExpectedPools, parseExpectedPools } from "../src/expected-pools";
import { runPoll } from "../src/poller";
import { buildState } from "../src/state";
import type { Env } from "../src/types";
import { migratedDb } from "./d1-sqlite";

const START = Date.parse("2026-11-29T12:00:00Z");
const at = (minutes: number) => new Date(START + minutes * 60_000).toISOString();

function setup(expected = "mbp-ubuntu") {
  const { db, raw } = migratedDb();
  const env = { DB: db, EXPECTED_POOLS: expected, OFFLINE_CONFIRM_POLLS: "3" } as unknown as Env;
  const events = () =>
    raw.prepare(`SELECT kind, severity, runner_name FROM events WHERE kind LIKE 'pool_%' ORDER BY id`).all().map((e) => ({ ...e }));
  const poll = (minute: number, ...seen: string[]) => checkExpectedPools(env, new Set(seen), at(minute));
  return { env, raw, events, poll };
}

describe("parseExpectedPools", () => {
  it("trims, drops blanks and duplicates, and treats unset as off", () => {
    expect(parseExpectedPools(" a, b ,,a")).toEqual(["a", "b"]);
    expect(parseExpectedPools(undefined)).toEqual([]);
  });
});

describe("checkExpectedPools", () => {
  it("flags a missing pool only after the confirm polls, then hourly", async () => {
    const { events, poll } = setup();
    await poll(0);
    await poll(2);
    expect(events()).toEqual([]);
    await poll(4);
    expect(events()).toEqual([{ kind: "pool_missing", severity: "error", runner_name: "mbp-ubuntu" }]);
    await poll(6);
    await poll(62);
    expect(events()).toHaveLength(1);
    await poll(64);
    expect(events()).toHaveLength(2);
  });

  it("stays quiet for a gap between registrations and restarts the count", async () => {
    const { events, poll } = setup();
    await poll(0);
    await poll(2);
    await poll(4, "mbp-ubuntu");
    await poll(6);
    await poll(8);
    expect(events()).toEqual([]);
  });

  it("logs the return of a flagged pool and alerts again on a new outage", async () => {
    const { events, poll, raw } = setup();
    for (const m of [0, 2, 4]) await poll(m);
    await poll(6, "mbp-ubuntu");
    expect(events().map((e) => e.kind)).toEqual(["pool_missing", "pool_returned"]);
    expect(raw.prepare(`SELECT * FROM missing_pools`).all()).toEqual([]);
    for (const m of [8, 10, 12]) await poll(m);
    expect(events().map((e) => e.kind)).toEqual(["pool_missing", "pool_returned", "pool_missing"]);
  });

  it("ignores unlisted pools and forgets one removed from the list without an event", async () => {
    const { env, events, poll, raw } = setup();
    for (const m of [0, 2, 4]) await poll(m, "some-other-pool");
    expect(events().map((e) => e.runner_name)).toEqual(["mbp-ubuntu"]);
    (env as { EXPECTED_POOLS: string }).EXPECTED_POOLS = "";
    await poll(6);
    expect(events()).toHaveLength(1);
    expect(raw.prepare(`SELECT * FROM missing_pools`).all()).toEqual([]);
  });
});

describe("runPoll and buildState", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("keeps a vanished pool on the page as down until a runner registers again", async () => {
    const { env, events } = setup();
    Object.assign(env, { POLL_SCOPES: "org:o", GH_PAT: "test" });
    let names: string[] = [];
    vi.stubGlobal("fetch", async () =>
      Response.json({
        total_count: names.length,
        runners: names.map((name, id) => ({ id, name, os: "Linux", status: "online", busy: false, version: "1", labels: [] })),
      }),
    );
    vi.useFakeTimers({ toFake: ["Date"] });
    const tick = async (minute: number) => {
      vi.setSystemTime(START + minute * 60_000);
      await runPoll(env);
      return (await buildState(env)).missing_pools;
    };

    names = ["mbp-ubuntu-1-1795960253"];
    expect(await tick(0)).toEqual([]);
    names = [];
    expect(await tick(2)).toMatchObject([{ pool: "mbp-ubuntu", down: false, missing_since: at(2) }]);
    await tick(4);
    expect(await tick(6)).toMatchObject([{ pool: "mbp-ubuntu", down: true, missing_since: at(2) }]);
    names = ["mbp-ubuntu-1-1795969999"];
    expect(await tick(8)).toEqual([]);
    expect(events().map((e) => e.kind)).toEqual(["pool_missing", "pool_returned"]);
  });
});
