import { getVettaHomePath } from "@vetta/action-rpc";
import type { ApprovalDecideRequest, AuditEvent, SpecPutRequest, TriggerEnvelope } from "@vetta/host-protocol";
import { ipcMain } from "electron";
import { MANAGED_HOST_CHANNELS, type PairManagedHostInput } from "./ipc-contract.js";
import { ManagedHostService } from "./managed-host-service.js";
import { ManagedHostStore } from "./managed-host-store.js";

let instance: ManagedHostService | undefined;

export function getManagedHostService(): ManagedHostService {
	instance ??= new ManagedHostService({
		store: new ManagedHostStore(getVettaHomePath()),
	});
	return instance;
}

export function registerManagedHostsIpc(): () => void {
	const service = getManagedHostService();

	ipcMain.handle(MANAGED_HOST_CHANNELS.LIST_HOSTS, () => service.listHosts());
	ipcMain.handle(MANAGED_HOST_CHANNELS.REMOVE_HOST, (_e, hostId: string) => service.removeHost(hostId));
	ipcMain.handle(MANAGED_HOST_CHANNELS.PAIR_HOST, (_e, input: PairManagedHostInput) => service.pairHost(input));
	ipcMain.handle(MANAGED_HOST_CHANNELS.PROBE_HOST, (_e, hostId: string) => service.probeHost(hostId));
	ipcMain.handle(MANAGED_HOST_CHANNELS.LIST_DEVICES, (_e, hostId: string) => service.listDevices(hostId));
	ipcMain.handle(MANAGED_HOST_CHANNELS.REVOKE_DEVICE, (_e, hostId: string, deviceId: string) =>
		service.revokeDevice(hostId, deviceId),
	);
	ipcMain.handle(MANAGED_HOST_CHANNELS.LIST_AGENTS, (_e, hostId: string) => service.listAgents(hostId));
	ipcMain.handle(MANAGED_HOST_CHANNELS.GET_SPEC, (_e, hostId: string, agentId: string) =>
		service.getSpec(hostId, agentId),
	);
	ipcMain.handle(MANAGED_HOST_CHANNELS.PUT_SPEC, (_e, hostId: string, agentId: string, body: SpecPutRequest) =>
		service.putSpec(hostId, agentId, body),
	);
	ipcMain.handle(MANAGED_HOST_CHANNELS.PUT_SECRET, (_e, hostId: string, credentialRef: string, value: string) =>
		service.putSecret(hostId, credentialRef, value),
	);
	ipcMain.handle(
		MANAGED_HOST_CHANNELS.AGENT_ACTION,
		(_e, hostId: string, agentId: string, action: "start" | "stop" | "restart") =>
			service.agentAction(hostId, agentId, action),
	);
	ipcMain.handle(MANAGED_HOST_CHANNELS.SUBMIT_TRIGGER, (_e, hostId: string, agentId: string, env: TriggerEnvelope) =>
		service.submitTrigger(hostId, agentId, env),
	);
	ipcMain.handle(MANAGED_HOST_CHANNELS.GET_RECEIPT, (_e, hostId: string, key: string) =>
		service.getTaskReceipt(hostId, key),
	);
	ipcMain.handle(MANAGED_HOST_CHANNELS.ABORT_SESSION, (_e, hostId: string, sessionId: string) =>
		service.abortSession(hostId, sessionId),
	);
	ipcMain.handle(MANAGED_HOST_CHANNELS.LIST_APPROVALS, (_e, hostId: string, agentId?: string) =>
		service.listApprovals(hostId, agentId),
	);
	ipcMain.handle(
		MANAGED_HOST_CHANNELS.DECIDE_APPROVAL,
		(_e, hostId: string, approvalId: string, body: ApprovalDecideRequest) =>
			service.decideApproval(hostId, approvalId, body),
	);
	ipcMain.handle(
		MANAGED_HOST_CHANNELS.LIST_AUDIT_EVENTS,
		(
			_e,
			hostId: string,
			options?: { readonly limit?: number; readonly agentId?: string; readonly category?: AuditEvent["category"] },
		) => service.listAuditEvents(hostId, options),
	);

	return () => {
		for (const channel of Object.values(MANAGED_HOST_CHANNELS)) {
			ipcMain.removeHandler(channel);
		}
	};
}
