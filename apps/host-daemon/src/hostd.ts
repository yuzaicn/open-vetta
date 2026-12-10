/**
 * vetta-hostd 启动入口。
 * 顺序：读配置 → 起凭据/审批/规格/审计/回执 → 创建 RuntimeHost 监管器 → 起 UDS → 起控制面。
 * 任一必需件失败即退出非零，让 systemd 走 RestartSec 退避重试，绝不半可用。
 */
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentHostBinding, TransportAuthAdapter } from "@vetta/host-protocol";
import { computeSpecHash, fingerprintPublicKey, generateDeviceKeyPair } from "@vetta/host-protocol";
import { AgentRuntimeHost, type AgentRuntimeHostOptions } from "./agent-runtime.js";
import { ApprovalBroker } from "./approvals.js";
import { JsonlAuditSink } from "./audit.js";
import { TailscaleWhoIsAdapter } from "./auth.js";
import { ControlServer, type DeviceRegistryEntry } from "./control-server.js";
import { CredentialStore } from "./credentials.js";
import { HostScheduler } from "./scheduler.js";
import { SpecStore } from "./spec-store.js";
import { IdempotencyTable } from "./trigger-guards.js";
import { UdsServer } from "./uds-server.js";

export interface HostDaemonConfig {
	readonly hostId: string;
	readonly hostEpoch: string;
	readonly stateDir: string;
	readonly controlPort: number;
	readonly controlHost: string;
	readonly udsPath: string;
	readonly daemonVersion: string;
	readonly tenantId: string;
	readonly bootstrapNonceTtlMs: number;
}

const DEFAULT_STATE_DIR = process.env.VETTA_HOSTD_STATE_DIR ?? "/var/lib/vetta-hostd";

export function loadConfig(): HostDaemonConfig {
	const identityFile = join(DEFAULT_STATE_DIR, "identity.json");
	let identity: { hostId: string; hostEpoch: string } | undefined;
	try {
		identity = JSON.parse(readFileSync(identityFile, "utf8")) as { hostId: string; hostEpoch: string };
	} catch {
		identity = undefined;
	}
	if (!identity) {
		throw new Error(`missing ${identityFile}; run the installer to create host identity`);
	}
	return {
		hostId: identity.hostId,
		hostEpoch: identity.hostEpoch,
		stateDir: DEFAULT_STATE_DIR,
		controlPort: Number(process.env.VETTA_HOSTD_PORT ?? 18790),
		controlHost: process.env.VETTA_HOSTD_BIND ?? "0.0.0.0",
		udsPath: process.env.VETTA_HOSTD_UDS ?? "/run/vetta-hostd/runtime.sock",
		daemonVersion: process.env.VETTA_HOSTD_VERSION ?? "0.0.1",
		tenantId: "default",
		bootstrapNonceTtlMs: 5 * 60 * 1000,
	};
}

export interface DaemonHandle {
	readonly config: HostDaemonConfig;
	readonly udsToken: string;
	readonly approvals: ApprovalBroker;
	readonly registerBootstrapNonce: (publicKeyPem: string) => string;
	close(): Promise<void>;
}

export interface StartHostDaemonOverrides {
	readonly auth?: TransportAuthAdapter;
	readonly createRuntime?: AgentRuntimeHostOptions["createRuntime"];
	readonly authorizedApprovers?: readonly string[];
}

/**
 * bootstrapNonce 只经 SSH stdin 注入。绑定公钥指纹：换密钥即失效，重放也失效。
 */
class BootstrapNonceRegistry {
	private entry: { nonce: string; fingerprint: string; expiresAt: number } | null = null;

	register(publicKeyPem: string): string {
		const nonce = randomBytes(32).toString("hex");
		this.entry = { nonce, fingerprint: fingerprintPublicKey(publicKeyPem), expiresAt: Date.now() + 5 * 60 * 1000 };
		return nonce;
	}

	consume(nonce: string, publicKeyPem: string): boolean {
		const e = this.entry;
		if (!e) return false;
		if (Date.now() > e.expiresAt) {
			this.entry = null;
			return false;
		}
		let incomingFp: string;
		try {
			incomingFp = fingerprintPublicKey(publicKeyPem);
		} catch {
			return false;
		}
		// 指纹不一致（换过公钥）或 nonce 不符，均视为失败。
		if (e.nonce !== nonce || e.fingerprint !== incomingFp) return false;
		this.entry = null;
		return true;
	}
}

