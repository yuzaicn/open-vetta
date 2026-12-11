/**
 * Agent 监管器：每台主机只有这里持有 RuntimeHost 与 .owner.lock。
 * 所有入口（IM、Webhook、Cron、Desktop、Team）统一经 promptWhenAvailable 串行，
 * 因此不同来源不会互相抢锁（PoC 3 实测零 ErrSessionLocked）。
 */
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AgentHostBinding, TriggerEnvelope } from "@vetta/host-protocol";
import { deriveSessionKey } from "@vetta/host-protocol";
import type { ApprovalBroker } from "./approvals.js";
import type { AuditSink } from "./audit.js";
import type { CredentialStore } from "./credentials.js";
import type { ActiveTurnContext } from "./tool-guard.js";
import { resolveGuardClass, resolveGuardPolicy, TurnBudget } from "./trigger-guards.js";

export interface LoadedRuntime {
	readonly prompt: (
		sessionKey: string,
		text: string,
		signal?: AbortSignal,
		turnContext?: ActiveTurnContext,
	) => Promise<{ text: string }>;
	readonly abort: (sessionKey: string) => Promise<void>;
	readonly activeTurns: () => number;
	readonly sessionCount: () => number;
	readonly dispose: () => Promise<void>;
}

export interface AgentRuntimeHostOptions {
	readonly hostId: string;
	readonly hostStateDir?: string;
	readonly credentials: CredentialStore;
	readonly approvals?: ApprovalBroker;
	readonly audit: AuditSink;
	/** 由宿主注入的真实 RuntimeHost 装配；V1 无 Electron，走 cli-host 无头链路。 */
	readonly createRuntime: (input: {
		readonly agent: AgentHostBinding;
		readonly agentDir: string;
		readonly workspacePath: string;
		readonly subKey: string;
		readonly hostId: string;
		readonly hostStateDir: string;
		readonly siblingAgentDirs: readonly string[];
		readonly approvals?: ApprovalBroker;
		readonly audit: AuditSink;
	}) => Promise<LoadedRuntime>;
	readonly imGatewayControl: {
		start(agent: AgentHostBinding): Promise<void>;
		stop(agentId: string): Promise<void>;
		status(agentId: string): Array<{ bindingId: string; channel: string; status: string }>;
	};
	readonly specSource: (agentId: string) => { revision: number; spec: AgentHostBinding } | null;
	readonly listAllSpecs?: () => readonly AgentHostBinding[];
}

interface AgentEntry {
	readonly agentId: string;
	revision: number;
	runtime: LoadedRuntime | null;
	readonly budgets: Map<string, TurnBudget>;
}

export class AgentRuntimeHost {
	private readonly agents = new Map<string, AgentEntry>();

	constructor(private readonly options: AgentRuntimeHostOptions) {}

	health() {
		return [...this.agents.values()].map((entry) => ({
			agentId: entry.agentId,
			running: entry.runtime !== null,
			appliedRevision: entry.revision,
			activeTurns: entry.runtime?.activeTurns() ?? 0,
			imGateways: this.options.imGatewayControl.status(entry.agentId),
		}));
	}

	async start(agentId: string): Promise<void> {
		const entry = this.ensureEntry(agentId);
		if (entry.runtime) return;
		const stored = this.options.specSource(agentId);
		if (!stored) throw new Error(`agent ${agentId} has no spec`);
		const agent = stored.spec;

		// 无人值守 Bot 禁止同 UID full-access：这是设计红线之一。
		if (agent.execution.isolation === "process" && agent.execution.limits.networkMode !== "none") {
			throw new Error("unattended_full_access_forbidden");
		}

		const subKey = this.options.credentials.read(agent.modelAuth.subKeyCredentialRef);
		if (!subKey) throw new Error(`missing sub-key credential ${agent.modelAuth.subKeyCredentialRef}`);
		mkdirSync(agent.agentDir, { recursive: true, mode: 0o700 });
		mkdirSync(agent.workspacePath, { recursive: true, mode: 0o700 });

		// 密钥只在本进程内存里交给 runtime，绝不写 env / argv / 磁盘。
		const siblingAgentDirs = (this.options.listAllSpecs?.() ?? [])
			.filter((other) => other.agentId !== agent.agentId)
			.flatMap((other) => [other.workspacePath, other.agentDir]);
		entry.runtime = await this.options.createRuntime({
			agent,
			agentDir: agent.agentDir,
			workspacePath: agent.workspacePath,
			subKey,
			hostId: this.options.hostId,
			hostStateDir: this.options.hostStateDir ?? "/var/lib/vetta-hostd",
			siblingAgentDirs,
			approvals: this.options.approvals,
			audit: this.options.audit,
		});
		entry.revision = stored.revision;
		await this.options.imGatewayControl.start(agent);
	}

