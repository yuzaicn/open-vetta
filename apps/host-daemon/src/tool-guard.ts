/**
 * 无头托管主机工具安全闸门（零上游触点）：
 * 1. `createHardenedBashTool`：构造同名自定义 `bash` 工具，在 Linux 强制走加固
 *    `runInHardenedSandbox`（默认 `--unshare-net`、清 env、遮蔽 hostd 状态与邻 Agent 目录），
 *    并将 `AbortSignal` 与 `redactSecrets` 串到底；同时通过 `HOST_SAFE_BUILTIN_TOOLS`
 *    剔除内置非加固 `bash`/`shell`，杜绝绕过。
 * 2. `createHostToolGuardHookFactory`：经 `@vetta/coding-agent/hooks` 注入 `PreToolUse`
 *    闸门，在任意工具执行前按顺序强检：
 *      a) `TurnBudget`：禁用工具列表（触发源降权）、单回合工具调用次数上限、时长上限；
 *      b) Tier 2 硬拦截（内置不可豁免基线 + `approvalPolicy.tier2DenyPatterns`），审批亦不得放行；
 *      c) Tier 1 异步审批（`approvalPolicy.tier1Patterns`）：`fail_fast` 直接拒，
 *         `async_approval` 挂 `ApprovalBroker.request()` 并绑定 `AbortSignal`（`/stop` 立即解阻），
 *         超时/重启/拒绝一律按拒绝处理（fail-closed）。
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { Type } from "@sinclair/typebox";
import type { EcosystemHookAdapterFactory, HookDispatchOutcome } from "@vetta/coding-agent/hooks";
import type { CodingAgentSessionToolDefinition } from "@vetta/coding-agent/sdk";
import { type AgentHostBinding, redactSecrets } from "@vetta/host-protocol";
import type { ApprovalBroker } from "./approvals.js";
import type { AuditSink } from "./audit.js";
import {
	type BwrapSandboxRequest,
	defaultDeniedPaths,
	runInHardenedSandbox,
	type SandboxRunResult,
} from "./sandbox.js";
import type { TurnBudget } from "./trigger-guards.js";

/**
 * 激活工具列表：刻意排除 `shell`；保留 `bash` 以激活同名自定义加固 `bash` 覆盖内置 bash。
 */
export const HOST_SAFE_BUILTIN_TOOLS = [
	"read",
	"bash",
	"edit",
	"write",
	"grep",
	"glob",
	"find",
	"ls",
	"dir_tree",
	"current_time",
] as const;

/** 无论策略如何配置，Tier 2 永不可豁免的硬拦截模式（防窃密与宿主机提权）。 */
export const DEFAULT_TIER2_DENY_PATTERNS: readonly string[] = [
	"/var/lib/vetta-hostd",
	"/run/vetta-hostd",
	"/etc/vetta",
	"docker.sock",
	"/etc/systemd/system/vetta-hostd",
	"rm -rf /",
];

const EMPTY_ALLOW_OUTCOME: HookDispatchOutcome = {
	shouldStop: false,
	shouldBlock: false,
	additionalContexts: [],
	continuationFragments: [],
	runs: [],
};

function blockOutcome(reason: string): HookDispatchOutcome {
	return {
		shouldStop: false,
		shouldBlock: true,
		blockReason: reason,
		additionalContexts: [],
		continuationFragments: [],
		runs: [],
	};
}

/** 从工具入参提取可用于规则匹配的文本摘要（命令/路径/序列化载荷）。 */
export function stringifyToolAction(toolName: string, toolInput: unknown): string {
	if (toolInput && typeof toolInput === "object") {
		const rec = toolInput as Record<string, unknown>;
		if (typeof rec.command === "string") return rec.command;
		if (typeof rec.path === "string") return `${toolName}:${rec.path}`;
	}
	try {
		return typeof toolInput === "string" ? toolInput : JSON.stringify(toolInput ?? {});
	} catch {
		return toolName;
	}
}

export function matchesAnyPattern(text: string, patterns: readonly string[]): string | undefined {
	const lower = text.toLowerCase();
	for (const raw of patterns) {
		const pat = raw.trim();
		if (!pat) continue;
		if (lower.includes(pat.toLowerCase())) return pat;
	}
	return undefined;
}

export interface ActiveTurnContext {
	readonly triggerId: string;
	readonly budget: TurnBudget;
	readonly unattended: boolean;
	readonly actorKind:
		| "human_tailscale"
		| "human_mobile_relay"
		| "im_peer"
		| "webhook_system"
		| "scheduler"
		| "team_member";
	readonly actorId: string;
	readonly signal?: AbortSignal;
}

