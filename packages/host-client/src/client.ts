import {
	type AgentHostBinding,
	type ApprovalDecideRequest,
	type AuditEvent,
	AuditEventSchema,
	type DeviceRecord,
	type HostHealthResponse,
	HostHealthResponseSchema,
	type ManagedHost,
	type PairCompleteRequest,
	type PairCompleteResponse,
	PairCompleteResponseSchema,
	type SecretPutRequest,
	type SessionStreamFrame,
	type SessionSummary,
	SessionSummarySchema,
	type SpecConflictResponse,
	SpecConflictResponseSchema,
	type SpecPutRequest,
	signRequestHeaders,
	type TaskReceipt,
	TaskReceiptSchema,
	type TriggerEnvelope,
} from "@vetta/host-protocol";

export class HostControlError extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
		message: string,
		readonly body?: unknown,
	) {
		super(message);
		this.name = "HostControlError";
	}
}

export interface HostControlClientOptions {
	readonly baseUrl: string;
	readonly hostId: string;
	readonly deviceId: string;
	readonly privateKeyPem: string;
	readonly fetchImpl?: typeof fetch;
	readonly timeoutMs?: number;
}

/**
 * 控制面客户端：所有请求都带 Ed25519 设备签名（见 host-protocol/signing）。
 * 传输层身份由 tailscaled 保证，设备签名负责「同一 Tailnet 里谁在调用」。
 */
export class HostControlClient {
	private readonly fetchImpl: typeof fetch;

	constructor(private readonly options: HostControlClientOptions) {
		this.fetchImpl = options.fetchImpl ?? fetch;
	}

	get hostId(): string {
		return this.options.hostId;
	}

