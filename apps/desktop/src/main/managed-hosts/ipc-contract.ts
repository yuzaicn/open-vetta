import type {
	AgentHostBinding,
	ApprovalDecideRequest,
	AuditEvent,
	DeviceRecord,
	HostHealthResponse,
	ManagedHost,
	SpecConflictResponse,
	SpecPutRequest,
	TaskReceipt,
	TriggerEnvelope,
} from "@vetta/host-protocol";

export const MANAGED_HOST_CHANNELS = {
	LIST_HOSTS: "vetta:managed-hosts:list",
	REMOVE_HOST: "vetta:managed-hosts:remove",
	PAIR_HOST: "vetta:managed-hosts:pair",
	PROBE_HOST: "vetta:managed-hosts:probe",
	LIST_DEVICES: "vetta:managed-hosts:list-devices",
	REVOKE_DEVICE: "vetta:managed-hosts:revoke-device",
	LIST_AGENTS: "vetta:managed-hosts:list-agents",
	GET_SPEC: "vetta:managed-hosts:get-spec",
	PUT_SPEC: "vetta:managed-hosts:put-spec",
	PUT_SECRET: "vetta:managed-hosts:put-secret",
	AGENT_ACTION: "vetta:managed-hosts:agent-action",
	SUBMIT_TRIGGER: "vetta:managed-hosts:submit-trigger",
	GET_RECEIPT: "vetta:managed-hosts:get-receipt",
	ABORT_SESSION: "vetta:managed-hosts:abort-session",
	LIST_APPROVALS: "vetta:managed-hosts:list-approvals",
	DECIDE_APPROVAL: "vetta:managed-hosts:decide-approval",
	LIST_AUDIT_EVENTS: "vetta:managed-hosts:list-audit-events",
} as const;

export interface PairManagedHostInput {
	readonly label: string;
	readonly dnsName: string;
	readonly tailnetIp: string;
	readonly controlPort?: number;
	readonly protocol?: "https" | "http";
	readonly sshHostId?: string;
	readonly bootstrapNonce: string;
	readonly deviceLabel?: string;
}

export interface ProbeManagedHostResult {
	readonly host: ManagedHost;
	readonly health: HostHealthResponse;
	readonly epochChanged: boolean;
	readonly flushedRevocations: readonly string[];
}

export interface ManagedAgentOverview {
	readonly agentId: string;
	readonly running: boolean;
	readonly appliedRevision: number;
	readonly activeTurns?: number;
	readonly imGateways?: Array<{ bindingId: string; channel: string; status: string }>;
}

export interface DesktopManagedHostsApi {
	listHosts(): Promise<ManagedHost[]>;
	removeHost(hostId: string): Promise<void>;
	pairHost(input: PairManagedHostInput): Promise<ManagedHost>;
	probeHost(hostId: string): Promise<ProbeManagedHostResult>;
	listDevices(hostId: string): Promise<DeviceRecord[]>;
	revokeDevice(hostId: string, deviceId: string): Promise<{ queuedOffline: boolean }>;
	listAgents(hostId: string): Promise<ManagedAgentOverview[]>;
	getSpec(hostId: string, agentId: string): Promise<{ spec: AgentHostBinding | null; revision: number }>;
	putSpec(hostId: string, agentId: string, body: SpecPutRequest): Promise<{ revision: number } | SpecConflictResponse>;
	putSecret(hostId: string, credentialRef: string, value: string): Promise<void>;
	agentAction(hostId: string, agentId: string, action: "start" | "stop" | "restart"): Promise<void>;
	submitTrigger(hostId: string, agentId: string, envelope: TriggerEnvelope): Promise<TaskReceipt>;
	getTaskReceipt(hostId: string, idempotencyKey: string): Promise<TaskReceipt>;
	abortSession(hostId: string, sessionId: string): Promise<void>;
	listApprovals(hostId: string, agentId?: string): Promise<Array<Record<string, unknown>>>;
	decideApproval(hostId: string, approvalId: string, body: ApprovalDecideRequest): Promise<void>;
	listAuditEvents(
		hostId: string,
		options?: { readonly limit?: number; readonly agentId?: string; readonly category?: AuditEvent["category"] },
	): Promise<AuditEvent[]>;
}
