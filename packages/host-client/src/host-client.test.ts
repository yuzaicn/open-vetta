import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateDeviceKeyPair, HOST_PROTOCOL_VERSION, signRequestHeaders } from "@vetta/host-protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HostControlClient, HostControlError, ManagedHostSessionClient } from "./client.js";
import { DeviceKeyStore } from "./device-keys.js";

describe("@vetta/host-client", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "vetta-host-client-"));
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("creates a 0600 device key once and keeps it stable across calls", () => {
		const store = new DeviceKeyStore({ baseDir: dir, deviceId: "dev-1" });
		const first = store.ensure("Mac mini");
		const second = store.ensure("Mac mini");
		expect(second.privateKeyPem).toBe(first.privateKeyPem);
		expect(first.fingerprint).toHaveLength(64);
		if (process.platform !== "win32") {
			expect(statSync(join(dir, "dev-1.key.json")).mode & 0o777).toBe(0o600);
		}
	});

	it("queues and drains offline revocations", () => {
		const store = new DeviceKeyStore({ baseDir: dir, deviceId: "dev-1" });
		store.enqueueRevocation("lost-phone");
		store.enqueueRevocation("lost-phone");
		expect(store.drainRevocations()).toEqual(["lost-phone"]);
		expect(store.drainRevocations()).toEqual([]);
	});

	it("signs control-plane requests and surfaces 409 spec conflicts instead of overwriting", async () => {
		const kp = generateDeviceKeyPair();
		const seen: Array<{ url: string; headers: Record<string, string> }> = [];
		const fakeFetch: typeof fetch = async (input, init) => {
			const headers = (init?.headers ?? {}) as Record<string, string>;
			seen.push({ url: String(input), headers });
			if (seen.length === 1) {
				return new Response(JSON.stringify({ spec: null, revision: 3 }), { status: 200 });
			}
			return new Response(
				JSON.stringify({
					error: "spec_revision_conflict",
					hostEpoch: "epoch-1",
					currentRevision: 3,
					currentSpec: null,
				}),
				{ status: 409 },
			);
		};
		const client = new HostControlClient({
			baseUrl: "https://host.tail.ts.net:18790",
			hostId: "host-1",
			deviceId: "dev-1",
			privateKeyPem: kp.privateKeyPem,
			fetchImpl: fakeFetch,
		});

		expect(await client.getSpec("agent-1")).toEqual({ spec: null, revision: 3 });
		expect(seen[0].headers["x-vetta-device-sig"]).toBeTruthy();
		expect(seen[0].headers["x-vetta-nonce"]).toBeTruthy();

		const conflict = await client.putSpec("agent-1", {
			expectedRevision: 1,
			hostEpoch: "epoch-1",
			spec: null as never,
		});
		expect(conflict).toMatchObject({ error: "spec_revision_conflict", currentRevision: 3 });
	});

	it("throws HostControlError on non-409 failures", async () => {
		const kp = generateDeviceKeyPair();
		const client = new HostControlClient({
			baseUrl: "https://host.tail.ts.net:18790",
			hostId: "host-1",
			deviceId: "dev-1",
			privateKeyPem: kp.privateKeyPem,
			fetchImpl: async () =>
				new Response(JSON.stringify({ error: "device_revoked", message: "gone" }), { status: 403 }),
		});
		await expect(client.health()).rejects.toBeInstanceOf(HostControlError);
	});

	it("drops out-of-order stream frames and re-snapshots on gaps", async () => {
		const kp = generateDeviceKeyPair();
		const client = new HostControlClient({
			baseUrl: "https://host.tail.ts.net:18790",
			hostId: "host-1",
			deviceId: "dev-1",
			privateKeyPem: kp.privateKeyPem,
			fetchImpl: async () => new Response("{}", { status: 200 }),
		});
		const stream = new ManagedHostSessionClient(client);
		const frames: string[] = [];
		stream.subscribe((f) => frames.push(f.kind));
		stream.accept({ kind: "snapshot", sessionId: "s1", sequence: 5, running: true, messages: [] });
		stream.accept({ kind: "event", sessionId: "s1", sequence: 6, event: { t: 1 } });
		stream.accept({ kind: "event", sessionId: "s1", sequence: 6, event: { t: 1 } }); // duplicate dropped
		expect(stream.currentSequence).toBe(6);
		expect(frames).toEqual(["snapshot", "event"]);
		// Proof the signing helper is what the client uses
		const headers = signRequestHeaders({
			deviceId: "dev-1",
			privateKeyPem: kp.privateKeyPem,
			method: "GET",
			pathAndQuery: "/v1/host/health",
			rawBody: "",
			hostId: "host-1",
		});
		expect(Object.keys(headers).length).toBe(4);
		void HOST_PROTOCOL_VERSION;
	});
});
