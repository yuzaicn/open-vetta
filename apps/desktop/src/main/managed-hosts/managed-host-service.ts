import { hostname } from "node:os";
import { HostControlClient, HostControlError } from "@vetta/host-client";
import {
	type AgentHostBinding,
	type ApprovalDecideRequest,
	type AuditEvent,
	DEFAULT_CONTROL_PORT,
	DEFAULT_WEBHOOK_PORT,
	type DeviceRecord,
	type ManagedHost,
	type SpecConflictResponse,
	type SpecPutRequest,
	type TaskReceipt,
	type TriggerEnvelope,
} from "@vetta/host-protocol";
import type {
	DesktopManagedHostsApi,
	ManagedAgentOverview,
	PairManagedHostInput,
	ProbeManagedHostResult,
} from "./ipc-contract.js";
import type { ManagedHostRecord, ManagedHostStore } from "./managed-host-store.js";

export interface ManagedHostServiceOptions {
	readonly store: ManagedHostStore;
	readonly fetchImpl?: typeof fetch;
	readonly timeoutMs?: number;
}

/**
 * 托管主机纯异步控制面服务：独立于本地 RuntimeHost，绝不包装同步 SessionFacade（审计 P0-3）。
 */
export class ManagedHostService implements DesktopManagedHostsApi {
	constructor(private readonly options: ManagedHostServiceOptions) {}

	private baseUrlFor(host: Pick<ManagedHostRecord, "tailscale" | "controlScheme">): string {
		const scheme = host.controlScheme ?? "https";
		const target = host.tailscale.dnsName || host.tailscale.tailnetIp;
		return `${scheme}://${target}:${host.tailscale.controlPort}`;
	}

	private clientFor(host: ManagedHostRecord): HostControlClient {
		const key = this.options.store.getDeviceKeyStore().ensure(hostname());
		return new HostControlClient({
			baseUrl: this.baseUrlFor(host),
			hostId: host.hostId,
			deviceId: key.deviceId,
			privateKeyPem: key.privateKeyPem,
			fetchImpl: this.options.fetchImpl,
			timeoutMs: this.options.timeoutMs,
		});
	}

	private requireHost(hostId: string): ManagedHostRecord {
		const host = this.options.store.get(hostId);
		if (!host) throw new Error(`managed host not found: ${hostId}`);
		return host;
	}

	async listHosts(): Promise<ManagedHost[]> {
		return this.options.store.list();
	}

	async removeHost(hostId: string): Promise<void> {
		this.options.store.remove(hostId);
	}

	async pairHost(input: PairManagedHostInput): Promise<ManagedHost> {
		const keyStore = this.options.store.getDeviceKeyStore();
		const key = keyStore.ensure(input.deviceLabel?.trim() || hostname());
		const scheme = input.protocol ?? "https";
		const controlPort = input.controlPort ?? DEFAULT_CONTROL_PORT;
		const target = input.dnsName.trim() || input.tailnetIp.trim();
		const baseUrl = `${scheme}://${target}:${controlPort}`;

		const bootstrapClient = new HostControlClient({
			baseUrl,
			hostId: "pairing",
			deviceId: key.deviceId,
			privateKeyPem: key.privateKeyPem,
			fetchImpl: this.options.fetchImpl,
			timeoutMs: this.options.timeoutMs,
		});
		const paired = await bootstrapClient.pairComplete({
			bootstrapNonce: input.bootstrapNonce.trim(),
			deviceId: key.deviceId,
			deviceLabel: input.deviceLabel?.trim() || key.label,
			devicePublicKey: key.publicKeyPem,
		});

		const record: ManagedHostRecord = {
			hostId: paired.hostId,
			hostEpoch: paired.hostEpoch,
			tenantId: "default",
			label: input.label.trim() || target,
			sshHostId: input.sshHostId,
			platform: { os: "linux", arch: "x64" },
			tailscale: {
				nodeId: paired.hostId,
				dnsName: input.dnsName.trim() || input.tailnetIp.trim(),
				tailnetIp: input.tailnetIp.trim() || input.dnsName.trim(),
				controlPort,
				webhookPort: DEFAULT_WEBHOOK_PORT,
			},
			hostPublicKey: paired.hostPublicKey,
			daemonVersion: paired.daemonVersion,
			status: "online",
			lastSeenAt: Date.now(),
			controlScheme: scheme,
		};
		return this.options.store.upsert(record);
	}

