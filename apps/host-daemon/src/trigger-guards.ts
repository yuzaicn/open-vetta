/**
 * 触发闸门：
 * 1. 有界幂等去重（SQLite，上限 50,000 条，过期清扫），防止重放与重试风暴。
 * 2. 按触发源的单回合硬熔断（工具次数、时长、成本、子 Agent 并发、禁用工具）。
 * 3. 触发源降权：群聊与 Webhook 默认禁用写文件与发附件。
 */
import { DatabaseSync } from "node:sqlite";
import {
	DEFAULT_TRIGGER_GUARDS,
	type TaskReceipt,
	TaskReceiptSchema,
	type TaskReceiptStatus,
	type TriggerEnvelope,
	type TriggerGuardClass,
	type TriggerGuardPolicy,
} from "@vetta/host-protocol";

export interface IdempotencyTableOptions {
	readonly dbPath: string;
	readonly maxEntries?: number;
	readonly ttlMs?: number;
}

interface ReceiptRow {
	idempotency_key: string;
	trigger_id: string;
	agent_id: string;
	session_id: string;
	turn_id: string;
	status: string;
	output_text: string | null;
	error: string | null;
	created_at: number;
	updated_at: number;
}

/** 有界去重 + 结果回执：既做幂等，也让 Desktop 能按 idempotencyKey 查进度。 */
export class IdempotencyTable {
	private readonly db: DatabaseSync;
	private readonly maxEntries: number;
	private readonly ttlMs: number;

	constructor(options: IdempotencyTableOptions) {
		this.maxEntries = options.maxEntries ?? 50_000;
		this.ttlMs = options.ttlMs ?? 24 * 60 * 60 * 1000;
		this.db = new DatabaseSync(options.dbPath);
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS receipts (
				idempotency_key TEXT PRIMARY KEY,
				trigger_id TEXT NOT NULL,
				agent_id TEXT NOT NULL,
				session_id TEXT NOT NULL,
				turn_id TEXT NOT NULL,
				status TEXT NOT NULL,
				output_text TEXT,
				error TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
		`);
	}

	/** 先占位再执行：并发同 key 只有一个能拿到 true，其余直接复用回执。 */
	claim(
		envelope: TriggerEnvelope,
		sessionId: string,
		turnId: string,
	): { readonly claimed: boolean; readonly receipt: TaskReceipt } {
		const existing = this.get(envelope.idempotencyKey);
		if (existing) return { claimed: false, receipt: existing };
		this.enforceBounds();
		const now = Date.now();
		this.db
			.prepare(
				"INSERT OR IGNORE INTO receipts (idempotency_key, trigger_id, agent_id, session_id, turn_id, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)",
			)
			.run(envelope.idempotencyKey, envelope.triggerId, envelope.agentId, sessionId, turnId, "queued", now, now);
		const row = this.db
			.prepare("SELECT * FROM receipts WHERE idempotency_key=?")
			.get(envelope.idempotencyKey) as unknown as ReceiptRow;
		return { claimed: row.trigger_id === envelope.triggerId, receipt: toReceipt(row) };
	}

	update(idempotencyKey: string, patch: { status: TaskReceiptStatus; outputText?: string; error?: string }): void {
		this.db
			.prepare("UPDATE receipts SET status=?, output_text=?, error=?, updated_at=? WHERE idempotency_key=?")
			.run(patch.status, patch.outputText ?? null, patch.error ?? null, Date.now(), idempotencyKey);
	}

	get(idempotencyKey: string): TaskReceipt | null {
		const row = this.db.prepare("SELECT * FROM receipts WHERE idempotency_key=?").get(idempotencyKey) as unknown as
			| ReceiptRow
			| undefined;
		return row ? toReceipt(row) : null;
	}

	/** 双重上限：条数溢出删最旧，超过 TTL 的也删，避免表无限增长。 */
	private enforceBounds(): void {
		const count = (this.db.prepare("SELECT COUNT(*) AS n FROM receipts").get() as { n: number }).n;
		if (count >= this.maxEntries) {
			const over = count - this.maxEntries + 1;
			this.db
				.prepare(
					"DELETE FROM receipts WHERE idempotency_key IN (SELECT idempotency_key FROM receipts ORDER BY created_at ASC LIMIT ?)",
				)
				.run(over);
		}
		this.db.prepare("DELETE FROM receipts WHERE created_at < ?").run(Date.now() - this.ttlMs);
	}

	close(): void {
		this.db.close();
	}
}

function toReceipt(row: ReceiptRow): TaskReceipt {
	return TaskReceiptSchema.parse({
		idempotencyKey: row.idempotency_key,
		triggerId: row.trigger_id,
		agentId: row.agent_id,
		sessionId: row.session_id,
		turnId: row.turn_id,
		status: row.status,
		outputText: row.output_text ?? undefined,
		error: row.error ?? undefined,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	});
}

export function resolveGuardClass(source: TriggerEnvelope["source"], groupChat = false): TriggerGuardClass {
	switch (source) {
		case "webhook":
			return "webhook";
		case "cron":
			return "cron";
		case "team":
			return "team";
		case "im":
			return groupChat ? "group_im" : "owner_im";
		default:
			return "interactive";
	}
}

export function resolveGuardPolicy(
	overrides: Partial<Record<TriggerGuardClass, TriggerGuardPolicy>> | undefined,
	guardClass: TriggerGuardClass,
): TriggerGuardPolicy {
	return { ...DEFAULT_TRIGGER_GUARDS[guardClass], ...(overrides?.[guardClass] ?? {}) };
}

/** 单回合累计器；任一维度越界即判定必须中止本回合。 */
export class TurnBudget {
	private toolCalls = 0;
	private costUsd = 0;
	private readonly startedAt = Date.now();

	constructor(private readonly policy: TriggerGuardPolicy) {}

	recordToolCall(): boolean {
		this.toolCalls += 1;
		return this.toolCalls <= this.policy.maxToolCallsPerTurn;
	}

	recordCost(usd: number): boolean {
		this.costUsd += usd;
		return this.costUsd <= this.policy.maxCostPerTriggerUsd;
	}

	exceededDuration(): boolean {
		return Date.now() - this.startedAt > this.policy.maxTurnDurationMs;
	}

	isToolDenied(toolName: string): boolean {
		return this.policy.deniedTools.includes(toolName);
	}
}
