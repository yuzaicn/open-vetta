// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	deferUntilAgentActivationDrained,
	flushDeferredAgentActivationDrains,
	installPluginHostBridge,
	registerPluginAgentToolHandler,
} from "./plugin-host-bridge";
import { getPluginHostBridgeRuntimeState } from "./plugin-host-bridge-runtime-state";

describe("deferUntilAgentActivationDrained", () => {
	afterEach(() => {
		const state = getPluginHostBridgeRuntimeState();
		state.agentToolHandlers.clear();
		state.agentHookHandlers.clear();
		state.continuationHandlers.clear();
		state.systemPromptHandlers.clear();
		state.activationDrainListeners?.clear();
		state.listenerStarted.hookRelease = false;
	});

	it("returns false immediately when no agent handlers remain for the activation", () => {
		let drainedCount = 0;
		expect(
			deferUntilAgentActivationDrained("vetta-generative-ui", "act-empty", () => {
				drainedCount += 1;
			}),
		).toBe(false);
		expect(drainedCount).toBe(0);
	});

	it("invokes onDrained only after the last leased handler for that activation is released", () => {
		let emitRelease:
			| ((event: {
					kind: "tool" | "hook" | "continuation" | "system-prompt";
					pluginId: string;
					handlerId: string;
					activationId?: string;
			  }) => void)
			| undefined;

		vi.stubGlobal("window", {
			vetta: {
				plugins: {
					onAgentToolRequest: vi.fn(),
					onAgentHookRequest: vi.fn(),
					onAgentHandlerReleased: (handler: typeof emitRelease) => {
						emitRelease = handler;
					},
					onAppActionRequest: vi.fn(),
					onAppActionCancel: vi.fn(),
					onContinuationRequest: vi.fn(),
					onSystemPromptRequest: vi.fn(),
					onMediaProviderRequest: vi.fn(),
					onOcrProviderRequest: vi.fn(),
					onOcrProviderCancel: vi.fn(),
				},
			},
		});

		installPluginHostBridge();

		registerPluginAgentToolHandler({
			pluginId: "vetta-generative-ui",
			toolId: "render-ui",
			handlerId: "h1",
			activationId: "act-1",
			handler: vi.fn(),
			api: {} as never,
		});
		registerPluginAgentToolHandler({
			pluginId: "vetta-generative-ui",
			toolId: "render-html",
			handlerId: "h2",
			activationId: "act-1",
			handler: vi.fn(),
			api: {} as never,
		});
		// A newer activation for the same plugin must not block draining act-1.
		registerPluginAgentToolHandler({
			pluginId: "vetta-generative-ui",
			toolId: "render-ui",
			handlerId: "h1",
			activationId: "act-2",
			handler: vi.fn(),
			api: {} as never,
		});

		let drainedCount = 0;
		expect(
			deferUntilAgentActivationDrained("vetta-generative-ui", "act-1", () => {
				drainedCount += 1;
			}),
		).toBe(true);
		expect(drainedCount).toBe(0);

		emitRelease?.({ kind: "tool", pluginId: "vetta-generative-ui", handlerId: "h1", activationId: "act-1" });
		expect(drainedCount).toBe(0);

		emitRelease?.({ kind: "tool", pluginId: "vetta-generative-ui", handlerId: "h2", activationId: "act-1" });
		expect(drainedCount).toBe(1);
	});

	it("flushes pending deferred drain callbacks immediately on host unmount", () => {
		registerPluginAgentToolHandler({
			pluginId: "task-board",
			toolId: "task_list",
			handlerId: "h1",
			activationId: "act-unmount",
			handler: vi.fn(),
			api: {} as never,
		});

		let drainedCount = 0;
		expect(
			deferUntilAgentActivationDrained("task-board", "act-unmount", () => {
				drainedCount += 1;
			}),
		).toBe(true);
		expect(drainedCount).toBe(0);

		flushDeferredAgentActivationDrains();
		expect(drainedCount).toBe(1);

		// Flushing again is idempotent.
		flushDeferredAgentActivationDrains();
		expect(drainedCount).toBe(1);
	});
});