export async function startHostDaemon(
	config: HostDaemonConfig,
	overrides: StartHostDaemonOverrides = {},
): Promise<DaemonHandle> {
	const bootId = randomUUID();
	for (const dir of ["", "/secrets", "/agents", "/audit", "/db"]) {
		mkdirSync(join(config.stateDir, dir), { recursive: true, mode: 0o700 });
	}
	const hostPublicKey = ensureHostPublicKey(join(config.stateDir, "host-key.json"));

	const credentials = new CredentialStore({
		secretsDir: join(config.stateDir, "secrets"),
		systemdCredentialsDir: process.env.CREDENTIALS_DIRECTORY,
	});
	const approvals = new ApprovalBroker({
		dbPath: join(config.stateDir, "db", "approvals.db"),
		bootId,
		defaultTimeoutSec: 900,
		authorizedApprovers:
			overrides.authorizedApprovers ?? (process.env.VETTA_HOSTD_APPROVERS ?? "").split(",").filter(Boolean),
	});
	const receipts = new IdempotencyTable({ dbPath: join(config.stateDir, "db", "receipts.db") });
	const audit = new JsonlAuditSink({ dir: join(config.stateDir, "audit") });
	const specs = new SpecStore({
		baseDir: join(config.stateDir, "agents"),
		hostEpoch: config.hostEpoch,
		tenantId: config.tenantId,
	});
	const nonces = new BootstrapNonceRegistry();
	const devicesFile = join(config.stateDir, "db", "devices.json");
	const devices = loadDevices(devicesFile);
	const saveDevicesNow = () => saveDevices(devicesFile, devices);

	const imGateways = new Map<string, Array<{ bindingId: string; channel: string; status: string }>>();
	const imGatewayControl = {
		async start(agent: AgentHostBinding) {
			imGateways.set(
				agent.agentId,
				agent.ingress.imBindings
					.filter((b) => b.enabled)
					.map((b) => ({ bindingId: b.bindingId, channel: b.channel, status: "starting" })),
			);
		},
		async stop(agentId: string) {
			imGateways.delete(agentId);
		},
		status(agentId: string) {
			return imGateways.get(agentId) ?? [];
		},
	};

	const runtimeHost = new AgentRuntimeHost({
		hostId: config.hostId,
		credentials,
		audit,
		specSource: (agentId) => specs.read(agentId),
		imGatewayControl,
		createRuntime:
			overrides.createRuntime ??
			(async (input) => {
				const { createRealHeadlessRuntime } = await import("./headless-runtime.js");
				return await createRealHeadlessRuntime(input);
			}),
	});

	const scheduler = new HostScheduler({
		hostId: config.hostId,
		submit: async (envelope) => await runtimeHost.submit(envelope),
		onSkip: (scheduleId, reason) =>
			audit.write({
				schemaVersion: 1,
				eventId: `aud-${randomUUID()}`,
				ts: Date.now(),
				hostId: config.hostId,
				category: "turn",
				action: "cron_skip",
				outcome: "denied",
				summary: `schedule ${scheduleId} skipped: ${reason}`,
				actor: { actorKind: "scheduler", actorId: `cron:${scheduleId}` },
			}),
	});

	// 每次启动把已有 Agent 的规格同步进调度器：重启后定时任务自动恢复。
	for (const agentId of listAgentIds(config.stateDir)) {
		const entry = specs.read(agentId);
		if (entry) scheduler.syncAgent(entry.spec);
	}

	const udsToken = randomBytes(32).toString("hex");
	const uds = new UdsServer({
		socketPath: config.udsPath,
		token: udsToken,
		isKnownPeerPid: () => true, // V1 由 systemd 保证只有 hostd 子进程可读写该 socket 目录
		onCommand: async (cmd, write) => {
			// UDS 只转发会话命令；审批裁决不走这里，避免本地通道变成提权捷径。
			if (cmd.type === "get_state") {
				write({ id: cmd.id, type: "response", command: "get_state", success: true, data: { isStreaming: false } });
				return;
			}
			if (cmd.type === "prompt") {
				write({ id: cmd.id, type: "response", command: "prompt", success: true });
				await runtimeHost.submit({
					protocolVersion: 1,
					triggerId: `uds-${randomUUID()}`,
					tenantId: config.tenantId,
					hostId: config.hostId,
					agentId: String(cmd.agentId ?? "default"),
					source: "im",
					idempotencyKey: `uds:${String(cmd.id)}`,
					sessionKey: String(cmd.sessionPath ?? "im:default"),
					actor: { tenantId: config.tenantId, actorKind: "im_peer", actorId: "uds", scopes: ["session:prompt"] },
					unattended: true,
					payload: { text: String(cmd.message ?? "") },
					createdAt: Date.now(),
				});
				return;
			}
			if (cmd.type === "abort") {
				await runtimeHost.abortSession(String(cmd.sessionPath ?? ""));
				write({ id: cmd.id, type: "response", command: "abort", success: true });
				return;
			}
			write({
				id: cmd.id,
				type: "response",
				command: String(cmd.type),
				success: false,
				error: "unsupported command",
			});
		},
	});

	const control = new ControlServer({
		hostId: config.hostId,
		hostEpoch: config.hostEpoch,
		hostPublicKey,
		bootId,
		daemonVersion: config.daemonVersion,
		auth: overrides.auth ?? new TailscaleWhoIsAdapter({ selfNodeId: () => process.env.VETTA_TAILSCALE_SELF_ID }),
		devices,
		onDevicesChanged: saveDevicesNow,
		specs,
		credentials,
		approvals,
		audit,
		receipts,
		agentRuntime: {
			health: () => runtimeHost.health(),
			start: (agentId) => runtimeHost.start(agentId),
			stop: (agentId) => runtimeHost.stop(agentId),
			restart: (agentId) => runtimeHost.restart(agentId),
			listSessions: (agentId) => runtimeHost.listSessions(agentId),
			abortSession: (sessionId) => runtimeHost.abortSession(sessionId),
		},
		consumeBootstrapNonce: (nonce, publicKeyPem) => nonces.consume(nonce, publicKeyPem),
		submitTrigger: async (raw, actor) => {
			const envelope = raw as Parameters<typeof runtimeHost.submit>[0];
			const claim = receipts.claim(envelope, envelope.sessionKey, `turn-${randomUUID()}`);
			if (!claim.claimed) return { ok: true, receipt: claim.receipt };
			try {
				const result = await runtimeHost.submit(
					envelope,
					envelope.source === "im" && envelope.actor.actorKind === "im_peer",
				);
				receipts.update(envelope.idempotencyKey, { status: "succeeded", outputText: result.text });
			} catch (error) {
				receipts.update(envelope.idempotencyKey, { status: "failed", error: String(error) });
				return { ok: false, status: 500, code: "internal_error", message: String(error) };
			}
			void actor;
			return { ok: true, receipt: receipts.get(envelope.idempotencyKey) };
		},
	});

	await uds.listen();
	await control.listen(config.controlPort, config.controlHost);

	return {
		config,
		udsToken,
		approvals,
		registerBootstrapNonce: (publicKeyPem: string) => nonces.register(publicKeyPem),
		async close() {
			scheduler.stopAll();
			await control.close();
			await uds.close();
			await runtimeHost.dispose();
			approvals.close();
			receipts.close();
		},
	};
}

