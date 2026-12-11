# vetta-hostd

单写者常驻 Agent 主机守护进程。每台用户自有 Linux 主机只跑一个，
独占 `RuntimeHost` 与会话锁；IM、定时、Webhook、Desktop、Team 五类入口都经它串行执行。

## 为什么只有它持有 RuntimeHost

`packages/runtime-node/src/conversation/conversation-ownership-lease.ts` 用
`${sessionPath}.owner.lock` 做进程级排他。桌面、`im-gateway` 各自拉起子进程时必然抢锁
（`ErrSessionLocked`）。PoC 3 实测：会话交给单一宿主后，并发入口零锁冲突。

## 目录

| 文件 | 职责 |
| --- | --- |
| `src/hostd.ts` | 启动编排 |
| `src/control-server.ts` | 控制面 HTTP，双闸鉴权 |
| `src/uds-server.ts` | 本机 UDS 会话通道 |
| `src/agent-runtime.ts` | Agent 监管与触发闸门 |
| `src/sandbox.ts` | 加固 bwrap 参数 |
| `src/credentials.ts` | 凭据（systemd 优先） |
| `src/approvals.ts` | SQLite 审批，重启 fail-closed |
| `src/spec-store.ts` | 规格 CAS 仲裁 |
| `src/trigger-guards.ts` | 幂等回执与单回合熔断 |
| `src/scheduler.ts` | 主机侧定时 |
| `src/audit.ts` | JSONL 审计与脱敏 |

## 安全基线（不可放宽）

1. 密钥不落 `/etc`（PoC 1 实测：加固沙箱仍只读挂载整个 `/etc`）。
2. 沙箱默认 `--unshare-net`，Agent 须显式声明 `outbound_only` 才放行网络。
3. UDS Token 只经 stdin 下发，不进 env / argv / 磁盘。
4. 无人值守 Bot 禁止同 UID `full-access`。
5. 审批超时、主机重启一律按拒绝处理。

## 安装

```bash
sudo bash packaging/install.sh <version>
```

重复执行只切软链，不改 `hostEpoch`；重装须显式 `--reset-identity`，
Desktop 见到 epoch 变化会强制二次确认，不会静默覆盖远端配置。

## 接入清单

`src/headless-runtime.ts` 与 `src/tool-guard.ts` 已完成生产安全闭环接线：

1. 密钥仅经内存态 `AuthStorage` 闭包注入并清 `VETTA_SUBKEY`，不落明文 `auth.json` 与 `models.json`。
2. `createHardenedBashTool` 以同名自定义 `bash` 覆盖内置 `bash` 并禁用 `shell`，Linux 强制走 `runInHardenedSandbox`（默认 `--unshare-net`、清 env、遮蔽 hostd 状态与邻 Agent 目录、`AbortSignal` 强杀进程组、输出 `redactSecrets` 脱敏）。
3. `createHostToolGuardHookFactory` 经 `PreToolUse` 钩子强检触发源降权、`TurnBudget`、Tier 2 硬拦截与 Tier 1 `ApprovalBroker` 异步审批（绑定 `AbortSignal` 供 `/stop` 即时解阻）。
4. 剩余真机待办：真实特权 systemd + Tailscale Linux 主机上实测 `sudo bash install.sh`（AppArmor `bwrap --unshare-net`、`LoadCredentialEncrypted`、`ProtectProc=invisible`、跨机 `WhoIs` 与真外网 IM 长连接）。
