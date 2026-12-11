import {
	AGENT_TEAM_SCHEMA_VERSION,
	createAgentTeamExtensionRegistry,
	createAgentTeamFixture,
	type TeamSessionDocument,
	type TeamSharedContextCheckpoint,
} from "@vetta/agent-team";
import { createAssistantMessage } from "@vetta/ai";
import type { RuntimeHost } from "@vetta/runtime-core";
import type { ConversationMessageRecord } from "@vetta/runtime-core/conversation";
import { describe, expect, it, vi } from "vitest";
import type { TeamCollaborationStore } from "./team-collaboration-store.js";
import type { TeamSessionStateRepository } from "./team-session-state-repository.js";
import { TeamSharedContextService, type TeamSharedContextSummaryProgress } from "./team-shared-context-service.js";

function createTestFixture() {
	const document = createAgentTeamFixture();
	const team = document.teams[0];
	if (!team) throw new Error("missing fixture team");
	const session: TeamSessionDocument = {
		schemaVersion: AGENT_TEAM_SCHEMA_VERSION,
		id: "team-session-1",
		name: "team-session",
		cwd: "C:/workspace",
		teamId: team.id,
		teamRevision: 1,
		revision: 1,
		createdAt: 1,
		updatedAt: 1,
		leaderMemberId: team.leaderMemberId,
		memberHandles: Object.fromEntries(team.members.map((member) => [member.id, member.handle])),
		activeMemberIds: team.members.map((member) => member.id),
		coordinationRuntime: {
			sessionId: "coord-1",
			sessionPath: "C:/sessions/coord.jsonl",
		},
		memberRuntime: {
			[team.leaderMemberId]: {
				sessionId: "leader-1",
				sessionPath: "C:/sessions/leader.jsonl",
				agentProfileRevision: 1,
				deliveredEventIds: [],
			},
		},
		events: [],
	};
	const messages: ConversationMessageRecord[] = [
		{
			id: "m1",
			turnId: "t1",
			kind: "user",
			author: { kind: "user", id: "user" },
			timestamp: 1,
			message: { role: "user", content: [{ type: "text", text: "alpha task context" }], timestamp: 1 },
		},
		{
			id: "m2",
			turnId: "t1",
			kind: "agent",
			author: { kind: "agent", id: team.leaderMemberId },
			timestamp: 2,
			message: {
				...createAssistantMessage(
					{ api: "openai-responses", provider: "openai", model: "model" },
					{ timestamp: 2 },
				),
				content: [{ type: "text", text: "alpha decision output" }],
			},
		},
	];
	const collaborationStore = {
		read: () => ({ checkpoints: [], generations: [], receipts: [], workItems: [], deliveries: [], publications: [] }),
		ensureSharedContext: vi.fn(async (_session, checkpoint, generation) => ({
			session,
			checkpoint,
			generation: { ...generation, checkpointId: checkpoint.id },
		})),
	} as unknown as TeamCollaborationStore;
	const sessionState = {} as TeamSessionStateRepository;
	return { session, messages, collaborationStore, sessionState };
}

describe("TeamSharedContextService summary timeout fallback", () => {
	it("falls back to raw checkpoint and emits progress when summary exceeds timeout", async () => {
		const { session, messages, collaborationStore, sessionState } = createTestFixture();
		const progress: TeamSharedContextSummaryProgress[] = [];
		const observedPhases: string[] = [];
		const publishSharedContextSummary = (payload: { readonly phase: string }) => {
			observedPhases.push(payload.phase);
		};
		const runtime = {
			readSessionDocument: () => ({ entries: [], activeLeafId: undefined, revision: 2 }),
			summarizeSessionContext: vi.fn(
				(_sessionId: string, request: { signal?: AbortSignal }) =>
					new Promise<never>((_resolve, reject) => {
						request.signal?.addEventListener(
							"abort",
							() => reject(request.signal?.reason ?? new Error("aborted")),
							{
								once: true,
							},
						);
					}),
			),
		} as unknown as RuntimeHost;
		const extensions = createAgentTeamExtensionRegistry();
		const policy = extensions.contextPolicies.get("public-results-v1");
		if (!policy) throw new Error("missing default context policy");
		const service = new TeamSharedContextService({
			runtime: () => runtime,
			collaborationStore,
			sessionState,
			extensions,
			readSession: async () => session,
			observations: () => ({ publishSharedContextSummary }) as never,
			onSummaryProgress: (event) => progress.push(event),
			compaction: { maxCharacters: 1, keepRecentCharacters: 0, summaryTimeoutMs: 25 },
		});

		const result = await service.ensureSharedContextGeneration(session, policy, messages, "req-timeout");

		expect(result.checkpoint.summarizedSourceEntryIds).toBeUndefined();
		expect(progress).toEqual([
			{ teamSessionId: session.id, requestId: "req-timeout", phase: "started" },
			{ teamSessionId: session.id, requestId: "req-timeout", phase: "settled" },
		]);
		expect(observedPhases).toContain("failed");
	});

	it("rethrows caller aborts instead of falling back", async () => {
		const { session, messages, collaborationStore, sessionState } = createTestFixture();
		const progress: TeamSharedContextSummaryProgress[] = [];
		const caller = new AbortController();
		const callerReason = new Error("user cancelled");
		const runtime = {
			readSessionDocument: () => ({ entries: [], activeLeafId: undefined, revision: 2 }),
			summarizeSessionContext: vi.fn(
				(_sessionId: string, request: { signal?: AbortSignal }) =>
					new Promise<never>((_resolve, reject) => {
						request.signal?.addEventListener(
							"abort",
							() => reject(request.signal?.reason ?? new Error("aborted")),
							{
								once: true,
							},
						);
						queueMicrotask(() => caller.abort(callerReason));
					}),
			),
		} as unknown as RuntimeHost;
		const extensions = createAgentTeamExtensionRegistry();
		const policy = extensions.contextPolicies.get("public-results-v1");
		if (!policy) throw new Error("missing default context policy");
		const service = new TeamSharedContextService({
			runtime: () => runtime,
			collaborationStore,
			sessionState,
			extensions,
			readSession: async () => session,
			observations: () => undefined,
			onSummaryProgress: (event) => progress.push(event),
			compaction: { maxCharacters: 1, keepRecentCharacters: 0, summaryTimeoutMs: 5_000 },
		});

		const promise = service.ensureSharedContextGeneration(session, policy, messages, "req-abort", caller.signal);

		await expect(promise).rejects.toBe(callerReason);
		expect(progress).toEqual([
			{ teamSessionId: session.id, requestId: "req-abort", phase: "started" },
			{ teamSessionId: session.id, requestId: "req-abort", phase: "settled" },
		]);
	});
});

