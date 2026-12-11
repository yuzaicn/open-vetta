#!/usr/bin/env node
// PoC 2 gate: can the agent runtime finish a streamed turn and a tool call with no Electron and no safeStorage,
// taking its model key in-process only, so the key never reaches env, argv, disk or tool output?
// Usage: node run.mjs
// shortcut: one scripted turn against a fake model, re-run against the real relay before V1 ships.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const port = 18999;
const secret = `sk-poc2-${randomBytes(12).toString("hex")}`;
const root = mkdtempSync(join(tmpdir(), "vetta-poc2-"));
const dirs = Object.fromEntries(["home", "agent", "sessions", "workspace"].map((name) => [name, join(root, name)]));
for (const dir of Object.values(dirs)) mkdirSync(dir);
writeFileSync(
  join(dirs.agent, "models.json"),
  JSON.stringify({
    providers: { poc: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", models: [{ id: "poc-model" }] } },
  }),
);

const children = [];
const events = [];
let stdoutAll = "";
let stderrAll = "";
let fails = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` ${detail}` : ""}`);
  if (!ok) fails += 1;
};
const observations = async () => (await fetch(`http://127.0.0.1:${port}/observations`)).json();

async function waitUntil(probe, ms, label) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
    await sleep(50);
  }
}

function start(script, args, options) {
  const child = spawn(process.execPath, [join(here, script), ...args], options);
  children.push(child);
  child.stderr.on("data", (data) => {
    stderrAll += data;
  });
  return child;
}

function filesContaining(dir, needle) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath ?? entry.path, entry.name))
    .filter((path) => readFileSync(path).includes(needle));
}

try {
  start("fake-model.mjs", [], { env: { PORT: String(port) }, stdio: ["ignore", "ignore", "pipe"] });
  await waitUntil(() => observations().then(() => true, () => false), 5000, "fake model");

  const host = start(
    "hostd-shim.mjs",
    ["--mode", "rpc", "--provider", "poc", "--model", "poc-model", "--session-dir", dirs.sessions],
    {
      cwd: dirs.workspace,
      // No DISPLAY, no Electron, no proxy vars, and a throwaway HOME: nothing here can reach the real ~/.vetta.
      env: { PATH: process.env.PATH, HOME: dirs.home, VETTA_HOME: join(dirs.home, ".vetta"), VETTA_CODING_AGENT_DIR: dirs.agent },
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    },
  );
  host.stdio[3].end(secret);
  createInterface({ input: host.stdout }).on("line", (line) => {
    stdoutAll += `${line}\n`;
    try {
      events.push(JSON.parse(line));
    } catch {
      // Non-JSON stdout stays in stdoutAll for the leak scan.
    }
  });
  const send = (command) => host.stdin.write(`${JSON.stringify(command)}\n`);
  const until = (predicate, ms, label) =>
    waitUntil(
      () => {
        const failed = events.find((event) => event.type === "response" && event.success === false);
        if (failed) throw new Error(`rpc ${failed.command} failed: ${failed.error}`);
        if (host.exitCode !== null) throw new Error(`host exited with code ${host.exitCode}`);
        return events.find(predicate);
      },
      ms,
      label,
    );

  send({ id: "1", type: "get_state" });
  await until((event) => event.type === "response" && event.id === "1", 60000, "get_state response");
  send({ id: "2", type: "prompt", message: "Run the env command with the shell tool, then reply." });
  await until((event) => event.type === "agent_end", 60000, "agent_end");

  const seen = await observations();
  const toolResult = seen.toolResults.join("\n");
  const updates = events.filter((event) => event.type === "message_update").length;
  check("streamed_turn", seen.streamed >= 1 && updates >= 2, `requests=${seen.streamed} updates=${updates}`);
  check("final_text", stdoutAll.includes("POC2_STREAM_DONE"));
  check(
    "tool_call_ran",
    events.some((event) => event.type === "tool_execution_end") && toolResult.includes("PATH="),
    `tool=${seen.toolName}`,
  );
  check("key_reached_model", seen.authorization.length > 0 && seen.authorization.every((value) => value === `Bearer ${secret}`));
  check("tool_output_clean", !toolResult.includes(secret));
  check("rpc_stdout_clean", !stdoutAll.includes(secret));
  check("stderr_clean", !stderrAll.includes(secret));
  const dirty = filesContaining(root, secret);
  check("disk_clean", dirty.length === 0, dirty.join(","));
  if (process.platform === "linux") {
    const proc = ["environ", "cmdline"].map((file) => readFileSync(`/proc/${host.pid}/${file}`, "latin1")).join("");
    check("proc_environ_cmdline_clean", !proc.includes(secret));
  } else {
    console.log("INFO proc check skipped: not linux, the gate itself needs the Linux run");
  }
} catch (error) {
  check("run", false, String(error?.message ?? error).replaceAll(secret, "<SECRET>"));
  console.log(`== last events == ${events.slice(-10).map((event) => event.type).join(",")}`);
  console.log(`== stderr tail ==\n${stderrAll.slice(-3000).replaceAll(secret, "<SECRET>")}`);
} finally {
  for (const child of children) child.kill();
  rmSync(root, { recursive: true, force: true });
}

console.log(`RESULT platform=${process.platform} node=${process.version} fails=${fails}`);
process.exit(fails === 0 ? 0 : 1);
