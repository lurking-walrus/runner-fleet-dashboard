# fleet-agent

Zero-dependency Node script that reports one physical host's CPU/RAM/disk/uptime
(and, optionally, [health checks](#health-checks) of its runner machinery) to the
dashboard. Run one instance per **physical machine**, not per runner —
several runner processes on the same box (e.g. the four `ci-host-a-linux*`
runners) share one host and therefore one agent.

`HOST_ID` must equal the runner pool name — the runner name with any trailing `-N`
slot and, for ephemeral/JIT runners, the `-<unix-ts>` suffix stripped. That's how
the dashboard groups a runner fleet back to the resources it runs on:

| Runners | HOST_ID |
|---|---|
| `ci-host-a-linux`, `-2`, `-3`, `-4` | `ci-host-a-linux` |
| `ci-host-b-arm64-1-1791294671`, `-2-1791294702` (ephemeral) | `ci-host-b-arm64` |

A mismatch fails silently: the agent posts fine, but the dashboard shows "no
telemetry agent reporting" for the pool and raises `stale_telemetry`. When a
fleet is re-registered under new names, update `HOST_ID` too.

### Several pools on one machine

If two pools share the same resources (e.g. container runners and a native
runner on one Mac), list both: `HOST_ID=ci-host-b-arm64,ci-host-b-signing`.
The agent takes one reading and reports it under each pool.

If a pool runs inside a resource-capped VM (WSL2 with a `.wslconfig` memory /
`processors` cap, or a Docker Desktop VM), report what its runners can actually
use: run the agent *inside* the VM for that pool, and a second agent on the
host for any pool that runs natively there. For example, on a Windows PC with
ephemeral WSL runners and a native Windows runner, run one agent in WSL with
`HOST_ID=<wsl pool>` and one on Windows with `HOST_ID=<windows pool>`.

On macOS the agent reads disk usage from `/System/Volumes/Data`, not `/`
(which is the read-only system volume, ~10–15 GB used no matter how full the
disk is).

## Config

Copy `.env.example` to `.env` (or export the vars however your platform prefers)
and fill in:

- `DASHBOARD_URL` — the dashboard's public URL (`https://<your dashboard host>`). Comma-separate
  several to report to each (used during a migration); they must share one `TELEMETRY_TOKEN`
- `TELEMETRY_TOKEN` — same value as the dashboard's `TELEMETRY_TOKEN` secret
- `HOST_ID` — see table above
- `LOCATION` — optional, e.g. `"Build host A (Linux)"`
- `HEALTH_CHECKS` — optional, see below

## Health checks

Set `HEALTH_CHECKS` so the dashboard can flag a stopped runner supervisor or egress proxy on this
host. It is a comma-separated list of at most 20 checks (the rest are ignored):

| Spec | Healthy when | Platforms |
|---|---|---|
| `unit:<systemd system unit>` | `systemctl is-active` says `active` | Linux |
| `process:<exact process name>` | `pgrep -x` finds it | Linux, macOS |
| `registration:<systemd unit pattern>` | the runner supervisors in those units logged fewer than 2 failed registrations in the last 10 minutes | Linux |

```bash
HEALTH_CHECKS=unit:docker.service,unit:mbp-ephemeral@1.service,process:squid,registration:mbp-ephemeral@*
```

Each report then carries `checks: [{ name, ok, detail }]`, where `name` is the spec and `detail` is
a short state (`active`, `failed`, `inactive`, `running`, `not running`) or the reason the check
could not run. A check that times out (5s), errors, has an unknown kind or is unsupported on the
platform reports `ok: false`; the rest of the reading is still sent.

- The checks need no privileges and do not use the Docker socket.
- Don't run the agent as a systemd `DynamicUser=yes` service when it has `unit:` checks. A dynamic
  user may not be able to reach the system D-Bus, and then every `unit:` check reports `Failed to
  retrieve unit state: Transport endpoint is not connected` while the units are running. Use an
  ordinary system user (`useradd --system --no-create-home --shell /usr/sbin/nologin fleet-agent`,
  then `User=fleet-agent` in the unit). `process:` checks work either way.
- `registration:` counts the `... (attempt N); retrying in Ns` lines that the gh-automation-private
  runner supervisors log for each failed registration (gh-automation-private#614). With two or
  more in 10 minutes it fails, and `detail` carries GitHub's answer from the supervisor's
  `GitHub <METHOD> <path>: HTTP ...` line, e.g. `3 failed registrations in 10min; last: slot 2:
  GitHub POST /orgs/.../generate-jitconfig: HTTP 403 "API rate limit exceeded ..."; rate limit
  left=0 resets in 512s`. It reads the system journal, so the agent's user must be in the
  `systemd-journal` group (`usermod -aG systemd-journal fleet-agent`, then restart the agent);
  without it the check reports `cannot read the journal`.
- `unit:` queries the system manager, not `systemctl --user`. A unit that does not exist reports
  `inactive`.
- `process:` matches the whole process name literally, not the command line. Linux truncates process
  names to 15 characters, so a longer name never matches there.
- Checks see only the machine (or VM) the agent runs in.
- If several pools are listed in `HOST_ID`, each receives the same checks.

## Install a released version

Install the agent from a release of this repository rather than copying the file, so every host
runs the same versioned source (`AGENT_VERSION` in the file; releases are the repository's `vX.Y.Z`
tags). Pin the tag and the file's SHA-256 in your host config:

```bash
agent/install.sh --version v1.2.1 --sha256 <sha256 of agent/fleet-agent.mjs at that tag> --dest ~/fleet-agent
```

It writes only `<dest>/fleet-agent.mjs` and refuses on a checksum mismatch; `.env` and the service
units below stay yours.

## Run it

```bash
node fleet-agent.mjs           # daemon, reports every 30s
node fleet-agent.mjs --once    # single reading, for cron / Task Scheduler
```

### Linux / WSL — systemd user timer (recommended over a long-running daemon)

```ini
# ~/.config/systemd/user/fleet-agent.service
[Unit]
Description=fleet-agent telemetry report

[Service]
Type=oneshot
EnvironmentFile=%h/fleet-agent/.env
ExecStart=/usr/bin/node %h/fleet-agent/fleet-agent.mjs --once
```

```ini
# ~/.config/systemd/user/fleet-agent.timer
[Unit]
Description=Run fleet-agent every 30s

[Timer]
OnBootSec=10
OnUnitActiveSec=30s

[Install]
WantedBy=timers.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now fleet-agent.timer
```

### macOS — launchd

```xml
<!-- ~/Library/LaunchAgents/com.example.fleet-agent.plist -->
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.example.fleet-agent</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/node</string>
    <string>/opt/fleet-agent/fleet-agent.mjs</string>
    <string>--once</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>DASHBOARD_URL</key><string>https://YOUR-DASHBOARD-HOST</string>
    <key>TELEMETRY_TOKEN</key><string>REPLACE_ME</string>
    <key>HOST_ID</key><string>ci-host-b-arm64</string>
  </dict>
  <key>StartInterval</key><integer>30</integer>
  <key>StandardErrorPath</key><string>/tmp/fleet-agent.err.log</string>
</dict>
</plist>
```

```bash
launchctl load ~/Library/LaunchAgents/com.example.fleet-agent.plist
```

### Windows — Task Scheduler

```powershell
$action = New-ScheduledTaskAction -Execute "node.exe" -Argument "C:\fleet-agent\fleet-agent.mjs --once" -WorkingDirectory "C:\fleet-agent"
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Seconds 30) -RepetitionDuration ([TimeSpan]::MaxValue)
Register-ScheduledTask -TaskName "fleet-agent" -Action $action -Trigger $trigger
```

Set `DASHBOARD_URL`, `TELEMETRY_TOKEN`, `HOST_ID` as system environment
variables first (`setx` or System Properties → Environment Variables) so the
scheduled task inherits them.
