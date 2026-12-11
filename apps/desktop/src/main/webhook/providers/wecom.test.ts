import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebhookEndpointPublic, WebhookEndpointSecret } from "../types.js";
import { wecomProvider } from "./wecom.js";

const BASE_PUBLIC: WebhookEndpointPublic = {
	id: "ep-wecom-1",
	kind: "wecom",
	name: "WeCom Ops",
	enabled: true,
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-01T00:00:00.000Z",
};

const VALID_URL = "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=693a91f6-7xxx-4bc4-97a0-0ec2sifa5aaa";

const BASE_SECRET: WebhookEndpointSecret = {
	webhookUrl: VALID_URL,
};

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("wecomProvider.validateUrl", () => {
	it("accepts official WeCom webhook URL with non-empty key", () => {
		expect(wecomProvider.validateUrl(VALID_URL)).toBeNull();
		expect(wecomProvider.validateUrl(`  ${VALID_URL}  `)).toBeNull();
	});

	it("rejects empty, non-https, non-official host, wrong path, or missing key", () => {
		expect(wecomProvider.validateUrl("")).toBeTruthy();
		expect(wecomProvider.validateUrl("http://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc")).toBeTruthy();
		expect(wecomProvider.validateUrl("https://proxy.example.com/cgi-bin/webhook/send?key=abc")).toBeTruthy();
		expect(wecomProvider.validateUrl("https://qyapi.weixin.qq.com/cgi-bin/other?key=abc")).toBeTruthy();
		expect(wecomProvider.validateUrl("https://qyapi.weixin.qq.com/cgi-bin/webhook/send")).toBeTruthy();
		expect(wecomProvider.validateUrl("https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=")).toBeTruthy();
		expect(wecomProvider.validateUrl("https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=%20%20")).toBeTruthy();
	});
});

describe("wecomProvider.send", () => {
	it("returns validation error without calling fetch when URL is invalid", async () => {
		const requests: Array<{ url: string; init?: RequestInit }> = [];
		vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
			requests.push({ url, init });
			return new Response(JSON.stringify({ errcode: 0, errmsg: "ok" }), { status: 200 });
		});

		const result = await wecomProvider.send(BASE_PUBLIC, { webhookUrl: "https://example.com/hook" }, { text: "hi" });

		expect(result.ok).toBe(false);
		expect(result.error).toBeTruthy();
		expect(requests).toHaveLength(0);
	});

	it("sends markdown payload with title and level prefix", async () => {
		const requests: Array<{ url: string; init?: RequestInit }> = [];
		vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
			requests.push({ url, init });
			return new Response(JSON.stringify({ errcode: 0, errmsg: "ok" }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		});

		const result = await wecomProvider.send(BASE_PUBLIC, BASE_SECRET, {
			title: "构建完成",
			text: "**耗时**: 12s",
			level: "success",
		});

		expect(result).toEqual({ ok: true });
		expect(requests).toHaveLength(1);
		const [{ url, init }] = requests;
		expect(url).toBe(VALID_URL);
		expect(init?.method).toBe("POST");
		const body = JSON.parse(String(init?.body)) as { msgtype: string; markdown: { content: string } };
		expect(body).toEqual({
			msgtype: "markdown",
			markdown: {
				content: "### ✅ 构建完成\n\n**耗时**: 12s",
			},
		});
	});

	it("sends plain markdown text when neither title nor level is provided", async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValue(new Response(JSON.stringify({ errcode: 0, errmsg: "ok" }), { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);

		const result = await wecomProvider.send(BASE_PUBLIC, BASE_SECRET, { text: "hello **wecom**" });
		expect(result).toEqual({ ok: true });

		const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		const body = JSON.parse(String(init.body)) as { msgtype: string; markdown: { content: string } };
		expect(body.markdown.content).toBe("hello **wecom**");
	});

	it("truncates markdown content safely within 4096 UTF-8 bytes without splitting surrogate pairs", async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValue(new Response(JSON.stringify({ errcode: 0, errmsg: "ok" }), { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);

		const longText = "中🚀".repeat(1000); // 7 bytes per repeat -> 7000 bytes
		const result = await wecomProvider.send(BASE_PUBLIC, BASE_SECRET, { title: "超长报告", text: longText });

		expect(result).toEqual({ ok: true });
		const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		const body = JSON.parse(String(init.body)) as { markdown: { content: string } };
		const byteLen = Buffer.byteLength(body.markdown.content, "utf-8");
		expect(byteLen).toBeLessThanOrEqual(4096);
		expect(body.markdown.content.endsWith("\n...(已截断)")).toBe(true);
		// Ensure valid UTF-16 (no lone surrogate).
		expect(Buffer.from(body.markdown.content, "utf-8").toString("utf-8")).toBe(body.markdown.content);
	});

	it("reports WeCom API errcode, HTTP errors, parse errors, and timeout", async () => {
		vi.stubGlobal(
			"fetch",
			vi
				.fn()
				.mockResolvedValue(
					new Response(JSON.stringify({ errcode: 93000, errmsg: "invalid webhook url" }), { status: 200 }),
				),
		);
		expect(await wecomProvider.send(BASE_PUBLIC, BASE_SECRET, { text: "hi" })).toEqual({
			ok: false,
			error: "invalid webhook url",
		});

		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValue(new Response("bad gateway", { status: 502, statusText: "Bad Gateway" })),
		);
		expect(await wecomProvider.send(BASE_PUBLIC, BASE_SECRET, { text: "hi" })).toEqual({
			ok: false,
			error: "HTTP 502 Bad Gateway",
		});

		vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("not json", { status: 200 })));
		expect(await wecomProvider.send(BASE_PUBLIC, BASE_SECRET, { text: "hi" })).toEqual({
			ok: false,
			error: "Response parse failed",
		});

		const abortErr = new Error("aborted");
		abortErr.name = "AbortError";
		vi.stubGlobal("fetch", vi.fn().mockRejectedValue(abortErr));
		expect(await wecomProvider.send(BASE_PUBLIC, BASE_SECRET, { text: "hi" })).toEqual({
			ok: false,
			error: "Request timeout (30s)",
		});
	});
});
