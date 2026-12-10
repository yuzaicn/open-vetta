/**
 * 审计出口：JSONL 追加写，按天轮转，超过上限即轮转为 .1 并丢弃更旧文件。
 * V2 只需换一个 sink 实现（SIEM / ClickHouse），上层不用改。
 */
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { type AuditEvent, AuditEventSchema, redactSecrets } from "@vetta/host-protocol";

export interface AuditSink {
	write(event: AuditEvent): void;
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
}

/** 测试用：把事件留在内存里断言。 */
export class MemoryAuditSink implements AuditSink {
	readonly events: AuditEvent[] = [];
	write(event: AuditEvent): void {
		this.events.push(event);
	}
}
