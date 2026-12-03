#!/usr/bin/env bash
# Stop the E2E server of this home (if running), wipe the home and start it again.
# Usage: [E2E_PORT_BASE=7720] [E2E_WORKER_PORT_BASE=9600] e2e/fresh.sh <home> [log]
# State of the run (TOTP secret, sessions) is kept per port base, so two test servers do not share it.
set -euo pipefail
HOME_DIR="$1"; LOG="${2:-$HOME_DIR.log}"
PORT="${E2E_PORT_BASE:-7720}"
cd "$(dirname "$0")/.."
pkill -TERM -f "moonpie-server start --home $HOME_DIR\$" 2>/dev/null || true
pkill -TERM -f "real-server.mjs --home $HOME_DIR " 2>/dev/null || true
pkill -TERM -f "fixture-server.mjs --home $HOME_DIR " 2>/dev/null || true
for _ in $(seq 1 40); do ss -ltn | grep -q ":$PORT " || break; sleep 0.5; done
if ss -ltn | grep -q ":$PORT "; then echo "port $PORT is still taken by another server; choose another E2E_PORT_BASE" >&2; exit 1; fi
STATE_DIR="${E2E_STATE_DIR:-e2e}"
rm -f "$STATE_DIR"/.state.json "$STATE_DIR"/.session-*.json
(nohup node e2e/real-server.mjs --home "$HOME_DIR" --fresh > "$LOG" 2>&1 &)
for _ in $(seq 1 60); do curl -s -o /dev/null "http://127.0.0.1:$PORT/health" && break; sleep 0.5; done
curl -s "http://127.0.0.1:$PORT/api/setup/status"; echo
