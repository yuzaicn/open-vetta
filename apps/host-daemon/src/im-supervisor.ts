/**
 * IM 网关子进程池监管器（per `(agentId, bindingId)` 一个 `im-gateway host` 子进程）。
 *
 * 职责：
 * 1. 从 CredentialStore 读取渠道凭据并经 stdin 注入 `init` 帧（绝不放 env / argv）。
 * 2. 将 `udsPath` + 256-bit `udsToken` 经 `remoteHost` 传给子进程，由单写者 hostd 统一承接会话。
 * 3. 解析子进程 stdout 的 `ready`/`status`/`approval_decide` NDJSON 帧；其中 `approval_decide`
 *    经 HMAC-SHA256 与审批人白名单双校验后才落入 ApprovalBroker。
 * 4. 异常退出按 1s/2s/5s/15s/60s 退避拉回；收到 stop/close 先发 `shutdown` 帧再限时强杀。
 * 5. 暴露在册子进程 PID 集合供 UDS `isKnownPeerPid` 校验。
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { type AgentHostBinding, type ImBindingConfig, verifyApprovalCallback } from "@vetta/host-protocol";
import type { ApprovalBroker } from "./approvals.js";
import type { AuditSink } from "./audit.js";
import type { CredentialStore } from "./credentials.js";

const BACKOFF_MS = [1_000, 2_000, 5_000, 15_000, 60_000] as const;

export interface ImGatewaySupervisorOptions {
	readonly hostId: string;
	readonly stateDir: string;
	readonly udsPath: string;
	readonly udsToken: string;
	readonly binaryPath?: string;
	readonly credentials: CredentialStore;
	readonly approvals: ApprovalBroker;
	readonly audit: AuditSink;
	/** 审批回调签名密钥（进程内持有的 host-master 或主机私钥派生串）。 */
	readonly approvalHmacSecret: string | Uint8Array;
	/** 测试可注入自定义 spawn，不依赖真 Go 二进制。 */
	readonly spawnImpl?: typeof spawn;
	readonly backoffMs?: readonly number[];
}

interface ManagedBindingProcess {
	readonly key: string;
	readonly agentId: string;
	readonly binding: ImBindingConfig;
	readonly workspacePath: string;
	status: string;
	lastError?: string;
	child: ChildProcess | null;
	stopping: boolean;
	attempt: number;
	restartTimer: NodeJS.Timeout | null;
}

/** 根据凭据 JSON（或裸 token）构造 im-gateway hostproto InitFrame 的渠道槽位。 */
export function buildInitFrame(input: {
	readonly binding: ImBindingConfig;
	readonly conversationCwd: string;
	readonly stateDir: string;
	readonly udsPath: string;
	readonly udsToken: string;
	readonly secretRaw: string | null;
}): Record<string, unknown> {
	const base: Record<string, unknown> = {
		type: "init",
		conversationCwd: input.conversationCwd,
		remoteHost: {
			socketPath: input.udsPath,
			token: input.udsToken,
		},
	};
	const parsed = parseSecretObject(input.secretRaw);
	const slotDir = join(input.stateDir, "im-state", input.binding.bindingId);
	mkdirSync(slotDir, { recursive: true, mode: 0o700 });

	switch (input.binding.channel) {
		case "feishu":
			base.feishu = {
				appId: String(parsed.appId ?? ""),
				appSecret: String(parsed.appSecret ?? input.secretRaw ?? ""),
				...(parsed.verificationToken ? { verificationToken: String(parsed.verificationToken) } : {}),
				...(parsed.encryptKey ? { encryptKey: String(parsed.encryptKey) } : {}),
				...(parsed.baseUrl ? { baseUrl: String(parsed.baseUrl) } : {}),
			};
			break;
		case "telegram":
			base.telegram = {
				botToken: String(parsed.botToken ?? input.secretRaw ?? ""),
				...(input.binding.allowedPeerIds.length > 0
					? { allowedUserIds: input.binding.allowedPeerIds.map((v) => Number(v)).filter(Number.isFinite) }
					: {}),
			};
			break;
		case "slack":
			base.slack = {
				botToken: String(parsed.botToken ?? ""),
				appToken: String(parsed.appToken ?? ""),
				...(input.binding.allowedPeerIds.length > 0 ? { allowedUserIds: input.binding.allowedPeerIds } : {}),
			};
			break;
		case "discord":
			base.discord = {
				botToken: String(parsed.botToken ?? input.secretRaw ?? ""),
				...(input.binding.allowedPeerIds.length > 0 ? { allowedUserIds: input.binding.allowedPeerIds } : {}),
			};
			break;
		case "wechat":
			base.wechat = { enabled: true, statePath: join(slotDir, "wechat.json") };
			break;
		case "whatsapp":
			base.whatsapp = {
				enabled: true,
				statePath: join(slotDir, "whatsapp.db"),
				...(input.binding.allowedPeerIds.length > 0 ? { allowedNumbers: input.binding.allowedPeerIds } : {}),
			};
			break;
		case "signal":
			base.signal = {
				configDir: slotDir,
				ownsConfigDir: true,
				...(input.binding.allowedPeerIds.length > 0 ? { allowedNumbers: input.binding.allowedPeerIds } : {}),
			};
			break;
		default:
			// mock / 未知渠道不填专用槽位，由二进制按测试模式或报错处理。
			break;
	}
	return base;
}

