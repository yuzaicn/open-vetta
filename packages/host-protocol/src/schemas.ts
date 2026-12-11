import { createHash } from "node:crypto";
import { z } from "zod";

export const HOST_PROTOCOL_VERSION = 1 as const;

export const DEFAULT_CONTROL_PORT = 18790;
export const DEFAULT_WEBHOOK_PORT = 18791;

export const ActorScopeSchema = z.enum([
	"host:admin",
	"agent:manage",
	"session:read",
	"session:prompt",
	"approval:decide",
	"audit:read",
]);
export type ActorScope = z.infer<typeof ActorScopeSchema>;

export const ActorKindSchema = z.enum([
	"human_tailscale",
	"human_mobile_relay",
	"im_peer",
	"webhook_system",
	"scheduler",
	"team_member",
]);
export type ActorKind = z.infer<typeof ActorKindSchema>;

export const ActorIdentitySchema = z.object({
	tenantId: z.string().min(1).default("default"),
	actorKind: ActorKindSchema,
	actorId: z.string().min(1),
	deviceId: z.string().min(1).optional(),
	scopes: z.array(ActorScopeSchema),
});
export type ActorIdentity = z.infer<typeof ActorIdentitySchema>;

/** 传输层鉴权适配器：V1 仅实现 Tailscale WhoIs，V2 可接入企业 mTLS / 自建网关。 */
export interface TransportPeerIdentity {
	readonly nodeId: string;
	readonly userLogin?: string;
	readonly isSelf: boolean;
}

export interface TransportAuthAdapter {
	verifyPeer(req: unknown): Promise<TransportPeerIdentity | null>;
}

export const ExecutionLimitsSchema = z.object({
	memoryMb: z.number().int().positive().default(1024),
	cpuQuotaPercent: z.number().int().positive().default(100),
	pidsLimit: z.number().int().positive().default(256),
	turnTimeoutSec: z.number().int().positive().default(900),
	networkMode: z.enum(["none", "outbound_only"]).default("none"),
});
export type ExecutionLimits = z.infer<typeof ExecutionLimitsSchema>;

export const ExecutionDriverConfigSchema = z.object({
	isolation: z.enum(["process", "sandbox", "docker"]).default("sandbox"),
	osUser: z.string().min(1).optional(),
	dockerImage: z.string().min(1).optional(),
	limits: ExecutionLimitsSchema.default({
		memoryMb: 1024,
		cpuQuotaPercent: 100,
		pidsLimit: 256,
		turnTimeoutSec: 900,
		networkMode: "none",
	}),
});
export type ExecutionDriverConfig = z.infer<typeof ExecutionDriverConfigSchema>;

export const ManagedHostStatusSchema = z.enum(["bootstrapping", "online", "degraded", "offline", "unverifiable"]);
export type ManagedHostStatus = z.infer<typeof ManagedHostStatusSchema>;

export const ManagedHostSchema = z.object({
	hostId: z.string().min(1),
	hostEpoch: z.string().min(1),
	tenantId: z.string().min(1).default("default"),
	label: z.string().min(1),
	sshHostId: z.string().min(1).optional(),
	platform: z.object({
		os: z.enum(["linux", "darwin"]),
		arch: z.enum(["x64", "arm64"]),
	}),
	tailscale: z.object({
		nodeId: z.string().min(1),
		dnsName: z.string().min(1),
		tailnetIp: z.string().min(1),
		controlPort: z.number().int().positive().default(DEFAULT_CONTROL_PORT),
		webhookPort: z.number().int().positive().default(DEFAULT_WEBHOOK_PORT),
	}),
	hostPublicKey: z.string().min(1),
	daemonVersion: z.string().min(1),
	status: ManagedHostStatusSchema,
	lastSeenAt: z.number().int().nonnegative(),
});
export type ManagedHost = z.infer<typeof ManagedHostSchema>;

export const TriggerGuardClassSchema = z.enum(["owner_im", "group_im", "webhook", "cron", "interactive", "team"]);
export type TriggerGuardClass = z.infer<typeof TriggerGuardClassSchema>;