	private async request<T>(
		method: string,
		pathAndQuery: string,
		body?: unknown,
		schema?: { parse(value: unknown): T },
	): Promise<T> {
		const rawBody = body === undefined ? "" : JSON.stringify(body);
		const headers: Record<string, string> = {
			"content-type": "application/json",
			connection: "close",
			...signRequestHeaders({
				deviceId: this.options.deviceId,
				privateKeyPem: this.options.privateKeyPem,
				method,
				pathAndQuery,
				rawBody,
				hostId: this.options.hostId,
			}),
		};
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 30_000);
		try {
			const res = await this.fetchImpl(new URL(pathAndQuery, this.options.baseUrl), {
				method,
				headers,
				body: body === undefined ? undefined : rawBody,
				signal: controller.signal,
			});
			const text = await res.text();
			const parsed: unknown = text ? JSON.parse(text) : {};
			if (!res.ok) {
				const errBody = parsed as { error?: string; message?: string };
				throw new HostControlError(
					res.status,
					errBody.error ?? `http_${res.status}`,
					errBody.message ?? text,
					parsed,
				);
			}
			return schema ? schema.parse(parsed) : (parsed as T);
		} finally {
			clearTimeout(timer);
		}
	}

	health(): Promise<HostHealthResponse> {
		return this.request("GET", "/v1/host/health", undefined, HostHealthResponseSchema);
	}

	pairComplete(body: PairCompleteRequest): Promise<PairCompleteResponse> {
		// 配对走单独路径：此时还没有设备签名可签，靠 bootstrapNonce。
		return this.request("POST", "/v1/host/pair/complete", body, PairCompleteResponseSchema);
	}

	listDevices(): Promise<{ devices: DeviceRecord[] }> {
		return this.request("GET", "/v1/host/devices");
	}

	async revokeDevice(deviceId: string): Promise<void> {
		await this.request("DELETE", `/v1/host/devices/${encodeURIComponent(deviceId)}`);
	}

	listAgents(): Promise<{
		agents: Array<{
			agentId: string;
			running: boolean;
			appliedRevision: number;
			activeTurns?: number;
			imGateways?: Array<{ bindingId: string; channel: string; status: string }>;
		}>;
	}> {
		return this.request("GET", "/v1/agents");
	}

	getSpec(agentId: string): Promise<{ spec: AgentHostBinding | null; revision: number }> {
		return this.request("GET", `/v1/agents/${encodeURIComponent(agentId)}/spec`);
	}

	/** 真值仲裁：版本不符返回 409，调用方必须显式选择拉取或强推，不做静默覆盖。 */
	async putSpec(agentId: string, body: SpecPutRequest): Promise<{ revision: number } | SpecConflictResponse> {
		try {
			return await this.request<{ revision: number }>("PUT", `/v1/agents/${encodeURIComponent(agentId)}/spec`, body);
		} catch (error) {
			if (error instanceof HostControlError && error.status === 409) {
				return SpecConflictResponseSchema.parse(error.body);
			}
			throw error;
		}
	}

	async putSecret(credentialRef: string, body: SecretPutRequest): Promise<void> {
		await this.request("PUT", `/v1/secrets/${encodeURIComponent(credentialRef)}`, body);
	}

	async startAgent(agentId: string): Promise<void> {
		await this.request("POST", `/v1/agents/${encodeURIComponent(agentId)}/start`, {});
	}

	async stopAgent(agentId: string): Promise<void> {
		await this.request("POST", `/v1/agents/${encodeURIComponent(agentId)}/stop`, {});
	}

	async restartAgent(agentId: string): Promise<void> {
		await this.request("POST", `/v1/agents/${encodeURIComponent(agentId)}/restart`, {});
	}

	listSessions(agentId: string): Promise<{ sessions: SessionSummary[] }> {
		return this.request("GET", `/v1/agents/${encodeURIComponent(agentId)}/sessions`, undefined, {
			parse: (v) => {
				const raw = v as { sessions?: unknown };
				return {
					sessions: (Array.isArray(raw.sessions) ? raw.sessions : []).map((s) => SessionSummarySchema.parse(s)),
				};
			},
		});
	}

	async submitTrigger(agentId: string, envelope: TriggerEnvelope): Promise<TaskReceipt> {
		return this.request("POST", `/v1/agents/${encodeURIComponent(agentId)}/triggers`, envelope, TaskReceiptSchema);
	}

	async getTaskReceipt(idempotencyKey: string): Promise<TaskReceipt> {
		return this.request("GET", `/v1/tasks/${encodeURIComponent(idempotencyKey)}`, undefined, TaskReceiptSchema);
	}

	async abortSession(sessionId: string): Promise<void> {
		await this.request("POST", `/v1/sessions/${encodeURIComponent(sessionId)}/abort`, {});
	}

	async listApprovals(agentId?: string): Promise<{ approvals: Array<Record<string, unknown>> }> {
		const query = agentId ? `?agentId=${encodeURIComponent(agentId)}` : "";
		return this.request("GET", `/v1/approvals${query}`);
	}

	async decideApproval(approvalId: string, body: ApprovalDecideRequest): Promise<void> {
		await this.request("POST", `/v1/approvals/${encodeURIComponent(approvalId)}/decide`, body);
	}

	async listAuditEvents(options?: {
		readonly limit?: number;
		readonly agentId?: string;
		readonly category?: AuditEvent["category"];
	}): Promise<{ events: AuditEvent[] }> {
		const params = new URLSearchParams();
		if (options?.limit !== undefined) params.set("limit", String(options.limit));
		if (options?.agentId) params.set("agentId", options.agentId);
		if (options?.category) params.set("category", options.category);
		const qs = params.toString();
		return this.request("GET", `/v1/audit/events${qs ? `?${qs}` : ""}`, undefined, {
			parse: (v) => {
				const raw = v as { events?: unknown };
				return { events: (Array.isArray(raw.events) ? raw.events : []).map((ev) => AuditEventSchema.parse(ev)) };
			},
		});
	}

	async upgrade(body: { version: string; url: string; sha256: string; signatureBase64: string }): Promise<void> {
		await this.request("POST", "/v1/host/upgrade", body);
	}
}

/** 会话流：先收原子快照，再按单调 sequence 收增量；断线只补差量，不重放整段历史。 */
export class ManagedHostSessionClient {
	private sequence = 0;
	private readonly listeners = new Set<(frame: SessionStreamFrame) => void>();

	constructor(private readonly client: HostControlClient) {}

	get currentSequence(): number {
		return this.sequence;
	}

	subscribe(listener: (frame: SessionStreamFrame) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	accept(frame: SessionStreamFrame): void {
		if (frame.kind === "snapshot") {
			this.sequence = frame.sequence;
		} else {
			if (frame.sequence <= this.sequence) return; // 乱序或重复，丢弃
			if (frame.sequence !== this.sequence + 1) {
				// 缺口：调用方须重新拉快照而不是猜测补洞
				for (const l of this.listeners)
					l({
						kind: "snapshot",
						sessionId: frame.sessionId,
						sequence: this.sequence,
						running: false,
						messages: [],
					});
			}
			this.sequence = frame.sequence;
		}
		for (const l of this.listeners) l(frame);
	}

	async abort(sessionId: string): Promise<void> {
		await this.client.abortSession(sessionId);
	}
}

export function hostControlUrl(host: Pick<ManagedHost, "tailscale">): string {
	const port = host.tailscale.controlPort;
	return `https://${host.tailscale.dnsName}:${port}`;
}
