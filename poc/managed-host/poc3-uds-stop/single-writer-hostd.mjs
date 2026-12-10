#!/usr/bin/env node
// PoC 3 single-writer hostd shim: ONE Node process holds ONE real RuntimeHost
// (and its .owner.lock), exposing:
//   1. A 0600 Unix Domain Socket for im-gateway (hostclient/remote) with 256-bit token auth.
//   2. A concurrent in-process "Desktop observer + promptWhenAvailable caller" over HTTP.
// Uses a local fake OpenAI-compatible model with two scripts:
//   - "trigger_block" -> calls bash `sleep 30` (simulates a blocked tool/approval turn)
//   - anything else   -> streams deterministic text immediately
// shortcut: replaces ApprovalBroker wait with a 30s bash sleep; real ApprovalBroker wires AbortSignal identically.
import { createHash, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { resolveCodingAgentSessionDir } from "../../../packages/coding-agent/dist/public-api/bootstrap.js";
import { createCliCodingAgentBootstrap } from "../../../apps/cli-host/dist/coding-agent-bootstrap.js";
import { prepareRpcRuntimeHost } from "../../../apps/cli-host/dist/rpc/runtime-host/runtime-host.js";

const root = process.env.POC3_ROOT;
const sockPath = process.env.POC3_UDS_SOCKET;
const udsToken = process.env.POC3_UDS_TOKEN;
const ctlPort = Number(process.env.POC3_CTL_PORT ?? 18996);
const modelPort = Number(process.env.POC3_MODEL_PORT ?? 18997);
const secret = "sk-poc3-ephemeral-memory-only";

if (!root || !sockPath || !udsToken) {
  console.error("POC3_MISSING_ENV");
  process.exit(2);
}

const dirs = {
  home: join(root, "home"),
  agent: join(root, "agent"),
  sessions: join(root, "sessions"),
  workspace: join(root, "workspace"),
};
for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });

process.env.HOME = dirs.home;
process.env.VETTA_HOME = join(dirs.home, ".vetta");
process.env.VETTA_CODING_AGENT_DIR = dirs.agent;

writeFileSync(
  join(dirs.agent, "models.json"),
  JSON.stringify({
    providers: {
      poc: {
        baseUrl: `http://127.0.0.1:${modelPort}/v1`,
        api: "openai-completions",
        models: [{ id: "poc-model" }],
      },
    },
  }),
);

// 1. Fake OpenAI-compatible streaming model server
const chunk = (delta, finishReason = null) => ({
  id: "chatcmpl-poc3",
  object: "chat.completion.chunk",
  created: 0,
  model: "poc-model",
  choices: [{ index: 0, delta, finish_reason: finishReason }],
});

function pickShellTool(tools = []) {
  const tool = tools.find((t) => /bash|shell/i.test(t.function?.name ?? ""));
  if (!tool) return null;
  const props = Object.keys(tool.function.parameters?.properties ?? {});
  return { name: tool.function.name, arg: props.find((p) => p === "command") ?? props[0] ?? "command" };
}

function lastUserText(messages = []) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === "user") {
      const c = messages[i].content;
      return typeof c === "string" ? c : JSON.stringify(c);
    }
  }
  return "";
}

const modelServer = createHttpServer((req, res) => {
  let raw = "";
  req.on("data", (d) => (raw += d));
  req.on("end", () => {
    if (req.method !== "POST" || !req.url.endsWith("/chat/completions")) {
      res.statusCode = 404;
      res.end("{}");
      return;
    }
    const body = JSON.parse(raw);
    const lastMsg = body.messages?.[body.messages.length - 1];
    const userText = lastUserText(body.messages);
    res.setHeader("content-type", "text/event-stream");
    const send = (d) => res.write(`data: ${typeof d === "string" ? d : JSON.stringify(d)}\n\n`);

    if (lastMsg?.role !== "tool" && userText.includes("trigger_block")) {
      const shell = pickShellTool(body.tools);
      const args = JSON.stringify({ [shell.arg]: "sleep 30" });
      send(chunk({ role: "assistant", content: null, tool_calls: [{ index: 0, id: "call_sleep", type: "function", function: { name: shell.name, arguments: args } }] }));
      send(chunk({}, "tool_calls"));
      send("[DONE]");
      res.end();
      return;
    }

    const replyText = userText.includes("desktop_ping") ? "DESKTOP_PONG" : "IM_PONG";
    modelCalls.push({ userText: userText.slice(0, 80), replyText, nMessages: body.messages?.length ?? 0 });
    send(chunk({ role: "assistant", content: "" }));
    send(chunk({ content: replyText }));
    send(chunk({}, "stop"));
    send("[DONE]");
    res.end();
  });
});

await new Promise((resolve) => modelServer.listen(modelPort, "127.0.0.1", resolve));

// 2. Single-writer RuntimeHost (owns the sole .owner.lock for the session)
const bootstrap = await createCliCodingAgentBootstrap({
  args: ["--mode", "rpc", "--provider", "poc", "--model", "poc-model", "--session-dir", dirs.sessions],
  cwd: dirs.workspace,
  agentDir: dirs.agent,
});
bootstrap.authStorage.setRuntimeApiKey("poc", secret);
const conversationDir = resolveCodingAgentSessionDir(bootstrap.parsed, dirs.workspace, dirs.agent);
const prepared = await prepareRpcRuntimeHost({ bootstrap, conversationDir });
if (prepared.kind !== "rpc") {
  console.error("POC3_PREPARE_FAILED", prepared.kind);
  process.exit(3);
}

const caps = prepared.capabilities;
const initialState = await caps.state.readState();
const sessionId = initialState.sessionId;
const sessionFile = initialState.sessionFile ?? prepared.session?.sessionPath ?? "";