function parseSecretObject(raw: string | null): Record<string, unknown> {
	if (!raw) return {};
	try {
		const value: unknown = JSON.parse(raw);
		if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
	} catch {
		// 非 JSON 按裸 token 处理
	}
	return {};
}

export class ImGatewaySupervisor {
	private readonly procs = new Map<string, ManagedBindingProcess>();
	private readonly activePids = new Set<number>();
	private readonly spawnImpl: typeof spawn;
	private readonly backoff: readonly number[];

	constructor(private readonly options: ImGatewaySupervisorOptions) {
		this.spawnImpl = options.spawnImpl ?? spawn;
		this.backoff = options.backoffMs ?? BACKOFF_MS;
	}

	/** 供 UDS SO_PEERCRED 核对：仅在册的 im-gateway 子进程 PID 放行。 */
	isKnownPeerPid(pid: number): boolean {
		return this.activePids.has(pid);
	}

	async start(agent: AgentHostBinding): Promise<void> {
		await this.stop(agent.agentId);
		const enabledBindings = agent.ingress.imBindings.filter((b) => b.enabled);
		const bin = this.resolveBinaryPath();

		for (const binding of enabledBindings) {
			const key = `${agent.agentId}:${binding.bindingId}`;
			const entry: ManagedBindingProcess = {
				key,
				agentId: agent.agentId,
				binding,
				workspacePath: agent.workspacePath,
				status: bin ? "starting" : "binary_missing",
				child: null,
				stopping: false,
				attempt: 0,
				restartTimer: null,
			};
			this.procs.set(key, entry);
			if (bin) this.spawnEntry(entry, bin);
		}
	}

	async stop(agentId: string): Promise<void> {
		const targets = [...this.procs.values()].filter((p) => p.agentId === agentId);
		await Promise.all(targets.map((entry) => this.stopEntry(entry)));
	}

	async stopAll(): Promise<void> {
		await Promise.all([...this.procs.values()].map((entry) => this.stopEntry(entry)));
	}

	status(agentId: string): Array<{ bindingId: string; channel: string; status: string }> {
		return [...this.procs.values()]
			.filter((p) => p.agentId === agentId)
			.map((p) => ({ bindingId: p.binding.bindingId, channel: p.binding.channel, status: p.status }));
	}

	private resolveBinaryPath(): string | null {
		const candidate =
			this.options.binaryPath ?? process.env.VETTA_IM_GATEWAY_BIN ?? "/opt/vetta/current/bin/vetta-im-gateway";
		if (this.options.spawnImpl) return candidate;
		return existsSync(candidate) ? candidate : null;
	}

