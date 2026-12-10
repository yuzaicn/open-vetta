import type {
	ConversationMessage,
	PluginAiApi,
	PluginAiCompleteRequest,
	PluginAiImageInput,
	PluginComposerDraftImage,
} from "@vetta-org/plugin-sdk";

const SYSTEM_PROMPT = [
	"You rewrite a user's draft message to an AI coding assistant so the assistant can act on it well.",
	"Keep the user's intent, facts, names, file paths, code and any @-references exactly as given; do not invent requirements.",
	"Make it clear and specific: state the goal, the relevant context and the expected result. Use structure only when it helps.",
	"When attached images are provided, inspect them carefully and incorporate concrete visual details (error messages, UI issues, code, diagrams or design details) that clarify the user's request. Do not invent details not visible in the images, and do not output local file paths for attached images—they stay attached automatically.",
	"When attached images are provided without draft text, infer the user's likely goal from the images and write a clear, actionable prompt for an AI coding assistant.",
	"When a <conversation> excerpt is given, use it only to understand what the draft refers to and to stay consistent with it; you may name a referenced thing briefly, but do not copy or summarize the conversation.",
	"Write in the same language as the draft (or match the language visible in the images or conversation when there is no draft text).",
	"Reply with the rewritten message only: no preface, no explanation, no surrounding quotes or code fence.",
].join("\n");

