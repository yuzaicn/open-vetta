import { describe, expect, it } from "vitest";
import {
	AgentHostBindingSchema,
	computeChannelFingerprint,
	computeSpecHash,
	DEFAULT_TRIGGER_GUARDS,
	deriveSessionKey,
	fingerprintPublicKey,
	generateDeviceKeyPair,
	HOST_PROTOCOL_VERSION,
	ReplayNonceCache,
	redactSecrets,
	signApprovalCallback,
	signRequestHeaders,
	TriggerEnvelopeSchema,
	verifyApprovalCallback,
	verifyRequestSignature,
} from "./index.js";

describe("@vetta/host-protocol", () => {
	it("validates AgentHostBinding and computes stable specHash", () => {
		const base = {
			tenantId: "default",
			agentId: "agent-ops",
			hostId: "host-01",
			enabled: true,
			specRevision: 1,
			workspacePath: "/srv/agents/ops/workspace",
			agentDir: "/var/lib/vetta-hostd/agents/ops",
			profileSnapshot: {
				name: "Ops Bot",
				modelKey: "anthropic/claude-sonnet-4-5",
				skillRefs: [],
				mcpServers: [],
			},
			modelAuth: {
				relayBaseUrl: "https://relay.example.com/v1",
				subKeyCredentialRef: "cred:subkey:ops",
				attributionTags: { env: "prod" },
			},
			execution: {
				isolation: "sandbox" as const,
				limits: {
					memoryMb: 1024,
					cpuQuotaPercent: 100,
					pidsLimit: 256,
					turnTimeoutSec: 900,
					networkMode: "none" as const,
				},
			},
			approvalPolicy: {
				unattendedMode: "async_approval" as const,
				approvalTimeoutSec: 900,
				authorizedApprovers: ["alice@example.com"],
				tier1Patterns: ["git push"],
				tier2DenyPatterns: ["/var/lib/vetta-hostd"],
			},
			ingress: { imBindings: [], schedules: [], inboundWebhooks: [] },
		};
		const hashA = computeSpecHash(base);
		const hashB = computeSpecHash({ ...base, profileSnapshot: { ...base.profileSnapshot } });
		expect(hashA).toBe(hashB);
		const parsed = AgentHostBindingSchema.parse({ ...base, specHash: hashA });
		expect(parsed.execution.limits.networkMode).toBe("none");
		expect(DEFAULT_TRIGGER_GUARDS.webhook.maxCostPerTriggerUsd).toBe(0.3);
		expect(DEFAULT_TRIGGER_GUARDS.group_im.deniedTools).toContain("im_send_attachment");
	});

	it("signs and verifies Ed25519 requests, rejecting tamper, skew, replay, and hostId mismatch", () => {
		const kp = generateDeviceKeyPair();
		expect(fingerprintPublicKey(kp.publicKeyPem)).toBe(kp.fingerprint);
		const now = 1_700_000_000_000;
		const body = JSON.stringify({ hello: "world" });
		const headers = signRequestHeaders({
			deviceId: "dev-mac",
			privateKeyPem: kp.privateKeyPem,
			method: "POST",
			pathAndQuery: "/v1/agents/a1/triggers?dry=1",
			rawBody: body,
			hostId: "host-a",
			nowMs: now,
		});

		const cache = new ReplayNonceCache();
		expect(
			verifyRequestSignature({
				method: "POST",
				pathAndQuery: "/v1/agents/a1/triggers?dry=1",
				rawBody: body,
				hostId: "host-a",
				headers,
				publicKeyPem: kp.publicKeyPem,
				nonceCache: cache,
				nowMs: now + 1000,
			}),
		).toEqual({ ok: true, deviceId: "dev-mac" });

		// Replay rejected
		expect(
			verifyRequestSignature({
				method: "POST",
				pathAndQuery: "/v1/agents/a1/triggers?dry=1",
				rawBody: body,
				hostId: "host-a",
				headers,
				publicKeyPem: kp.publicKeyPem,
				nonceCache: cache,
				nowMs: now + 2000,
			}),
		).toMatchObject({ ok: false, code: "nonce_replayed" });

		// Clock skew > 60s rejected
		expect(
			verifyRequestSignature({
				method: "POST",
				pathAndQuery: "/v1/agents/a1/triggers?dry=1",
				rawBody: body,
				hostId: "host-a",
				headers,
				publicKeyPem: kp.publicKeyPem,
				nowMs: now + 61_000,
			}),
		).toMatchObject({ ok: false, code: "clock_skew_exceeded" });

		// Body tamper or hostId mismatch rejected
		expect(
			verifyRequestSignature({
				method: "POST",
				pathAndQuery: "/v1/agents/a1/triggers?dry=1",
				rawBody: '{"hello":"tampered"}',
				hostId: "host-a",
				headers,
				publicKeyPem: kp.publicKeyPem,
				nowMs: now,
			}),
		).toMatchObject({ ok: false, code: "invalid_signature" });

		expect(
			verifyRequestSignature({
				method: "POST",
				pathAndQuery: "/v1/agents/a1/triggers?dry=1",
				rawBody: body,
				hostId: "host-b",
				headers,
				publicKeyPem: kp.publicKeyPem,
				nowMs: now,
			}),
		).toMatchObject({ ok: false, code: "invalid_signature" });
	});

	it("verifies approval callback HMAC and rejects expired or tampered signatures", () => {
		const secret = "host-secret-32-bytes-minimum-example";
		const now = 1_700_000_000_000;
		const expiresAt = now + 60_000;
		const sig = signApprovalCallback(secret, "apr-1", expiresAt);
		expect(
			verifyApprovalCallback({ hostSecret: secret, approvalId: "apr-1", expiresAt, signatureHex: sig, nowMs: now }),
		).toBe(true);
		expect(
			verifyApprovalCallback({
				hostSecret: secret,
				approvalId: "apr-1",
				expiresAt,
				signatureHex: sig,
				nowMs: expiresAt + 1,
			}),
		).toBe(false);
		expect(
			verifyApprovalCallback({ hostSecret: secret, approvalId: "apr-2", expiresAt, signatureHex: sig, nowMs: now }),
		).toBe(false);
	});

	it("derives isolated session keys and redacts secrets", () => {
		expect(
			deriveSessionKey({
				source: "im",
				agentId: "a1",
				channel: "feishu",
				accountId: "bot1",
				peerOrThreadId: "ou_1",
			}),
		).toBe("im:a1:feishu:bot1:ou_1");
		expect(deriveSessionKey({ source: "webhook", agentId: "a1", idempotencyKey: "k1" })).toBe("webhook:a1:idem:k1");
		expect(deriveSessionKey({ source: "cron", agentId: "a1", scheduleId: "s1", runTarget: "same-session" })).toBe(
			"cron:a1:s1:same",
		);
		expect(computeChannelFingerprint("Feishu", "app_123")).toBe(computeChannelFingerprint("feishu", "app_123"));
		expect(redactSecrets("Bearer abcdef123456 sk-live12345678 secret=myval123", ["custom-token-99"])).toBe(
			"Bearer [REDACTED] sk-[REDACTED] secret=[REDACTED]",
		);
		expect(redactSecrets("leak custom-token-99 here", ["custom-token-99"])).toBe("leak [REDACTED] here");

		const env = TriggerEnvelopeSchema.parse({
			protocolVersion: HOST_PROTOCOL_VERSION,
			triggerId: "tr-1",
			hostId: "h-1",
			agentId: "a-1",
			source: "desktop",
			idempotencyKey: "idem-1",
			sessionKey: "interactive:a-1:s-1",
			actor: {
				tenantId: "default",
				actorKind: "human_tailscale",
				actorId: "alice@example.com",
				scopes: ["session:prompt"],
			},
			unattended: false,
			payload: { text: "hi" },
			createdAt: Date.now(),
		});
		expect(env.tenantId).toBe("default");
	});
});
