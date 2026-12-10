/**
 * 主机侧定时器：把 ADR-0127 的语义下沉到主机，Desktop 关机也不错过触发。
 * 沿用 croner；错过的触发只记原因，不自动补跑（与 ADR-0127 一致）。
 */

import { randomUUID } from "node:crypto";
import {
	type AgentHostBinding,
	deriveSessionKey,
	type ScheduleConfig,
	type TriggerEnvelope,
} from "@vetta/host-protocol";
import { Cron } from "croner";

export interface SchedulerOptions {
	readonly hostId: string;
	readonly submit: (envelope: TriggerEnvelope) => Promise<unknown>;
	readonly onSkip: (scheduleId: string, reason: string) => void;
}

interface JobEntry {
	readonly agentId: string;
	readonly schedule: ScheduleConfig;
	readonly job: Cron;
	running: boolean;
}

export class HostScheduler {
	private readonly jobs = new Map<string, JobEntry>();

	constructor(private readonly options: SchedulerOptions) {}

	/** 同一个调度同时最多一次执行；上次未结束则本次记「已跳过」。 */
	syncAgent(agent: AgentHostBinding): void {
		const wanted = new Map(agent.ingress.schedules.filter((s) => s.enabled).map((s) => [s.scheduleId, s]));
		for (const [id, entry] of this.jobs) {
			if (entry.agentId === agent.agentId && !wanted.has(id)) {
				entry.job.stop();
				this.jobs.delete(id);
			}
		}
		for (const [scheduleId, schedule] of wanted) {
			if (this.jobs.has(scheduleId)) continue;
			let job: Cron;
			try {
				job = new Cron(
					schedule.cronExpr,
					{ timezone: schedule.timezone, protect: true, name: `vetta-${agent.agentId}-${scheduleId}` },
					() => {
						void this.fire(agent.agentId, schedule);
					},
				);
			} catch (error) {
				this.options.onSkip(scheduleId, `invalid cron: ${String(error)}`);
				continue;
			}
			this.jobs.set(scheduleId, { agentId: agent.agentId, schedule, job, running: false });
		}
	}

	async fire(agentId: string, schedule: ScheduleConfig): Promise<void> {
		const entry = this.jobs.get(schedule.scheduleId);
		if (entry?.running) {
			this.options.onSkip(schedule.scheduleId, "previous run still active");
			return;
		}
		if (entry) entry.running = true;
		const triggerId = `cron-${randomUUID()}`;
		const envelope: TriggerEnvelope = {
			protocolVersion: 1,
			triggerId,
			tenantId: "default",
			hostId: this.options.hostId,
			agentId,
			source: "cron",
			idempotencyKey: `cron:${schedule.scheduleId}:${triggerId}`,
			sessionKey: deriveSessionKey({
				source: "cron",
				agentId,
				scheduleId: schedule.scheduleId,
				runTarget: schedule.runTarget,
				triggerId,
			}),
			actor: {
				tenantId: "default",
				actorKind: "scheduler",
				actorId: `cron:${schedule.scheduleId}`,
				scopes: ["session:prompt"],
			},
			unattended: true,
			payload: { text: schedule.prompt },
			createdAt: Date.now(),
		};
		try {
			await this.options.submit(envelope);
		} finally {
			if (entry) entry.running = false;
		}
	}

	stopAll(): void {
		for (const entry of this.jobs.values()) entry.job.stop();
		this.jobs.clear();
	}
}