export const TriggerGuardPolicySchema = z.object({
	maxToolCallsPerTurn: z.number().int().positive(),
	maxTurnDurationMs: z.number().int().positive(),
	maxCostPerTriggerUsd: z.number().positive(),
	maxConcurrentSubagents: z.number().int().nonnegative(),
	deniedTools: z.array(z.string()),
});
export type TriggerGuardPolicy = z.infer<typeof TriggerGuardPolicySchema>;

export const DEFAULT_TRIGGER_GUARDS: Readonly<Record<TriggerGuardClass, TriggerGuardPolicy>> = {
	interactive: {
		maxToolCallsPerTurn: 100,
		maxTurnDurationMs: 900_000,
		maxCostPerTriggerUsd: 5,
		maxConcurrentSubagents: 4,
		deniedTools: [],
	},
	owner_im: {
		maxToolCallsPerTurn: 60,
		maxTurnDurationMs: 600_000,
		maxCostPerTriggerUsd: 2,
		maxConcurrentSubagents: 2,
		deniedTools: [],
	},
	cron: {
		maxToolCallsPerTurn: 40,
		maxTurnDurationMs: 600_000,
		maxCostPerTriggerUsd: 1,
		maxConcurrentSubagents: 1,
		deniedTools: [],
	},
	team: {
		maxToolCallsPerTurn: 50,
		maxTurnDurationMs: 600_000,
		maxCostPerTriggerUsd: 2,
		maxConcurrentSubagents: 1,
		deniedTools: ["im_send_attachment"],
	},
	group_im: {
		maxToolCallsPerTurn: 20,
		maxTurnDurationMs: 180_000,
		maxCostPerTriggerUsd: 0.3,
		maxConcurrentSubagents: 0,
		deniedTools: ["im_send_attachment", "write", "edit"],
	},
	webhook: {
		maxToolCallsPerTurn: 20,
		maxTurnDurationMs: 180_000,
		maxCostPerTriggerUsd: 0.3,
		maxConcurrentSubagents: 0,
		deniedTools: ["im_send_attachment", "write", "edit"],
	},
};

export const ImChannelNameSchema = z.enum([
	"feishu",
	"telegram",
	"wechat",
	"slack",
	"discord",
	"signal",
	"whatsapp",
	"mock",
]);
export type ImChannelName = z.infer<typeof ImChannelNameSchema>;

export const ImBindingConfigSchema = z.object({
	bindingId: z.string().min(1),
	channel: ImChannelNameSchema,
	accountId: z.string().min(1),
	channelFingerprint: z.string().min(1),
	credentialRef: z.string().min(1),
	enabled: z.boolean().default(true),
	allowedPeerIds: z.array(z.string()).default([]),
	allowGroupMention: z.boolean().default(false),
	deliveryTargetChatId: z.string().optional(),
});
export type ImBindingConfig = z.infer<typeof ImBindingConfigSchema>;

export const ScheduleConfigSchema = z.object({
	scheduleId: z.string().min(1),
	name: z.string().min(1),
	enabled: z.boolean().default(true),
	cronExpr: z.string().min(1),
	timezone: z.string().min(1).default("UTC"),
	prompt: z.string().min(1),
	runTarget: z.enum(["new-session", "same-session"]).default("same-session"),
	boundSessionId: z.string().optional(),
	deliveryBindingId: z.string().optional(),
});
export type ScheduleConfig = z.infer<typeof ScheduleConfigSchema>;

export const InboundWebhookConfigSchema = z.object({
	hookId: z.string().min(1),
	enabled: z.boolean().default(false),
	ingressMode: z.enum(["tailscale_funnel", "custom_ingress"]),
	authMode: z.enum(["hmac_sha256", "github_hmac_sha256"]),
	secretRef: z.string().min(1),
	sessionPolicy: z.enum(["per_trigger", "by_correlation"]).default("per_trigger"),
	rateLimitPerMin: z.number().int().positive().default(30),
	maxBodyBytes: z.number().int().positive().max(262_144).default(262_144),
});
export type InboundWebhookConfig = z.infer<typeof InboundWebhookConfigSchema>;

export const BotIngressConfigSchema = z.object({
	imBindings: z.array(ImBindingConfigSchema).default([]),
	schedules: z.array(ScheduleConfigSchema).default([]),
	inboundWebhooks: z.array(InboundWebhookConfigSchema).default([]),
});
export type BotIngressConfig = z.infer<typeof BotIngressConfigSchema>;

