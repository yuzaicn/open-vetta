/**
 * 规格库：Agent 期望配置的唯一仲裁点（Desktop 编辑，主机落盘）。
 * 用 expectedRevision + hostEpoch 双校验做 CAS：版本不符返回 409 并附主机当前快照，
 * 由用户显式选择拉取或强推，绝不静默覆盖（审计 P1-2）。
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AgentHostBinding, AgentHostBindingSchema, computeSpecHash } from "@vetta/host-protocol";

export interface SpecEntry {
	readonly revision: number;
	readonly spec: AgentHostBinding;
}

export class SpecStore {
	constructor(
		private readonly options: {
			readonly baseDir: string;
			readonly hostEpoch: string;
			readonly tenantId?: string;
		},
	) {
		mkdirSync(options.baseDir, { recursive: true, mode: 0o700 });
	}

	private fileFor(agentId: string): string {
		if (!/^[A-Za-z0-9._:-]{1,128}$/.test(agentId)) throw new Error(`invalid agentId: ${agentId}`);
		return join(this.options.baseDir, `${agentId}.spec.json`);
	}

	read(agentId: string): SpecEntry | null {
		try {
			const raw = JSON.parse(readFileSync(this.fileFor(agentId), "utf8")) as SpecEntry;
			return { revision: raw.revision, spec: AgentHostBindingSchema.parse(raw.spec) };
		} catch {
			return null;
		}
	}

	listAll(): SpecEntry[] {
		try {
			return readdirSync(this.options.baseDir)
				.filter((f) => f.endsWith(".spec.json"))
				.map((f) => this.read(f.replace(/\.spec\.json$/, "")))
				.filter((entry): entry is SpecEntry => entry !== null);
		} catch {
			return [];
		}
	}

	/**
	 * 返回类型刻意区分「成功」与「冲突」两种业务结果，
	 * 而不是抛异常：控制面要把冲突原样变成 409 响应体。
	 */
	put(
		agentId: string,
		input: { readonly expectedRevision: number; readonly hostEpoch: string; readonly spec: AgentHostBinding },
	):
		| { readonly ok: true; readonly revision: number }
		| {
				readonly ok: false;
				readonly error: "host_epoch_mismatch" | "spec_revision_conflict";
				readonly current: SpecEntry | null;
		  } {
		if (input.hostEpoch !== this.options.hostEpoch) {
			// 主机重装或快照回滚会换 epoch；此时本地旧配置不能覆盖新主机。
			return { ok: false, error: "host_epoch_mismatch", current: this.read(agentId) };
		}
		const current = this.read(agentId);
		const currentRevision = current?.revision ?? 0;
		if (input.expectedRevision !== currentRevision) {
			return { ok: false, error: "spec_revision_conflict", current };
		}
		const nextRevision = currentRevision + 1;
		const normalized: AgentHostBinding = {
			...input.spec,
			tenantId: input.spec.tenantId || this.options.tenantId || "default",
			specRevision: nextRevision,
			specHash: computeSpecHash({ ...input.spec, specRevision: nextRevision }),
		};
		writeFileSync(this.fileFor(agentId), JSON.stringify({ revision: nextRevision, spec: normalized }, null, 2), {
			mode: 0o600,
		});
		return { ok: true, revision: nextRevision };
	}
}
