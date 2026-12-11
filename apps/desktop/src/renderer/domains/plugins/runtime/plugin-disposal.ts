import type { LoadedPlugin } from "./plugin-local-contributions";
import { logPluginRuntimeError } from "./plugin-runtime-log";

export async function disposePlugins(plugins: readonly LoadedPlugin[], reason: string): Promise<void> {
	const immediate = reason === "host-unmounted" || reason === "host-unmounted-before-publish";
	await Promise.all(
		plugins.map(async (plugin) => {
			try {
				await plugin.dispose(immediate ? { immediate: true } : undefined);
			} catch (error) {
				logPluginRuntimeError(
					"plugin disposal failed",
					{
						pluginId: plugin.id,
						pluginVersion: plugin.version,
						stage: "dispose",
						reason,
					},
					error,
				);
			}
		}),
	);
}