export const AgentHostBindingSchema = z.object({
	tenantId: z.string().min(1).default("default"),
	agentId: z.string().min(1),
	hostId: z.string().min(1),
	enabled: z.boolean().default(true),
	specRevision: z.number().int().nonnegative(),
	specHash: z.string().min(1),
	workspacePath: z.string().min(1),
	agentDir: z.string().min(1),
	profileSnapshot: z.object({
		name: z.string().min(1),
		systemPrompt: z.string().optional(),
		modelKey: z.string().min(1),
		skillRefs: z
			.array(
				z.object({
					id: z.string().min(1),
					version: z.string().min(1),
					blobSha256: z.string().optional(),
				}),
			)
			.default([]),
		mcpServers: z
			.array(
				z.object({
					id: z.string().min(1),
					spec: z.record(z.string(), z.unknown()),
					secretRefs: z.array(z.string()).default([]),
				}),
			)
			.default([]),
	}),
	modelAuth: z.object({
		relayBaseUrl: z.string().url(),
		subKeyCredentialRef: z.string().min(1),
		attributionTags: z.record(z.string(), z.string()).default({}),
	}),
	execution: ExecutionDriverConfigSchema,
	approvalPolicy: z.object({
		unattendedMode: z.enum(["async_approval", "fail_fast"]).default("async_approval"),
		approvalTimeoutSec: z.number().int().positive().default(900),
		authorizedApprovers: z.array(z.string().min(1)).default([]),
		tier1Patterns: z.array(z.string()).default([]),
		tier2DenyPatterns: z.array(z.string()).default([]),
	}),
	triggerGuards: z.record(TriggerGuardClassSchema, TriggerGuardPolicySchema).optional(),
	ingress: BotIngressConfigSchema.default({ imBindings: [], schedules: [], inboundWebhooks: [] }),
});
export type AgentHostBinding = z.infer<typeof AgentHostBindingSchema>;

export const TriggerSourceSchema = z.enum(["im", "webhook", "cron", "desktop", "mobile", "team"]);
export type TriggerSource = z.infer<typeof TriggerSourceSchema>;

export const TriggerEnvelopeSchema = z.object({
	protocolVersion: z.literal(HOST_PROTOCOL_VERSION),
	triggerId: z.string().min(1),
	tenantId: z.string().min(1).default("default"),
	hostId: z.string().min(1),
	agentId: z.string().min(1),
	source: TriggerSourceSchema,
	idempotencyKey: z.string().min(1),
	correlationKey: z.string().optional(),
	sessionKey: z.string().min(1),
	actor: ActorIdentitySchema,
	unattended: z.boolean(),
	replyTarget: z
		.object({
			kind: z.enum(["im", "webhook_callback", "team_receipt", "none"]),
			targetRef: z.string(),
		})
		.optional(),
	payload: z.object({
		text: z.string(),
		attachments: z.array(z.string()).optional(),
	}),
	createdAt: z.number().int().nonnegative(),
});
export type TriggerEnvelope = z.infer<typeof TriggerEnvelopeSchema>;

export const ApprovalStatusSchema = z.enum([
	"pending",
	"approved",
	"denied",
	"timeout",
	"cancelled",
	"expired_on_restart",
]);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export const ApprovalRecordSchema = z.object({
	approvalId: z.string().min(1),
	bootId: z.string().min(1),
	agentId: z.string().min(1),
	turnId: z.string().min(1),
	actionHash: z.string().min(1),
	summary: z.string().default(""),
	status: ApprovalStatusSchema,
	expiresAt: z.number().int().nonnegative(),
	decidedBy: z.string().optional(),
	decidedAt: z.number().int().nonnegative().optional(),
});
export type ApprovalRecord = z.infer<typeof ApprovalRecordSchema>;

export const AuditCategorySchema = z.enum([
	"auth",
	"spec_sync",
	"turn",
	"tool_exec",
	"approval",
	"secret_op",
	"upgrade",
]);
export type AuditCategory = z.infer<typeof AuditCategorySchema>;

export const AuditOutcomeSchema = z.enum(["allowed", "denied", "succeeded", "failed", "timeout"]);
export type AuditOutcome = z.infer<typeof AuditOutcomeSchema>;

