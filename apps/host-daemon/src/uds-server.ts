/**
 * 本机 UDS：im-gateway 与 hostd 之间唯一的会话通道。
 * 双因子：目录 0700 + SO_PEERCRED 校验对端 PID 在册 + stdin 下发的 256-bit Token。
 * 这里只做「本地传输放行」，不构成审批授权：裁决仍走控制面白名单校验。
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";

/** Windows 不支持普通文件系统路径作为 Unix socket，需映射为命名管道，POSIX 保持原路径。 */
export function resolveIpcEndpoint(socketPath: string): string {
	if (process.platform !== "win32") return socketPath;
	if (socketPath.startsWith("\\\\.\\pipe\\")) return socketPath;
	const hash = createHash("sha256").update(socketPath).digest("hex").slice(0, 24);
	return `\\\\.\\pipe\\vetta-hostd-${hash}`;
}

export interface UdsServerOptions {
	readonly socketPath: string;
	/** 在册的 im-gateway 子进程 PID；SO_PEERCRED 读到不在册即断。 */
	readonly isKnownPeerPid: (pid: number) => boolean;
	readonly token: string;
	readonly onCommand: (cmd: Record<string, unknown>, write: (frame: unknown) => void) => Promise<void> | void;
	/** Linux 下读取对端 PID；非 Linux 返回 undefined（此时仅靠 Token 与目录权限）。 */
	readonly peerPidOf?: (socket: Socket) => number | undefined;
}

export function tokenMatches(expected: string, candidate: unknown): boolean {
	if (typeof candidate !== "string") return false;
	const a = createHash("sha256").update(candidate).digest();
	const b = createHash("sha256").update(expected).digest();
	return timingSafeEqual(a, b);
}

export class UdsServer {
	private server: Server | undefined;
	private readonly authenticated = new Set<Socket>();

	constructor(private readonly options: UdsServerOptions) {}

	async listen(): Promise<void> {
		const endpoint = resolveIpcEndpoint(this.options.socketPath);
		const isNamedPipe = endpoint.startsWith("\\\\.\\pipe\\");
		if (!isNamedPipe) {
			mkdirSync(dirname(endpoint), { recursive: true, mode: 0o700 });
			rmSync(endpoint, { force: true });
		}
		const srv = createServer((socket) => {
			void this.handleConnection(socket);
		});
		this.server = srv;
		await new Promise<void>((resolve, reject) => {
			srv.once("error", reject);
			srv.listen(endpoint, () => {
				srv.off("error", reject);
				resolve();
			});
		});
		// 0600：同机其他用户连目录都进不来（Windows 命名管道无 POSIX chmod）。
		if (!isNamedPipe) chmodSync(endpoint, 0o600);
	}

	async close(): Promise<void> {
		for (const socket of this.authenticated) socket.destroy();
		this.authenticated.clear();
		await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
		const endpoint = resolveIpcEndpoint(this.options.socketPath);
		if (!endpoint.startsWith("\\\\.\\pipe\\")) rmSync(endpoint, { force: true });
	}

	private async handleConnection(socket: Socket): Promise<void> {
		// SO_PEERCRED：只有 hostd 自己拉起的 im-gateway 进程允许接入。
		const pid = this.options.peerPidOf?.(socket);
		if (pid !== undefined && !this.options.isKnownPeerPid(pid)) {
			socket.destroy();
			return;
		}

		const write = (frame: unknown): void => {
			if (!socket.destroyed) socket.write(`${JSON.stringify(frame)}\n`);
		};

		let buffer = "";
		socket.on("data", (chunk: Buffer) => {
			buffer += chunk.toString("utf8");
			let index = buffer.indexOf("\n");
			while (index >= 0) {
				const line = buffer.slice(0, index).trim();
				buffer = buffer.slice(index + 1);
				index = buffer.indexOf("\n");
				if (!line) continue;
				void this.dispatchLine(socket, line, write);
			}
		});
		socket.on("close", () => this.authenticated.delete(socket));
		socket.on("error", () => socket.destroy());
	}

	private async dispatchLine(socket: Socket, line: string, write: (frame: unknown) => void): Promise<void> {
		let cmd: Record<string, unknown>;
		try {
			cmd = JSON.parse(line) as Record<string, unknown>;
		} catch {
			write({ type: "response", command: "parse", success: false, error: "invalid json" });
			return;
		}

		if (cmd.type === "uds_open") {
			if (!tokenMatches(this.options.token, cmd.token)) {
				write({
					id: cmd.id,
					type: "response",
					command: "uds_open",
					success: false,
					error: "unauthorized uds token",
					errorCode: "invalid_request",
				});
				socket.end();
				return;
			}
			this.authenticated.add(socket);
			write({ id: cmd.id, type: "response", command: "uds_open", success: true, data: {} });
			return;
		}

		if (!this.authenticated.has(socket)) {
			write({ id: cmd.id, type: "response", command: String(cmd.type), success: false, error: "not authenticated" });
			socket.end();
			return;
		}

		await this.options.onCommand(cmd, write);
	}
}
