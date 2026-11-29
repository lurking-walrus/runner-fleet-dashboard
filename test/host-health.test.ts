import { afterEach, describe, expect, it, vi } from "vitest";
import { detectHostIssues, parseChecks, saveHostChecks } from "../src/host-health";
import worker from "../src/index";
import { buildState } from "../src/state";
import type { Env } from "../src/types";
import { migratedDb } from "./d1-sqlite";

const START = Date.parse("2026-11-29T12:00:00Z");
const at = (minutes: number) => new Date(START + minutes * 60_000).toISOString();

function setup(extra: Record<string, string> = {}) {
  const { db, raw } = migratedDb();
  const env = { DB: db, TELEMETRY_STALE_MINUTES: "10", HEALTH_CHECK_CONFIRM_MINUTES: "5", ...extra } as unknown as Env;
  const events = () => raw.prepare(`SELECT kind, runner_name, message FROM events ORDER BY id`).all().map((e) => ({ ...e }));
  const host = (minute: number, disk = 10) =>
    raw
      .prepare(`INSERT OR REPLACE INTO telemetry (host, disk_used_gb, disk_total_gb, updated_at) VALUES ('h', ?, 100, ?)`)
      .run(disk, at(minute));
  const sample = (minute: number, mem: number) =>
    raw.prepare(`INSERT INTO telemetry_samples (host, ts, cpu_pct, mem_pct) VALUES ('h', ?, 1, ?)`).run(at(minute), mem);
  return { env, db, raw, events, host, sample };
}

const down = [{ name: "process:squid", ok: false, detail: "not running" }];
const up = [{ name: "process:squid", ok: true, detail: "running" }];

afterEach(() => vi.unstubAllGlobals());

describe("parseChecks", () => {
  it("drops malformed entries and bounds the rest", () => {
    expect(parseChecks("nope")).toEqual([]);
    expect(parseChecks([null, { name: 1, ok: true }, { name: "a", ok: "yes" }, { name: "b", ok: true }])).toEqual([
      { name: "b", ok: true, detail: "" },
    ]);
    const many = parseChecks(Array.from({ length: 30 }, () => ({ name: "x".repeat(500), ok: false, detail: "y".repeat(500) })));
    expect(many).toHaveLength(20);
    expect([many[0]!.name.length, many[0]!.detail.length]).toEqual([120, 200]);
  });
});

describe("health checks", () => {
  it("alerts once a check has failed long enough, then hourly, and resets on recovery", async () => {
    const { env, db, events } = setup();
    const report = async (minute: number, checks: unknown) => {
      await saveHostChecks(db, "h", checks, at(minute));
      await detectHostIssues(env, at(minute));
    };
    await report(0, down);
    await report(4, down);
    expect(events()).toEqual([]);
    await report(6, down);
    await report(8, down);
    expect(events()).toEqual([
      { kind: "health_check_failed", runner_name: "h", message: "h: check process:squid failing for 6m (not running)" },
    ]);
    await report(67, down);
    expect(events()).toHaveLength(2);
    await report(68, up);
    await report(130, down);
    await report(132, down);
    expect(events()).toHaveLength(2);
  });

  it("ignores checks from a host that stopped reporting, and removes them when the agent drops them", async () => {
    const { env, db, raw, events } = setup();
    await saveHostChecks(db, "h", down, at(0));
    await detectHostIssues(env, at(30));
    expect(events()).toEqual([]);
    await saveHostChecks(db, "h", undefined, at(31));
    expect(raw.prepare(`SELECT * FROM host_checks`).all()).toEqual([]);
  });

  it("sends the event to the webhook", async () => {
    const { env, db } = setup({ ALERT_WEBHOOK_URL: "https://hooks.example/x" });
    const posted: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      posted.push(String(init.body));
      return new Response(null, { status: 204 });
    });
    await saveHostChecks(db, "h", down, at(0));
    await saveHostChecks(db, "h", down, at(6));
    await detectHostIssues(env, at(6));
    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain("process:squid");
  });

  it("stores checks posted to /api/telemetry and returns them in the state", async () => {
    const { env } = setup({ TELEMETRY_TOKEN: "t" });
    const res = await worker.fetch(
      new Request("https://x/api/telemetry", {
        method: "POST",
        headers: { authorization: "Bearer t" },
        body: JSON.stringify({ host: "h", cpu_pct: 1, cpu_count: 1, mem_used_mb: 1, mem_total_mb: 2, checks: down }),
      }),
      env,
    );
    expect(res.status).toBe(204);
    expect((await buildState(env)).host_checks.h!.checks).toMatchObject([{ name: "process:squid", ok: false }]);
  });
});

describe("resource pressure", () => {
  it("needs memory to stay high across the window", async () => {
    const { env, events, host, sample } = setup();
    host(10);
    sample(0, 50);
    sample(5, 95);
    sample(10, 96);
    await detectHostIssues(env, at(10));
    expect(events()).toEqual([]);
    host(16);
    sample(15, 97);
    await detectHostIssues(env, at(16));
    await detectHostIssues(env, at(18));
    expect(events()).toEqual([{ kind: "resource_pressure", runner_name: "h", message: "h: memory at or above 90% for the last 10 minutes" }]);
  });

  it("flags a full disk separately from memory", async () => {
    const { env, events, host } = setup();
    host(0, 93);
    await detectHostIssues(env, at(0));
    expect(events().map((e) => e.message)).toEqual(["h: disk 93% full"]);
  });
});