export const AuditEventSchema = z.object({
	schemaVersion: z.literal(1),
	eventId: z.string().min(1),
	ts: z.number().int().nonnegative(),
	tenantId: z.string().min(1).optional(),
	hostId: z.string().min(1),
	agentId: z.string().optional(),
	sessionId: z.string().optional(),
	triggerId: z.string().optional(),
	actor: z.object({
		actorKind: ActorKindSchema,
		actorId: z.string().min(1),
		deviceId: z.string().optional(),
	}),
	category: AuditCategorySchema,
	action: z.string().min(1),
	outcome: AuditOutcomeSchema,
	summary: z.string(),
	usage: z
		.object({
			modelKey: z.string().min(1),
			inputTokens: z.number().int().nonnegative(),
			outputTokens: z.number().int().nonnegative(),
			estimatedCostUsd: z.number().nonnegative().optional(),
		})
		.optional(),
});
export type AuditEvent = z.infer<typeof AuditEventSchema>;

// --- Control plane HTTP / WS payloads ---

export const HostErrorCodeSchema = z.enum([
	"unauthorized",
	"self_request_rejected",
	"invalid_signature",
	"clock_skew_exceeded",
	"nonce_replayed",
	"device_revoked",
	"forbidden",
	"not_found",
	"spec_revision_conflict",
	"host_epoch_mismatch",
	"invalid_request",
	"approval_expired",
	"approval_unauthorized",
	"unattended_full_access_forbidden",
	"internal_error",
]);
export type HostErrorCode = z.infer<typeof HostErrorCodeSchema>;

export const HostHealthResponseSchema = z.object({
	protocolVersion: z.literal(HOST_PROTOCOL_VERSION),
	hostId: z.string().min(1),
	hostEpoch: z.string().min(1),
	bootId: z.string().min(1),
	daemonVersion: z.string().min(1),
	uptimeSec: z.number().nonnegative(),
	loadAvg: z.tuple([z.number(), z.number(), z.number()]).optional(),
	agents: z.array(
		z.object({
			agentId: z.string().min(1),
			running: z.boolean(),
			appliedRevision: z.number().int().nonnegative(),
			activeTurns: z.number().int().nonnegative(),
			imGateways: z.array(
				z.object({
					bindingId: z.string().min(1),
					channel: ImChannelNameSchema,
					status: z.string(),
				}),
			),
		}),
	),
});
export type HostHealthResponse = z.infer<typeof HostHealthResponseSchema>;

export const PairCompleteRequestSchema = z.object({
	bootstrapNonce: z.string().min(16),
	deviceId: z.string().min(1),
	deviceLabel: z.string().min(1),
	devicePublicKey: z.string().min(1),
	x25519PublicKey: z.string().optional(),
});
export type PairCompleteRequest = z.infer<typeof PairCompleteRequestSchema>;

export const PairCompleteResponseSchema = z.object({
	hostId: z.string().min(1),
	hostEpoch: z.string().min(1),
	hostPublicKey: z.string().min(1),
	daemonVersion: z.string().min(1),
	deviceId: z.string().min(1),
});
export type PairCompleteResponse = z.infer<typeof PairCompleteResponseSchema>;

export const DeviceRecordSchema = z.object({
	deviceId: z.string().min(1),
	label: z.string().min(1),
	publicKey: z.string().min(1),
	publicKeyFingerprint: z.string().min(1),
	x25519PublicKey: z.string().optional(),
	pairedAt: z.number().int().nonnegative(),
	lastSeenAt: z.number().int().nonnegative(),
	revokedAt: z.number().int().nonnegative().optional(),
});
export type DeviceRecord = z.infer<typeof DeviceRecordSchema>;

export const SpecPutRequestSchema = z.object({
	expectedRevision: z.number().int().nonnegative(),
	hostEpoch: z.string().min(1),
	spec: AgentHostBindingSchema,
});
export type SpecPutRequest = z.infer<typeof SpecPutRequestSchema>;

export const SpecConflictResponseSchema = z.object({
	error: z.enum(["spec_revision_conflict", "host_epoch_mismatch"]),
	hostEpoch: z.string().min(1),
	currentRevision: z.number().int().nonnegative(),
	currentSpec: AgentHostBindingSchema.nullable(),
});
export type SpecConflictResponse = z.infer<typeof SpecConflictResponseSchema>;

