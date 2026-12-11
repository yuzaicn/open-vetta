import {
	AGENT_TEAM_SCHEMA_VERSION,
	createAgentTeamExtensionRegistry,
	createAgentTeamFixture,
	type TeamSessionDocument,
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
		const publishedSummaries: unknown[] = [];
		const publishSharedContextSummary = (event: unknown) => {
			publishedSummaries.push(event);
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
		expect(publishedSummaries).toEqual([
			expect.objectContaining({ phase: "started" }),
			expect.objectContaining({ phase: "failed" }),
		]);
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
