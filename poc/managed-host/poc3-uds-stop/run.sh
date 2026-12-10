#!/usr/bin/env bash
# PoC 3 runner: boots single-writer-hostd.mjs (real RuntimeHost + 0600 UDS + concurrent Desktop observer)
# and executes Go im-gateway remote E2E + full unit test regression check.
set -euo pipefail
REPO=$(cd "$(dirname "$0")/../../.." && pwd)
ROOT=$(mktemp -d /tmp/vetta-poc3-XXXXXX)
trap 'kill "${HOSTD_PID:-}" 2>/dev/null || true; rm -rf "$ROOT"' EXIT

export POC3_ROOT="$ROOT"
export POC3_UDS_SOCKET="$ROOT/runtime.sock"
export POC3_UDS_TOKEN=$(openssl rand -hex 32)
export POC3_CTL_PORT=18996
export POC3_MODEL_PORT=18997
export POC3_CTL_URL="http://127.0.0.1:${POC3_CTL_PORT}"

node "$REPO/poc/managed-host/poc3-uds-stop/single-writer-hostd.mjs" >"$ROOT/hostd.out" 2>"$ROOT/hostd.err" &
HOSTD_PID=$!

for _ in $(seq 1 60); do
  if grep -q '"ready":true' "$ROOT/hostd.out" 2>/dev/null; then break; fi
  if ! kill -0 "$HOSTD_PID" 2>/dev/null; then
    echo "HOSTD_DIED"
    cat "$ROOT/hostd.err"
    exit 1
  fi
  sleep 0.25
done
if ! grep -q '"ready":true' "$ROOT/hostd.out" 2>/dev/null; then
  echo "HOSTD_TIMEOUT"
  cat "$ROOT/hostd.err"
  exit 1
fi

cd "$REPO/apps/im-gateway"
go test -v -count=1 ./internal/hostclient/remote -run TestPoC3_UDS_SingleWriter_And_OutOfBandStop