export interface HostToolGuardOptions {
	readonly hostId: string;
	readonly agent: AgentHostBinding;
	readonly approvals?: ApprovalBroker;
	readonly audit?: AuditSink;
	readonly getActiveTurn: () => ActiveTurnContext | undefined;
}

/**
 * 构造可接入 `CreateCodingAgentSessionOptions.additionalHookAdapterFactories` 的 PreToolUse 闸门。
 */
export function createHostToolGuardHookFactory(options: HostToolGuardOptions): EcosystemHookAdapterFactory {
	return async () => ({
		id: `vetta-host-guard:${options.agent.agentId}`,
		supports: (event) => event.eventName === "PreToolUse",
		dispatch: async (event, hookSignal): Promise<HookDispatchOutcome> => {
			if (event.eventName !== "PreToolUse") return EMPTY_ALLOW_OUTCOME;
			const toolName = event.tool.hostName;
			const actionText = stringifyToolAction(toolName, event.toolInput);
			const turn = options.getActiveTurn();

			const recordAudit = (action: string, outcome: "allowed" | "denied" | "timeout", summary: string) => {
				options.audit?.write({
					schemaVersion: 1,
					eventId: `aud-${randomUUID()}`,
					ts: Date.now(),
					hostId: options.hostId,
					agentId: options.agent.agentId,
					triggerId: turn?.triggerId,
					actor: {
						actorKind: turn?.actorKind ?? "scheduler",
						actorId: turn?.actorId ?? "host-guard",
					},
					category: "tool_exec",
					action,
					outcome,
					summary,
				});
			};

			// 1. 触发源降权与回合预算硬熔断
			if (turn) {
				if (turn.budget.isToolDenied(toolName)) {
					recordAudit(toolName, "denied", `tool "${toolName}" denied by trigger guard`);
					return blockOutcome(`tool "${toolName}" is denied for this trigger source`);
				}
				if (turn.budget.exceededDuration()) {
					recordAudit(toolName, "timeout", `turn duration budget exceeded before "${toolName}"`);
					return blockOutcome("turn duration budget exceeded");
				}
				if (!turn.budget.recordToolCall()) {
					recordAudit(toolName, "denied", `turn tool-call limit exceeded on "${toolName}"`);
					return blockOutcome("turn tool call limit exceeded");
				}
			}

			// 2. Tier 2 硬拦截：即使人工审批也不允许豁免
			const tier2Patterns = [...DEFAULT_TIER2_DENY_PATTERNS, ...options.agent.approvalPolicy.tier2DenyPatterns];
			const hitTier2 = matchesAnyPattern(actionText, tier2Patterns);
			if (hitTier2) {
				recordAudit(toolName, "denied", `Tier 2 hard deny matched "${hitTier2}" on ${actionText}`);
				return blockOutcome(`Tier 2 hard deny: action matched forbidden pattern "${hitTier2}"`);
			}

			// 3. Tier 1 异步审批：命中模式则交 ApprovalBroker（fail_fast 立即拒绝）
			const hitTier1 = matchesAnyPattern(actionText, options.agent.approvalPolicy.tier1Patterns);
			if (hitTier1) {
				if (options.agent.approvalPolicy.unattendedMode === "fail_fast" || !options.approvals) {
					recordAudit(toolName, "denied", `Tier 1 fail_fast denied "${hitTier1}" on ${actionText}`);
					return blockOutcome(`Tier 1 approval required ("${hitTier1}") but host policy is fail_fast`);
				}
				const combinedSignal = mergeAbortSignals(turn?.signal, hookSignal);
				const actionHash = createHash("sha256").update(`${toolName}:${actionText}`).digest("hex");
				const pending = options.approvals.request(
					{
						agentId: options.agent.agentId,
						turnId: turn?.triggerId ?? event.turnId,
						actionHash,
						summary: redactSecrets(`${toolName}: ${actionText}`.slice(0, 240)),
						timeoutSec: options.agent.approvalPolicy.approvalTimeoutSec,
					},
					combinedSignal,
				);
				const decision = await pending.promise;
				if (decision !== "approved") {
					const outcome = decision === "timeout" ? "timeout" : "denied";
					recordAudit(toolName, outcome, `Tier 1 approval ${pending.approvalId} ended as ${decision}`);
					return blockOutcome(`Tier 1 approval ${decision} for "${hitTier1}"`);
				}
				recordAudit(toolName, "allowed", `Tier 1 approval ${pending.approvalId} approved for "${hitTier1}"`);
			}

			return EMPTY_ALLOW_OUTCOME;
		},
	});
}

function mergeAbortSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
	if (!a) return b;
	if (!b) return a;
	if (typeof AbortSignal.any === "function") return AbortSignal.any([a, b]);
	const ctrl = new AbortController();
	const abort = () => ctrl.abort();
	if (a.aborted || b.aborted) ctrl.abort();
	else {
		a.addEventListener("abort", abort, { once: true });
		b.addEventListener("abort", abort, { once: true });
	}
	return ctrl.signal;
}

export interface HardenedBashToolOptions {
	readonly agent: AgentHostBinding;
	readonly hostStateDir: string;
	readonly siblingAgentDirs: readonly string[];
	readonly cleanEnv: Readonly<Record<string, string>>;
	readonly secretValues?: readonly string[];
	readonly bwrapPath?: string;
	/** 测试可注入自定义沙箱执行器，无需真实 Linux bwrap。 */
	readonly runner?: (
		request: BwrapSandboxRequest,
		options: { readonly bwrapPath?: string; readonly timeoutMs: number; readonly signal?: AbortSignal },
	) => Promise<SandboxRunResult>;
}

const BASH_TOOL_PARAMETERS = Type.Object(
	{
		command: Type.String({ description: "Shell command to execute inside the hardened sandbox." }),
		timeoutSec: Type.Optional(
			Type.Number({ description: "Optional timeout in seconds (capped by agent turnTimeoutSec)." }),
		),
	},
	{ additionalProperties: false },
);

/**
 * 构造加固沙箱版 `bash` 工具：
 * - 在 Linux 走 `runInHardenedSandbox`（默认 `--unshare-net`，遮蔽 hostd 状态、凭据与邻 Agent 目录）；
 * - 非 Linux 环境未注入自定义 runner 时 fail-closed 拒执行（V1 仅支持 Linux 托管主机）；
 * - 输出经 `redactSecrets` 脱敏，防止密钥意外回流给模型或会话日志。
 */
export function createHardenedBashTool(options: HardenedBashToolOptions): CodingAgentSessionToolDefinition {
	const deniedPaths = defaultDeniedPaths(options.hostStateDir, [
		...options.siblingAgentDirs.filter((p) => p !== options.agent.workspacePath && p !== options.agent.agentDir),
		options.agent.agentDir,
	]);
	const allowNetwork = options.agent.execution.limits.networkMode === "outbound_only";
	const maxTimeoutMs = options.agent.execution.limits.turnTimeoutSec * 1000;
	const runner = options.runner ?? runInHardenedSandbox;

	return {
		name: "bash",
		label: "Hardened Sandbox Bash",
		description: "Run a shell command inside the agent's hardened bubblewrap sandbox.",
		parameters: BASH_TOOL_PARAMETERS,
		async execute(_toolCallId, params, signal) {
			const input = (params ?? {}) as { command?: string; timeoutSec?: number };
			const command = typeof input.command === "string" ? input.command : "";
			if (!command.trim()) {
				return {
					content: [{ type: "text", text: "error: command is required" }],
					details: { exitCode: 2 },
				};
			}

			// 未注入 runner 且非 Linux 或宿主机缺少 bwrap 时，必须 fail-closed 绝不裸奔执行。
			if (!options.runner) {
				if (process.platform !== "linux") {
					throw new Error("hardened bwrap sandbox requires Linux host (V1)");
				}
				const bwrapBin = options.bwrapPath ?? "/usr/bin/bwrap";
				if (!existsSync(bwrapBin)) {
					throw new Error(`hardened sandbox binary not found: ${bwrapBin}`);
				}
			}

			const reqTimeoutMs =
				typeof input.timeoutSec === "number" && input.timeoutSec > 0
					? Math.min(Math.round(input.timeoutSec * 1000), maxTimeoutMs)
					: Math.min(120_000, maxTimeoutMs);

			const res = await runner(
				{
					cwd: options.agent.workspacePath,
					command,
					deniedPaths,
					allowNetwork,
					env: options.cleanEnv,
				},
				{
					bwrapPath: options.bwrapPath,
					timeoutMs: reqTimeoutMs,
					signal,
				},
			);

			const combined = [
				res.stdout,
				res.stderr ? `[stderr]\n${res.stderr}` : "",
				res.aborted ? "[aborted]" : "",
				res.timedOut ? "[timed_out]" : "",
			]
				.filter(Boolean)
				.join("\n");
			const redacted = redactSecrets(combined || `(exit ${String(res.code)})`, options.secretValues ?? []);

			return {
				content: [{ type: "text", text: redacted }],
				details: { exitCode: res.code, timedOut: res.timedOut, aborted: res.aborted },
			};
		},
	};
}
