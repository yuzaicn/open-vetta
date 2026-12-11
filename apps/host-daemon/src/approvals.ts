/**
 * 审批库：SQLite 持久化，重启后把旧 bootId 的 pending 一律置为 expired_on_restart（fail-closed）。
 * 不用内存 Map：桌面现有的 approval-broker 是纯内存，进程一挂审批就凭空消失，无人值守场景不可接受。
 */
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { ApprovalRecord, ApprovalStatus } from "@vetta/host-protocol";

export interface ApprovalBrokerOptions {
	readonly dbPath: string;
	readonly bootId: string;
	readonly defaultTimeoutSec: number;
	/** 只有这些身份能裁决；缺省为空表示无人可批，一律拒绝。 */
	readonly authorizedApprovers: readonly string[];
}

export interface CreateApprovalInput {
	readonly agentId: string;
	readonly turnId: string;
	readonly actionHash: string;
	readonly summary: string;
	readonly timeoutSec?: number;
}

export interface PendingApproval {
	readonly approvalId: string;
	readonly expiresAt: number;
	readonly promise: Promise<Exclude<ApprovalStatus, "pending">>;
	readonly signal: AbortSignal;
}

interface Row {
	approval_id: string;
	boot_id: string;
	agent_id: string;
	turn_id: string;
	action_hash: string;
	summary: string;
	status: string;
	expires_at: number;
	decided_by: string | null;
	decided_at: number | null;
}

export class ApprovalBroker {
	private readonly db: DatabaseSync;
	private readonly live = new Map<
		string,
		{ resolve: (v: Exclude<ApprovalStatus, "pending">) => void; signal: AbortSignal; timer: NodeJS.Timeout }
	>();
	private closing = false;

	constructor(private readonly options: ApprovalBrokerOptions) {
		this.db = new DatabaseSync(options.dbPath);
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS approvals (
				approval_id TEXT PRIMARY KEY,
				boot_id TEXT NOT NULL,
				agent_id TEXT NOT NULL,
				turn_id TEXT NOT NULL,
				action_hash TEXT NOT NULL,
				summary TEXT NOT NULL DEFAULT '',
				status TEXT NOT NULL,
				expires_at INTEGER NOT NULL,
				decided_by TEXT,
				decided_at INTEGER
			);
			CREATE INDEX IF NOT EXISTS approvals_status ON approvals(status, agent_id);
		`);
		this.expireStaleOnRestart();
	}

	/** 启动即失效：旧 bootId 的 pending 全部置 expired_on_restart，绝不让过期卡片看起来仍可点。 */
	private expireStaleOnRestart(): void {
		this.db
			.prepare("UPDATE approvals SET status='expired_on_restart' WHERE status='pending' AND boot_id<>?")
			.run(this.options.bootId);
	}

	request(input: CreateApprovalInput, parentSignal?: AbortSignal): PendingApproval {
		const approvalId = randomUUID();
		const timeoutSec = input.timeoutSec ?? this.options.defaultTimeoutSec;
		const expiresAt = Date.now() + timeoutSec * 1000;
		this.db
			.prepare(
				"INSERT INTO approvals (approval_id, boot_id, agent_id, turn_id, action_hash, summary, status, expires_at) VALUES (?,?,?,?,?,?,?,?)",
			)
			.run(
				approvalId,
				this.options.bootId,
				input.agentId,
				input.turnId,
				input.actionHash,
				input.summary,
				"pending",
				expiresAt,
			);

		const controller = new AbortController();
		let resolveFn: (v: Exclude<ApprovalStatus, "pending">) => void = () => {};
		const promise = new Promise<Exclude<ApprovalStatus, "pending">>((resolve) => {
			resolveFn = resolve;
		});

		const finish = (status: Exclude<ApprovalStatus, "pending">, decidedBy?: string): void => {
			const entry = this.live.get(approvalId);
			if (!entry) return;
			this.live.delete(approvalId);
			clearTimeout(entry.timer);
			if (status !== "approved") controller.abort();
			resolveFn(status);
			// 关闭期间不动数据库：留下 pending，交给下次启动的 expireStaleOnRestart。
			if (!this.closing) {
				this.db
					.prepare(
						"UPDATE approvals SET status=?, decided_by=?, decided_at=? WHERE approval_id=? AND status='pending'",
					)
					.run(status, decidedBy ?? null, Date.now(), approvalId);
			}
		};

		const timer = setTimeout(() => finish("timeout"), timeoutSec * 1000);
		this.live.set(approvalId, { resolve: (s) => finish(s), signal: controller.signal, timer });

		// /stop 或回合取消必须立即释放等待，否则队头阻塞到 15 分钟。
		parentSignal?.addEventListener("abort", () => finish("cancelled"), { once: true });

		return { approvalId, expiresAt, promise, signal: controller.signal };
	}

	/** 裁决入口：白名单校验 + 当前 bootId 校验，缺一即拒。 */
	decide(approvalId: string, approverId: string, decision: "approved" | "denied"): { ok: boolean; reason?: string } {
		if (!this.options.authorizedApprovers.includes(approverId)) {
			return { ok: false, reason: "approval_unauthorized" };
		}
		const row = this.db.prepare("SELECT * FROM approvals WHERE approval_id=?").get(approvalId) as Row | undefined;
		if (!row) return { ok: false, reason: "not_found" };
		if (row.status === "expired_on_restart") return { ok: false, reason: "approval_expired" };
		if (row.status !== "pending") return { ok: false, reason: "approval_expired" };
		const entry = this.live.get(approvalId);
		if (!entry) return { ok: false, reason: "approval_expired" };
		entry.resolve(decision);
		return { ok: true };
	}

	cancel(approvalId: string): void {
		const entry = this.live.get(approvalId);
		if (!entry) return;
		entry.resolve("cancelled");
	}

	list(filter?: { agentId?: string; status?: ApprovalStatus }): ApprovalRecord[] {
		const clauses: string[] = [];
		const params: Array<string> = [];
		if (filter?.agentId) {
			clauses.push("agent_id=?");
			params.push(filter.agentId);
		}
		if (filter?.status) {
			clauses.push("status=?");
			params.push(filter.status);
		}
		const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
		const rows = this.db
			.prepare(`SELECT * FROM approvals${where} ORDER BY expires_at DESC LIMIT 200`)
			.all(...params) as unknown as Row[];
		return rows.map((r) => ({
			approvalId: r.approval_id,
			bootId: r.boot_id,
			agentId: r.agent_id,
			turnId: r.turn_id,
			actionHash: r.action_hash,
			summary: r.summary,
			status: r.status as ApprovalStatus,
			expiresAt: r.expires_at,
			decidedBy: r.decided_by ?? undefined,
			decidedAt: r.decided_at ?? undefined,
		}));
	}

	/**
	 * 关闭时只解阻塞等待者，不改库里的状态：进程正常退出与崩溃对重启毫无区别，
	 * 统一交给下次启动的 expireStaleOnRestart 处理，避免「优雅关闭」与「崩溃」两套语义。
	 */
	close(): void {
		this.closing = true;
		for (const [, entry] of this.live) {
			clearTimeout(entry.timer);
			entry.resolve("cancelled");
		}
		this.live.clear();
		this.db.close();
	}
}