export const SecretPutRequestSchema = z.object({
	value: z.string().min(1),
	metadata: z.record(z.string(), z.string()).optional(),
});
export type SecretPutRequest = z.infer<typeof SecretPutRequestSchema>;

export const ApprovalDecideRequestSchema = z.object({
	decision: z.enum(["approved", "denied"]),
	signature: z.string().min(1).optional(),
	expiresAt: z.number().int().nonnegative().optional(),
	approverId: z.string().min(1).optional(),
});
export type ApprovalDecideRequest = z.infer<typeof ApprovalDecideRequestSchema>;

export const TaskReceiptStatusSchema = z.enum(["queued", "running", "succeeded", "failed", "cancelled"]);
export type TaskReceiptStatus = z.infer<typeof TaskReceiptStatusSchema>;

export const TaskReceiptSchema = z.object({
	idempotencyKey: z.string().min(1),
	triggerId: z.string().min(1),
	agentId: z.string().min(1),
	sessionId: z.string().min(1),
	turnId: z.string().min(1),
	status: TaskReceiptStatusSchema,
	outputText: z.string().optional(),
	error: z.string().optional(),
	createdAt: z.number().int().nonnegative(),
	updatedAt: z.number().int().nonnegative(),
});
export type TaskReceipt = z.infer<typeof TaskReceiptSchema>;

export const SessionSummarySchema = z.object({
	sessionId: z.string().min(1),
	agentId: z.string().min(1),
	sessionKey: z.string().min(1),
	title: z.string().optional(),
	running: z.boolean(),
	messageCount: z.number().int().nonnegative(),
	updatedAt: z.number().int().nonnegative(),
});
export type SessionSummary = z.infer<typeof SessionSummarySchema>;

export const SessionStreamFrameSchema = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("snapshot"),
		sessionId: z.string().min(1),
		sequence: z.number().int().nonnegative(),
		running: z.boolean(),
		messages: z.array(z.unknown()),
	}),
	z.object({
		kind: z.literal("event"),
		sessionId: z.string().min(1),
		sequence: z.number().int().positive(),
		event: z.unknown(),
	}),
]);
export type SessionStreamFrame = z.infer<typeof SessionStreamFrameSchema>;

// --- Deterministic helpers ---

export function computeChannelFingerprint(channel: string, accountId: string): string {
	return createHash("sha256").update(`${channel.trim().toLowerCase()}:${accountId.trim()}`).digest("hex");
}

export function computeSpecHash(spec: Omit<AgentHostBinding, "specHash">): string {
	return createHash("sha256").update(canonicalJson(spec)).digest("hex");
}

export function deriveSessionKey(input: {
	readonly source: TriggerSource;
	readonly agentId: string;
	readonly channel?: string;
	readonly accountId?: string;
	readonly peerOrThreadId?: string;
	readonly scheduleId?: string;
	readonly runTarget?: "new-session" | "same-session";
	readonly triggerId?: string;
	readonly correlationKey?: string;
	readonly idempotencyKey?: string;
	readonly explicitSessionId?: string;
}): string {
	if (input.explicitSessionId) return input.explicitSessionId;
	switch (input.source) {
		case "im":
			return `im:${input.agentId}:${input.channel ?? "unknown"}:${input.accountId ?? "default"}:${input.peerOrThreadId ?? "dm"}`;
		case "cron":
			return input.runTarget === "new-session"
				? `cron:${input.agentId}:${input.scheduleId ?? "job"}:${input.triggerId ?? Date.now()}`
				: `cron:${input.agentId}:${input.scheduleId ?? "job"}:same`;
		case "webhook":
			return input.correlationKey
				? `webhook:${input.agentId}:corr:${input.correlationKey}`
				: `webhook:${input.agentId}:idem:${input.idempotencyKey ?? input.triggerId ?? Date.now()}`;
		case "team":
			return `team:${input.agentId}:${input.correlationKey ?? input.idempotencyKey ?? input.triggerId ?? Date.now()}`;
		default:
			return `interactive:${input.agentId}:${input.triggerId ?? "default"}`;
	}
}

export function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	const keys = Object.keys(value as Record<string, unknown>).sort();
	return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(",")}}`;
}
