import { contextBridge, ipcRenderer, webUtils } from "electron";
import { MANAGED_HOST_CHANNELS } from "../main/managed-hosts/ipc-contract.js";
import type { DesktopApi } from "./api.js";
import { createAbilitiesApi } from "./apis/abilities.js";
import { createActionApprovalApi } from "./apis/action-approval.js";
import { createAgentTeamsApi } from "./apis/agent-teams.js";
import { createAppIconApi } from "./apis/app-icon.js";
import { createAppLifecycleApi } from "./apis/app-lifecycle.js";
import { createAppMonitorApi } from "./apis/app-monitor.js";
import { createAppshotApi } from "./apis/appshot.js";
import { createBatchTasksApi } from "./apis/batch-tasks.js";
import { createBrowserCaptureApi } from "./apis/browser-capture.js";
import { createConversationTagsApi } from "./apis/conversation-tags.js";
import { createDownloadsApi } from "./apis/downloads.js";
import { createI18nApi } from "./apis/i18n.js";
import { createImApi } from "./apis/im.js";
import { createMarkdownApi } from "./apis/markdown.js";
import { createMessageAnnotationsApi } from "./apis/message-annotations.js";
import { createNotificationApi } from "./apis/notification.js";
import { createPetApi } from "./apis/pet.js";
import { createPluginsApi } from "./apis/plugins.js";
import { createProjectApi } from "./apis/project.js";
import { createRemotePairingApi } from "./apis/remote-pairing.js";
import { createRuntimeConfigurationApi } from "./apis/runtime-configuration.js";
import { createSchedulerApi } from "./apis/scheduler.js";
import { createSessionApi } from "./apis/session.js";
import { createSessionPinsApi } from "./apis/session-pins.js";
import { createSpeechInputApi } from "./apis/speech-input.js";
import { createSshApi } from "./apis/ssh.js";
import { createStorageApi } from "./apis/storage.js";
import { createSystemApi } from "./apis/system.js";
import { createTerminalApi } from "./apis/terminal.js";
import { createThemesApi } from "./apis/themes.js";
import { createUiZoomApi } from "./apis/ui-zoom.js";
import { createWebhookApi } from "./apis/webhook.js";
import { createHostAccessGate } from "./host-access.js";
import { createUserActivityReporter, USER_ACTIVITY_CHANNEL } from "./user-activity.js";

const reportUserActivity = createUserActivityReporter(() => ipcRenderer.send(USER_ACTIVITY_CHANNEL)).report;

for (const eventName of ["keydown", "mousedown", "mousemove", "touchstart", "wheel"] as const) {
	window.addEventListener(eventName, reportUserActivity, { capture: true, passive: true });
}

const rawApi: Omit<DesktopApi, "hostAccess"> = {
	...createBrowserCaptureApi(ipcRenderer),
	...createMessageAnnotationsApi(ipcRenderer),
	...createAbilitiesApi(ipcRenderer),
	...createMarkdownApi(ipcRenderer),
	...createAgentTeamsApi(ipcRenderer),
	...createActionApprovalApi(ipcRenderer),
	...createAppLifecycleApi(ipcRenderer),
	...createAppMonitorApi(ipcRenderer),
	...createSessionApi(ipcRenderer),
	...createSpeechInputApi(ipcRenderer),
	...createImApi(ipcRenderer),
	...createDownloadsApi(ipcRenderer),
	...createBatchTasksApi(ipcRenderer),
	...createSchedulerApi(ipcRenderer),
	...createWebhookApi(ipcRenderer),
	...createNotificationApi(ipcRenderer),
	...createPluginsApi(ipcRenderer, webUtils),
	...createThemesApi(ipcRenderer),
	...createPetApi(ipcRenderer),
	...createConversationTagsApi(ipcRenderer),
	...createSessionPinsApi(ipcRenderer),
	...createProjectApi(ipcRenderer),
	...createSshApi(ipcRenderer),
	managedHosts: {
		listHosts: () => ipcRenderer.invoke(MANAGED_HOST_CHANNELS.LIST_HOSTS),
		removeHost: (hostId) => ipcRenderer.invoke(MANAGED_HOST_CHANNELS.REMOVE_HOST, hostId),
		pairHost: (input) => ipcRenderer.invoke(MANAGED_HOST_CHANNELS.PAIR_HOST, input),
		probeHost: (hostId) => ipcRenderer.invoke(MANAGED_HOST_CHANNELS.PROBE_HOST, hostId),
		listDevices: (hostId) => ipcRenderer.invoke(MANAGED_HOST_CHANNELS.LIST_DEVICES, hostId),
		revokeDevice: (hostId, deviceId) => ipcRenderer.invoke(MANAGED_HOST_CHANNELS.REVOKE_DEVICE, hostId, deviceId),
		listAgents: (hostId) => ipcRenderer.invoke(MANAGED_HOST_CHANNELS.LIST_AGENTS, hostId),
		getSpec: (hostId, agentId) => ipcRenderer.invoke(MANAGED_HOST_CHANNELS.GET_SPEC, hostId, agentId),
		putSpec: (hostId, agentId, body) => ipcRenderer.invoke(MANAGED_HOST_CHANNELS.PUT_SPEC, hostId, agentId, body),
		putSecret: (hostId, credentialRef, value) =>
			ipcRenderer.invoke(MANAGED_HOST_CHANNELS.PUT_SECRET, hostId, credentialRef, value),
		agentAction: (hostId, agentId, action) =>
			ipcRenderer.invoke(MANAGED_HOST_CHANNELS.AGENT_ACTION, hostId, agentId, action),
		submitTrigger: (hostId, agentId, env) =>
			ipcRenderer.invoke(MANAGED_HOST_CHANNELS.SUBMIT_TRIGGER, hostId, agentId, env),
		getTaskReceipt: (hostId, key) => ipcRenderer.invoke(MANAGED_HOST_CHANNELS.GET_RECEIPT, hostId, key),
		abortSession: (hostId, sessionId) => ipcRenderer.invoke(MANAGED_HOST_CHANNELS.ABORT_SESSION, hostId, sessionId),
		listApprovals: (hostId, agentId) => ipcRenderer.invoke(MANAGED_HOST_CHANNELS.LIST_APPROVALS, hostId, agentId),
		decideApproval: (hostId, approvalId, body) =>
			ipcRenderer.invoke(MANAGED_HOST_CHANNELS.DECIDE_APPROVAL, hostId, approvalId, body),
		listAuditEvents: (hostId, options) =>
			ipcRenderer.invoke(MANAGED_HOST_CHANNELS.LIST_AUDIT_EVENTS, hostId, options),
	},
	...createStorageApi(ipcRenderer),
	...createTerminalApi(ipcRenderer),
	...createRuntimeConfigurationApi(ipcRenderer),
	remotePairing: createRemotePairingApi(ipcRenderer),
	...createAppshotApi(ipcRenderer),
	...createI18nApi(ipcRenderer),
	...createUiZoomApi(ipcRenderer),
	...createAppIconApi(ipcRenderer),
	...createSystemApi(ipcRenderer, webUtils),
};

const hostGate = createHostAccessGate(rawApi);
const api: DesktopApi = {
	hostAccess: hostGate.hostAccess,
	...hostGate.api,
};

contextBridge.exposeInMainWorld("vetta", api);
