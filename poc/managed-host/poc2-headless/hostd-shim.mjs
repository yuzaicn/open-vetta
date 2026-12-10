#!/usr/bin/env node
// PoC 2 stand-in for vetta-hostd's credential path. The key arrives on fd 3, as a parent pipe or a systemd credential
// would deliver it, and goes to the runtime in-process. It never enters process.env, argv or disk.
// Mirrors apps/cli-host/src/agent-rpc-cli.ts.
import { closeSync, readFileSync } from "node:fs";
import { runAgentRuntimeCli } from "../../../apps/cli-host/dist/agent-runtime-selection.js";
import { installRpcStdoutGuard } from "../../../apps/cli-host/dist/rpc/rpc-stdout-guard.js";

installRpcStdoutGuard();

const secret = readFileSync(3, "utf8").trim();
closeSync(3);
if (!secret) {
  console.error("POC2_NO_CREDENTIAL");
  process.exit(3);
}

try {
  await runAgentRuntimeCli(process.argv.slice(2), {
    injectRuntimeCredentials: (authStorage) => authStorage.setRuntimeApiKey("poc", secret),
  });
} catch (error) {
  console.error(error instanceof Error ? error.stack : error);
  process.exitCode = 1;
}
