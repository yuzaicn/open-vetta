// @vitest-environment jsdom
import { Provider, createStore } from "jotai";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import type * as ThemeChat from "@vetta-org/theme-ui/chat";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("react-i18next", () => ({
	useTranslation: () => ({
		t: (key: string, values?: Record<string, unknown>) => {
			if (key === "messageList.retryIndicator") return `正在重新连接（${values?.attempt}/${values?.maxAttempts}）`;
			if (key === "messageList.modelImageInputUnsupported") return `${values?.model} 实际不支持图片输入`;
			if (key === "messageList.sessionRecoveryRequired") return "需恢复会话";
			if (key === "messageList.recoverSession") return "恢复会话";
			if (key === "messageList.sessionRecovering") return "正在恢复…";
			if (key === "messageList.sessionRecoveryFailed") return `恢复失败：${values?.error}`;
			if (key === "messageList.dismissNotice") return "关闭提示";
			if (key === "messageList.retryReason") return `上次请求失败：${values?.reason}`;
			if (key === "messageList.errorBlock.kinds.server.title") return "服务暂时出了点问题";
			if (key === "messageList.errorBlock.kinds.unknown.title") return "请求没有成功";
			return key;
		},
	}),
}));

vi.mock("@vetta-org/theme-ui/chat", async (importOriginal) => ({
	...(await importOriginal<typeof ThemeChat>()),
	MessageListFooter: {
		Root: ({ children }: { children: ReactNode }) => <div>{children}</div>,
		Presence: ({ children }: { children: ReactNode }) => <>{children}</>,
		Pending: ({ label }: { label: string }) => <span>{label}</span>,
		Compacting: ({ label }: { label: string }) => <span>{label}</span>,
		Retry: ({ detail, label }: { detail?: string; label: string }) => (
			<div>
				<span>{label}</span>
				{detail ? <span>{detail}</span> : null}
			</div>
		),
		Notice: ({
			actionDisabled,
			actionLabel,
			dismissLabel,
			label,
			onAction,
			onDismiss,
		}: {
			actionDisabled?: boolean;
			actionLabel?: string;
			dismissLabel?: string;
			label: string;
			onAction?: () => void;
			onDismiss?: () => void;
		}) => (
			<div>
				<span>{label}</span>
				{actionLabel && onAction ? (
					<button type="button" disabled={actionDisabled} onClick={onAction}>
						{actionLabel}
					</button>
				) : null}
				{dismissLabel && onDismiss ? (
					<button type="button" onClick={onDismiss}>
						{dismissLabel}
					</button>
				) : null}
			</div>
		),
		Waiting: ({ children }: { children: ReactNode }) => <div>{children}</div>,
	},
}));
vi.mock("../../plugins/components/PluginTurnCardHost", () => ({ PluginTurnCardHost: () => null }));
vi.mock("../components/message-list/AssistantMessage", () => ({ StreamingIndicator: () => null }));
vi.mock("./WorkflowFooterItems", () => ({ WorkflowFooterItems: () => null }));

import {
	activeSessionAtom,
	type ActiveSession,
	modelImageInputNoticeBySessionAtom,
	retryProgressAtom,
	sessionRecoveryRequiredBySessionAtom,
} from "@shared/store/atoms";
import { MessageListFooter } from "./MessageListFooter";

describe("MessageListFooter retry progress", () => {
	const store = createStore();

	beforeEach(() => store.set(retryProgressAtom, null));

	it("shows the reconnect attempt and a user-friendly reason", () => {
		store.set(retryProgressAtom, {
			attempt: 1,
			maxAttempts: 3,
			errorMessage: "503 service unavailable",
		});

		render(
			<Provider store={store}>
				<MessageListFooter isCompacting={false} waiting />
			</Provider>,
		);

		expect(screen.getByText("正在重新连接（1/3）")).toBeTruthy();
		expect(screen.getByText("上次请求失败：服务暂时出了点问题")).toBeTruthy();
	});

	it("does not misclassify a runtime error with 5xx-like numbers as a server outage", () => {
		store.set(retryProgressAtom, {
			attempt: 1,
			maxAttempts: 3,
			errorMessage: "Conversation 2acf2cb5-26d0-442d-842a-69f49fe59a82 is at version 522, expected 521",
			details: { code: "conversation_version_conflict", origin: "runtime" },
		});

		render(
			<Provider store={store}>
				<MessageListFooter isCompacting={false} waiting />
			</Provider>,
		);

		expect(screen.getByText("正在重新连接（1/3）")).toBeTruthy();
		expect(screen.getByText("上次请求失败：请求没有成功")).toBeTruthy();
	});

	it("shows session startup status in the message list footer", () => {
		render(
			<Provider store={store}>
				<MessageListFooter isCompacting={false} pendingLabel="正在启动会话" waiting={false} />
			</Provider>,
		);

		expect(screen.getByText("正在启动会话")).toBeTruthy();
	});
});

