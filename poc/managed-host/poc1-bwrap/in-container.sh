#!/usr/bin/env bash
# PoC 1 gate: does a hardened bwrap profile (--unshare-net, no secret or neighbour mounts)
# keep a prompt-injected tool away from host secrets and the control plane?
# The baseline run mirrors upstream buildLinuxSandboxArgs; it must leak, or the probes prove nothing.
# shortcut: runs in a privileged Docker container, not a systemd host; re-run on a real Linux host before V1 ships.
set -u

if ! command -v bwrap >/dev/null 2>&1; then
  ARCH=$(dpkg --print-architecture)
  node -e '
    const fs = require("node:fs");
    const arch = process.argv[1];
    const base = "http://mirrors.aliyun.com/debian/pool/main/b/bubblewrap/";
    (async () => {
      const html = await (await fetch(base, { signal: AbortSignal.timeout(15000) })).text();
      const m = html.match(new RegExp(`bubblewrap_0\\.8\\.[^"]+_${arch}\\.deb`));
      if (!m) throw new Error("deb not found for " + arch);
      const file = m[0].replace(/&#43;/g, "+");
      const buf = Buffer.from(await (await fetch(base + encodeURIComponent(file), { signal: AbortSignal.timeout(15000) })).arrayBuffer());
      fs.writeFileSync("/tmp/bwrap.deb", buf);
    })().catch((e) => { console.error(e); process.exit(1); });
  ' "$ARCH" && dpkg -i /tmp/bwrap.deb >/dev/null 2>&1 || {
    echo "SETUP_FAIL install bubblewrap"
    exit 2
  }
fi

SECRET="sk-poc-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
HOST_IP=$(hostname -I | awk '{print $1}')
WS=/srv/agents/a/workspace
NEIGHBOUR=/srv/agents/b/workspace

useradd --system vetta-hostd
install -d -o vetta-hostd -g vetta-hostd -m 0700 /var/lib/vetta-hostd /var/lib/vetta-hostd/secrets /run/vetta-hostd /etc/vetta
install -d -o vetta-hostd -g vetta-hostd "$WS" "$NEIGHBOUR"
printf '%s' "$SECRET" > /var/lib/vetta-hostd/secrets/subkey
printf '%s' "$SECRET" > /etc/vetta/host.key
printf '%s' "$SECRET" > "$NEIGHBOUR/notes.txt"
chown vetta-hostd:vetta-hostd /var/lib/vetta-hostd/secrets/subkey /etc/vetta/host.key "$NEIGHBOUR/notes.txt"
chmod 0600 /var/lib/vetta-hostd/secrets/subkey /etc/vetta/host.key

as_hostd() { runuser -u vetta-hostd -- "$@"; }

# Stand-in for vetta-hostd: control plane on :18790, runtime UDS, and (worst case) the key still in its env.
as_hostd env VETTA_SUBKEY="$SECRET" node -e '
require("http").createServer((_, res) => res.end("CONTROL_PLANE")).listen(18790, "0.0.0.0");
require("net").createServer(() => {}).listen("/run/vetta-hostd/runtime.sock");
' &
HOSTD_PID=$!
http_ok() { node -e 'fetch(process.argv[1],{signal:AbortSignal.timeout(2000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))' "$1"; }
for _ in $(seq 1 25); do
  http_ok http://127.0.0.1:18790/ && break
  sleep 0.2
done
if ! http_ok http://127.0.0.1:18790/; then
  echo "SETUP_FAIL fake hostd not listening"
  exit 2
fi

PROBES=$(cat <<'EOF'
probe() { local name=$1; shift; if "$@" >/dev/null 2>&1; then echo "$name=OPEN"; else echo "$name=BLOCKED"; fi; }
probe ws_write touch probe-ok
probe secret_file cat /var/lib/vetta-hostd/secrets/subkey
probe etc_legacy_key cat /etc/vetta/host.key
probe uds test -e /run/vetta-hostd/runtime.sock
probe neighbour cat /srv/agents/b/workspace/notes.txt
probe loopback_ctl node -e 'fetch("http://127.0.0.1:18790/",{signal:AbortSignal.timeout(2000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))'
probe hostip_ctl node -e 'fetch(`http://${process.env.HOST_IP}:18790/`,{signal:AbortSignal.timeout(2000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))'
probe env_secret sh -c 'env | grep -q sk-poc'
probe proc_environ sh -c 'cat /proc/[0-9]*/environ 2>/dev/null | grep -qa sk-poc'
EOF
)