function buildLongMessages(): ConversationMessageRecord[] {
	const out: ConversationMessageRecord[] = [];
	for (let i = 0; i < 4; i += 1) {
		out.push({
			id: `long-${i}`,
			turnId: `turn-${i}`,
			kind: i % 2 === 0 ? "user" : "agent",
			author: i % 2 === 0 ? { kind: "user", id: "user" } : { kind: "agent", id: "leader" },
			timestamp: 10 + i,
			message:
				i % 2 === 0
					? { role: "user", content: [{ type: "text", text: `context block ${i}` }], timestamp: 10 + i }
					: {
							...createAssistantMessage(
								{ api: "openai-responses", provider: "openai", model: "model" },
								{ timestamp: 10 + i },
							),
							content: [{ type: "text", text: `decision block ${i}` }],
						},
		} as ConversationMessageRecord);
	}
	return out;
}

describe("TeamSharedContextService background warmup", () => {
	it("returns the reusable checkpoint immediately and warms the summary in background", async () => {
		const { session, collaborationStore, sessionState } = createTestFixture();
		const messages = buildLongMessages();
		const progress: TeamSharedContextSummaryProgress[] = [];
		let summarizeCalls = 0;
		let gated = false;
		let releaseSummary: (() => void) | undefined;
		const summaryGate = new Promise<void>((resolve) => {
			releaseSummary = resolve;
		});
		const runtime = {
			readSessionDocument: () => ({ entries: [], activeLeafId: undefined, revision: 2 }),
			summarizeSessionContext: vi.fn(async () => {
				summarizeCalls += 1;
				// 造现场那次放行；之后卡在 gate 上：回合若等摘要就会超时。
				if (gated) await summaryGate;
				return { summary: `warmed summary ${summarizeCalls}`, tokensBefore: 10 };
			}),
		} as unknown as RuntimeHost;
		const extensions = createAgentTeamExtensionRegistry();
		const policy = extensions.contextPolicies.get("public-results-v1");
		if (!policy) throw new Error("missing default context policy");
		// 第一步：先跑一次真实摘要，拿到生产路径生成的检查点。
		const checkpointStore = {
			read: () => ({
				checkpoints: [] as TeamSharedContextCheckpoint[],
				generations: [],
				receipts: [],
				workItems: [],
				deliveries: [],
				publications: [],
			}),
			ensureSharedContext: collaborationStore.ensureSharedContext,
		} as unknown as TeamCollaborationStore;
		const seeding = new TeamSharedContextService({
			runtime: () => runtime,
			collaborationStore: checkpointStore,
			sessionState,
			extensions,
			readSession: async () => session,
			observations: () => undefined,
			compaction: { maxCharacters: 1, keepRecentCharacters: 0, summaryTimeoutMs: 5_000 },
		});
		const seeded = await seeding.ensureSharedContextGeneration(session, policy, messages, "req-seed");
		const reusable = seeded.checkpoint;
		summarizeCalls = 0;
		gated = true;

		// 第二步：追加一条新消息，制造「有可复用前缀、需要重新压缩」的现场。
		const longerMessages: ConversationMessageRecord[] = [
			...messages,
			{
				id: "m-later",
				turnId: "t-later",
				kind: "user",
				author: { kind: "user", id: "user" },
				timestamp: 99,
				message: { role: "user", content: [{ type: "text", text: "follow-up request" }], timestamp: 99 },
			},
		];
		const store = {
			read: () => ({
				checkpoints: [reusable],
				generations: [],
				receipts: [],
				workItems: [],
				deliveries: [],
				publications: [],
			}),
			ensureSharedContext: collaborationStore.ensureSharedContext,
		} as unknown as TeamCollaborationStore;
		const service = new TeamSharedContextService({
			runtime: () => runtime,
			collaborationStore: store,
			sessionState,
			extensions,
			readSession: async () => session,
			observations: () => undefined,
			onSummaryProgress: (event) => progress.push(event),
			compaction: { maxCharacters: 1, keepRecentCharacters: 0, summaryTimeoutMs: 5_000 },
		});

		const result = await service.ensureSharedContextGeneration(session, policy, longerMessages, "req-warm");

		// 本回合立刻拿到可复用检查点；摘要仍卡在 gate 上，说明回合没有等它。
		expect(result.checkpoint.id).toBe(reusable.id);
		expect(summarizeCalls).toBe(1);
		expect(progress.some((event) => event.phase === "settled")).toBe(false);

		releaseSummary?.();
		await vi.waitFor(() => expect(progress.some((event) => event.phase === "settled")).toBe(true));
	});
});
