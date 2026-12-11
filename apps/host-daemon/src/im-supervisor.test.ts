import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { type AgentHostBinding, signApprovalCallback } from "@vetta/host-protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApprovalBroker } from "./approvals.js";
import { MemoryAuditSink } from "./audit.js";
import { CredentialStore } from "./credentials.js";
import { ImGatewaySupervisor } from "./im-supervisor.js";

class FakeChildProcess extends EventEmitter {
	readonly stdin = new PassThrough();
	readonly stdout = new PassThrough();
	readonly stderr = new PassThrough();
	readonly written: string[] = [];
	killed = false;

	constructor(readonly pid: number) {
		super();
		this.stdin.on("data", (chunk: Buffer) => {
			for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
				this.written.push(line);
				const frame = JSON.parse(line) as { type?: string };
				if (frame.type === "shutdown") {
					queueMicrotask(() => this.emit("exit", 0, null));
				}
			}
		});
	}

	kill(): boolean {
		this.killed = true;
		queueMicrotask(() => this.emit("exit", 1, "SIGKILL"));
		return true;
	}
}

function makeAgent(ws: string): AgentHostBinding {
	return {
		tenantId: "default",
		agentId: "ops",
		hostId: "host-1",
		enabled: true,
		specRevision: 1,
		specHash: "h1",
		workspacePath: ws,
		agentDir: join(ws, "agent"),
		profileSnapshot: { name: "Ops", modelKey: "relay/m1", skillRefs: [], mcpServers: [] },
		modelAuth: { relayBaseUrl: "https://relay.example.com/v1", subKeyCredentialRef: "cred:ops", attributionTags: {} },
		execution: {
			isolation: "sandbox",
			limits: { memoryMb: 1024, cpuQuotaPercent: 100, pidsLimit: 256, turnTimeoutSec: 900, networkMode: "none" },
		},
		approvalPolicy: {
			unattendedMode: "async_approval",
			approvalTimeoutSec: 60,
			authorizedApprovers: ["ou_owner"],
			tier1Patterns: [],
			tier2DenyPatterns: [],
		},
		ingress: {
			imBindings: [
				{
					bindingId: "feishu-1",
					channel: "feishu",
					accountId: "cli_123",
					channelFingerprint: "fp-1",
					credentialRef: "im:feishu-1",
					enabled: true,
					allowedPeerIds: ["ou_owner"],
					allowGroupMention: false,
				},
			],
			schedules: [],
			inboundWebhooks: [],
		},
	};
}

describe("ImGatewaySupervisor", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "vetta-im-sup-"));
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("spawns im-gateway with stdin init frame, verifies HMAC approvals, restarts on crash, and stops cleanly", async () => {
		const credentials = new CredentialStore({ secretsDir: join(dir, "secrets") });
		credentials.put("im:feishu-1", JSON.stringify({ appId: "cli_123", appSecret: "sec_xyz" }));
		const approvals = new ApprovalBroker({
			dbPath: join(dir, "approvals.db"),
			bootId: "b1",
			defaultTimeoutSec: 60,
			authorizedApprovers: ["ou_owner"],
		});
		const audit = new MemoryAuditSink();
		const spawned: FakeChildProcess[] = [];
		const hmacSecret = "host-hmac-secret-for-test";

		const supervisor = new ImGatewaySupervisor({
			hostId: "host-1",
			stateDir: dir,
			udsPath: join(dir, "runtime.sock"),
			udsToken: "tok-256bit",
			binaryPath: "/fake/vetta-im-gateway",
			credentials,
			approvals,
			audit,
			approvalHmacSecret: hmacSecret,
			backoffMs: [30, 60],
			spawnImpl: (() => {
				const child = new FakeChildProcess(40000 + spawned.length);
				spawned.push(child);
				return child as unknown as ReturnType<typeof import("node:child_process").spawn>;
			}) as typeof import("node:child_process").spawn,
		});

		await supervisor.start(makeAgent(dir));
		expect(spawned).toHaveLength(1);
		expect(supervisor.isKnownPeerPid(40000)).toBe(true);

		const initFrame = JSON.parse(spawned[0].written[0]) as {
			type: string;
			feishu: { appId: string; appSecret: string };
			remoteHost: { socketPath: string; token: string };
		};
		expect(initFrame.type).toBe("init");
		expect(initFrame.feishu).toEqual({ appId: "cli_123", appSecret: "sec_xyz" });
		expect(initFrame.remoteHost.token).toBe("tok-256bit");

		spawned[0].stdout.write(`${JSON.stringify({ type: "ready" })}\n`);
		await new Promise((r) => setTimeout(r, 20));
		expect(supervisor.status("ops")).toEqual([{ bindingId: "feishu-1", channel: "feishu", status: "online" }]);

		// 1) Forged HMAC approval callback must be rejected and audited
		const pending = approvals.request({ agentId: "ops", turnId: "t1", actionHash: "h", summary: "git push" });
		spawned[0].stdout.write(
			`${JSON.stringify({
				type: "approval_decide",
				approvalId: pending.approvalId,
				decision: "approved",
				approverId: "ou_owner",
				chatId: "oc_1",
				signature: "00".repeat(32),
				expiresAt: pending.expiresAt,
			})}\n`,
		);
		// 2) Valid HMAC from unauthorized user must be rejected
		const validSig = signApprovalCallback(hmacSecret, pending.approvalId, pending.expiresAt);
		spawned[0].stdout.write(
			`${JSON.stringify({
				type: "approval_decide",
				approvalId: pending.approvalId,
				decision: "approved",
				approverId: "ou_intruder",
				chatId: "oc_1",
				signature: validSig,
				expiresAt: pending.expiresAt,
			})}\n`,
		);
		// 3) Valid HMAC from whitelisted owner approves
		spawned[0].stdout.write(
			`${JSON.stringify({
				type: "approval_decide",
				approvalId: pending.approvalId,
				decision: "approved",
				approverId: "ou_owner",
				chatId: "oc_1",
				signature: validSig,
				expiresAt: pending.expiresAt,
			})}\n`,
		);
		await expect(pending.promise).resolves.toBe("approved");
		expect(audit.readRecent().filter((e) => e.category === "approval" && e.outcome === "denied").length).toBe(2);

		// 4) Unexpected exit triggers backoff restart and updates peer PID set
		spawned[0].emit("exit", 1, null);
		expect(supervisor.isKnownPeerPid(40000)).toBe(false);
		await new Promise((r) => setTimeout(r, 80));
		expect(spawned).toHaveLength(2);
		expect(supervisor.isKnownPeerPid(40001)).toBe(true);

		// 5) Graceful stop sends shutdown frame and clears active PID
		await supervisor.stopAll();
		expect(spawned[1].written.some((line) => JSON.parse(line).type === "shutdown")).toBe(true);
		expect(supervisor.isKnownPeerPid(40001)).toBe(false);
		approvals.close();
	});
});
