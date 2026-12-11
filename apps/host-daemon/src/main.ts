#!/usr/bin/env node
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { loadConfig, startHostDaemon } from "./hostd.js";
import { resolveIpcEndpoint } from "./uds-server.js";

/** 经 SSH stdin 读入设备公钥 PEM，向本地 0600 admin.sock 申请一次性 bootstrapNonce（不进 argv/文件）。 */
async function runPairNonceCommand(): Promise<void> {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
	const publicKeyPem = Buffer.concat(chunks).toString("utf8").trim();
	if (!publicKeyPem.includes("BEGIN PUBLIC KEY")) {
		console.error("vetta-hostd pair-nonce: expected Ed25519 SPKI PEM on stdin");
		process.exit(2);
	}
	const udsPath = process.env.VETTA_HOSTD_UDS ?? "/run/vetta-hostd/runtime.sock";
	const adminSocket = resolveIpcEndpoint(process.env.VETTA_HOSTD_ADMIN_SOCK ?? join(dirname(udsPath), "admin.sock"));
	const response = await new Promise<{ ok: boolean; nonce?: string; error?: string }>((resolve, reject) => {
		const sock = connect(adminSocket);
		let buf = "";
		sock.on("connect", () => sock.write(`${JSON.stringify({ type: "register_nonce", publicKeyPem })}\n`));
		sock.on("data", (d) => {
			buf += d.toString("utf8");
			const nl = buf.indexOf("\n");
			if (nl >= 0) {
				sock.end();
				resolve(JSON.parse(buf.slice(0, nl)) as { ok: boolean; nonce?: string; error?: string });
			}
		});
		sock.on("error", reject);
	});
	if (!response.ok || !response.nonce) {
		console.error(`vetta-hostd pair-nonce: ${response.error ?? "failed"}`);
		process.exit(1);
	}
	process.stdout.write(`${response.nonce}\n`);
}

async function main(): Promise<void> {
	if (process.argv[2] === "pair-nonce") {
		await runPairNonceCommand();
		return;
	}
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
