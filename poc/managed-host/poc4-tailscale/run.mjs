#!/usr/bin/env node
// PoC 4 gate: measure Tailscale peer connectivity (read-only) and prove that a :18790 control-plane server
// rejects self-originated requests via Tailscale WhoIs (same StableID or self Tailscale IP).
// Usage: node run.mjs
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";

const run = (args) => execFileSync("tailscale", args, { encoding: "utf8", timeout: 15000 });
const status = JSON.parse(run(["status", "--json"]));
const selfIp = status.Self?.TailscaleIPs?.find((ip) => !ip.includes(":"));
const selfStableId = status.Self?.ID;

if (!selfIp || !selfStableId) {
  console.error("FAIL tailscale_self_missing");
  process.exit(1);
}

let fails = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` ${detail}` : ""}`);
  if (!ok) fails += 1;
};

// Verify WhoIs adapter rejects self-originated traffic on :18790.
function verifyPeer(remoteAddress) {
  const ip = (remoteAddress ?? "").replace(/^::ffff:/, "");
  if (!ip || ip === "127.0.0.1" || ip === "::1" || ip === selfIp) {
    return { allowed: false, reason: "self_or_loopback_ip", ip };
  }
  const whois = JSON.parse(run(["whois", "--json", ip]));
  const nodeStableId = whois.Node?.StableID;
  if (!nodeStableId || nodeStableId === selfStableId) {
    return { allowed: false, reason: "self_stable_id", ip, nodeStableId };
  }
  return { allowed: true, nodeStableId, userLogin: whois.UserProfile?.LoginName ?? "" };
}

// Secondary check: verify `tailscale whois --json <selfIp>` actually returns selfStableId.
const selfWhois = JSON.parse(run(["whois", "--json", selfIp]));
check("whois_identifies_self", selfWhois.Node?.StableID === selfStableId, `stableId=${selfWhois.Node?.StableID}`);

const server = createServer((req, res) => {
  const peer = verifyPeer(req.socket.remoteAddress);
  res.setHeader("content-type", "application/json");
  if (!peer.allowed) {
    res.statusCode = 403;
    res.end(JSON.stringify({ error: "self_request_rejected", reason: peer.reason, remoteIp: peer.ip }));
    return;
  }
  res.statusCode = 200;
  res.end(JSON.stringify({ ok: true, peer }));
});

await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(18790, selfIp, resolve);
});

try {
  const res = await fetch(`http://${selfIp}:18790/v1/host/health`);
  const body = await res.json();
  check("self_tailnet_18790_rejected", res.status === 403 && body.error === "self_request_rejected", `status=${res.status} reason=${body.reason}`);
} finally {
  server.close();
}

// Read-only peer summary from current tailnet status.
const onlinePeers = Object.values(status.Peer ?? {}).filter((p) => p.Online);
const directPeers = onlinePeers.filter((p) => Boolean(p.CurAddr));
console.log(`INFO self=${status.Self.HostName} ip=${selfIp} onlinePeers=${onlinePeers.length} directPeers=${directPeers.length}`);
for (const p of onlinePeers) {
  console.log(`INFO peer=${p.HostName} os=${p.OS} direct=${p.CurAddr || "none"} relay=${p.Relay || "none"}`);
}
console.log(`RESULT fails=${fails}`);
process.exit(fails === 0 ? 0 : 1);