	/** 探活并在重连首包补发离线期间积压的设备吊销。 */
	async probeHost(hostId: string): Promise<ProbeManagedHostResult> {
		const current = this.requireHost(hostId);
		const client = this.clientFor(current);
		try {
			const health = await client.health();
			const epochChanged = health.hostEpoch !== current.hostEpoch;
			const updated = this.options.store.upsert({
				...current,
				daemonVersion: health.daemonVersion,
				status: "online",
				lastSeenAt: Date.now(),
			});
			const keyStore = this.options.store.getDeviceKeyStore();
			const pending = keyStore.drainRevocations();
			const flushed: string[] = [];
			for (const deviceId of pending) {
				try {
					await client.revokeDevice(deviceId);
					flushed.push(deviceId);
				} catch (error) {
					if (error instanceof HostControlError && error.status === 404) {
						flushed.push(deviceId);
					} else {
						keyStore.enqueueRevocation(deviceId);
					}
				}
			}
			return { host: updated, health, epochChanged, flushedRevocations: flushed };
		} catch (error) {
			this.options.store.upsert({ ...current, status: "offline" });
			throw error;
		}
	}

	async listDevices(hostId: string): Promise<DeviceRecord[]> {
		const res = await this.clientFor(this.requireHost(hostId)).listDevices();
		return res.devices;
	}

	async revokeDevice(hostId: string, deviceId: string): Promise<{ queuedOffline: boolean }> {
		const host = this.requireHost(hostId);
		try {
			await this.clientFor(host).revokeDevice(deviceId);
			return { queuedOffline: false };
		} catch (error) {
			if (!(error instanceof HostControlError)) {
				this.options.store.getDeviceKeyStore().enqueueRevocation(deviceId);
				return { queuedOffline: true };
			}
			throw error;
		}
	}

	async listAgents(hostId: string): Promise<ManagedAgentOverview[]> {
		const res = await this.clientFor(this.requireHost(hostId)).listAgents();
		return res.agents;
	}

	getSpec(hostId: string, agentId: string): Promise<{ spec: AgentHostBinding | null; revision: number }> {
		return this.clientFor(this.requireHost(hostId)).getSpec(agentId);
	}

	putSpec(
		hostId: string,
		agentId: string,
		body: SpecPutRequest,
	): Promise<{ revision: number } | SpecConflictResponse> {
		return this.clientFor(this.requireHost(hostId)).putSpec(agentId, body);
	}

	async putSecret(hostId: string, credentialRef: string, value: string): Promise<void> {
		await this.clientFor(this.requireHost(hostId)).putSecret(credentialRef, { value });
	}

	async agentAction(hostId: string, agentId: string, action: "start" | "stop" | "restart"): Promise<void> {
		const client = this.clientFor(this.requireHost(hostId));
		if (action === "start") await client.startAgent(agentId);
		else if (action === "stop") await client.stopAgent(agentId);
		else await client.restartAgent(agentId);
	}

	submitTrigger(hostId: string, agentId: string, envelope: TriggerEnvelope): Promise<TaskReceipt> {
		return this.clientFor(this.requireHost(hostId)).submitTrigger(agentId, envelope);
	}

	getTaskReceipt(hostId: string, idempotencyKey: string): Promise<TaskReceipt> {
		return this.clientFor(this.requireHost(hostId)).getTaskReceipt(idempotencyKey);
	}

	async abortSession(hostId: string, sessionId: string): Promise<void> {
		await this.clientFor(this.requireHost(hostId)).abortSession(sessionId);
	}

	async listApprovals(hostId: string, agentId?: string): Promise<Array<Record<string, unknown>>> {
		const res = await this.clientFor(this.requireHost(hostId)).listApprovals(agentId);
		return res.approvals;
	}

	async decideApproval(hostId: string, approvalId: string, body: ApprovalDecideRequest): Promise<void> {
		await this.clientFor(this.requireHost(hostId)).decideApproval(approvalId, body);
	}

	async listAuditEvents(
		hostId: string,
		options?: { readonly limit?: number; readonly agentId?: string; readonly category?: AuditEvent["category"] },
	): Promise<AuditEvent[]> {
		const res = await this.clientFor(this.requireHost(hostId)).listAuditEvents(options);
		return res.events;
	}
}
