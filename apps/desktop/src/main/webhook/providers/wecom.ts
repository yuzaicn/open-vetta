import type { WebhookEndpointPublic, WebhookEndpointSecret, WebhookMessage, WebhookSendResult } from "../types.js";
import type { WebhookProvider } from "./registry.js";

const WECOM_HOST = "qyapi.weixin.qq.com";
const WECOM_PATH = "/cgi-bin/webhook/send";
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_MARKDOWN_BYTES = 4096;
const TRUNCATE_SUFFIX = "\n...(已截断)";

function levelTag(level?: WebhookMessage["level"]): string {
	switch (level) {
		case "success":
			return "✅ ";
		case "warn":
			return "⚠️ ";
		case "error":
			return "❌ ";
		default:
			return "";
	}
}

function validateWecomUrl(url: string): string | null {
	const trimmed = url.trim();
	if (!trimmed) return "URL cannot be empty";
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return "Invalid URL format";
	}
	if (parsed.protocol !== "https:") {
		return "WeCom webhook URL must use https://";
	}
	if (parsed.hostname !== WECOM_HOST) {
		return `WeCom webhook URL host must be ${WECOM_HOST}`;
	}
	if (parsed.pathname !== WECOM_PATH) {
		return `WeCom webhook URL path must be ${WECOM_PATH}`;
	}
	const key = parsed.searchParams.get("key")?.trim();
	if (!key) {
		return "URL is missing key parameter";
	}
	return null;
}

// WeCom markdown.content hard limit is 4096 UTF-8 bytes; slice by code points to avoid broken UTF-16 surrogates.
function truncateUtf8(content: string, maxBytes: number): string {
	if (Buffer.byteLength(content, "utf-8") <= maxBytes) return content;
	const suffixBytes = Buffer.byteLength(TRUNCATE_SUFFIX, "utf-8");
	const budget = Math.max(0, maxBytes - suffixBytes);
	let used = 0;
	let out = "";
	for (const ch of content) {
		const chBytes = Buffer.byteLength(ch, "utf-8");
		if (used + chBytes > budget) break;
		out += ch;
		used += chBytes;
	}
	return `${out}${TRUNCATE_SUFFIX}`;
}

function buildPayload(message: WebhookMessage): Record<string, unknown> {
	const tag = levelTag(message.level);
	const title = (message.title ?? "").trim();
	const lines: string[] = [];
	if (title) {
		lines.push(`### ${tag}${title}`, "");
	} else if (tag) {
		lines.push(`### ${tag}消息推送`, "");
	}
	lines.push(message.text);

	return {
		msgtype: "markdown",
		markdown: {
			content: truncateUtf8(lines.join("\n"), MAX_MARKDOWN_BYTES),
		},
	};
}

async function sendWecom(
	_pub: WebhookEndpointPublic,
	sec: WebhookEndpointSecret,
	message: WebhookMessage,
): Promise<WebhookSendResult> {
	const urlError = validateWecomUrl(sec.webhookUrl);
	if (urlError) return { ok: false, error: urlError };

	const payload = buildPayload(message);
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
	try {
		const response = await fetch(sec.webhookUrl.trim(), {
			method: "POST",
			signal: controller.signal,
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload),
		});
		if (!response.ok) {
			return { ok: false, error: `HTTP ${response.status} ${response.statusText}` };
		}
		const body = (await response.json().catch(() => null)) as { errcode?: number; errmsg?: string } | null;
		if (!body) return { ok: false, error: "Response parse failed" };
		if (body.errcode === 0) return { ok: true };
		return { ok: false, error: body.errmsg ?? `WeCom returned errcode=${body.errcode}` };
	} catch (err) {
		if ((err as Error).name === "AbortError") return { ok: false, error: "Request timeout (30s)" };
		return { ok: false, error: (err as Error).message };
	} finally {
		clearTimeout(timer);
	}
}

export const wecomProvider: WebhookProvider = {
	kind: "wecom",
	displayName: "WeCom",
	validateUrl: validateWecomUrl,
	send: sendWecom,
};
