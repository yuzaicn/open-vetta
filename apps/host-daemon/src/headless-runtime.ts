/**
 * 无头 RuntimeHost 装配：通过 @vetta/coding-agent/host-services 同进程嵌入，
 * 密钥仅经闭包注入内存态 AuthStorage，绝不落 env / argv / 磁盘。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	createCodingAgentAuthRuntime,
	createCodingAgentHostWithServices,
	createCodingAgentModelRuntime,
} from "@vetta/coding-agent/host-services";
import type { CodingAgentSession } from "@vetta/coding-agent/sdk";
import type { AgentHostBinding } from "@vetta/host-protocol";
import type { LoadedRuntime } from "./agent-runtime.js";

/** 纯内存 AuthStorage 后端：绝不把子 Key 落成明文 auth.json。 */
function createInMemoryAuthStorageBackend() {
	let content: string | undefined = "{}";
	return {
		withLock<T>(operation: (current: string | undefined) => { readonly result: T; readonly next?: string }): T {
			const res = operation(content);
			if (res.next !== undefined) content = res.next;
			return res.result;
		},
		async withLockAsync<T>(
			operation: (current: string | undefined) => Promise<{ readonly result: T; readonly next?: string }>,
		): Promise<T> {
			const res = await operation(content);
			if (res.next !== undefined) content = res.next;
			return res.result;
		},
	};
}

function splitModelKey(modelKey: string): { readonly provider: string; readonly modelId: string } {
	const slash = modelKey.indexOf("/");
	if (slash <= 0 || slash === modelKey.length - 1) {
		return { provider: "relay", modelId: modelKey };
	}
	return { provider: modelKey.slice(0, slash), modelId: modelKey.slice(slash + 1) };
}

/** 构造只放行最小环境变量的纯净子进程环境，防止凭据泄漏到工具进程。 */
function buildCleanToolEnv(workspacePath: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const key of ["PATH", "LANG", "LC_ALL", "TZ", "TERM"]) {
		const val = process.env[key];
		if (val) out[key] = val;
	}
	out.HOME = workspacePath;
	return out;
}

export async function createRealHeadlessRuntime(input: {
	readonly agent: AgentHostBinding;
	readonly agentDir: string;
	readonly workspacePath: string;
	readonly subKey: string;
}): Promise<LoadedRuntime> {
	const { provider, modelId } = splitModelKey(input.agent.profileSnapshot.modelKey);
	const sessionsDir = join(input.agentDir, "sessions");
	mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });

	// models.json 仅写路由与归因头，绝不落明文 apiKey。
	const attributionHeader =
		Object.keys(input.agent.modelAuth.attributionTags).length > 0
			? { "X-Vetta-Attribution": JSON.stringify(input.agent.modelAuth.attributionTags) }
			: undefined;
	const modelsPath = join(input.agentDir, "models.json");
	writeFileSync(
		modelsPath,
		JSON.stringify(
			{
				providers: {
					[provider]: {
						baseUrl: input.agent.modelAuth.relayBaseUrl,
						api: "openai-completions",
						...(attributionHeader ? { headers: attributionHeader } : {}),
						models: [{ id: modelId }],
					},
				},
			},
			null,
			2,
		),
		{ mode: 0o600 },
	);

	// 进程内注入子 Key；并主动清除可能残留的进程环境变量。
	const authStorage = createCodingAgentAuthRuntime(createInMemoryAuthStorageBackend());
	authStorage.setRuntimeApiKey(provider, input.subKey);
	delete process.env.VETTA_SUBKEY;

	const modelRuntime = createCodingAgentModelRuntime(authStorage, { modelsJsonPath: modelsPath });
	const host = createCodingAgentHostWithServices({
		authStorage,
		modelRuntime,
		sessionDefaults: {
			cwd: input.workspacePath,
			agentDir: input.agentDir,
			appendSystemPrompt: input.agent.profileSnapshot.systemPrompt,
			env: buildCleanToolEnv(input.workspacePath),
		},
	});

	const sessions = new Map<string, CodingAgentSession>();
	const tails = new Map<string, Promise<unknown>>();
	let active = 0;

	async function getOrCreateSession(sessionKey: string): Promise<CodingAgentSession> {
		let sess = sessions.get(sessionKey);
		if (!sess) {
			const created = await host.createSession({
				storage: { kind: "file-create", conversationDir: sessionsDir },
			});
			sess = created.session;
			sessions.set(sessionKey, sess);
		}
		return sess;
	}

	return {
		async prompt(sessionKey: string, text: string, signal?: AbortSignal): Promise<{ text: string }> {
			const run = async (): Promise<{ text: string }> => {
				const sess = await getOrCreateSession(sessionKey);
				active += 1;
				let collected = "";
				const unsub = sess.subscribe((ev) => {
					if (ev.type === "message_update") {
						const delta = (ev as { assistantMessageEvent?: { type?: string; delta?: string } })
							.assistantMessageEvent;
						if (delta?.type === "text_delta" && typeof delta.delta === "string") collected += delta.delta;
					}
				});
				const onAbort = () => void sess.abort();
				signal?.addEventListener("abort", onAbort, { once: true });
				try {
					await sess.prompt(text);
					return { text: collected };
				} finally {
					signal?.removeEventListener("abort", onAbort);
					unsub();
					active -= 1;
				}
			};
			// 按 sessionKey 串行化，单写者绝不并发抢 .owner.lock。
			const prev = tails.get(sessionKey) ?? Promise.resolve();
			const next = prev.then(run, run);
			tails.set(
				sessionKey,
				next.catch(() => {}),
			);
			return await next;
		},

		async abort(sessionKey: string): Promise<void> {
			const sess = sessions.get(sessionKey);
			if (sess) await sess.abort();
		},

		activeTurns: () => active,
		sessionCount: () => sessions.size,

		async dispose(): Promise<void> {
			sessions.clear();
			tails.clear();
			await host.close();
		},
	};
}
