/**
 * 控制面 HTTP 服务。端口与 Webhook 面物理分开（18790 / 18791），
 * 全部请求过两道闸：传输层 WhoIs（拒本机自访）+ 设备 Ed25519 签名。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
	type ActorIdentity,
	ApprovalDecideRequestSchema,
	fingerprintPublicKey,
	type HostErrorCode,
	PairCompleteRequestSchema,
	ReplayNonceCache,
	SecretPutRequestSchema,
	SpecPutRequestSchema,
	type TransportAuthAdapter,
	TriggerEnvelopeSchema,
	verifyRequestSignature,
} from "@vetta/host-protocol";
import type { ApprovalBroker } from "./approvals.js";
import type { AuditSink } from "./audit.js";
import type { CredentialStore } from "./credentials.js";
import type { SpecStore } from "./spec-store.js";
import type { IdempotencyTable } from "./trigger-guards.js";

export interface DeviceRegistryEntry {
	readonly deviceId: string;
	readonly publicKeyPem: string;
	readonly label: string;
	readonly pairedAt: number;
	revokedAt?: number;
}

export interface ControlServerOptions {
	readonly hostId: string;
	readonly hostEpoch: string;
	readonly hostPublicKey: string;
	readonly bootId: string;
	readonly daemonVersion: string;
	readonly auth: TransportAuthAdapter;
	readonly devices: Map<string, DeviceRegistryEntry>;
	readonly onDevicesChanged?: () => void;
	readonly specs: SpecStore;
	readonly onSpecUpdated?: (agentId: string, spec: import("@vetta/host-protocol").AgentHostBinding) => void;
	readonly credentials: CredentialStore;
	readonly approvals: ApprovalBroker;
	readonly audit: AuditSink;
	readonly receipts: IdempotencyTable;
	readonly submitTrigger: (
		envelope: unknown,
		actor: ActorIdentity,
	) => Promise<{ ok: true; receipt: unknown } | { ok: false; status: number; code: HostErrorCode; message: string }>;
	readonly agentRuntime: {
		health(): Array<{
			agentId: string;
			running: boolean;
			appliedRevision: number;
			activeTurns: number;
			imGateways: Array<{ bindingId: string; channel: string; status: string }>;
		}>;
		start(agentId: string): Promise<void>;
		stop(agentId: string): Promise<void>;
		restart(agentId: string): Promise<void>;
		listSessions(agentId: string): Array<Record<string, unknown>>;
		abortSession(sessionId: string): Promise<void>;
	};
	/** bootstrapNonce 只经 SSH stdin 注入，5 分钟有效，并绑定设备公钥指纹。 */
	readonly consumeBootstrapNonce: (nonce: string, publicKeyPem: string) => boolean;
	readonly maxBodyBytes?: number;
	readonly rateLimitPerMinute?: number;
}

const MAX_BODY = 256 * 1024;

export class ControlServer {
	private server: Server | undefined;
	private readonly nonces = new ReplayNonceCache();
	private readonly buckets = new Map<string, { tokens: number; updatedAt: number }>();

	constructor(private readonly options: ControlServerOptions) {}

	async listen(port: number, host: string): Promise<void> {
		this.server = createServer((req, res) => {
			this.handle(req, res).catch((error: unknown) => {
				this.sendJson(res, 500, { error: "internal_error", message: String(error) });
			});
		});
		// 入站面必须能在验签前就挡住慢连接与超大包，否则一次攻击即可拖垮整机。
		this.server.headersTimeout = 5_000;
		this.server.requestTimeout = 10_000;
		this.server.keepAliveTimeout = 5_000;
		await new Promise<void>((resolve) => this.server?.listen(port, host, resolve));
	}

	async close(): Promise<void> {
		await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
	}

	private rateLimit(key: string): boolean {
		const limit = this.options.rateLimitPerMinute ?? 240;
		const now = Date.now();
		const bucket = this.buckets.get(key);
		if (!bucket || now - bucket.updatedAt > 60_000) {
			this.buckets.set(key, { tokens: limit - 1, updatedAt: now });
			return true;
		}
		if (bucket.tokens <= 0) return false;
		bucket.tokens -= 1;
		return true;
	}

	private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const url = new URL(req.url ?? "/", "http://localhost");
		const pathAndQuery = `${url.pathname}${url.search}`;
		const method = (req.method ?? "GET").toUpperCase();

		// 1) 传输层身份
		const peer = await this.options.auth.verifyPeer(req);
		if (!peer || peer.isSelf) {
			this.options.audit.write(this.authAudit("denied", "self_request_rejected", peer));
			this.sendJson(res, 403, { error: "self_request_rejected" });
			return;
		}

		const body = await this.readBody(req);
		if (body === null) {
			this.sendJson(res, 413, { error: "invalid_request", message: "body too large" });
			return;
		}