const BARE_TOKEN_SAFE = /^[^\s"]+$/;

function escapeRegex(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function quoteTokenPath(path: string): string {
	const normalized = path.replace(/\\/g, "/");
	return BARE_TOKEN_SAFE.test(normalized) ? normalized : `"${normalized.replace(/"/g, "")}"`;
}

/**
 * 从草稿里剥离「已知附带图片」对应的行内 `@/path` token，返回干净文本与需保留的原 token 列表。
 * 模型看不到无意义的本机绝对路径，写回时再把缺失的图片 token 原样补回，确保附图不丢。
 */
export function extractInlineImageTokens(
	draft: string,
	images: readonly PluginComposerDraftImage[],
): { readonly text: string; readonly preservedTokens: readonly string[] } {
	if (images.length === 0 || draft === "") {
		return { text: draft, preservedTokens: [] };
	}
	const preservedTokens: string[] = [];
	const seen = new Set<string>();
	let cleaned = draft;

	for (const image of images) {
		if (!image.path) continue;
		const normalized = image.path.replace(/\\/g, "/");
		const candidates = new Set<string>([`@${quoteTokenPath(normalized)}`, `@"${normalized.replace(/"/g, "")}"`]);
		if (image.path !== normalized) {
			candidates.add(`@${quoteTokenPath(image.path)}`);
			candidates.add(`@"${image.path.replace(/"/g, "")}"`);
		}
		for (const token of candidates) {
			const pattern = new RegExp(`(^|\\s)${escapeRegex(token)}(?=$|\\s|[,;:!?，。；：！？）】」』]|\\.(?=\\s|$))`, "g");
			if (!pattern.test(cleaned)) continue;
			if (!seen.has(token)) {
				seen.add(token);
				preservedTokens.push(token);
			}
			cleaned = cleaned.replace(pattern, "$1");
		}
	}

	const text = cleaned
		.replace(/[ \t]{2,}/g, " ")
		.replace(/^[ \t]+|[ \t]+$/gm, "")
		.trim();
	return { text, preservedTokens };
}

/** 写回输入框前补回原草稿里存在、但改写结果未包含的行内图片 token。 */
export function restoreInlineImageTokens(optimized: string, preservedTokens: readonly string[]): string {
	if (preservedTokens.length === 0) return optimized;
	const missing = preservedTokens.filter((token) => !optimized.includes(token));
	if (missing.length === 0) return optimized;
	const trimmed = optimized.trim();
	return trimmed ? `${missing.join(" ")} ${trimmed}` : missing.join(" ");
}

/** 判断是否为宿主返回的「当前模型不支持图像输入」错误。 */
export function isVisionUnsupportedError(error: unknown): boolean {
	if (!error) return false;
	const message = error instanceof Error ? error.message : String(error);
	return /does not support image input|model_does_not_support_images/i.test(message);
}

/**
 * 参考对话时最多带几条消息、多少字。上下文每次优化都要随请求付费，结果数为 N 时付 N 次，
 * 所以封顶：最近几轮足够看懂「上面那个方案」指什么，再往前的帮助不大。
 */
export const CONVERSATION_MESSAGE_LIMIT = 6;
const CONVERSATION_CHAR_LIMIT = 4000;
const MESSAGE_CHAR_LIMIT = 1500;

/** 过长的单条消息留头留尾：开头多是在说要做什么，结尾多是结论。 */
function clip(text: string, limit: number): string {
	if (text.length <= limit) return text;
	const head = Math.ceil(limit * 0.6);
	return `${text.slice(0, head).trimEnd()}\n…\n${text.slice(text.length - (limit - head)).trimStart()}`;
}

/**
 * 把最近的对话截成一段摘录，旧的在前。只取用户与助手的文字（工具调用的输入输出本来就不在消息文字里），
 * 从最新往回装，装满字数上限就停。没有可用的消息时返回 null。
 */
export function conversationExcerpt(messages: readonly ConversationMessage[]): string | null {
	const parts: string[] = [];
	let total = 0;
	for (let index = messages.length - 1; index >= 0 && parts.length < CONVERSATION_MESSAGE_LIMIT; index--) {
		const message = messages[index];
		if (message.role !== "user" && message.role !== "assistant") continue;
		const text = message.text.trim();
		if (text === "") continue;
		const room = Math.min(MESSAGE_CHAR_LIMIT, CONVERSATION_CHAR_LIMIT - total);
		// 剩下的地方只够塞几个字时不再截一小段进来，半句话只会误导。
		if (room < 200) break;
		const part = `[${message.role}]\n${clip(text, room)}`;
		parts.push(part);
		total += part.length;
	}
	return parts.length > 0 ? parts.reverse().join("\n\n") : null;
}

/**
 * 发给模型的一次请求。`instruction` 是用户在设置里写的优化指引或所选选项的指引，可以为空；
 * `conversation` 是 {@link conversationExcerpt} 的摘录，不参考对话时为 null。
 */
export function buildOptimizeRequest(
	draft: string,
	instruction: string,
	modelKey: string | null,
	conversation: string | null = null,
	images: readonly PluginAiImageInput[] = [],
): PluginAiCompleteRequest {
	const guidance = instruction.trim();
	const draftSection =
		draft.trim() === "" && images.length > 0
			? `<draft>\n(No text typed. ${images.length} attached image${images.length > 1 ? "s are" : " is"} provided; write a clear, actionable prompt based on the image content.)\n</draft>`
			: `<draft>\n${draft}\n</draft>`;
	const prompt = [
		conversation ? `<conversation>\n${conversation}\n</conversation>` : null,
		guidance ? `Additional requirements for the rewrite:\n${guidance}` : null,
		draftSection,
	]
		.filter((part) => part !== null)
		.join("\n\n");
	return {
		...(modelKey ? { modelKey } : {}),
		systemPrompt: SYSTEM_PROMPT,
		prompt,
		...(images.length > 0
			? { images: images.map((image) => ({ data: image.data, mimeType: image.mimeType })) }
			: {}),
	};
}

/** 模型偶尔仍会包一层代码块或引号；只剥最外层，正文里的不动。 */
export function cleanOptimizedText(text: string): string {
	let result = text.trim();
	const fence = /^```[\w-]*\n([\s\S]*?)\n```$/.exec(result);
	if (fence) result = fence[1].trim();
	const quoted = /^(["“「])([\s\S]*)(["”」])$/.exec(result);
	if (quoted) result = quoted[2].trim();
	return result;
}

export interface OptimizeRun {
	readonly ai: PluginAiApi;
	readonly draft: string;
	readonly images?: readonly PluginAiImageInput[];
	readonly instruction: string;
	/** 对话摘录；不参考对话时为 null。 */
	readonly conversation: string | null;
	readonly modelKey: string | null;
	readonly count: number;
	readonly signal: AbortSignal;
	/** 第 `index` 个候选有了新文字（流式），`text` 是到目前为止的全文。 */
	readonly onText: (index: number, text: string) => void;
}

export type CandidateOutcome = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly error: unknown };

/**
 * 并行生成 `count` 个候选。每个候选各自成败：一个失败不拖垮其它的，结果按顺序返回。
 * 被取消时整体以 AbortError 拒绝。
 */
export async function runOptimize(run: OptimizeRun): Promise<CandidateOutcome[]> {
	const request = buildOptimizeRequest(run.draft, run.instruction, run.modelKey, run.conversation, run.images);
	const outcomes = await Promise.all(
		Array.from({ length: run.count }, async (_, index): Promise<CandidateOutcome> => {
			try {
				const result = await run.ai.stream(
					// 多个候选要彼此不同，温度放开一点；单个结果求稳。
					{ ...request, temperature: run.count > 1 ? 0.9 : 0.4 },
					{ signal: run.signal, onTextDelta: ({ text }) => run.onText(index, text) },
				);
				const text = cleanOptimizedText(result.text);
				return text ? { ok: true, text } : { ok: false, error: new Error("empty result") };
			} catch (error) {
				return { ok: false, error };
			}
		}),
	);
	if (run.signal.aborted) throw new DOMException("Optimization cancelled", "AbortError");
	return outcomes;
}
