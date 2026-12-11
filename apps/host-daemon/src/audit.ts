/**
 * 审计出口：JSONL 追加写，按天轮转，超过上限即轮转为 .1 并丢弃更旧文件。
 * V2 只需换一个 sink 实现（SIEM / ClickHouse），上层不用改。
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { type AuditEvent, AuditEventSchema, redactSecrets } from "@vetta/host-protocol";

export interface AuditQueryOptions {
	readonly limit?: number;
	readonly agentId?: string;
	readonly category?: AuditEvent["category"];
}

export interface AuditSink {
	write(event: AuditEvent): void;
	readRecent?(options?: AuditQueryOptions): AuditEvent[];
}

export interface JsonlAuditSinkOptions {
	readonly dir: string;
	readonly maxFileBytes?: number;
}

export class JsonlAuditSink implements AuditSink {
	constructor(private readonly options: JsonlAuditSinkOptions) {
		mkdirSync(options.dir, { recursive: true, mode: 0o700 });
	}

	private currentFile(): string {
		const day = new Date().toISOString().slice(0, 10);
		return join(this.options.dir, `audit-${day}.jsonl`);
	}

	write(event: AuditEvent): void {
		const parsed = AuditEventSchema.parse({
			...event,
			// 摘要在落盘前统一脱敏：审计日志本身绝不能成为密钥泄漏源。
			summary: redactSecrets(event.summary),
		});
		const file = this.currentFile();
		const max = this.options.maxFileBytes ?? 32 * 1024 * 1024;
		if (existsSync(file) && statSync(file).size > max) {
			renameSync(file, `${file}.1`);
		}
		appendFileSync(file, `${JSON.stringify(parsed)}\n`, { mode: 0o600 });
	}

	/** 倒序读最近 N 条审计记录（跨日文件），供 GET /v1/audit/events 使用。 */
	readRecent(options: AuditQueryOptions = {}): AuditEvent[] {
		const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
		if (!existsSync(this.options.dir)) return [];
		const files = readdirSync(this.options.dir)
			.filter((name) => name.startsWith("audit-") && (name.endsWith(".jsonl") || name.endsWith(".jsonl.1")))
			.sort()
			.reverse();
		const out: AuditEvent[] = [];
		for (const name of files) {
			const lines = readFileSync(join(this.options.dir, name), "utf8").split("\n").filter(Boolean);
			for (let i = lines.length - 1; i >= 0; i -= 1) {
				try {
					const ev = AuditEventSchema.parse(JSON.parse(lines[i]));
					if (options.agentId && ev.agentId !== options.agentId) continue;
					if (options.category && ev.category !== options.category) continue;
					out.push(ev);
					if (out.length >= limit) return out;
				} catch {
					// 跳过损坏行，不阻断检索
				}
			}
		}
		return out;
	}
}

/** 测试用：把事件留在内存里断言。 */
export class MemoryAuditSink implements AuditSink {
	readonly events: AuditEvent[] = [];
	write(event: AuditEvent): void {
		this.events.push(event);
	}
	readRecent(options: AuditQueryOptions = {}): AuditEvent[] {
		const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
		return [...this.events]
			.reverse()
			.filter(
				(ev) =>
					(!options.agentId || ev.agentId === options.agentId) &&
					(!options.category || ev.category === options.category),
			)
			.slice(0, limit);
	}
}