	async stop(agentId: string): Promise<void> {
		const entry = this.agents.get(agentId);
		if (!entry?.runtime) return;
		await this.options.imGatewayControl.stop(agentId);
		await entry.runtime.dispose();
		entry.runtime = null;
	}

	async restart(agentId: string): Promise<void> {
		await this.stop(agentId);
		await this.start(agentId);
	}

	listSessions(agentId: string): Array<Record<string, unknown>> {
		const entry = this.agents.get(agentId);
		if (!entry?.runtime) return [];
		return [{ agentId, sessionCount: entry.runtime.sessionCount(), running: entry.runtime.activeTurns() > 0 }];
	}

	async abortSession(sessionId: string): Promise<void> {
		for (const entry of this.agents.values()) {
			if (entry.runtime) await entry.runtime.abort(sessionId);
		}
	}

	/** 统一入口：先判幂等与预算，再交 runtime；预算越界即中止本回合并记审计。 */
	async submit(envelope: TriggerEnvelope, groupChat = false): Promise<{ text: string; sessionKey: string }> {
		const entry = this.ensureEntry(envelope.agentId);
		if (!entry.runtime) await this.start(envelope.agentId);
		const runtime = entry.runtime;
		if (!runtime) throw new Error(`agent ${envelope.agentId} failed to start`);

		const sessionKey = deriveSessionKey({
			source: envelope.source,
			agentId: envelope.agentId,
			explicitSessionId: envelope.sessionKey,
		});

		const agent = this.options.specSource(envelope.agentId)?.spec;
		const guardClass = resolveGuardClass(envelope.source, groupChat);
		const policy = resolveGuardPolicy(agent?.triggerGuards as never, guardClass);
		const budget = new TurnBudget(policy);
		entry.budgets.set(envelope.triggerId, budget);

		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), policy.maxTurnDurationMs);
		const turnContext: ActiveTurnContext = {
			triggerId: envelope.triggerId,
			budget,
			unattended: envelope.unattended,
			actorKind: envelope.actor.actorKind,
			actorId: envelope.actor.actorId,
			signal: controller.signal,
		};
		try {
			const result = await runtime.prompt(sessionKey, envelope.payload.text, controller.signal, turnContext);
			this.options.audit.write({
				schemaVersion: 1,
				eventId: `aud-${randomUUID()}`,
				ts: Date.now(),
				hostId: this.options.hostId,
				agentId: envelope.agentId,
				triggerId: envelope.triggerId,
				actor: {
					actorKind: envelope.actor.actorKind,
					actorId: envelope.actor.actorId,
					deviceId: envelope.actor.deviceId,
				},
				category: "turn",
				action: envelope.source,
				outcome: "succeeded",
				summary: `turn ${envelope.triggerId}`,
			});
			return { text: result.text, sessionKey };
		} catch (error) {
			this.options.audit.write({
				schemaVersion: 1,
				eventId: `aud-${randomUUID()}`,
				ts: Date.now(),
				hostId: this.options.hostId,
				agentId: envelope.agentId,
				triggerId: envelope.triggerId,
				actor: {
					actorKind: envelope.actor.actorKind,
					actorId: envelope.actor.actorId,
					deviceId: envelope.actor.deviceId,
				},
				category: "turn",
				action: envelope.source,
				outcome: controller.signal.aborted ? "timeout" : "failed",
				summary: `turn ${envelope.triggerId}: ${String(error)}`,
			});
			throw error;
		} finally {
			clearTimeout(timer);
			entry.budgets.delete(envelope.triggerId);
		}
	}

	async dispose(): Promise<void> {
		for (const agentId of [...this.agents.keys()]) await this.stop(agentId);
	}

	private ensureEntry(agentId: string): AgentEntry {
		let entry = this.agents.get(agentId);
		if (!entry) {
			entry = { agentId, revision: 0, runtime: null, budgets: new Map() };
			this.agents.set(agentId, entry);
		}
		return entry;
	}
}

export function agentDirsFor(baseDir: string, agentId: string): { agentDir: string; workspacePath: string } {
	return {
		agentDir: join(baseDir, "agents", agentId, "agent"),
		workspacePath: join(baseDir, "agents", agentId, "workspace"),
	};
}
