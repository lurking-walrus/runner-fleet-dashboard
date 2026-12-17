#!/usr/bin/env bash
# Installs fleet-agent.mjs from a RELEASE of this repository, checked against a SHA-256, so every
# host runs one versioned source instead of a vendored copy that drifts.
#
#   agent/install.sh --version v1.3.0 --sha256 <64 hex> [--dest ~/fleet-agent] [--repo owner/name]
#
# The checksum is the release's agent file hash (`sha256sum agent/fleet-agent.mjs` at that tag);
# the deploying org pins both in its own host config. Writes only <dest>/fleet-agent.mjs (atomic
# rename, mode 0644). It does not touch <dest>/.env (DASHBOARD_URL, TELEMETRY_TOKEN, HOST_ID) or any
# service unit: see agent/README.md for those.
set -euo pipefail

version="" sha="" dest="${HOME}/fleet-agent" repo="lurking-walrus/runner-fleet-dashboard"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --version) version="${2:-}"; shift 2 ;;
    --sha256) sha="${2:-}"; shift 2 ;;
    --dest) dest="${2:-}"; shift 2 ;;
    --repo) repo="${2:-}"; shift 2 ;;
    -h | --help) sed -n '2,10p' "$0"; exit 0 ;;
    *) echo "install.sh: unknown argument $1" >&2; exit 2 ;;
  esac
done
[[ "$version" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "install.sh: --version must be a release tag like v1.3.0" >&2; exit 2; }
[[ "$sha" =~ ^[0-9a-f]{64}$ ]] || { echo "install.sh: --sha256 must be 64 lowercase hex characters" >&2; exit 2; }
[[ "$repo" =~ ^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$ ]] || { echo "install.sh: --repo must be owner/name" >&2; exit 2; }

mkdir -p "$dest"
tmp="$(mktemp "$dest/.fleet-agent.XXXXXX")"
trap 'rm -f "$tmp"' EXIT
curl -fsSL --retry 3 -o "$tmp" "https://raw.githubusercontent.com/${repo}/${version}/agent/fleet-agent.mjs"
if command -v sha256sum >/dev/null; then got="$(sha256sum "$tmp" | cut -d' ' -f1)"; else got="$(shasum -a 256 "$tmp" | cut -d' ' -f1)"; fi
if [ "$got" != "$sha" ]; then
  echo "install.sh: checksum mismatch for ${repo}@${version} (got $got, want $sha); nothing installed" >&2
  exit 1
fi
chmod 0644 "$tmp"
mv -f "$tmp" "$dest/fleet-agent.mjs"
trap - EXIT
echo "installed fleet-agent $(sed -n 's/^const AGENT_VERSION = "\(.*\)";$/\1/p' "$dest/fleet-agent.mjs") from ${repo}@${version} to $dest/fleet-agent.mjs"