// Track concurrent Desktop observer events and turn stats
const desktopEvents = [];
let sessionLockErrors = 0;
let abortCount = 0;

const unsubscribeDesktop = caps.subscribe((ev) => {
  desktopEvents.push({ type: ev.type, ts: Date.now() });
});

// Broadcast single-writer events to all authenticated UDS connections
const udsClients = new Set();
const receivedCommands = [];
const modelCalls = [];
const unsubscribeUds = caps.subscribe((ev) => {
  const line = `${JSON.stringify(ev)}\n`;
  for (const sock of udsClients) {
    if (!sock.destroyed) sock.write(line);
  }
});

// Serialize prompts through single-writer RuntimeHost (promptWhenAvailable when available)
let promptChain = Promise.resolve();
function enqueuePrompt(message, streamingBehavior) {
  if (streamingBehavior === "steer") {
    return caps.turn.steer(message);
  }
  const run = async () => {
    try {
      if (typeof prepared.session?.promptWhenAvailable === "function") {
        await prepared.session.promptWhenAvailable({ text: message });
      } else {
        await caps.turn.prompt(message, { source: "rpc" });
      }
    } catch (err) {
      if (String(err?.message ?? err).includes("lock") || String(err?.code ?? "").includes("LOCK")) {
        sessionLockErrors += 1;
      }
      throw err;
    }
  };
  promptChain = promptChain.then(run, run);
  return promptChain;
}

function tokenMatches(candidate) {
  if (typeof candidate !== "string") return false;
  const a = createHash("sha256").update(candidate).digest();
  const b = createHash("sha256").update(udsToken).digest();
  return timingSafeEqual(a, b);
}

// 3. UDS server for im-gateway hostclient/remote
rmSync(sockPath, { force: true });
const udsServer = createNetServer((socket) => {
  let authed = false;
  const writeFrame = (frame) => {
    if (!socket.destroyed) socket.write(`${JSON.stringify(frame)}\n`);
  };
  const rl = createInterface({ input: socket });
  rl.on("line", async (line) => {
    if (!line.trim()) return;
    try { receivedCommands.push("raw:" + line.slice(0, 120)); } catch {}
    let cmd;
    try {
      cmd = JSON.parse(line);
    } catch {
      writeFrame({ type: "response", command: "parse", success: false, error: "invalid json" });
      return;
    }
    if (cmd.type === "uds_open") {
      if (!tokenMatches(cmd.token)) {
        writeFrame({ id: cmd.id, type: "response", command: "uds_open", success: false, error: "unauthorized uds token", errorCode: "invalid_request" });
        socket.end();
        return;
      }
      authed = true;
      udsClients.add(socket);
      writeFrame({ id: cmd.id, type: "response", command: "uds_open", success: true, data: { sessionFile, sessionId } });
      return;
    }
    if (!authed) {
      writeFrame({ id: cmd.id, type: "response", command: cmd.type, success: false, error: "not authenticated" });
      socket.end();
      return;
    }
    try {
      if (cmd.type === "get_state") {
        writeFrame({ id: cmd.id, type: "response", command: "get_state", success: true, data: { sessionFile, sessionId, isStreaming: false } });
      } else if (cmd.type === "prompt") {
        writeFrame({ id: cmd.id, type: "response", command: "prompt", success: true });
        void enqueuePrompt(cmd.message ?? "", cmd.streamingBehavior).catch((err) => {
          writeFrame({ type: "error", error: String(err?.message ?? err) });
        });
      } else if (cmd.type === "abort") {
        abortCount += 1;
        await caps.turn.abort();
        writeFrame({ id: cmd.id, type: "response", command: "abort", success: true });
      } else {
        writeFrame({ id: cmd.id, type: "response", command: cmd.type, success: false, error: `unsupported command ${cmd.type}` });
      }
    } catch (err) {
      console.error("CMD_ERR", cmd.type, String(err?.message ?? err));
      writeFrame({ id: cmd.id, type: "response", command: cmd.type, success: false, error: String(err?.message ?? err) });
    }
  });
  socket.on("close", () => udsClients.delete(socket));
});

await new Promise((resolve) => udsServer.listen(sockPath, resolve));
chmodSync(sockPath, 0o600);

// 4. Desktop concurrent observer & promptWhenAvailable HTTP control plane
const ctlServer = createHttpServer(async (req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.method === "GET" && req.url === "/status") {
    res.end(JSON.stringify({ sessionId, sessionFile, desktopEventCount: desktopEvents.length, eventTypes: desktopEvents.map((e) => e.type), sessionLockErrors, abortCount, udsClients: udsClients.size, receivedCommands, modelCalls }));
    return;
  }
  if (req.method === "POST" && req.url === "/desktop-prompt") {
    let raw = "";
    for await (const chunkBuf of req) raw += chunkBuf;
    const { message } = JSON.parse(raw || "{}");
    try {
      await enqueuePrompt(message ?? "desktop_ping");
      res.end(JSON.stringify({ ok: true, sessionLockErrors }));
    } catch (err) {
      res.statusCode = 500;
      res.end(JSON.stringify({ ok: false, error: String(err?.message ?? err), sessionLockErrors }));
    }
    return;
  }
  res.statusCode = 404;
  res.end("{}");
});

await new Promise((resolve) => ctlServer.listen(ctlPort, "127.0.0.1", resolve));
console.log(JSON.stringify({ ready: true, sockPath, ctlPort, modelPort, sessionId, sessionFile }));

const shutdown = () => {
  unsubscribeDesktop();
  unsubscribeUds();
  udsServer.close();
  ctlServer.close();
  modelServer.close();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