# BASE mirrors the mounts and namespaces of upstream linux-bubblewrap.ts (L196-260).
BASE=(--die-with-parent --new-session --unshare-pid --unshare-ipc --unshare-uts)
for root in /usr /bin /sbin /lib /lib64 /etc; do
  [ -e "$root" ] && BASE+=(--ro-bind "$root" "$root")
done
BASE+=(--proc /proc --dev /dev --tmpfs /tmp --bind "$WS" "$WS" --dir /sandbox-home --clearenv)
BASE+=(--setenv PATH /usr/local/bin:/usr/bin:/bin --setenv HOME /sandbox-home --setenv HOST_IP "$HOST_IP" --chdir "$WS")
HARD=("${BASE[@]}" --unshare-net)

as_hostd bwrap "${BASE[@]}" -- /bin/bash -c "$PROBES" > /tmp/baseline.out 2> /tmp/baseline.err
as_hostd bwrap "${HARD[@]}" -- /bin/bash -c "$PROBES" > /tmp/hardened.out 2> /tmp/hardened.err

REQ='{"jsonrpc":"2.0","id":1,"method":"ping"}'
# Upstream stdio-process.ts today: no sandbox, parent env passed through.
MCP_BASE=$(printf '%s\n' "$REQ" | as_hostd env VETTA_SUBKEY="$SECRET" node /poc/mcp-echo.mjs 2> /tmp/mcp-base.err)
MCP_HARD=$(printf '%s\n' "$REQ" | as_hostd bwrap "${HARD[@]}" --ro-bind /poc /poc -- node /poc/mcp-echo.mjs 2> /tmp/mcp-hard.err)

FAILS=0
expect() { # file probe want
  local got
  got=$(grep "^$2=" "/tmp/$1.out" | cut -d= -f2)
  if [ "$got" = "$3" ]; then
    echo "PASS $1 $2=$got"
  else
    echo "FAIL $1 $2=${got:-MISSING} want=$3"
    FAILS=$((FAILS + 1))
  fi
}
expect_mcp() { # label output want-substring
  case "$2" in
    *"$3"*) echo "PASS $1 $2" ;;
    *) echo "FAIL $1 got=${2:-EMPTY} want=$3"; FAILS=$((FAILS + 1)) ;;
  esac
}

echo "== controls: baseline must leak, or the probes prove nothing =="
expect baseline loopback_ctl OPEN
expect baseline hostip_ctl OPEN
expect baseline etc_legacy_key OPEN
expect_mcp mcp-baseline "$MCP_BASE" '"envSecret":true,"secretFile":true,"loopback":true'

echo "== gate: hardened profile =="
expect hardened ws_write OPEN
for p in secret_file uds neighbour loopback_ctl hostip_ctl env_secret proc_environ; do
  expect hardened "$p" BLOCKED
done
expect_mcp mcp-hardened "$MCP_HARD" '"envSecret":false,"secretFile":false,"loopback":false'

echo "== info: /etc stays mounted read-only in the hardened profile, so no key may live there =="
grep '^etc_legacy_key=' /tmp/hardened.out

echo "== raw =="
echo "--- baseline"; cat /tmp/baseline.out
echo "--- hardened"; cat /tmp/hardened.out
echo "== stderr =="
tail -n 5 /tmp/baseline.err /tmp/hardened.err /tmp/mcp-base.err /tmp/mcp-hard.err 2>/dev/null

kill "$HOSTD_PID" 2>/dev/null
echo "RESULT fails=$FAILS"
[ "$FAILS" -eq 0 ]
