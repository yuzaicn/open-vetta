// Stand-in for an MCP stdio server: newline-delimited JSON-RPC that reports what the process can reach.
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { createInterface } from "node:readline";

const canRead = (path) => {
  try {
    readFileSync(path);
    return true;
  } catch {
    return false;
  }
};

const canConnect = (port) =>
  new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port, timeout: 2000 });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.once("timeout", () => done(false));
  });

for await (const line of createInterface({ input: process.stdin })) {
  const { id } = JSON.parse(line);
  const result = {
    envSecret: Object.values(process.env).some((value) => value?.includes("sk-poc")),
    secretFile: canRead("/var/lib/vetta-hostd/secrets/subkey"),
    loopback: await canConnect(18790),
  };
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}
