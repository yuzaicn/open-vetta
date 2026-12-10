import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostControlClient, HostControlError } from "@vetta/host-client";
import { type AgentHostBinding, computeSpecHash, generateDeviceKeyPair } from "@vetta/host-protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StaticPeerAuthAdapter } from "./auth.js";
import { type DaemonHandle, startHostDaemon } from "./hostd.js";

async function freePort(): Promise<number> {
	const srv = createHttpServer();
	await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
	const addr = srv.address();
	const port = typeof addr === "object" && addr ? addr.port : 18790;
	await new Promise<void>((resolve) => srv.close(() => resolve()));
	return port;
}

function makeSpec(hostId: string, baseDir: string, overrides: Partial<AgentHostBinding> = {}): AgentHostBinding {
	const base = {
		tenantId: "default",
		agentId: "ops",
		hostId,
		enabled: true,
		specRevision: 1,
		workspacePath: join(baseDir, "ws"),
		agentDir: join(baseDir, "agent"),
		profileSnapshot: { name: "Ops Bot", modelKey: "relay/poc-model", skillRefs: [], mcpServers: [] },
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
		...overrides,
	};
	return { ...base, specHash: computeSpecHash(base) };
}

describe("host-daemon control-plane e2e", () => {
	let dir: string;
	let port: number;
	let daemon: DaemonHandle;
	let peerMode: "owner" | "mallory" | "self" = "owner";

	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "vetta-hostd-e2e-"));
		port = await freePort();
		peerMode = "owner";
		daemon = await startHostDaemon(
			{
				hostId: "host-e2e",
				hostEpoch: "epoch-e2e",
				stateDir: join(dir, "state"),
				controlPort: port,
				controlHost: "127.0.0.1",
				udsPath: join(dir, "runtime.sock"),
				daemonVersion: "0.1.0",
				tenantId: "default",
				bootstrapNonceTtlMs: 300_000,
			},
			{
				authorizedApprovers: ["alice@example.com"],
				auth: new StaticPeerAuthAdapter(() => {
					if (peerMode === "self") return { nodeId: "self-node", userLogin: "alice@example.com", isSelf: true };
					if (peerMode === "mallory") return { nodeId: "node-m", userLogin: "mallory@example.com", isSelf: false };
					return { nodeId: "node-alice", userLogin: "alice@example.com", isSelf: false };
				}),
				createRuntime: async ({ agent }) => ({
					prompt: async (_k, text) => ({ text: `echo:${agent.agentId}:${text}` }),
					abort: async () => {},
					activeTurns: () => 0,
					sessionCount: () => 1,
					dispose: async () => {},
				}),
			},
		);
	});

	afterEach(async () => {
		await daemon.close();
		rmSync(dir, { recursive: true, force: true });
	});

	it("runs full pair -> health -> CAS spec -> secret -> trigger -> approval -> revoke lifecycle", async () => {
		const kp = generateDeviceKeyPair();
		const baseUrl = `http://127.0.0.1:${port}`;
		const client = new HostControlClient({
			baseUrl,
			hostId: "host-e2e",
			deviceId: "dev-mac",
			privateKeyPem: kp.privateKeyPem,
		});

		// 1. Self-request rejected before any handler runs
		peerMode = "self";
		await expect(client.health()).rejects.toMatchObject({ status: 403, code: "self_request_rejected" });
		peerMode = "owner";

		// 2. Pair with bootstrapNonce bound to devicePublicKey (wrong key rejected, replay rejected)
		const nonce = daemon.registerBootstrapNonce(kp.publicKeyPem);
		const otherKp = generateDeviceKeyPair();
		await expect(
			client.pairComplete({
				bootstrapNonce: nonce,
				deviceId: "dev-other",
				deviceLabel: "Other",
				devicePublicKey: otherKp.publicKeyPem,
			}),
		).rejects.toMatchObject({ status: 403 });

		const paired = await client.pairComplete({
			bootstrapNonce: nonce,
			deviceId: "dev-mac",
			deviceLabel: "Mac mini",
			devicePublicKey: kp.publicKeyPem,
		});
		expect(paired.hostEpoch).toBe("epoch-e2e");

		// 3. Health + Spec CAS + 409 conflict + hostEpoch mismatch
		const health = await client.health();
		expect(health.hostId).toBe("host-e2e");

		const spec = makeSpec("host-e2e", dir);
		expect(await client.putSpec("ops", { expectedRevision: 0, hostEpoch: "epoch-e2e", spec })).toEqual({
			revision: 1,
		});
		expect(await client.putSpec("ops", { expectedRevision: 0, hostEpoch: "epoch-e2e", spec })).toMatchObject({
			error: "spec_revision_conflict",
			currentRevision: 1,
		});
		expect(await client.putSpec("ops", { expectedRevision: 1, hostEpoch: "wrong-epoch", spec })).toMatchObject({
			error: "host_epoch_mismatch",
		});

		// 4. Write-only secret + trigger idempotency + receipt
		await client.putSecret("cred:ops", { value: "sk-subkey-secret-value" });
		const trigger = {
			protocolVersion: 1 as const,
			triggerId: "tr-1",
			tenantId: "default",
			hostId: "host-e2e",
			agentId: "ops",
			source: "desktop" as const,
			idempotencyKey: "idem-e2e-1",
			sessionKey: "interactive:ops:1",
			actor: {
				tenantId: "default",
				actorKind: "human_tailscale" as const,
				actorId: "alice@example.com",
				scopes: ["session:prompt" as const],
			},
			unattended: false,
			payload: { text: "deploy check" },
			createdAt: Date.now(),
		};
		const receipt = await client.submitTrigger("ops", trigger);
		expect(receipt.status).toBe("succeeded");
		expect(receipt.outputText).toBe("echo:ops:deploy check");
		// Replay returns identical cached receipt
		const replay = await client.submitTrigger("ops", { ...trigger, triggerId: "tr-2" });
		expect(replay.triggerId).toBe("tr-1");
		expect((await client.getTaskReceipt("idem-e2e-1")).outputText).toBe("echo:ops:deploy check");

		// 5. Approval authorization: mallory 403, alice 200
		const pending = daemon.approvals.request({ agentId: "ops", turnId: "t1", actionHash: "h1", summary: "git push" });
		peerMode = "mallory";
		await expect(client.decideApproval(pending.approvalId, { decision: "approved" })).rejects.toMatchObject({
			status: 403,
			code: "approval_unauthorized",
		});
		peerMode = "owner";
		await client.decideApproval(pending.approvalId, { decision: "approved" });
		await expect(pending.promise).resolves.toBe("approved");

		// 6. Revoke device -> immediately blocked with 403 device_revoked
		await client.revokeDevice("dev-mac");
		await expect(client.health()).rejects.toSatisfy(
			(err: unknown) => err instanceof HostControlError && err.code === "device_revoked",
		);
	});
});
