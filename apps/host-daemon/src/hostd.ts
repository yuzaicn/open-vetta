/**
 * vetta-hostd 启动入口。
 * 顺序：读配置 → 起凭据/审批/规格/审计/回执 → 创建 RuntimeHost 监管器 → 起 UDS → 起控制面。
 * 任一必需件失败即退出非零，让 systemd 走 RestartSec 退避重试，绝不半可用。
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer, type Server as NetServer } from "node:net";
import { dirname, join } from "node:path";
import type { TransportAuthAdapter } from "@vetta/host-protocol";
import { computeSpecHash, fingerprintPublicKey, generateDeviceKeyPair } from "@vetta/host-protocol";
import { AgentRuntimeHost, type AgentRuntimeHostOptions } from "./agent-runtime.js";
import { ApprovalBroker } from "./approvals.js";
import { JsonlAuditSink } from "./audit.js";
import { TailscaleWhoIsAdapter } from "./auth.js";
import { ControlServer, type DeviceRegistryEntry } from "./control-server.js";
import { CredentialStore } from "./credentials.js";
import { ImGatewaySupervisor, type ImGatewaySupervisorOptions } from "./im-supervisor.js";
import { HostScheduler } from "./scheduler.js";
import { SpecStore } from "./spec-store.js";
import { IdempotencyTable } from "./trigger-guards.js";
import { resolveIpcEndpoint, UdsServer } from "./uds-server.js";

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
	readonly adminSocketPath: string;
	readonly approvalHmacSecret: string;
	readonly approvals: ApprovalBroker;
	readonly imSupervisor: ImGatewaySupervisor;
	readonly registerBootstrapNonce: (publicKeyPem: string) => string;
	close(): Promise<void>;
}

export interface StartHostDaemonOverrides {
	readonly auth?: TransportAuthAdapter;
	readonly createRuntime?: AgentRuntimeHostOptions["createRuntime"];
	readonly authorizedApprovers?: readonly string[];
	readonly imGatewayBinaryPath?: string;
	readonly imSpawnImpl?: ImGatewaySupervisorOptions["spawnImpl"];
	readonly imBackoffMs?: readonly number[];
	readonly adminSocketPath?: string;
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
	const udsToken = randomBytes(32).toString("hex");
	const hostKey = ensureHostKeyPair(join(config.stateDir, "host-key.json"));
	const hostPublicKey = hostKey.publicKeyPem;
	const approvalHmacSecret = createHash("sha256").update(hostKey.privateKeyPem).update(":approval").digest("hex");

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

	const imSupervisor = new ImGatewaySupervisor({
		hostId: config.hostId,
		stateDir: config.stateDir,
		udsPath: config.udsPath,
		udsToken,
		binaryPath: overrides.imGatewayBinaryPath,
		credentials,
		approvals,
		audit,
		approvalHmacSecret,
		spawnImpl: overrides.imSpawnImpl,
		backoffMs: overrides.imBackoffMs,
	});

	const runtimeHost = new AgentRuntimeHost({
		hostId: config.hostId,
		hostStateDir: config.stateDir,
		credentials,
		approvals,
		audit,
		specSource: (agentId) => specs.read(agentId),
		listAllSpecs: () => specs.listAll().map((entry) => entry.spec),
		imGatewayControl: {
			start: (agent) => imSupervisor.start(agent),
			stop: (agentId) => imSupervisor.stop(agentId),
			status: (agentId) => imSupervisor.status(agentId),
		},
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

	const uds = new UdsServer({
		socketPath: config.udsPath,
		token: udsToken,
		isKnownPeerPid: (pid) => imSupervisor.isKnownPeerPid(pid),
		onCommand: async (cmd, write) => {
			// UDS 只转发会话命令；审批裁决走独立 HMAC + 白名单校验，绝不经 UDS 免验提权。
			const sessionPath = String(cmd.sessionPath || "im:default");
			if (cmd.type === "get_state") {
				write({
					id: cmd.id,
					type: "response",
					command: "get_state",
					success: true,
					data: { sessionFile: sessionPath, isStreaming: false },
				});
				return;
			}
			if (cmd.type === "prompt") {
				write({ id: cmd.id, type: "response", command: "prompt", success: true });
				const agentId = String(cmd.agentId ?? resolveDefaultAgentId(specs));
				const turnId = `uds-${randomUUID()}`;
				write({ type: "agent_start" });
				write({ type: "turn_start" });
				try {
					const result = await runtimeHost.submit({
						protocolVersion: 1,
						triggerId: turnId,
						tenantId: config.tenantId,
						hostId: config.hostId,
						agentId,
						source: "im",
						idempotencyKey: `uds:${String(cmd.id ?? turnId)}`,
						sessionKey: sessionPath,
						actor: {
							tenantId: config.tenantId,
							actorKind: "im_peer",
							actorId: "uds",
							scopes: ["session:prompt"],
						},
						unattended: true,
						payload: { text: String(cmd.message ?? "") },
						createdAt: Date.now(),
					});
					write({
						type: "message_update",
						assistantMessageEvent: { type: "text_delta", delta: result.text },
					});
					write({
						type: "message_end",
						message: { role: "assistant", content: [{ type: "text", text: result.text }] },
					});
					write({ type: "turn_end" });
					write({ type: "agent_end" });
				} catch (error) {
					write({ type: "error", error: String(error) });
					write({ type: "agent_end" });
				}
				return;
			}
			if (cmd.type === "abort") {
				await runtimeHost.abortSession(sessionPath);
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
		onSpecUpdated: (_agentId, spec) => {
			scheduler.syncAgent(spec);
		},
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

	const adminSocketPath = resolveIpcEndpoint(overrides.adminSocketPath ?? join(dirname(config.udsPath), "admin.sock"));
	const adminServer = await startAdminPairingServer(adminSocketPath, (pubKeyPem) => nonces.register(pubKeyPem));

	await uds.listen();
	await control.listen(config.controlPort, config.controlHost);

	return {
		config,
		udsToken,
		adminSocketPath,
		approvalHmacSecret,
		approvals,
		imSupervisor,
		registerBootstrapNonce: (publicKeyPem: string) => nonces.register(publicKeyPem),
		async close() {
			scheduler.stopAll();
			await imSupervisor.stopAll();
			await control.close();
			await uds.close();
			await closeNetServer(adminServer, adminSocketPath);
			await runtimeHost.dispose();
			approvals.close();
			receipts.close();
		},
	};
}

/** 0600 本地运维 UDS：供 `vetta-hostd pair-nonce` 经 SSH stdin 注入设备公钥并取回一次性 bootstrapNonce。 */
async function startAdminPairingServer(
	socketPath: string,
	registerNonce: (publicKeyPem: string) => string,
): Promise<NetServer> {
	const isNamedPipe = socketPath.startsWith("\\\\.\\pipe\\");
	if (!isNamedPipe) {
		mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
		rmSync(socketPath, { force: true });
	}
	const srv = createNetServer((socket) => {
		let buf = "";
		socket.on("data", (chunk: Buffer) => {
			buf += chunk.toString("utf8");
			const nl = buf.indexOf("\n");
			if (nl < 0) return;
			const line = buf.slice(0, nl).trim();
			buf = buf.slice(nl + 1);
			try {
				const req = JSON.parse(line) as { type?: string; publicKeyPem?: string };
				if (req.type !== "register_nonce" || typeof req.publicKeyPem !== "string") {
					socket.end(`${JSON.stringify({ ok: false, error: "invalid_request" })}\n`);
					return;
				}
				const nonce = registerNonce(req.publicKeyPem);
				socket.end(`${JSON.stringify({ ok: true, nonce })}\n`);
			} catch (error) {
				socket.end(`${JSON.stringify({ ok: false, error: String(error) })}\n`);
			}
		});
	});
	await new Promise<void>((resolve, reject) => {
		srv.once("error", reject);
		srv.listen(socketPath, () => {
			srv.off("error", reject);
			resolve();
		});
	});
	if (!isNamedPipe) chmodSync(socketPath, 0o600);
	return srv;
}