	private spawnEntry(entry: ManagedBindingProcess, bin: string): void {
		if (entry.stopping) return;
		entry.status = "starting";

		const secretRaw = this.options.credentials.read(entry.binding.credentialRef);
		const initFrame = buildInitFrame({
			binding: entry.binding,
			conversationCwd: entry.workspacePath,
			stateDir: this.options.stateDir,
			udsPath: this.options.udsPath,
			udsToken: this.options.udsToken,
			secretRaw,
		});

		// 极简纯净环境，不把宿主机敏感环境变量透传给子进程。
		const env: Record<string, string> = {};
		for (const k of ["PATH", "HOME", "LANG", "LC_ALL", "TZ", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"]) {
			const v = process.env[k];
			if (v) env[k] = v;
		}

		const child = this.spawnImpl(bin, ["host"], {
			cwd: entry.workspacePath,
			env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		entry.child = child;
		if (child.pid !== undefined) this.activePids.add(child.pid);

		child.stdin?.write(`${JSON.stringify(initFrame)}\n`);

		if (child.stdout) {
			const rl = createInterface({ input: child.stdout });
			rl.on("line", (line) => this.handleFrameLine(entry, line));
		}

		child.once("error", (error) => {
			entry.status = "error";
			entry.lastError = String(error);
		});

		child.once("exit", (code, signal) => {
			if (child.pid !== undefined) this.activePids.delete(child.pid);
			if (entry.child === child) entry.child = null;
			if (entry.stopping) {
				entry.status = "stopped";
				return;
			}
			entry.status = "restarting";
			entry.lastError = `exit code=${String(code)} signal=${String(signal)}`;
			const delay = this.backoff[Math.min(entry.attempt, this.backoff.length - 1)] ?? 60_000;
			entry.attempt += 1;
			entry.restartTimer = setTimeout(() => {
				entry.restartTimer = null;
				if (!entry.stopping) this.spawnEntry(entry, bin);
			}, delay);
		});
	}

	private handleFrameLine(entry: ManagedBindingProcess, line: string): void {
		if (!line.trim()) return;
		let frame: Record<string, unknown>;
		try {
			frame = JSON.parse(line) as Record<string, unknown>;
		} catch {
			return;
		}

		if (frame.type === "ready") {
			entry.status = "online";
			entry.attempt = 0;
			return;
		}
		if (frame.type === "status" && typeof frame.transport === "string") {
			entry.status = frame.transport;
			if (frame.transport === "online") entry.attempt = 0;
			return;
		}
		if (frame.type === "approval_decide") {
			this.handleApprovalDecide(entry, frame);
		}
	}

	/**
	 * IM 带外审批回调（来自 router.go 绕过队列直发的 ApprovalDecideEvent）。
	 * 必须同时通过 HMAC-SHA256 验签与 ApprovalBroker 白名单校验，绝不轻信子进程或未授权群成员。
	 */
	private handleApprovalDecide(entry: ManagedBindingProcess, frame: Record<string, unknown>): void {
		const approvalId = typeof frame.approvalId === "string" ? frame.approvalId : "";
		const decision = frame.decision === "approved" || frame.decision === "denied" ? frame.decision : null;
		const approverId = typeof frame.approverId === "string" ? frame.approverId : "";
		const signature = typeof frame.signature === "string" ? frame.signature : "";
		const expiresAt = typeof frame.expiresAt === "number" ? frame.expiresAt : 0;

		if (!approvalId || !decision || !approverId || !signature || expiresAt <= 0) {
			this.auditApproval(entry, approverId || "unknown", "denied", `malformed approval callback for ${approvalId}`);
			return;
		}

		const sigValid = verifyApprovalCallback({
			hostSecret: this.options.approvalHmacSecret,
			approvalId,
			expiresAt,
			signatureHex: signature,
		});
		if (!sigValid) {
			this.auditApproval(entry, approverId, "denied", `invalid or expired HMAC on approval ${approvalId}`);
			return;
		}

		const result = this.options.approvals.decide(approvalId, approverId, decision);
		this.auditApproval(
			entry,
			approverId,
			result.ok ? "succeeded" : "denied",
			result.ok
				? `IM approval ${approvalId} ${decision} by ${approverId}`
				: `IM approval ${approvalId} rejected: ${result.reason ?? "unknown"}`,
		);
	}

	private auditApproval(
		entry: ManagedBindingProcess,
		approverId: string,
		outcome: "succeeded" | "denied",
		summary: string,
	): void {
		this.options.audit.write({
			schemaVersion: 1,
			eventId: `aud-${randomUUID()}`,
			ts: Date.now(),
			hostId: this.options.hostId,
			agentId: entry.agentId,
			actor: { actorKind: "im_peer", actorId: approverId },
			category: "approval",
			action: "im_approval_decide",
			outcome,
			summary,
		});
	}

	private async stopEntry(entry: ManagedBindingProcess): Promise<void> {
		entry.stopping = true;
		if (entry.restartTimer) {
			clearTimeout(entry.restartTimer);
			entry.restartTimer = null;
		}
		this.procs.delete(entry.key);
		const child = entry.child;
		if (!child) return;

		await new Promise<void>((resolve) => {
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				clearTimeout(killTimer);
				if (child.pid !== undefined) this.activePids.delete(child.pid);
				resolve();
			};
			const killTimer = setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {
					// already gone
				}
				finish();
			}, 3_000);
			child.once("exit", finish);
			try {
				child.stdin?.write(`${JSON.stringify({ type: "shutdown" })}\n`);
				child.stdin?.end();
			} catch {
				child.kill("SIGTERM");
			}
		});
	}
}
