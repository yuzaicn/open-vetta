#!/usr/bin/env bash
# vetta-hostd 幂等安装/升级脚本。由 Desktop 经既有 SSH 通道上传并执行。
# 幂等：重复执行只切软链，不改已存在的 hostEpoch（重装会换 epoch，必须显式 --reset-identity）。
set -euo pipefail

VERSION="${1:?usage: install.sh <version> [--reset-identity]}"
RESET_IDENTITY="${2:-}"
ROOT=/opt/vetta
RELEASE="$ROOT/releases/$VERSION"
STATE=/var/lib/vetta-hostd

command -v node >/dev/null || { echo "node 22 required" >&2; exit 2; }
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
[ "$NODE_MAJOR" -ge 22 ] || { echo "node >= 22 required, found $(node -v)" >&2; exit 2; }

id -u vetta-hostd >/dev/null 2>&1 || useradd --system --create-home=false --shell /usr/sbin/nologin vetta-hostd

install -d -o vetta-hostd -g vetta-hostd -m 0700 "$STATE" "$STATE/secrets" "$STATE/agents" "$STATE/audit" "$STATE/db" "$STATE/systemd"
install -d -o vetta-hostd -g vetta-hostd -m 0700 /run/vetta-hostd

# Ubuntu 24.04+ 默认开启 kernel.apparmor_restrict_unprivileged_userns=1，缺 bwrap profile 会导致 --unshare-net 报 Permission denied。
if [ "$(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" = "1" ] && [ ! -f /etc/apparmor.d/bwrap ]; then
  cat > /etc/apparmor.d/bwrap <<'EOF'
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
}
EOF
  apparmor_parser -r /etc/apparmor.d/bwrap
fi

# 首次安装生成主机主密钥并用 systemd-creds 密文封装，供 LoadCredentialEncrypted=host-master 使用。
MASTER_CRED="$STATE/systemd/host-master.cred"
if [ ! -f "$MASTER_CRED" ] || [ "$RESET_IDENTITY" = "--reset-identity" ]; then
  node -e 'process.stdout.write(require("crypto").randomBytes(32))' \
    | systemd-creds encrypt --name=host-master - "$MASTER_CRED"
  chown root:root "$MASTER_CRED"
  chmod 0600 "$MASTER_CRED"
fi

# 身份：hostId + hostEpoch。只创建一次，除非显式 --reset-identity。
IDENTITY="$STATE/identity.json"
if [ ! -f "$IDENTITY" ] || [ "$RESET_IDENTITY" = "--reset-identity" ]; then
  HOST_ID=$(node -p 'require("crypto").randomUUID()')
  HOST_EPOCH=$(node -p 'require("crypto").randomUUID()')
  printf '{"hostId":"%s","hostEpoch":"%s","createdAt":%s}\n' "$HOST_ID" "$HOST_EPOCH" "$(date +%s000)" \
    > "$IDENTITY"
  chown vetta-hostd:vetta-hostd "$IDENTITY"
  chmod 0600 "$IDENTITY"
fi

# 版本目录与软链；旧版本保留一份用于回滚。
[ -d "$RELEASE" ] || { echo "release dir $RELEASE missing" >&2; exit 3; }
install -d -o vetta-hostd -g vetta-hostd -m 0700 "$ROOT"
ln -sfn "$RELEASE" "$ROOT/current.tmp"
mv -Tf "$ROOT/current.tmp" "$ROOT/current"

install -m 0644 "$RELEASE/packaging/vetta-hostd.service" /etc/systemd/system/vetta-hostd.service
systemctl daemon-reload
systemctl enable vetta-hostd.service
systemctl restart vetta-hostd.service

for _ in $(seq 1 30); do
  if systemctl is-active --quiet vetta-hostd.service; then break; fi
  sleep 1
done
systemctl is-active --quiet vetta-hostd.service || {
  echo "vetta-hostd failed to start; recent journal:" >&2
  journalctl -u vetta-hostd.service -n 30 --no-pager >&2
  exit 4
}

echo "vetta-hostd $VERSION installed and running"