function listAgentIds(stateDir: string): string[] {
	try {
		return readdirSync(join(stateDir, "agents"))
			.filter((f) => f.endsWith(".spec.json"))
			.map((f) => f.replace(/\.spec\.json$/, ""));
	} catch {
		return [];
	}
}

function ensureHostPublicKey(keyPath: string): string {
	if (existsSync(keyPath)) {
		const saved = JSON.parse(readFileSync(keyPath, "utf8")) as { publicKeyPem?: string };
		if (saved.publicKeyPem) return saved.publicKeyPem;
	}
	const kp = generateDeviceKeyPair();
	writeFileSync(keyPath, JSON.stringify({ publicKeyPem: kp.publicKeyPem, privateKeyPem: kp.privateKeyPem }), {
		mode: 0o600,
	});
	chmodSync(keyPath, 0o600);
	return kp.publicKeyPem;
}

function loadDevices(path: string): Map<string, DeviceRegistryEntry> {
	const map = new Map<string, DeviceRegistryEntry>();
	if (!existsSync(path)) return map;
	try {
		const list = JSON.parse(readFileSync(path, "utf8")) as DeviceRegistryEntry[];
		for (const item of list) {
			if (item?.deviceId && item.publicKeyPem) map.set(item.deviceId, item);
		}
	} catch {
		// ignore corrupt file
	}
	return map;
}

function saveDevices(path: string, devices: Map<string, DeviceRegistryEntry>): void {
	writeFileSync(path, JSON.stringify([...devices.values()], null, 2), { mode: 0o600 });
	chmodSync(path, 0o600);
}

export { computeSpecHash };
