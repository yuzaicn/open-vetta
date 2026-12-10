#!/usr/bin/env node
import { loadConfig, startHostDaemon } from "./hostd.js";

async function main(): Promise<void> {
	const config = loadConfig();
	const handle = await startHostDaemon(config);
	console.log(
		JSON.stringify({
			ready: true,
			hostId: config.hostId,
			port: config.controlPort,
			uds: config.udsPath,
			pid: process.pid,
		}),
	);

	// UDS Token 只经 stdout 交给 systemd/父进程，随后立即从可观测处移除；不落盘、不进 env。
	process.stdout.write(`UDS_TOKEN_BEGIN ${handle.udsToken}\n`);

	const shutdown = async (signal: string): Promise<void> => {
		console.error(`vetta-hostd: ${signal}, shutting down`);
		await handle.close();
		process.exit(0);
	};
	process.on("SIGTERM", () => void shutdown("SIGTERM"));
	process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((error: unknown) => {
	console.error(`vetta-hostd: fatal ${String(error)}`);
	process.exit(1);
});