		// 配对是唯一的无签名入口：靠 bootstrapNonce，且只能走一次。
		if (pathAndQuery.startsWith("/v1/host/pair/complete")) {
			this.handlePair(req, res, body);
			return;
		}

		// 2) 设备签名
		const deviceId = String(req.headers["x-vetta-device-id"] ?? "");
		const device = this.options.devices.get(deviceId);
		if (!device) {
			this.sendJson(res, 401, { error: "unauthorized" });
			return;
		}
		if (device.revokedAt) {
			this.sendJson(res, 403, { error: "device_revoked" });
			return;
		}
		const verified = verifyRequestSignature({
			method,
			pathAndQuery,
			rawBody: body,
			hostId: this.options.hostId,
			headers: req.headers,
			publicKeyPem: device.publicKeyPem,
			nonceCache: this.nonces,
		});
		if (!verified.ok) {
			this.options.audit.write(this.authAudit("denied", verified.code, peer, deviceId));
			this.sendJson(res, 401, { error: verified.code, message: verified.reason });
			return;
		}
		if (!this.rateLimit(deviceId)) {
			this.sendJson(res, 429, { error: "invalid_request", message: "rate limit exceeded" });
			return;
		}

		const actor: ActorIdentity = {
			tenantId: "default",
			actorKind: "human_tailscale",
			actorId: peer.userLogin ?? peer.nodeId,
			deviceId,
			scopes: ["host:admin", "agent:manage", "session:read", "session:prompt", "approval:decide", "audit:read"],
		};

