/**
 * 加固执行驱动。上游 linux-bubblewrap.ts 把整个 /etc 只读挂载且不隔离网络命名空间，
 * 且 macOS 默认 (allow file-read*)；这里不修改上游沙箱文件，而是为 hostd 自建一份严格参数。
 *
 * 实测依据（PoC 1）：--unshare-net 后回环 127.0.0.1、本机 Tailscale IP、UDS、
 * 邻 Agent 目录、hostd 密钥目录全部不可达；未加时全部可达。
 */
import { type SpawnOptions, spawn } from "node:child_process";

export interface BwrapSandboxRequest {
	readonly cwd: string;
	readonly command: string;
	readonly deniedPaths: readonly string[];
	readonly allowNetwork: boolean;
	readonly env: Readonly<Record<string, string>>;
}

/** 只放行最小环境变量；密钥永不通过 env 传递。 */
const ENV_ALLOWLIST = ["PATH", "LANG", "LC_ALL", "TZ", "TERM", "HOME", "TMPDIR"];

export function buildHardenedBwrapArgs(request: BwrapSandboxRequest): string[] {
	const args = [
		"--die-with-parent",
		"--new-session",
		"--unshare-pid",
		"--unshare-ipc",
		"--unshare-uts",
		"--unshare-cgroup-try",
	];

	// 网络默认关闭；仅当 Agent 显式声明 outbound_only 时放行。
	if (!request.allowNetwork) args.push("--unshare-net");

	// /etc 只读挂载无法逐文件排除，所以密钥绝不能落 /etc（PoC 1 实测）。
	for (const root of ["/usr", "/bin", "/sbin", "/lib", "/lib64"]) {
		args.push("--ro-bind-try", root, root);
	}
	args.push("--ro-bind-try", "/etc", "/etc");

	// 敏感目录显式遮蔽：hostd 状态、凭据、UDS、以及邻 Agent 目录。
	for (const p of request.deniedPaths) {
		args.push("--tmpfs", p);
	}

	args.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp");
	args.push("--bind", request.cwd, request.cwd);
	args.push("--chdir", request.cwd);
	args.push("--clearenv");
	for (const key of ENV_ALLOWLIST) {
		const value = request.env[key];
		if (typeof value === "string" && value.length > 0) args.push("--setenv", key, value);
	}
	args.push("--", "/bin/sh", "-lc", request.command);
	return args;
}

export interface SandboxRunResult {
	readonly code: number | null;
	readonly stdout: string;
	readonly stderr: string;
	readonly timedOut: boolean;
	readonly aborted: boolean;
}

/** 在沙箱内跑一条命令；超时或 AbortSignal 触发即 SIGKILL 整个进程组，不留孤儿进程。 */
export async function runInHardenedSandbox(
	request: BwrapSandboxRequest,
	options: {
		readonly bwrapPath?: string;
		readonly timeoutMs: number;
		readonly maxOutputBytes?: number;
		readonly signal?: AbortSignal;
	},
): Promise<SandboxRunResult> {
	if (options.signal?.aborted) {
		return { code: null, stdout: "", stderr: "aborted before spawn", timedOut: false, aborted: true };
	}
	const limit = options.maxOutputBytes ?? 1024 * 1024;
	const args = buildHardenedBwrapArgs(request);
	return await new Promise<SandboxRunResult>((resolve) => {
		const spawnOptions: SpawnOptions = {
			env: {},
			stdio: ["ignore", "pipe", "pipe"],
			detached: true,
		};
		const child = spawn(options.bwrapPath ?? "bwrap", args, spawnOptions);
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		let aborted = false;

		const killGroup = () => {
			try {
				if (child.pid) process.kill(-child.pid, "SIGKILL");
			} catch {
				child.kill("SIGKILL");
			}
		};

		const timer = setTimeout(() => {
			timedOut = true;
			killGroup();
		}, options.timeoutMs);

		const onAbort = () => {
			aborted = true;
			killGroup();
		};
		options.signal?.addEventListener("abort", onAbort, { once: true });

		const cleanup = () => {
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
		};

		child.stdout?.on("data", (chunk: Buffer) => {
			if (stdout.length < limit) stdout += chunk.toString("utf8");
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			if (stderr.length < limit) stderr += chunk.toString("utf8");
		});
		child.once("error", (error) => {
			cleanup();
			resolve({ code: null, stdout, stderr: `${stderr}\n${String(error)}`, timedOut, aborted });
		});
		child.once("close", (code) => {
			cleanup();
			resolve({ code, stdout, stderr, timedOut, aborted });
		});
	});
}

/** 分隔敏感路径：hostd 自身状态与所有 Agent 目录互不可见。 */
export function defaultDeniedPaths(hostStateDir: string, agentDirs: readonly string[]): string[] {
	const denied = new Set<string>([hostStateDir, `${hostStateDir}/secrets`, "/run/vetta-hostd"]);
	for (const dir of agentDirs) denied.add(dir);
	return [...denied].filter((p) => p.startsWith("/"));
}
