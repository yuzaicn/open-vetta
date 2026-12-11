import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeSpecHash } from "@vetta/host-protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StaticPeerAuthAdapter } from "../../../../host-daemon/src/auth.js";
import { type DaemonHandle, startHostDaemon } from "../../../../host-daemon/src/hostd.js";
import { ManagedHostService } from "./managed-host-service.js";
import { ManagedHostStore } from "./managed-host-store.js";

async function freePort(): Promise<number> {
	const srv = createHttpServer();
	await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
	const addr = srv.address();
	const port = typeof addr === "object" && addr ? addr.port : 18790;
	await new Promise<void>((resolve) => srv.close(() => resolve()));
	return port;
}

describe("Desktop ManagedHostService <-> vetta-hostd", () => {
	let dir: string;
	let port: number;
	let daemon: DaemonHandle;
	let service: ManagedHostService;
	let store: ManagedHostStore;

	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "vetta-desktop-mh-"));
		port = await freePort();
		daemon = await startHostDaemon(
			{
				hostId: "host-desk-1",
				hostEpoch: "epoch-desk-1",
				stateDir: join(dir, "host-state"),
				controlPort: port,
				controlHost: "127.0.0.1",
				udsPath: join(dir, "runtime.sock"),
				daemonVersion: "0.1.0",
				tenantId: "default",
				bootstrapNonceTtlMs: 300_000,
			},
			{
				authorizedApprovers: ["alice@example.com"],
				auth: new StaticPeerAuthAdapter(() => ({
					nodeId: "node-mac",
					userLogin: "alice@example.com",
					isSelf: false,
				})),
				createRuntime: async ({ agent }) => ({
					prompt: async (_k, text) => ({ text: `desktop-ok:${agent.agentId}:${text}` }),
					abort: async () => {},
					activeTurns: () => 0,
					sessionCount: () => 1,
					dispose: async () => {},
				}),
			},
		);
		store = new ManagedHostStore(join(dir, "desktop-home"), "dev-desktop-test");
		service = new ManagedHostService({ store });
	});

	afterEach(async () => {
		await daemon?.close();
		rmSync(dir, { recursive: true, force: true });
	});

	it("pairs, probes, syncs spec with CAS, submits trigger, approves, and flushes offline revocations", async () => {
		const key = store.getDeviceKeyStore().ensure("Desktop Test");
		const nonce = daemon.registerBootstrapNonce(key.publicKeyPem);

		const host = await service.pairHost({
			label: "HK VPS",
			dnsName: "127.0.0.1",
			tailnetIp: "127.0.0.1",
			controlPort: port,
			protocol: "http",
			bootstrapNonce: nonce,
			deviceLabel: "Desktop Test",
		});
		expect(host.hostId).toBe("host-desk-1");
		expect((await service.listHosts()).length).toBe(1);

		const probe = await service.probeHost(host.hostId);
		expect(probe.epochChanged).toBe(false);
		expect(probe.health.hostId).toBe("host-desk-1");

		const specBase = {
			tenantId: "default",
			agentId: "ops",
			hostId: host.hostId,
			enabled: true,
			specRevision: 1,
			workspacePath: join(dir, "ws"),
			agentDir: join(dir, "ag"),
			profileSnapshot: { name: "Ops", modelKey: "relay/m1", skillRefs: [], mcpServers: [] },
			modelAuth: { relayBaseUrl: "http://127.0.0.1:19999/v1", subKeyCredentialRef: "cred:ops", attributionTags: {} },
			execution: {
				isolation: "sandbox" as const,
				limits: {
					memoryMb: 1024,
					cpuQuotaPercent: 100,
					pidsLimit: 256,
					turnTimeoutSec: 900,
					networkMode: "none" as const,
				},
			},
			approvalPolicy: {
				unattendedMode: "async_approval" as const,
				approvalTimeoutSec: 60,
				authorizedApprovers: ["alice@example.com"],
				tier1Patterns: [],
				tier2DenyPatterns: [],
			},
			ingress: { imBindings: [], schedules: [], inboundWebhooks: [] },
		};
		const spec = { ...specBase, specHash: computeSpecHash(specBase) };
		expect(
			await service.putSpec(host.hostId, "ops", { expectedRevision: 0, hostEpoch: host.hostEpoch, spec }),
		).toEqual({
			revision: 1,
		});
		expect(
			await service.putSpec(host.hostId, "ops", { expectedRevision: 0, hostEpoch: host.hostEpoch, spec }),
		).toMatchObject({
			error: "spec_revision_conflict",
		});

		await service.putSecret(host.hostId, "cred:ops", "sk-desk-subkey");
		const receipt = await service.submitTrigger(host.hostId, "ops", {
			protocolVersion: 1,
			triggerId: "tr-desk-1",
			tenantId: "default",
			hostId: host.hostId,
			agentId: "ops",
			source: "desktop",
			idempotencyKey: "idem-desk-1",
			sessionKey: "interactive:ops:1",
			actor: {
				tenantId: "default",
				actorKind: "human_tailscale",
				actorId: "alice@example.com",
				scopes: ["session:prompt"],
			},
			unattended: false,
			payload: { text: "ping" },
			createdAt: Date.now(),
		});
		expect(receipt.outputText).toBe("desktop-ok:ops:ping");

		const pending = daemon.approvals.request({ agentId: "ops", turnId: "t1", actionHash: "h", summary: "deploy" });
		expect((await service.listApprovals(host.hostId)).length).toBe(1);
		await service.decideApproval(host.hostId, pending.approvalId, { decision: "approved" });
		await expect(pending.promise).resolves.toBe("approved");

		// Offline revocation queueing: enqueue a second device, then probe flushes it
		store.getDeviceKeyStore().enqueueRevocation("stale-device-404");
		const afterFlush = await service.probeHost(host.hostId);
		expect(afterFlush.flushedRevocations).toEqual(["stale-device-404"]);

		const listedAgents = await service.listAgents(host.hostId);
		expect(listedAgents.map((a) => a.agentId)).toContain("ops");
		const audits = await service.listAuditEvents(host.hostId, { limit: 50 });
		expect(audits.some((e) => e.category === "spec_sync")).toBe(true);
		expect(audits.some((e) => e.category === "approval")).toBe(true);
	});
});
