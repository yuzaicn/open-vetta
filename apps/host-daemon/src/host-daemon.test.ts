import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentHostBinding, TriggerEnvelope } from "@vetta/host-protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApprovalBroker } from "./approvals.js";
import { JsonlAuditSink, MemoryAuditSink } from "./audit.js";
import { CredentialStore } from "./credentials.js";
import { buildHardenedBwrapArgs, defaultDeniedPaths } from "./sandbox.js";
import { SpecStore } from "./spec-store.js";
import { IdempotencyTable, resolveGuardClass, resolveGuardPolicy, TurnBudget } from "./trigger-guards.js";
import { tokenMatches } from "./uds-server.js";

const baseSpec = (overrides: Partial<AgentHostBinding> = {}): AgentHostBinding =>
	({
		tenantId: "default",
		agentId: "ops",
		hostId: "host-1",
		enabled: true,
		specRevision: 1,
		specHash: "h",
		workspacePath: "/srv/agents/ops/workspace",
		agentDir: "/var/lib/vetta-hostd/agents/ops/agent",
		profileSnapshot: { name: "Ops", modelKey: "m", skillRefs: [], mcpServers: [] },
		modelAuth: { relayBaseUrl: "https://relay.example.com/v1", subKeyCredentialRef: "subkey", attributionTags: {} },
		execution: {
			isolation: "sandbox",
			limits: { memoryMb: 1024, cpuQuotaPercent: 100, pidsLimit: 256, turnTimeoutSec: 900, networkMode: "none" },
		},
		approvalPolicy: {
			unattendedMode: "async_approval",
			approvalTimeoutSec: 900,
			authorizedApprovers: ["alice@example.com"],
			tier1Patterns: [],
			tier2DenyPatterns: [],
		},
		ingress: { imBindings: [], schedules: [], inboundWebhooks: [] },
		...overrides,
	}) as AgentHostBinding;

const envelope = (overrides: Partial<TriggerEnvelope> = {}): TriggerEnvelope =>
	({
		protocolVersion: 1,
		triggerId: "t-1",
		tenantId: "default",
		hostId: "host-1",
		agentId: "ops",
		source: "desktop",
		idempotencyKey: "idem-1",
		sessionKey: "s-1",
		actor: {
			tenantId: "default",
			actorKind: "human_tailscale",
			actorId: "alice@example.com",
			scopes: ["session:prompt"],
		},
		unattended: false,
		payload: { text: "hi" },
		createdAt: Date.now(),
		...overrides,
	}) as TriggerEnvelope;

