import type { PluginAiImageInput, PluginComposerDraftApi } from "@vetta-org/plugin-sdk";
import { useSyncExternalStore } from "react";
import {
	CONVERSATION_MESSAGE_LIMIT,
	type CandidateOutcome,
	conversationExcerpt,
	extractInlineImageTokens,
	isVisionUnsupportedError,
	restoreInlineImageTokens,
	runOptimize,
} from "./optimize";
import { runtime } from "./runtime";
import { type OptimizePreset, type OptimizerSettings, loadSettings, usablePresets } from "./settings";

export interface Candidate {
	readonly text: string;
	readonly status: "streaming" | "done" | "failed";
}

/**
 * 一次优化从点击到写回的全过程。
 * - `choosing`：选项优化，舞台上列出优化方向等用户挑；
 * - `results`：正在生成或已生成候选。`staged` 为 false 时只有一个结果、不开舞台，按钮转圈，生成完直接写回；
 *   为 true 时舞台上并排显示候选，用户挑一个写回。
 */
export type FlowState =
	| { readonly phase: "idle" }
	| {
			readonly phase: "choosing";
			readonly draft: string;
			readonly imageCount: number;
			readonly presets: readonly OptimizePreset[];
			readonly selected: string;
	  }
	| {
			readonly phase: "results";
			readonly draft: string;
			readonly imageCount: number;
			readonly staged: boolean;
			readonly candidates: readonly Candidate[];
			readonly selected: number | null;
	  };

const IDLE: FlowState = { phase: "idle" };

interface FlowContext {
	draftApi: PluginComposerDraftApi;
	settings: OptimizerSettings;
	/** 点按钮那一刻输入框里的原始全文（含行内图片 token），用于判断生成期间用户是否改动过草稿。 */
	rawDraft: string;
	/** 随草稿一起传给视觉模型的图片字节。 */
	images: readonly PluginAiImageInput[];
	/** 原草稿里出现过的行内图片 token，写回时补回，避免改写丢图。 */
	preservedImageTokens: readonly string[];
	/** 点按钮那一刻的对话摘录：挑方向要花时间，期间对话可能又往前走了，以用户点击时看到的为准。 */
	conversation: string | null;
	abort: AbortController | null;
}

// 与 runtime 同理挂在 globalThis：按钮（宿主探针里）与舞台（全局浮层里）要看到同一份状态。
const KEY = "__vettaPromptOptimizerFlow__";
interface FlowStore {
	state: FlowState;
	context: FlowContext | null;
	preparing: boolean;
	listeners: Set<() => void>;
}
function store(): FlowStore {
	const g = globalThis as Record<string, unknown>;
	g[KEY] ??= { state: IDLE, context: null, preparing: false, listeners: new Set() } satisfies FlowStore;
	return g[KEY] as FlowStore;
}

function setState(next: FlowState): void {
	const s = store();
	s.state = next;
	for (const listener of s.listeners) listener();
}

export function getFlowState(): FlowState {
	return store().state;
}

