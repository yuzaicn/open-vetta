import { describe, expect, it } from "vitest";
import {
	RuntimeHost,
	type RuntimeHostSessionAssembly,
	type RuntimeHostSessionBackend,
	type SessionEvent,
} from "../../src/index.js";
import { KERNEL_ERROR_CODES, turnPersistenceError } from "../../src/kernel/errors.js";

function createTestAssembly(options: {
	sessionId: string;
	sessionPath?: string;
	initialRecoveryRequired?: boolean;
	onPrompt?: () => Promise<undefined>;
	onRecover?: () => Promise<void>;
	onDispose?: () => Promise<void>;
}): { assembly: RuntimeHostSessionAssembly; setRecoveryRequired(value: boolean): void } {
	let recoveryRequired = options.initialRecoveryRequired ?? false;
	const assembly: RuntimeHostSessionAssembly = {
		lifecycle: {
			sessionId: options.sessionId,
			sessionPath: options.sessionPath,
			dispose: async () => {
				await options.onDispose?.();
			},
		},
		historyReader: { readHistory: () => [] },
		historyController: {
			navigateForEdit: async () => ({ text: "", cancelled: false }),
			switchBranch: async () => ({ leafId: "" }),
			appendBranchSummary: async () => ({ entryId: "" }),
			deleteMessage: async () => ({ leafId: null }),
			replaceLastUserMessage: async () => ({ leafId: null }),
			forkSession: async () => ({ path: "", text: "" }),
			setName: async () => {},
		},
		modelController: {
			selectModel: async () => {},
			setThinkingLevel: () => {},
			refreshAuth: async () => {},
		},
		modelView: {
			readCurrentModel: () => undefined,
			refreshAvailableModels: () => {},
			readAvailableModels: () => [],
			resolveApiKey: async () => undefined,
		},
		executionController: {
			isBusy: () => false,
			reconfigure: async () => {},
		},
		configurationController: {
			setSteeringMode: () => {},
			setFollowUpMode: () => {},
		},
		workspaceView: {
			readWorkingDirectory: () => undefined,
		},
		corePorts: {
			turnControl: {
				prompt: async () => {
					if (options.onPrompt) return options.onPrompt();
					if (recoveryRequired) throw turnPersistenceError();
					return undefined;
				},
				promptWhenAvailable: async () => {
					if (options.onPrompt) return options.onPrompt();
					if (recoveryRequired) throw turnPersistenceError();
					return undefined;
				},
				continue: async () => {},
				retry: async () => {},
				abort: async () => {},
				recover: async () => {
					await options.onRecover?.();
					recoveryRequired = false;
				},
			},
			eventStream: { subscribe: () => () => {} },
			stateReader: {
				readState: () => ({
					model: undefined,
					thinkingLevel: "medium",
					isStreaming: false,
					recoveryRequired,
					messageCount: 0,
					contextPercent: null,
					contextWindow: 0,
					activeToolNames: [],
				}),
				readMessages: () => [],
			},
		},
	};
	return {
		assembly,
		setRecoveryRequired(value: boolean) {
			recoveryRequired = value;
		},
	};
}

describe("RuntimeHost session recovery", () => {
	it("exposes recoveryRequired on state, surfaces turn_persistence on prompt, and recovers in place", async () => {
		let recoverCalls = 0;
		const onRecover = async () => {
			recoverCalls += 1;
		};
		let failWithOriginalFailure = true;
		const testSession = createTestAssembly({
			sessionId: "session-recover-1",
			onPrompt: async () => {
				if (failWithOriginalFailure) {
					failWithOriginalFailure = false;
					testSession.setRecoveryRequired(true);
					throw turnPersistenceError(new Error("disk full"), {
						turnId: "turn-1",
						failure: { code: "PROVIDER_ERROR", message: "upstream failed", retryable: true, origin: "provider" },
					});
				}
				if (testSession.assembly.corePorts.stateReader.readState().recoveryRequired) {
					throw turnPersistenceError();
				}
				return undefined;
			},
			onRecover,
		});
		const sessionBackend: RuntimeHostSessionBackend = {
			createAssembly: async () => testSession.assembly,
		};
		const host = new RuntimeHost({ sessionBackend });
		const { sessionId } = await host.createSession();

		const events: SessionEvent[] = [];
		const unsubscribe = host.subscribe(sessionId, (event) => events.push(event));

		const firstOutcome = await host.prompt(sessionId, { text: "first" });
		expect(firstOutcome).toMatchObject({
			status: "failed",
			turnId: "turn-1",
			recoveryRequired: true,
			error: { code: "PROVIDER_ERROR", retryable: false },
		});
		expect(host.getState(sessionId).recoveryRequired).toBe(true);

		await expect(host.prompt(sessionId, { text: "second" })).rejects.toMatchObject({
			code: KERNEL_ERROR_CODES.TURN_PERSISTENCE,
		});
		expect(
			events.some(
				(event) =>
					event.type === "error" &&
					"code" in event.error &&
					event.error.code === KERNEL_ERROR_CODES.TURN_PERSISTENCE,
			),
		).toBe(true);

		const recoveredState = await host.recoverSession(sessionId);
		expect(recoverCalls).toBe(1);
		expect(recoveredState.recoveryRequired).toBe(false);
		expect(await host.prompt(sessionId, { text: "after-recovery" })).toEqual({ status: "completed" });

		unsubscribe();
		await host.close();
	});

	it("disposes a recovery_required handle instead of reusing it when reopening by sessionPath", async () => {
		const sessionPath = "/sessions/wedged.conversation.jsonl";
		const disposed: string[] = [];
		let generation = 0;
		const sessionBackend: RuntimeHostSessionBackend = {
			createAssembly: async () => {
				generation += 1;
				const id = `session-gen-${generation}`;
				return createTestAssembly({
					sessionId: id,
					sessionPath,
					initialRecoveryRequired: generation === 1,
					onDispose: async () => {
						disposed.push(id);
					},
				}).assembly;
			},
		};
		const host = new RuntimeHost({ sessionBackend });

		const first = await host.createSession({ sessionPath });
		expect(first.sessionId).toBe("session-gen-1");
		expect(host.getState(first.sessionId).recoveryRequired).toBe(true);

		const reopened = await host.createSession({ sessionPath });
		expect(disposed).toEqual(["session-gen-1"]);
		expect(reopened.sessionId).toBe("session-gen-2");
		expect(host.getState(reopened.sessionId).recoveryRequired).toBe(false);

		await host.close();
	});
});
