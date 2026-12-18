// Runs the agent as a real process against a stub dashboard, with fake `systemctl` and `pgrep` on
// PATH so the results do not depend on the machine running the tests.
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const AGENT = fileURLToPath(new URL("../agent/fleet-agent.mjs", import.meta.url).href);

let bin: string;

beforeAll(() => {
  bin = mkdtempSync(join(tmpdir(), "fleet-agent-"));
  const fake = (name: string, script: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  // Both are called as `<command> <option> -- <target>`.
  fake(
    "systemctl",
    `case "$3" in
  up.service) echo active ;;
  broken.service) echo failed; exit 3 ;;
  nobus.service) echo "Failed to connect to bus" >&2; exit 1 ;;
  hung.service) exec sleep 60 ;;
esac`,
  );
  fake("pgrep", `case "$3" in squid) echo 42 ;; *) exit 1 ;; esac`);
  // Called as `journalctl ... --unit=<pattern> --grep=...`; prints what --grep would have kept.
  fake(
    "journalctl",
    `for a; do case "$a" in --unit=*) unit="\${a#--unit=}" ;; esac; done
case "$unit" in
  quiet@*) exit 1 ;;
  blip@*) echo "[ephemeral-fleet 1] 01:00:00 could not mint a JIT config for x-1-1 (attempt 1); retrying in 31s" ;;
  stalled@*)
    echo "[ephemeral-fleet 2] 01:00:00 GitHub POST /orgs/O/actions/runners/generate-jitconfig: HTTP 500 \\"boom\\"; rate limit left=4000 resets in 900s"
    echo "[ephemeral-fleet 2] 01:00:00 could not mint a JIT config for x-2-1 (attempt 1); retrying in 33s"
    echo "[ephemeral-fleet 3] 01:01:00 GitHub POST /orgs/O/actions/runners/generate-jitconfig: HTTP 403 \\"API rate limit exceeded\\"; rate limit left=0 resets in 512s"
    echo "[ephemeral-fleet 3] 01:01:00 could not mint a JIT config for x-3-1 (attempt 2); retrying in 58s" ;;
  noperm@*) echo "No journal files were opened due to insufficient permissions." >&2; exit 1 ;;
esac`,
  );
});

afterAll(() => rmSync(bin, { recursive: true, force: true }));

async function report(healthChecks?: string): Promise<Record<string, unknown>> {
  const bodies: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      bodies.push(body);
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const env: Record<string, string> = {
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      DASHBOARD_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      TELEMETRY_TOKEN: "dummy",
      HOST_ID: "test-host",
    };
    if (healthChecks !== undefined) env.HEALTH_CHECKS = healthChecks;
    const code = await new Promise((resolve, reject) => {
      // The Worker's types add required variables to ProcessEnv; the agent gets only these.
      const options = { env: env as unknown as NodeJS.ProcessEnv, stdio: "ignore" as const };
      spawn(process.execPath, [AGENT, "--once"], options).on("error", reject).on("exit", resolve);
    });
    expect(code).toBe(0);
    expect(bodies).toHaveLength(1);
    return JSON.parse(bodies[0]!);
  } finally {
    server.close();
  }
}

// The fakes are shell scripts, and unit checks only run on Linux.
describe.runIf(process.platform === "linux")("fleet-agent health checks", () => {
  it.each([undefined, "", " , "])("omits checks when HEALTH_CHECKS is %j", async (value) => {
    expect(await report(value)).not.toHaveProperty("checks");
  });

  it("reports each check's state, or why it could not run", async () => {
    const { checks } = await report(
      "unit:up.service, unit:broken.service,unit:nobus.service,process:squid,process:gone,disk:/,unit:",
    );
    expect(checks).toEqual([
      { name: "unit:up.service", ok: true, detail: "active" },
      { name: "unit:broken.service", ok: false, detail: "failed" },
      { name: "unit:nobus.service", ok: false, detail: "Failed to connect to bus" },
      { name: "process:squid", ok: true, detail: "running" },
      { name: "process:gone", ok: false, detail: "not running" },
      { name: "disk:/", ok: false, detail: expect.stringContaining("unknown check kind") },
      { name: "unit:", ok: false, detail: "missing unit name" },
    ]);
  });

  it("flags a pool whose supervisors keep failing to register", async () => {
    const { checks } = await report("registration:quiet@*,registration:blip@*,registration:stalled@*,registration:noperm@*");
    expect(checks).toEqual([
      { name: "registration:quiet@*", ok: true, detail: "0 failed registrations in 10min" },
      { name: "registration:blip@*", ok: true, detail: "1 failed registration in 10min" },
      {
        name: "registration:stalled@*",
        ok: false,
        detail:
          '2 failed registrations in 10min; last: slot 3: GitHub POST /orgs/O/actions/runners/generate-jitconfig: HTTP 403 "API rate limit exceeded"; rate limit left=0 resets in 512s',
      },
      { name: "registration:noperm@*", ok: false, detail: "cannot read the journal (add the agent's user to systemd-journal)" },
    ]);
  });

  it("does not treat an object property as a check kind", async () => {
    const { checks } = await report("toString:x");
    expect(checks).toEqual([{ name: "toString:x", ok: false, detail: expect.stringContaining("unknown check kind") }]);
  });

  it("still sends the reading when a check hangs", { timeout: 20_000 }, async () => {
    const body = await report("unit:hung.service,process:squid");
    expect(body.mem_total_mb).toBeGreaterThan(0);
    expect(body.checks).toEqual([
      { name: "unit:hung.service", ok: false, detail: "systemctl timed out after 5s" },
      { name: "process:squid", ok: true, detail: "running" },
    ]);
  });

  it("sends at most 20 checks", async () => {
    const { checks } = await report(Array.from({ length: 25 }, (_, i) => `process:p${i}`).join(","));
    expect(checks).toHaveLength(20);
  });
});
