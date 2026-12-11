// PoC 2 stand-in for an OpenAI-compatible model endpoint. It records what the runtime sends so the driver can assert on it.
// Script: a request that offers a shell tool gets a tool call running `env`; once a tool result is present it streams text.
import { createServer } from "node:http";

const port = Number(process.env.PORT ?? 18999);
const seen = { requests: 0, paths: [], authorization: [], streamed: 0, toolName: null, toolResults: [] };

const chunk = (delta, finishReason = null) => ({
  id: "chatcmpl-poc2",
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

function plan(body) {
  const toolMessages = (body.messages ?? []).filter((m) => m.role === "tool");
  if (toolMessages.length > 0) {
    seen.toolResults = toolMessages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
    return { text: ["POC2", "_STREAM", "_DONE"] };
  }
  const shell = pickShellTool(body.tools);
  if (!shell) return { text: ["ok"] };
  seen.toolName = shell.name;
  const args = JSON.stringify({ [shell.arg]: "env" });
  return { toolCall: { index: 0, id: "call_poc2", type: "function", function: { name: shell.name, arguments: args } } };
}

createServer((req, res) => {
  if (req.method === "GET" && req.url === "/observations") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(seen));
    return;
  }
  let raw = "";
  req.on("data", (data) => {
    raw += data;
  });
  req.on("end", () => {
    seen.requests += 1;
    seen.paths.push(`${req.method} ${req.url}`);
    if (req.method !== "POST" || !req.url.endsWith("/chat/completions")) {
      res.statusCode = 404;
      res.end("{}");
      return;
    }
    seen.authorization.push(req.headers.authorization ?? null);
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      res.statusCode = 400;
      res.end("{}");
      return;
    }
    const step = plan(body);
    if (!body.stream) {
      const message = step.toolCall
        ? { role: "assistant", content: null, tool_calls: [step.toolCall] }
        : { role: "assistant", content: step.text.join("") };
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          id: "chatcmpl-poc2",
          object: "chat.completion",
          created: 0,
          model: "poc-model",
          choices: [{ index: 0, message, finish_reason: step.toolCall ? "tool_calls" : "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
      return;
    }
    seen.streamed += 1;
    res.setHeader("content-type", "text/event-stream");
    const send = (data) => res.write(`data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`);
    if (step.toolCall) {
      send(chunk({ role: "assistant", content: null, tool_calls: [step.toolCall] }));
      send(chunk({}, "tool_calls"));
    } else {
      send(chunk({ role: "assistant", content: "" }));
      for (const piece of step.text) send(chunk({ content: piece }));
      send(chunk({}, "stop"));
    }
    send("[DONE]");
    res.end();
  });
}).listen(port, "127.0.0.1", () => console.error(`fake-model listening on 127.0.0.1:${port}`));