		try {
			await this.route(req, res, url, method, body, actor);
		} catch (error) {
			this.sendJson(res, 500, { error: "internal_error", message: String(error) });
		}
	}

	private async route(
		_req: IncomingMessage,
		res: ServerResponse,
		url: URL,
		method: string,
		body: string,
		actor: ActorIdentity,
	): Promise<void> {
		const path = url.pathname;

		if (path === "/v1/host/health" && method === "GET") {
			this.sendJson(res, 200, {
				protocolVersion: 1,
				hostId: this.options.hostId,
				hostEpoch: this.options.hostEpoch,
				bootId: this.options.bootId,
				daemonVersion: this.options.daemonVersion,
				uptimeSec: Math.round(process.uptime()),
				agents: this.options.agentRuntime.health(),
			});
			return;
		}

		if (path === "/v1/host/devices" && method === "GET") {
			this.sendJson(res, 200, {
				devices: [...this.options.devices.values()].map((d) => ({
					deviceId: d.deviceId,
					label: d.label,
					publicKey: d.publicKeyPem,
					publicKeyFingerprint: fingerprintPublicKey(d.publicKeyPem),
					pairedAt: d.pairedAt,
					lastSeenAt: d.pairedAt,
					revokedAt: d.revokedAt,
				})),
			});
			return;
		}

		const deviceMatch = /^\/v1\/host\/devices\/([^/]+)$/.exec(path);
		if (deviceMatch && method === "DELETE") {
			const target = this.options.devices.get(decodeURIComponent(deviceMatch[1]));
			if (!target) {
				this.sendJson(res, 404, { error: "not_found" });
				return;
			}
			target.revokedAt = Date.now();
			this.options.onDevicesChanged?.();
			this.options.audit.write({
				schemaVersion: 1,
				eventId: `aud-${Date.now()}`,
				ts: Date.now(),
				hostId: this.options.hostId,
				actor: { actorKind: actor.actorKind, actorId: actor.actorId, deviceId: actor.deviceId },
				category: "auth",
				action: "revoke_device",
				outcome: "succeeded",
				summary: `revoked ${target.deviceId}`,
			});
			this.sendJson(res, 200, { ok: true });
			return;
		}

		if (path === "/v1/agents" && method === "GET") {
			const liveById = new Map(this.options.agentRuntime.health().map((h) => [h.agentId, h]));
			const stored = this.options.specs.listAll();
			const ids = new Set<string>([...liveById.keys(), ...stored.map((s) => s.spec.agentId)]);
			const agents = [...ids].sort().map((agentId) => {
				const live = liveById.get(agentId);
				const spec = stored.find((s) => s.spec.agentId === agentId);
				return {
					agentId,
					running: live?.running ?? false,
					appliedRevision: live?.appliedRevision || spec?.revision || 0,
					activeTurns: live?.activeTurns ?? 0,
					imGateways: live?.imGateways ?? [],
				};
			});
			this.sendJson(res, 200, { agents });
			return;
		}

		if (path === "/v1/audit/events" && method === "GET") {
			const limitRaw = Number(url.searchParams.get("limit") ?? 100);
			const agentId = url.searchParams.get("agentId") ?? undefined;
			const category = (url.searchParams.get("category") ?? undefined) as
				| import("@vetta/host-protocol").AuditEvent["category"]
				| undefined;
			const events =
				this.options.audit.readRecent?.({
					limit: Number.isFinite(limitRaw) ? limitRaw : 100,
					agentId,
					category,
				}) ?? [];
			this.sendJson(res, 200, { events });
			return;
		}

		const specMatch = /^\/v1\/agents\/([^/]+)\/spec$/.exec(path);
		if (specMatch) {
			const agentId = decodeURIComponent(specMatch[1]);
			if (method === "GET") {
				const entry = this.options.specs.read(agentId);
				this.sendJson(res, 200, { spec: entry?.spec ?? null, revision: entry?.revision ?? 0 });
				return;
			}
			if (method === "PUT") {
				const parsed = SpecPutRequestSchema.safeParse(JSON.parse(body || "{}"));
				if (!parsed.success) {
					this.sendJson(res, 400, { error: "invalid_request", message: parsed.error.message });
					return;
				}
				if (parsed.data.spec.agentId !== agentId) {
					this.sendJson(res, 400, { error: "invalid_request", message: "agentId mismatch" });
					return;
				}
				const result = this.options.specs.put(agentId, parsed.data);
				if (!result.ok) {
					this.sendJson(res, result.error === "host_epoch_mismatch" ? 409 : 409, {
						error: result.error,
						hostEpoch: this.options.hostEpoch,
						currentRevision: result.current?.revision ?? 0,
						currentSpec: result.current?.spec ?? null,
					});
					return;
				}
				const updated = this.options.specs.read(agentId);
				if (updated) this.options.onSpecUpdated?.(agentId, updated.spec);
				this.options.audit.write({
					schemaVersion: 1,
					eventId: `aud-${Date.now()}`,
					ts: Date.now(),
					hostId: this.options.hostId,
					agentId,
					actor: { actorKind: actor.actorKind, actorId: actor.actorId, deviceId: actor.deviceId },
					category: "spec_sync",
					action: "put_spec",
					outcome: "succeeded",
					summary: `spec rev=${result.revision} applied`,
				});
				this.sendJson(res, 200, { revision: result.revision });
				return;
			}
		}

		const actionMatch = /^\/v1\/agents\/([^/]+)\/(start|stop|restart|sessions|triggers)$/.exec(path);
		if (actionMatch && (method === "POST" || method === "GET")) {
			const agentId = decodeURIComponent(actionMatch[1]);
			const action = actionMatch[2];
			if (action === "start" && method === "POST") {
				await this.options.agentRuntime.start(agentId);
				this.sendJson(res, 200, { ok: true });
				return;
			}
			if (action === "stop" && method === "POST") {
				await this.options.agentRuntime.stop(agentId);
				this.sendJson(res, 200, { ok: true });
				return;
			}
			if (action === "restart" && method === "POST") {
				await this.options.agentRuntime.restart(agentId);
				this.sendJson(res, 200, { ok: true });
				return;
			}
			if (action === "sessions" && method === "GET") {
				this.sendJson(res, 200, { sessions: this.options.agentRuntime.listSessions(agentId) });
				return;
			}
			if (action === "triggers" && method === "POST") {
				const parsed = TriggerEnvelopeSchema.safeParse(JSON.parse(body || "{}"));
				if (!parsed.success) {
					this.sendJson(res, 400, { error: "invalid_request", message: parsed.error.message });
					return;
				}
				const result = await this.options.submitTrigger(parsed.data, actor);
				if (!result.ok) {
					this.sendJson(res, result.status, { error: result.code, message: result.message });
					return;
				}
				this.sendJson(res, 202, result.receipt);
				return;
			}
		}

		const secretMatch = /^\/v1\/secrets\/([^/]+)$/.exec(path);
		if (secretMatch && method === "PUT") {
			const parsed = SecretPutRequestSchema.safeParse(JSON.parse(body || "{}"));
			if (!parsed.success) {
				this.sendJson(res, 400, { error: "invalid_request", message: parsed.error.message });
				return;
			}
			const credentialRef = decodeURIComponent(secretMatch[1]);
			this.options.credentials.put(credentialRef, parsed.data.value);
			this.options.audit.write({
				schemaVersion: 1,
				eventId: `aud-${Date.now()}`,
				ts: Date.now(),
				hostId: this.options.hostId,
				actor: { actorKind: actor.actorKind, actorId: actor.actorId, deviceId: actor.deviceId },
				category: "secret_op",
				action: "put_secret",
				outcome: "succeeded",
				summary: `wrote credential ${credentialRef}`,
			});
			this.sendJson(res, 200, { ok: true });
			return;
		}

		const receiptMatch = /^\/v1\/tasks\/([^/]+)$/.exec(path);
		if (receiptMatch && method === "GET") {
			const receipt = this.options.receipts.get(decodeURIComponent(receiptMatch[1]));
			if (!receipt) {
				this.sendJson(res, 404, { error: "not_found" });
				return;
			}
			this.sendJson(res, 200, receipt);
			return;
		}

		const abortMatch = /^\/v1\/sessions\/([^/]+)\/abort$/.exec(path);
		if (abortMatch && method === "POST") {
			await this.options.agentRuntime.abortSession(decodeURIComponent(abortMatch[1]));
			this.sendJson(res, 200, { ok: true });
			return;
		}

		if (path === "/v1/approvals" && method === "GET") {
			this.sendJson(res, 200, {
				approvals: this.options.approvals.list({ agentId: url.searchParams.get("agentId") ?? undefined }),
			});
			return;
		}

		const approveMatch = /^\/v1\/approvals\/([^/]+)\/decide$/.exec(path);
		if (approveMatch && method === "POST") {
			const parsed = ApprovalDecideRequestSchema.safeParse(JSON.parse(body || "{}"));
			if (!parsed.success) {
				this.sendJson(res, 400, { error: "invalid_request", message: parsed.error.message });
				return;
			}
			// 裁决者身份取传输层登录名，不信任请求体里自称的 approverId。
			const approverId = actor.actorId;
			const decision = this.options.approvals.decide(
				decodeURIComponent(approveMatch[1]),
				approverId,
				parsed.data.decision,
			);
			if (!decision.ok) {
				this.sendJson(res, decision.reason === "approval_unauthorized" ? 403 : 409, {
					error: decision.reason ?? "approval_expired",
				});
				return;
			}
			this.options.audit.write({
				schemaVersion: 1,
				eventId: `aud-${Date.now()}`,
				ts: Date.now(),
				hostId: this.options.hostId,
				actor: { actorKind: actor.actorKind, actorId: approverId, deviceId: actor.deviceId },
				category: "approval",
				action: parsed.data.decision,
				outcome: "succeeded",
				summary: `approval ${approveMatch[1]} ${parsed.data.decision}`,
			});
			this.sendJson(res, 200, { ok: true });
			return;
		}

		this.sendJson(res, 404, { error: "not_found" });
	}

	private handlePair(_req: IncomingMessage, res: ServerResponse, body: string): void {
		const parsed = PairCompleteRequestSchema.safeParse(JSON.parse(body || "{}"));
		if (!parsed.success) {
			this.sendJson(res, 400, { error: "invalid_request", message: parsed.error.message });
			return;
		}
		// Nonce 与设备公钥指纹绑定：换公钥即失效，重放亦失效。
		if (!this.options.consumeBootstrapNonce(parsed.data.bootstrapNonce, parsed.data.devicePublicKey)) {
			this.sendJson(res, 403, { error: "unauthorized", message: "invalid or expired bootstrap nonce" });
			return;
		}
		this.options.devices.set(parsed.data.deviceId, {
			deviceId: parsed.data.deviceId,
			publicKeyPem: parsed.data.devicePublicKey,
			label: parsed.data.deviceLabel,
			pairedAt: Date.now(),
		});
		this.options.onDevicesChanged?.();
		this.sendJson(res, 200, {
			hostId: this.options.hostId,
			hostEpoch: this.options.hostEpoch,
			hostPublicKey: this.options.hostPublicKey,
			daemonVersion: this.options.daemonVersion,
			deviceId: parsed.data.deviceId,
		});
	}

	private authAudit(
		outcome: "allowed" | "denied",
		action: string,
		peer: { nodeId: string } | null,
		deviceId?: string,
	) {
		return {
			schemaVersion: 1 as const,
			eventId: `aud-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
			ts: Date.now(),
			hostId: this.options.hostId,
			actor: { actorKind: "human_tailscale" as const, actorId: peer?.nodeId ?? "unknown", deviceId },
			category: "auth" as const,
			action,
			outcome,
			summary: `${action} from ${peer?.nodeId ?? "unknown"}`,
		};
	}

	private readBody(req: IncomingMessage): Promise<string | null> {
		const limit = this.options.maxBodyBytes ?? MAX_BODY;
		return new Promise((resolve) => {
			let size = 0;
			const chunks: Buffer[] = [];
			req.on("data", (chunk: Buffer) => {
				size += chunk.length;
				if (size > limit) {
					resolve(null);
					req.destroy();
					return;
				}
				chunks.push(chunk);
			});
			req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
			req.on("error", () => resolve(null));
		});
	}

	private sendJson(res: ServerResponse, status: number, payload: unknown): void {
		const body = JSON.stringify(payload);
		res.writeHead(status, {
			"content-type": "application/json",
			"content-length": Buffer.byteLength(body),
			connection: "close",
		});
		res.end(body);
	}
}