describe("MessageListFooter model image input notice", () => {
	const store = createStore();
	const session = (runtimeId: string) => ({ runtimeId }) as ActiveSession;

	beforeEach(() => {
		store.set(modelImageInputNoticeBySessionAtom, {
			"runtime-1": { provider: "private-llm", modelId: "small-vl" },
		});
		store.set(activeSessionAtom, session("runtime-1"));
	});

	const renderFooter = () =>
		render(
			<Provider store={store}>
				<MessageListFooter isCompacting={false} waiting={false} />
			</Provider>,
		);

	it("shows the notice for the current session and dismisses it", () => {
		renderFooter();

		expect(screen.getByText("small-vl 实际不支持图片输入")).toBeTruthy();
		fireEvent.click(screen.getByText("关闭提示"));

		expect(screen.queryByText("small-vl 实际不支持图片输入")).toBeNull();
		expect(store.get(modelImageInputNoticeBySessionAtom)).toEqual({});
	});

	it("does not show another session's notice", () => {
		store.set(activeSessionAtom, session("runtime-2"));

		renderFooter();

		expect(screen.queryByText("small-vl 实际不支持图片输入")).toBeNull();
	});
});

describe("MessageListFooter session recovery notice", () => {
	const store = createStore();
	const session = (runtimeId: string) => ({ runtimeId }) as ActiveSession;

	beforeEach(() => {
		store.set(modelImageInputNoticeBySessionAtom, {});
		store.set(sessionRecoveryRequiredBySessionAtom, { "runtime-1": true });
		store.set(activeSessionAtom, session("runtime-1"));
	});

	it("invokes vetta.session.recover and clears the banner on success", async () => {
		const recoveredIds: string[] = [];
		const reloadedHistoryIds: string[] = [];
		(window as unknown as { vetta: unknown }).vetta = {
			session: {
				recover: async (id: string) => {
					recoveredIds.push(id);
					return { sessionId: id, recoveryRequired: false };
				},
				getFullHistory: async (id: string) => {
					reloadedHistoryIds.push(id);
					return [];
				},
			},
		};

		render(
			<Provider store={store}>
				<MessageListFooter isCompacting={false} waiting={false} />
			</Provider>,
		);

		expect(screen.getByText("需恢复会话")).toBeTruthy();
		fireEvent.click(screen.getByText("恢复会话"));

		await waitFor(() => expect(screen.queryByText("需恢复会话")).toBeNull());
		expect(recoveredIds).toEqual(["runtime-1"]);
		expect(reloadedHistoryIds).toEqual(["runtime-1"]);
		expect(store.get(sessionRecoveryRequiredBySessionAtom)).toEqual({});
	});

	it("ignores stale recovery rejection after switching to another session", async () => {
		let rejectRecover!: (error: Error) => void;
		const recover = vi.fn(
			() =>
				new Promise<never>((_resolve, reject) => {
					rejectRecover = reject;
				}),
		);
		(window as unknown as { vetta: unknown }).vetta = {
			session: { recover, getFullHistory: vi.fn() },
		};
		store.set(sessionRecoveryRequiredBySessionAtom, { "runtime-1": true, "runtime-2": true });

		const { rerender } = render(
			<Provider store={store}>
				<MessageListFooter isCompacting={false} waiting={false} />
			</Provider>,
		);

		fireEvent.click(screen.getByText("恢复会话"));
		store.set(activeSessionAtom, session("runtime-2"));
		rerender(
			<Provider store={store}>
				<MessageListFooter isCompacting={false} waiting={false} />
			</Provider>,
		);

		rejectRecover(new Error("disk busy"));
		await Promise.resolve();
		await Promise.resolve();

		expect(screen.getByText("需恢复会话")).toBeTruthy();
		expect(screen.queryByText("恢复失败：disk busy")).toBeNull();
	});
});