describe("host-daemon", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "vetta-hostd-"));
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("stores credentials 0600, rejects path traversal, and prefers systemd credentials", () => {
		const secrets = join(dir, "secrets");
		const store = new CredentialStore({ secretsDir: secrets });
		store.put("subkey", "sk-test-value");
		if (process.platform !== "win32") {
			expect(statSync(join(secrets, "subkey.secret")).mode & 0o777).toBe(0o600);
		}
		expect(store.read("subkey")).toBe("sk-test-value");
		expect(() => store.put("../escape", "x")).toThrow();
		expect(store.read("missing")).toBeNull();

		new CredentialStore({ secretsDir: secrets }).put("other", "file-value");
		writeFileSync(join(dir, "placeholder"), "");
		const withSysd = new CredentialStore({ secretsDir: secrets, systemdCredentialsDir: dir });
		writeFileSync(join(dir, "other"), "systemd-value\n");
		expect(withSysd.read("other")).toBe("systemd-value");

		// When host-master exists in systemd credentials dir, dynamic secrets are AES-256-GCM sealed on disk.
		const encDir = join(dir, "enc-secrets");
		const sysdMasterDir = join(dir, "sysd-master");
		const encStore = (() => {
			writeFileSync(join(dir, "master-tmp"), "");
			return new CredentialStore({ secretsDir: encDir, systemdCredentialsDir: sysdMasterDir });
		})();
		expect(encStore.isEnvelopeEncrypted).toBe(false);
		new CredentialStore({ secretsDir: sysdMasterDir }).put("unused", "x");
		writeFileSync(join(sysdMasterDir, "host-master"), "0123456789abcdef0123456789abcdef");
		const sealed = new CredentialStore({ secretsDir: encDir, systemdCredentialsDir: sysdMasterDir });
		expect(sealed.isEnvelopeEncrypted).toBe(true);
		sealed.put("cred:ops", "sk-live-secret-999");
		const onDisk = readFileSync(join(encDir, "cred%3Aops.secret"), "utf8");
		expect(onDisk.startsWith("v1:gcm:")).toBe(true);
		expect(onDisk).not.toContain("sk-live-secret-999");
		expect(sealed.read("cred:ops")).toBe("sk-live-secret-999");
	});

	it("fails approvals closed after restart and enforces the approver whitelist", async () => {
		const db = join(dir, "appr.db");
		const first = new ApprovalBroker({
			dbPath: db,
			bootId: "boot-1",
			defaultTimeoutSec: 60,
			authorizedApprovers: ["alice"],
		});
		const pending = first.request({ agentId: "ops", turnId: "t1", actionHash: "h", summary: "git push" });
		// Wrong approver cannot decide
		expect(first.decide(pending.approvalId, "mallory", "approved")).toEqual({
			ok: false,
			reason: "approval_unauthorized",
		});
		first.close();

		// Simulate restart: stale pending must become expired_on_restart, never clickable
		const second = new ApprovalBroker({
			dbPath: db,
			bootId: "boot-2",
			defaultTimeoutSec: 60,
			authorizedApprovers: ["alice"],
		});
		const rows = second.list({ status: "expired_on_restart" });
		expect(rows.map((r) => r.approvalId)).toContain(pending.approvalId);
		expect(second.decide(pending.approvalId, "alice", "approved")).toEqual({ ok: false, reason: "approval_expired" });
		second.close();
	});

	it("releases an approval wait on abort and on timeout", async () => {
		const broker = new ApprovalBroker({
			dbPath: join(dir, "a2.db"),
			bootId: "b",
			defaultTimeoutSec: 1,
			authorizedApprovers: ["alice"],
		});
		const controller = new AbortController();
		const waiting = broker.request(
			{ agentId: "ops", turnId: "t2", actionHash: "h", summary: "x" },
			controller.signal,
		);
		controller.abort();
		await expect(waiting.promise).resolves.toBe("cancelled");

		const timing = broker.request({ agentId: "ops", turnId: "t3", actionHash: "h", summary: "y", timeoutSec: 1 });
		await expect(timing.promise).resolves.toBe("timeout");
		broker.close();
	});

	it("builds hardened bwrap args that unshare the network and mask sensitive paths", () => {
		const denied = defaultDeniedPaths("/var/lib/vetta-hostd", ["/srv/agents/a/workspace"]);
		const args = buildHardenedBwrapArgs({
			cwd: "/srv/agents/a/workspace",
			command: "env",
			deniedPaths: denied,
			allowNetwork: false,
			env: { PATH: "/usr/bin", SECRET: "must-not-pass" },
		});
		expect(args).toContain("--unshare-net");
		expect(args).toContain("--clearenv");
		expect(args.join(" ")).not.toContain("must-not-pass");
		expect(args.filter((a) => a === "--tmpfs").length).toBeGreaterThanOrEqual(3);
		expect(args.join(" ")).toContain("--tmpfs /var/lib/vetta-hostd");

		const networked = buildHardenedBwrapArgs({
			cwd: "/w",
			command: "x",
			deniedPaths: [],
			allowNetwork: true,
			env: {},
		});
		expect(networked).not.toContain("--unshare-net");
	});

	it("arbitrates specs by revision and hostEpoch without silent overwrite", () => {
		const specs = new SpecStore({ baseDir: join(dir, "specs"), hostEpoch: "epoch-1" });
		expect(specs.put("ops", { expectedRevision: 0, hostEpoch: "epoch-1", spec: baseSpec() })).toEqual({
			ok: true,
			revision: 1,
		});
		// stale revision becomes a conflict, not an overwrite
		const stale = specs.put("ops", { expectedRevision: 0, hostEpoch: "epoch-1", spec: baseSpec() });
		expect(stale).toMatchObject({ ok: false, error: "spec_revision_conflict" });
		// reinstalled host (new epoch) rejects local push
		expect(specs.put("ops", { expectedRevision: 1, hostEpoch: "epoch-2", spec: baseSpec() })).toMatchObject({
			ok: false,
			error: "host_epoch_mismatch",
		});
	});

	it("deduplicates triggers by idempotencyKey and enforces guard budgets", () => {
		const receipts = new IdempotencyTable({ dbPath: join(dir, "r.db"), maxEntries: 3 });
		const first = receipts.claim(envelope(), "s-1", "turn-1");
		expect(first.claimed).toBe(true);
		const second = receipts.claim(envelope(), "s-1", "turn-2");
		expect(second.claimed).toBe(false);
		expect(second.receipt.triggerId).toBe("t-1");

		receipts.update("idem-1", { status: "succeeded", outputText: "done" });
		expect(receipts.get("idem-1")?.outputText).toBe("done");
		receipts.close();

		expect(resolveGuardClass("webhook")).toBe("webhook");
		expect(resolveGuardClass("im", true)).toBe("group_im");
		const policy = resolveGuardPolicy(undefined, "webhook");
		expect(policy.deniedTools).toContain("write");
		expect(policy.maxConcurrentSubagents).toBe(0);

		const budget = new TurnBudget(policy);
		expect(budget.isToolDenied("write")).toBe(true);
		for (let i = 0; i < policy.maxToolCallsPerTurn; i += 1) expect(budget.recordToolCall()).toBe(true);
		expect(budget.recordToolCall()).toBe(false);
	});

	it("writes audit events with secrets redacted", () => {
		const sink = new JsonlAuditSink({ dir: join(dir, "audit") });
		const mem = new MemoryAuditSink();
		sink.write({
			schemaVersion: 1,
			eventId: "e1",
			ts: Date.now(),
			hostId: "host-1",
			actor: { actorKind: "human_tailscale", actorId: "alice" },
			category: "auth",
			action: "test",
			outcome: "allowed",
			summary: "used sk-abcdefgh123 Bearer tok_abcdefg",
		});
		const file = join(dir, "audit", `audit-${new Date().toISOString().slice(0, 10)}.jsonl`);
		const written = readFileSync(file, "utf8");
		expect(written).toContain("[REDACTED]");
		expect(written).not.toContain("sk-abcdefgh123");
		void mem;
	});

	it("rejects a wrong UDS token", () => {
		expect(tokenMatches("abc", "abc")).toBe(true);
		expect(tokenMatches("abc", "abd")).toBe(false);
		expect(tokenMatches("abc", undefined)).toBe(false);
	});
});
