import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EcosystemHookEvent } from "@vetta/coding-agent/hooks";
import type { AgentHostBinding } from "@vetta/host-protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApprovalBroker } from "./approvals.js";
import { MemoryAuditSink } from "./audit.js";
import { createRealHeadlessRuntime } from "./headless-runtime.js";
import type { BwrapSandboxRequest } from "./sandbox.js";
import {
	type ActiveTurnContext,
	createHardenedBashTool,
	createHostToolGuardHookFactory,
	HOST_SAFE_BUILTIN_TOOLS,
} from "./tool-guard.js";
import { resolveGuardPolicy, TurnBudget } from "./trigger-guards.js";

function makeAgent(root: string, overrides: Partial<AgentHostBinding> = {}): AgentHostBinding {
	const workspacePath = join(root, "ws");
	const agentDir = join(root, "agent");
	mkdirSync(workspacePath, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	return {
		tenantId: "default",
		agentId: "ops",
		hostId: "host-guard-test",
		enabled: true,
		specRevision: 1,
		specHash: "h1",
		workspacePath,
		agentDir,
		profileSnapshot: { name: "Ops", modelKey: "poc/poc-model", skillRefs: [], mcpServers: [] },
		modelAuth: { relayBaseUrl: "http://127.0.0.1:19999/v1", subKeyCredentialRef: "cred:ops", attributionTags: {} },
		execution: {
			isolation: "sandbox",
			limits: { memoryMb: 1024, cpuQuotaPercent: 100, pidsLimit: 256, turnTimeoutSec: 120, networkMode: "none" },
		},
		approvalPolicy: {
			unattendedMode: "async_approval",
			approvalTimeoutSec: 60,
			authorizedApprovers: ["alice@example.com"],
			tier1Patterns: ["git push"],
			tier2DenyPatterns: ["drop table"],
		},
		ingress: { imBindings: [], schedules: [], inboundWebhooks: [] },
		...overrides,
	};
}

type PreToolUseEvent = Extract<EcosystemHookEvent, { eventName: "PreToolUse" }>;

function makePreToolEvent(hostName: string, toolInput: unknown): PreToolUseEvent {
	return {
		eventName: "PreToolUse",
		sessionId: "sess-1",
		turnId: "turn-1",
		cwd: "/tmp",
		transcriptPath: null,
		model: "poc/poc-model",
		permissionMode: "default",
		tool: {
			hostName,
			kind: "function",
			source: { ecosystem: "builtin" },
		},
		toolUseId: "tc-1",
		toolInput,
	};
}

async function startScriptedModelServer(commandToCall: string): Promise<{
	readonly port: number;
	readonly toolResults: string[];
	readonly authHeaders: Array<string | undefined>;
	close(): Promise<void>;
}> {
	const toolResults: string[] = [];
	const authHeaders: Array<string | undefined> = [];
	const chunk = (delta: Record<string, unknown>, finishReason: string | null = null) => ({
		id: "chatcmpl-guard",
		object: "chat.completion.chunk",
		created: 0,
		model: "poc-model",
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	});

	const server: Server = createHttpServer((req, res) => {
		let raw = "";
		req.on("data", (d) => {
			raw += d;
		});
		req.on("end", () => {
			authHeaders.push(req.headers.authorization);
			const body = JSON.parse(raw) as { messages?: Array<{ role: string; content: unknown }> };
			const toolMsgs = (body.messages ?? []).filter((m) => m.role === "tool");
			res.setHeader("content-type", "text/event-stream");
			const send = (payload: unknown) =>
				res.write(`data: ${typeof payload === "string" ? payload : JSON.stringify(payload)}\n\n`);

			if (toolMsgs.length > 0) {
				for (const m of toolMsgs) {
					toolResults.push(typeof m.content === "string" ? m.content : JSON.stringify(m.content));
				}
				send(chunk({ role: "assistant", content: "" }));
				send(chunk({ content: "GUARD_E2E_DONE" }));
				send(chunk({}, "stop"));
				send("[DONE]");
				res.end();
				return;
			}

			send(
				chunk({
					role: "assistant",
					content: null,
					tool_calls: [
						{
							index: 0,
							id: "call_guard_1",
							type: "function",
							function: { name: "bash", arguments: JSON.stringify({ command: commandToCall }) },
						},
					],
				}),
			);
			send(chunk({}, "tool_calls"));
			send("[DONE]");
			res.end();
		});
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address();
	const port = typeof addr === "object" && addr ? addr.port : 18999;
	return {
		port,
		toolResults,
		authHeaders,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

describe("host-daemon tool-guard & hardened sandbox", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "vetta-tool-guard-"));
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("enforces Tier 2 hard deny, TurnBudget limits, denied tools, and Tier 1 async approval + abort", async () => {
		const agent = makeAgent(dir);
		const approvals = new ApprovalBroker({
			dbPath: join(dir, "approvals.db"),
			bootId: "boot-1",
			defaultTimeoutSec: 60,
			authorizedApprovers: ["alice@example.com"],
		});
		const audit = new MemoryAuditSink();
		const policy = resolveGuardPolicy(undefined, "group_im");
		const abortCtrl = new AbortController();
		const turn: ActiveTurnContext = {
			triggerId: "tr-1",
			budget: new TurnBudget({ ...policy, maxToolCallsPerTurn: 3 }),
			unattended: true,
			actorKind: "im_peer",
			actorId: "ou_user",
			signal: abortCtrl.signal,
		};

		const factory = createHostToolGuardHookFactory({
			hostId: agent.hostId,
			agent,
			approvals,
			audit,
			getActiveTurn: () => turn,
		});
		const adapter = await factory({
			cwd: agent.workspacePath,
			configLayers: [],
			onDiagnostic: () => {},
			onFailedRun: () => {},
		});
		expect(adapter).toBeDefined();

		// 1. Trigger guard denies `write` tool for group_im without consuming tool calls
		const deniedTool = await adapter!.dispatch(makePreToolEvent("write", { path: "a.txt" }));
		expect(deniedTool.shouldBlock).toBe(true);
		expect(deniedTool.blockReason).toContain("denied");

		// 2. Tier 2 hard deny blocks reading hostd secrets and custom patterns
		const tier2Secret = await adapter!.dispatch(
			makePreToolEvent("bash", { command: "cat /var/lib/vetta-hostd/secrets/cred" }),
		);
		expect(tier2Secret.shouldBlock).toBe(true);
		expect(tier2Secret.blockReason).toContain("Tier 2");

		const tier2Custom = await adapter!.dispatch(makePreToolEvent("bash", { command: "psql -c 'DROP TABLE users'" }));
		expect(tier2Custom.shouldBlock).toBe(true);
		expect(tier2Custom.blockReason).toContain("drop table");

		// 3. Tier 1 pattern blocks on ApprovalBroker until owner approves
		const tier1Promise = adapter!.dispatch(makePreToolEvent("bash", { command: "git push origin main" }));
		const pending = approvals.list({ status: "pending" });
		expect(pending).toHaveLength(1);
		expect(approvals.decide(pending[0].approvalId, "alice@example.com", "approved")).toEqual({ ok: true });
		const tier1Outcome = await tier1Promise;
		expect(tier1Outcome.shouldBlock).toBe(false);

		// 4. 4th tool call exceeds maxToolCallsPerTurn (3)
		const overLimit = await adapter!.dispatch(makePreToolEvent("read", { path: "README.md" }));
		expect(overLimit.shouldBlock).toBe(true);
		expect(overLimit.blockReason).toContain("limit exceeded");

		// 5. Tier 1 waiting is released immediately when turn signal aborts (/stop)
		const turn2Ctrl = new AbortController();
		const turn2: ActiveTurnContext = {
			triggerId: "tr-2",
			budget: new TurnBudget(resolveGuardPolicy(undefined, "interactive")),
			unattended: false,
			actorKind: "human_tailscale",
			actorId: "alice@example.com",
			signal: turn2Ctrl.signal,
		};
		const adapter2 = await createHostToolGuardHookFactory({
			hostId: agent.hostId,
			agent,
			approvals,
			audit,
			getActiveTurn: () => turn2,
		})({ cwd: agent.workspacePath, configLayers: [], onDiagnostic: () => {}, onFailedRun: () => {} });
		const blockedTurn = adapter2!.dispatch(makePreToolEvent("bash", { command: "git push --force" }));
		turn2Ctrl.abort();
		const abortedOutcome = await blockedTurn;
		expect(abortedOutcome.shouldBlock).toBe(true);
		expect(abortedOutcome.blockReason).toContain("cancelled");

		expect(audit.readRecent().length).toBeGreaterThanOrEqual(5);
		approvals.close();
	});

	it("redacts secrets in hardened bash tool output and masks host state + sibling agent dirs", async () => {
		const agent = makeAgent(dir);
		const captured: BwrapSandboxRequest[] = [];
		const tool = createHardenedBashTool({
			agent,
			hostStateDir: "/var/lib/vetta-hostd",
			siblingAgentDirs: ["/srv/agents/other/workspace", agent.workspacePath],
			cleanEnv: { PATH: "/usr/bin", HOME: agent.workspacePath },
			secretValues: ["sk-subkey-top-secret-42"],
			runner: async (req) => {
				captured.push(req);
				return { code: 0, stdout: "leaked sk-subkey-top-secret-42", stderr: "", timedOut: false, aborted: false };
			},
		});

		expect(HOST_SAFE_BUILTIN_TOOLS).toContain("bash");
		expect(HOST_SAFE_BUILTIN_TOOLS).not.toContain("shell");

		const res = await tool.execute("tc-1", { command: "echo hi" }, undefined, undefined, {} as never);
		const text = (res.content[0] as { text: string }).text;
		expect(text).not.toContain("sk-subkey-top-secret-42");
		expect(text).toContain("[REDACTED]");
		expect(captured[0].allowNetwork).toBe(false);
		expect(captured[0].deniedPaths).toContain("/var/lib/vetta-hostd");
		expect(captured[0].deniedPaths).toContain("/srv/agents/other/workspace");
		expect(captured[0].deniedPaths).not.toContain(agent.workspacePath);
	});

	it("routes real headless CodingAgentSession bash tool calls through hardened sandbox and PreToolUse guard", async () => {
		const subKey = "sk-headless-subkey-998877";
		const sandboxCalls: BwrapSandboxRequest[] = [];
		const model = await startScriptedModelServer("echo sandbox_ok");
		const approvals = new ApprovalBroker({
			dbPath: join(dir, "e2e-approvals.db"),
			bootId: "boot-e2e",
			defaultTimeoutSec: 30,
			authorizedApprovers: ["alice@example.com"],
		});
		const audit = new MemoryAuditSink();

		try {
			const agent = makeAgent(dir, {
				modelAuth: {
					relayBaseUrl: `http://127.0.0.1:${model.port}/v1`,
					subKeyCredentialRef: "cred:ops",
					attributionTags: { env: "test" },
				},
			});
			const runtime = await createRealHeadlessRuntime({
				agent,
				agentDir: agent.agentDir,
				workspacePath: agent.workspacePath,
				subKey,
				hostId: agent.hostId,
				hostStateDir: "/var/lib/vetta-hostd",
				siblingAgentDirs: ["/srv/agents/neighbour/workspace"],
				approvals,
				audit,
				sandboxRunner: async (req) => {
					sandboxCalls.push(req);
					return { code: 0, stdout: `ran:${req.command} ${subKey}`, stderr: "", timedOut: false, aborted: false };
				},
			});

			const turn: ActiveTurnContext = {
				triggerId: "tr-e2e-1",
				budget: new TurnBudget(resolveGuardPolicy(undefined, "interactive")),
				unattended: false,
				actorKind: "human_tailscale",
				actorId: "alice@example.com",
			};
			const out = await runtime.prompt("interactive:ops:1", "run echo", undefined, turn);
			expect(out.text).toBe("GUARD_E2E_DONE");
			expect(sandboxCalls).toHaveLength(1);
			expect(sandboxCalls[0].command).toBe("echo sandbox_ok");
			expect(sandboxCalls[0].allowNetwork).toBe(false);
			expect(model.authHeaders.every((h) => h === `Bearer ${subKey}`)).toBe(true);
			expect(model.toolResults.join("\n")).toContain("ran:echo sandbox_ok");
			expect(model.toolResults.join("\n")).not.toContain(subKey);

			// Tier 2 hard-deny blocks the tool before sandboxRunner is invoked
			const blockedModel = await startScriptedModelServer("cat /var/lib/vetta-hostd/secrets/subkey");
			try {
				const agent2 = makeAgent(join(dir, "a2"), {
					modelAuth: {
						relayBaseUrl: `http://127.0.0.1:${blockedModel.port}/v1`,
						subKeyCredentialRef: "cred:ops",
						attributionTags: {},
					},
				});
				let blockedSandboxCalls = 0;
				const runtime2 = await createRealHeadlessRuntime({
					agent: agent2,
					agentDir: agent2.agentDir,
					workspacePath: agent2.workspacePath,
					subKey,
					approvals,
					audit,
					sandboxRunner: async () => {
						blockedSandboxCalls += 1;
						return { code: 0, stdout: "should never run", stderr: "", timedOut: false, aborted: false };
					},
				});
				const out2 = await runtime2.prompt("interactive:ops:2", "try reading secret", undefined, turn);
				expect(out2.text).toBe("GUARD_E2E_DONE");
				expect(blockedSandboxCalls).toBe(0);
				expect(blockedModel.toolResults.join("\n")).toContain("Tier 2 hard deny");
				await runtime2.dispose();
			} finally {
				await blockedModel.close();
			}

			await runtime.dispose();
		} finally {
			approvals.close();
			await model.close();
		}
	});
});
