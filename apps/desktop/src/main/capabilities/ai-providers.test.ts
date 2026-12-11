import type { Api, AssistantMessage, Context, Model } from "@vetta/ai";
import { CapabilityRegistry } from "@vetta/capability-runtime";
import { CAPABILITY_ERROR_CODES, CAPABILITY_LAYERS, DOMAIN_AI_CAPABILITIES } from "@vetta-org/capability-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { completeSimpleMock, streamSimpleMock, availableModels, apiKeys } = vi.hoisted(() => ({
	completeSimpleMock: vi.fn(),
	streamSimpleMock: vi.fn(),
	availableModels: [] as Model<Api>[],
	apiKeys: new Map<string, string>(),
}));

vi.mock("@vetta/ai", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@vetta/ai")>();
	return {
		...actual,
		completeSimple: completeSimpleMock,
		streamSimple: streamSimpleMock,
	};
});

vi.mock("../agent-runtime/host-services.js", () => ({
	getOrCreateSharedModelRuntime: () => ({
		getAvailable: () => availableModels,
		getApiKey: async (model: Model<Api>) => apiKeys.get(`${model.provider}/${model.id}`),
	}),
}));

vi.mock("../models/model-settings-host.js", () => ({
	getDesktopModelSettingsService: () => ({
		list: async () => ({ defaultModel: "openai/gpt-5-vision" }),
	}),
}));

import { registerDesktopAiProviders } from "./ai-providers.js";

function fakeModel(id: string, input: Array<"text" | "image">): Model<Api> {
	return {
		id,
		name: id,
		provider: "openai",
		api: "openai-responses",
		baseUrl: "https://api.example.com",
		reasoning: false,
		input,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4096,
	} as Model<Api>;
}

function fakeResponse(model: Model<Api>, text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

describe("registerDesktopAiProviders multimodal support", () => {
	beforeEach(() => {
		completeSimpleMock.mockReset();
		streamSimpleMock.mockReset();
		availableModels.length = 0;
		apiKeys.clear();

		const visionModel = fakeModel("gpt-5-vision", ["text", "image"]);
		const textOnlyModel = fakeModel("text-only", ["text"]);
		availableModels.push(visionModel, textOnlyModel);
		apiKeys.set("openai/gpt-5-vision", "test-key");
		apiKeys.set("openai/text-only", "test-key");

		completeSimpleMock.mockImplementation(async (model: Model<Api>) => fakeResponse(model, "rewritten with image"));
	});

	it("forwards images as multimodal UserMessage content in complete and chat for vision models", async () => {
		const registry = new CapabilityRegistry(CAPABILITY_LAYERS.DOMAIN);
		const dispose = registerDesktopAiProviders(registry);
		const execContext = { signal: new AbortController().signal, traceId: "test-vision" };
		try {
			const completeResult = await registry.invoke(
				DOMAIN_AI_CAPABILITIES.COMPLETE,
				{
					modelKey: "openai/gpt-5-vision",
					prompt: "describe screenshot",
					images: [{ data: "iVBORw0KGgo=", mimeType: "image/png" }],
				},
				execContext,
			);
			expect(completeResult.text).toBe("rewritten with image");
			const completeContext = completeSimpleMock.mock.calls[0]?.[1] as Context;
			expect(completeContext.messages[0]).toMatchObject({
				role: "user",
				content: [
					{ type: "text", text: "describe screenshot" },
					{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
				],
			});

			const chatResult = await registry.invoke(
				DOMAIN_AI_CAPABILITIES.CHAT,
				{
					modelKey: "openai/gpt-5-vision",
					messages: [
						{
							role: "user",
							content: "inspect ui",
							images: [{ data: "/9j/4AAQ", mimeType: "image/jpeg" }],
						},
					],
				},
				execContext,
			);
			expect(chatResult.text).toBe("rewritten with image");
			const chatContext = completeSimpleMock.mock.calls[1]?.[1] as Context;
			expect(chatContext.messages[0]).toMatchObject({
				role: "user",
				content: [
					{ type: "text", text: "inspect ui" },
					{ type: "image", data: "/9j/4AAQ", mimeType: "image/jpeg" },
				],
			});
		} finally {
			dispose.dispose();
		}
	});

	it("rejects complete and chat with explicit INVALID_INPUT error when selected model lacks image support", async () => {
		const registry = new CapabilityRegistry(CAPABILITY_LAYERS.DOMAIN);
		const dispose = registerDesktopAiProviders(registry);
		const execContext = { signal: new AbortController().signal, traceId: "test-no-vision" };
		try {
			await expect(
				registry.invoke(
					DOMAIN_AI_CAPABILITIES.COMPLETE,
					{
						modelKey: "openai/text-only",
						prompt: "describe screenshot",
						images: [{ data: "iVBORw0KGgo=", mimeType: "image/png" }],
					},
					execContext,
				),
			).rejects.toMatchObject({
				code: CAPABILITY_ERROR_CODES.INVALID_INPUT,
				message: "AI model does not support image input: openai/text-only",
			});

			await expect(
				registry.invoke(
					DOMAIN_AI_CAPABILITIES.CHAT,
					{
						modelKey: "openai/text-only",
						messages: [
							{
								role: "user",
								content: "inspect ui",
								images: [{ data: "iVBORw0KGgo=", mimeType: "image/png" }],
							},
						],
					},
					execContext,
				),
			).rejects.toMatchObject({
				code: CAPABILITY_ERROR_CODES.INVALID_INPUT,
				message: "AI model does not support image input: openai/text-only",
			});

			expect(completeSimpleMock.mock.calls).toHaveLength(0);
		} finally {
			dispose.dispose();
		}
	});
});
