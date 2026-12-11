import type { RegisteredActivityTab } from "@shared/store/atoms";
import type { LoadedPlugin } from "../runtime/plugin-loader";

/**
 * Publish plugin activity-tab contributions into the host-owned addable pool.
 *
 * Every placement field declared on the contribution has to survive this hop:
 * `order` decides the bar position and `useMeta` is the only way a plugin can
 * report `pinned` per workspace. Dropping either silently degrades the tab to
 * the default order with a close button.
 */
export function publishActivityTabs(plugins: readonly LoadedPlugin[]): RegisteredActivityTab[] {
	return plugins.flatMap((plugin) =>
		plugin.activityTabs.map((tab) => ({
			pluginId: plugin.id,
			pluginName: plugin.name,
			tabId: tab.id,
			label: tab.label,
			icon: tab.icon,
			component: tab.component,
			order: tab.order,
			scope_use: tab.scope_use,
			initiallyVisible: tab.initiallyVisible,
			retention: tab.retention,
			keepAliveWhenAvailable: tab.keepAliveWhenAvailable,
			useMeta: tab.useMeta,
		})),
	);
}
