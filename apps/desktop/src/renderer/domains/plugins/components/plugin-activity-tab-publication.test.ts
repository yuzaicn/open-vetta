// @vitest-environment jsdom

import { ActivityPanelContextProvider } from "@domains/activity-panel/registry/context";
import { resolveActivityTabs } from "@domains/activity-panel/registry/resolve-activity-tabs";
import type { ActivityTabMeta } from "@domains/activity-panel/registry/types";
import { toPluginDefinition } from "@domains/activity-panel/registry/useActivityTabDefinitions";
import type { InstalledPlugin } from "@preload/api";
import { createActivityWorkspace } from "@shared/workspace/activity-workspace";
import { renderHook } from "@testing-library/react";
import type { PluginPermission } from "@vetta-org/plugin-sdk";
import { createElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LoadedPlugin } from "../runtime/plugin-loader";
import { PluginLocalContributions } from "../runtime/plugin-local-contributions";
import { createPluginUiApi } from "../runtime/plugin-ui-context";
import { publishActivityTabs } from "./plugin-activity-tab-publication";

const PLUGIN_ID = "demo-plugin";
const TAB_KEY = "demo-plugin:canvas";
const TAB_ID = `plugin:${TAB_KEY}`;

function createUi() {
	return createPluginUiApi({
		plugin: {
			id: PLUGIN_ID,
			name: "Demo",
			permissions: ["ui.slot.activity-tab"] as PluginPermission[],
			grantedPermissions: ["ui.slot.activity-tab"] as PluginPermission[],
		} as unknown as InstalledPlugin,
		contributions,
		onChanged: () => {},
		disposers: [],
		agentContributions: { handlers: [] } as never,
		capabilitySessionId: "session-1",
	});
}

let contributions: PluginLocalContributions;

/** 走完注册的真实产物：插件运行时登记过的贡献列表。 */
function loadedPlugin(): LoadedPlugin {
	return {
		id: PLUGIN_ID,
		name: "Demo",
		version: "1.0.0",
		defaultLocale: "zh",
		locales: {},
		slots: [],
		abilityDetailSlots: [],
		filePreviews: [],
		fileExplorerContextMenuActions: [],
		fileExplorerToolbarActions: [],
		fileExplorerDecorationProviders: [],
		fileIconThemes: [],
		activityTabs: contributions.activityTabs,
		bottomPanels: [],
		inputActions: [],
		newSessionContexts: [],
		headerActions: [],
		composerActions: [],
		cardRenderers: [],
		toolCallSlots: [],
		turnCards: [],
		workspaceViews: [],
		dispose: async () => {},
	};
}

describe("插件活动面板 order 与 useMeta 全链路透传", () => {
	beforeEach(() => {
		vi.spyOn(console, "debug").mockImplementation(() => undefined);
		vi.spyOn(console, "info").mockImplementation(() => undefined);
		contributions = new PluginLocalContributions();
	});

	it("注册的 order 与 useMeta 经桥接同步后仍生效：order 保序、pinned 不可移除且不受隐藏记录影响", () => {
		createUi().registerActivityTab({
			id: "canvas",
			label: "Canvas",
			order: 10,
			// 插件只想在项目里出现：声明 initiallyVisible:false + pinned 也照样在栏上。
			initiallyVisible: false,
			component: () => null,
			useMeta: () => ({ pinned: true }),
		});

		const [published] = publishActivityTabs([loadedPlugin()]);
		expect(published).toMatchObject({ tabId: "canvas", order: 10 });
		expect(published?.useMeta).toBeTypeOf("function");

		const definition = toPluginDefinition(published!, (_pluginId, text) => text);
		const wrapper = ({ children }: { children: ReactNode }) =>
			createElement(ActivityPanelContextProvider, {
				value: { workspace: createActivityWorkspace("/repo", "/repo"), knowledgeHistory: false },
				children,
			});
		const { result } = renderHook(() => ({ meta: definition.useMeta() }), { wrapper });

		const resolved = resolveActivityTabs({
			definitions: [definition],
			metaById: new Map<string, ActivityTabMeta | null>([[TAB_ID, result.current.meta]]),
			// 显式下栏记录 + 内置隐藏记录都不该把 pinned 卡挤出栏。
			tabVisibilityRecords: [`-${TAB_KEY}`],
			hiddenKeys: [TAB_ID],
			tabOrder: [],
		});

		expect(definition.order).toBe(10);
		expect(resolved.candidates[0]?.removable).toBe(false);
		expect(resolved.onBar.map((tab) => tab.id)).toEqual([TAB_ID]);
		expect(resolved.availablePlugins).toEqual([]);
	});

	it("未声明 order 的卡仍退回 100，不因桥接多带字段而改变默认值", () => {
		createUi().registerActivityTab({ id: "panel", label: "Panel", component: () => null });
		const [published] = publishActivityTabs([loadedPlugin()]);
		expect(published?.order).toBeUndefined();
		expect(toPluginDefinition(published!, (_pluginId, text) => text).order).toBe(100);
	});

	it("order 传入非有限数字时注册即失败", () => {
		expect(() =>
			createUi().registerActivityTab({
				id: "bad",
				label: "Bad",
				order: Number.NaN,
				component: () => null,
			}),
		).toThrow("Activity tab order must be a finite number");
	});
});