async function closeNetServer(srv: NetServer, socketPath: string): Promise<void> {
	await new Promise<void>((resolve) => srv.close(() => resolve()));
	if (!socketPath.startsWith("\\\\.\\pipe\\")) rmSync(socketPath, { force: true });
}

function resolveDefaultAgentId(specs: SpecStore): string {
	const all = specs.listAll();
	return all[0]?.spec.agentId ?? "default";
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

function ensureHostKeyPair(keyPath: string): { readonly publicKeyPem: string; readonly privateKeyPem: string } {
	if (existsSync(keyPath)) {
		const saved = JSON.parse(readFileSync(keyPath, "utf8")) as {
			publicKeyPem?: string;
			privateKeyPem?: string;
		};
		if (saved.publicKeyPem && saved.privateKeyPem) {
			return { publicKeyPem: saved.publicKeyPem, privateKeyPem: saved.privateKeyPem };
		}
	}
	const kp = generateDeviceKeyPair();
	writeFileSync(keyPath, JSON.stringify({ publicKeyPem: kp.publicKeyPem, privateKeyPem: kp.privateKeyPem }), {
		mode: 0o600,
	});
	chmodSync(keyPath, 0o600);
	return { publicKeyPem: kp.publicKeyPem, privateKeyPem: kp.privateKeyPem };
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
