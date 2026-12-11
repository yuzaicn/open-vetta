#!/usr/bin/env node
/**
 * CI 门禁：核查本分支相对基准提交所改动的上游文件，严格限制在设计方案 §7.2 允许的触点白名单内。
 * 新增独立目录（packages/host-protocol、packages/host-client、apps/host-daemon、
 * apps/im-gateway/internal/hostclient/remote、apps/desktop/src/{main,renderer/features}/managed-hosts、
 * poc/managed-host、scripts/quality/check-fork-touchpoints.mjs）不计入上游触点。
 */
import { execFileSync } from "node:child_process";

const baseRef = process.argv[2] ?? "HEAD";

const OWNED_PREFIXES = [
	"packages/host-protocol/",
	"packages/host-client/",
	"apps/host-daemon/",
	"apps/im-gateway/internal/hostclient/remote/",
	"apps/im-gateway/internal/router/stop_command_test.go",
	"apps/desktop/src/main/managed-hosts/",
	"apps/desktop/src/renderer/features/managed-hosts/",
	"poc/managed-host/",
	"scripts/quality/check-fork-touchpoints.mjs",
];

// V1 方案 §7.2 + monorepo-new-package.md 必需的根/桌面构建清单触点
const UPSTREAM_ALLOWLIST = new Set([
	"package.json",
	"tsconfig.json",
	"bun.lock",
	"apps/im-gateway/cmd/im-gateway/host.go",
	"apps/im-gateway/internal/hostproto/frames.go",
	"apps/im-gateway/internal/router/router.go",
	"apps/im-gateway/internal/command/router.go",
	"apps/im-gateway/internal/config/types.go",
	"packages/agent-team/src/contracts.ts",
	"apps/desktop/package.json",
	"apps/desktop/tsconfig.json",
	"apps/desktop/src/main/ipc/index.ts",
	"apps/desktop/src/preload/api.ts",
	"apps/desktop/src/preload/index.ts",
	// 第 11 处上游触点：Desktop Renderer 独立托管主机路由入口
	"apps/desktop/src/renderer/router.tsx",
	// 第 12 处上游触点：affected 测试选择器补托管主机三包显式测试映射
	"scripts/quality/test-impact.mjs",
]);

function gitLines(args) {
	const out = execFileSync("git", args, { encoding: "utf8" }).trim();
	return out ? out.split("\n").filter(Boolean) : [];
}

const changed = new Set([
	...gitLines(["diff", "--name-only", baseRef]),
	...gitLines(["ls-files", "--others", "--exclude-standard"]),
]);

const owned = [];
const upstreamAllowed = [];
const violations = [];

for (const file of [...changed].sort()) {
	if (OWNED_PREFIXES.some((p) => (p.endsWith("/") ? file.startsWith(p) : file === p))) {
		owned.push(file);
	} else if (UPSTREAM_ALLOWLIST.has(file)) {
		upstreamAllowed.push(file);
	} else {
		violations.push(file);
	}
}

console.log(`owned=${owned.length} upstreamAllowed=${upstreamAllowed.length} violations=${violations.length}`);
for (const f of upstreamAllowed) console.log(`  ALLOW ${f}`);
for (const f of violations) console.error(`  VIOLATION ${f}`);

if (violations.length > 0) {
	console.error("Fork touchpoint gate FAILED: touched upstream files outside V1 allowlist.");
	process.exit(1);
}
console.log("Fork touchpoint gate PASSED.");