function subscribe(listener: () => void): () => void {
	const { listeners } = store();
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function useFlowState(): FlowState {
	return useSyncExternalStore(subscribe, getFlowState, getFlowState);
}

/** 点输入框按钮：读草稿与附图，按设置进入挑选方向或直接生成。 */
export async function startOptimize(draftApi: PluginComposerDraftApi): Promise<void> {
	const s = store();
	if (s.state.phase !== "idle" || s.preparing) return;
	s.preparing = true;
	try {
		const rawDraft = draftApi.read();
		const [draftImages, settings] = await Promise.all([
			draftApi.readImages ? draftApi.readImages() : Promise.resolve([]),
			loadSettings(),
		]);
		if (s.state.phase !== "idle") return;
		const { text: draft, preservedTokens } = extractInlineImageTokens(rawDraft, draftImages);
		if (draft.trim() === "" && draftImages.length === 0) {
			runtime().notify({ message: runtime().i18n.t("notice.emptyDraft"), variant: "info" });
			return;
		}
		const images: PluginAiImageInput[] = draftImages.map(({ data, mimeType }) => ({ data, mimeType }));
		// 多取一倍：没有文字的助手消息（只调了工具）和压缩摘要会被滤掉。
		const conversation = settings.useConversation
			? conversationExcerpt(runtime().recentMessages(CONVERSATION_MESSAGE_LIMIT * 2))
			: null;

		if (settings.mode === "options") {
			const presets = usablePresets(settings);
			if (presets.length === 0) {
				runtime().notify({ message: runtime().i18n.t("notice.noPresets"), variant: "info" });
				return;
			}
			s.context = {
				draftApi,
				settings,
				rawDraft,
				images,
				preservedImageTokens: preservedTokens,
				conversation,
				abort: null,
			};
			setState({ phase: "choosing", draft, imageCount: images.length, presets, selected: presets[0].id });
			return;
		}
		s.context = {
			draftApi,
			settings,
			rawDraft,
			images,
			preservedImageTokens: preservedTokens,
			conversation,
			abort: null,
		};
		void generate(draft, settings.guidance);
	} finally {
		s.preparing = false;
	}
}

export function selectPreset(id: string): void {
	const state = store().state;
	if (state.phase === "choosing" && state.presets.some((preset) => preset.id === id)) setState({ ...state, selected: id });
}

/** 舞台上点「优化」：用所选方向生成。 */
export function confirmPreset(): void {
	const state = store().state;
	if (state.phase !== "choosing") return;
	const preset = state.presets.find((entry) => entry.id === state.selected);
	if (preset) void generate(state.draft, preset.instruction);
}

export function selectCandidate(index: number): void {
	const state = store().state;
	if (state.phase === "results" && state.candidates[index]?.status === "done") setState({ ...state, selected: index });
}

/** 舞台上点「使用」：把选中的候选写回输入框。 */
export function confirmCandidate(): void {
	const state = store().state;
	if (state.phase !== "results" || state.selected === null) return;
	const candidate = state.candidates[state.selected];
	if (candidate?.status === "done") apply(candidate.text);
}

/** 关掉舞台或放弃：停掉还在跑的请求，草稿原样保留。 */
export function cancelOptimize(): void {
	store().context?.abort?.abort();
	store().context = null;
	setState(IDLE);
}

/** 从按钮提示卡或舞台去设置页：先收起舞台、停掉生成，草稿不动。 */
export function openSettings(): void {
	cancelOptimize();
	runtime().openSettings();
}

function apply(text: string): void {
	const context = store().context;
	if (context) {
		context.draftApi.replace(restoreInlineImageTokens(text, context.preservedImageTokens));
	}
	store().context = null;
	setState(IDLE);
}

function updateCandidates(abort: AbortController, update: (candidates: readonly Candidate[]) => Candidate[]): void {
	const state = store().state;
	// 已经取消或换了一轮：迟到的流式片段丢掉。
	if (store().context?.abort !== abort || state.phase !== "results") return;
	setState({ ...state, candidates: update(state.candidates) });
}

async function generate(draft: string, instruction: string): Promise<void> {
	const context = store().context;
	if (!context) return;
	const { settings, conversation, images } = context;
	const count = settings.resultCount;
	const abort = new AbortController();
	context.abort = abort;
	const staged = count > 1;
	setState({
		phase: "results",
		draft,
		imageCount: images.length,
		staged,
		candidates: Array.from({ length: count }, () => ({ text: "", status: "streaming" as const })),
		selected: null,
	});

	let outcomes: CandidateOutcome[];
	try {
		outcomes = await runOptimize({
			ai: runtime().ai,
			draft,
			images,
			instruction,
			conversation,
			modelKey: settings.modelKey,
			count,
			signal: abort.signal,
			onText: (index, text) =>
				updateCandidates(abort, (candidates) =>
					candidates.map((candidate, at) => (at === index ? { ...candidate, text } : candidate)),
				),
		});
	} catch {
		return; // 只有取消会走到这里，状态已由 cancelOptimize 收拾好。
	}
	if (context.abort !== abort) return;

	const candidates = outcomes.map<Candidate>((outcome) =>
		outcome.ok ? { text: outcome.text, status: "done" } : { text: "", status: "failed" },
	);
	const firstDone = candidates.findIndex((candidate) => candidate.status === "done");
	if (firstDone < 0) {
		const failure = outcomes.find((outcome): outcome is Extract<CandidateOutcome, { ok: false }> => !outcome.ok);
		const messageKey = isVisionUnsupportedError(failure?.error) ? "notice.visionUnsupported" : "notice.failed";
		runtime().notify({ message: runtime().i18n.t(messageKey), variant: "error", error: failure?.error });
		cancelOptimize();
		return;
	}
	// 生成期间用户又改了草稿：不覆盖，改为在舞台上给出结果让用户自己决定。
	const changed = context.draftApi.read() !== context.rawDraft;
	if (!staged && !changed) {
		apply(candidates[firstDone].text);
		return;
	}
	setState({ phase: "results", draft, imageCount: images.length, staged: true, candidates, selected: firstDone });
}
