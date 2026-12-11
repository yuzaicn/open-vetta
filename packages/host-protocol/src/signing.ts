import {
	createHash,
	createHmac,
	createPrivateKey,
	createPublicKey,
	generateKeyPairSync,
	randomBytes,
	sign,
	timingSafeEqual,
	verify,
} from "node:crypto";

export const HEADER_DEVICE_ID = "x-vetta-device-id";
export const HEADER_TIMESTAMP = "x-vetta-timestamp";
export const HEADER_NONCE = "x-vetta-nonce";
export const HEADER_DEVICE_SIG = "x-vetta-device-sig";

export const MAX_CLOCK_SKEW_MS = 60_000;
export const NONCE_WINDOW_MS = 120_000;

export interface DeviceKeyPair {
	readonly publicKeyPem: string;
	readonly privateKeyPem: string;
	readonly fingerprint: string;
}

export function generateDeviceKeyPair(): DeviceKeyPair {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
	const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
	return {
		publicKeyPem,
		privateKeyPem,
		fingerprint: fingerprintPublicKey(publicKeyPem),
	};
}

export function fingerprintPublicKey(publicKeyPem: string): string {
	const der = createPublicKey(publicKeyPem).export({ type: "spki", format: "der" });
	return createHash("sha256").update(der).digest("hex");
}

export interface CanonicalSignInput {
	readonly method: string;
	readonly pathAndQuery: string;
	readonly rawBody: string | Uint8Array;
	readonly timestampMs: string | number;
	readonly nonce: string;
	readonly hostId: string;
}

/** 规范化签名原文：METHOD\nPATH_AND_QUERY\nSHA256(RAW_BODY)\nTimestamp\nNonce\nHostId */
export function buildCanonicalSignPayload(input: CanonicalSignInput): string {
	const bodyHash = createHash("sha256").update(input.rawBody).digest("hex");
	return [
		input.method.toUpperCase(),
		input.pathAndQuery,
		bodyHash,
		String(input.timestampMs),
		input.nonce,
		input.hostId,
	].join("\n");
}

export function signRequestHeaders(input: {
	readonly deviceId: string;
	readonly privateKeyPem: string;
	readonly method: string;
	readonly pathAndQuery: string;
	readonly rawBody: string | Uint8Array;
	readonly hostId: string;
	readonly nowMs?: number;
	readonly nonce?: string;
}): Record<string, string> {
	const timestampMs = String(input.nowMs ?? Date.now());
	const nonce = input.nonce ?? randomBytes(16).toString("hex");
	const payload = buildCanonicalSignPayload({
		method: input.method,
		pathAndQuery: input.pathAndQuery,
		rawBody: input.rawBody,
		timestampMs,
		nonce,
		hostId: input.hostId,
	});
	const sig = sign(null, Buffer.from(payload, "utf8"), createPrivateKey(input.privateKeyPem)).toString("base64");
	return {
		[HEADER_DEVICE_ID]: input.deviceId,
		[HEADER_TIMESTAMP]: timestampMs,
		[HEADER_NONCE]: nonce,
		[HEADER_DEVICE_SIG]: sig,
	};
}

export type RequestVerifyResult =
	| { readonly ok: true; readonly deviceId: string }
	| {
			readonly ok: false;
			readonly code: "invalid_signature" | "clock_skew_exceeded" | "nonce_replayed";
			readonly reason: string;
	  };

/** 120s 窗口内有界防重放 Nonce 缓存，防内存膨胀。 */
export class ReplayNonceCache {
	private readonly seen = new Map<string, number>();

	constructor(
		private readonly windowMs: number = NONCE_WINDOW_MS,
		private readonly maxEntries: number = 50_000,
	) {}

	consume(deviceId: string, nonce: string, nowMs: number = Date.now()): boolean {
		this.prune(nowMs);
		const key = `${deviceId}:${nonce}`;
		const exp = this.seen.get(key);
		if (exp !== undefined && exp > nowMs) return false;
		if (this.seen.size >= this.maxEntries) {
			// Evict oldest entry when bounded cap reached
			const oldest = this.seen.keys().next().value;
			if (oldest !== undefined) this.seen.delete(oldest);
		}
		this.seen.set(key, nowMs + this.windowMs);
		return true;
	}

	private prune(nowMs: number): void {
		for (const [key, exp] of this.seen) {
			if (exp <= nowMs) this.seen.delete(key);
			else break;
		}
	}
}

export function verifyRequestSignature(input: {
	readonly method: string;
	readonly pathAndQuery: string;
	readonly rawBody: string | Uint8Array;
	readonly hostId: string;
	readonly headers: Readonly<Record<string, string | string[] | undefined>>;
	readonly publicKeyPem: string;
	readonly nonceCache?: ReplayNonceCache;
	readonly nowMs?: number;
}): RequestVerifyResult {
	const readHeader = (name: string): string | undefined => {
		const raw = input.headers[name] ?? input.headers[name.toLowerCase()];
		return Array.isArray(raw) ? raw[0] : raw;
	};
	const deviceId = readHeader(HEADER_DEVICE_ID)?.trim();
	const tsRaw = readHeader(HEADER_TIMESTAMP)?.trim();
	const nonce = readHeader(HEADER_NONCE)?.trim();
	const sigB64 = readHeader(HEADER_DEVICE_SIG)?.trim();
	if (!deviceId || !tsRaw || !nonce || !sigB64) {
		return { ok: false, code: "invalid_signature", reason: "missing required device signature headers" };
	}

	const ts = Number(tsRaw);
	const nowMs = input.nowMs ?? Date.now();
	if (!Number.isFinite(ts) || Math.abs(nowMs - ts) > MAX_CLOCK_SKEW_MS) {
		return { ok: false, code: "clock_skew_exceeded", reason: "timestamp outside 60s window" };
	}

	const payload = buildCanonicalSignPayload({
		method: input.method,
		pathAndQuery: input.pathAndQuery,
		rawBody: input.rawBody,
		timestampMs: tsRaw,
		nonce,
		hostId: input.hostId,
	});
	let valid = false;
	try {
		valid = verify(
			null,
			Buffer.from(payload, "utf8"),
			createPublicKey(input.publicKeyPem),
			Buffer.from(sigB64, "base64"),
		);
	} catch {
		valid = false;
	}
	if (!valid) {
		return { ok: false, code: "invalid_signature", reason: "ed25519 signature verification failed" };
	}
	if (input.nonceCache && !input.nonceCache.consume(deviceId, nonce, nowMs)) {
		return { ok: false, code: "nonce_replayed", reason: "nonce already seen within replay window" };
	}
	return { ok: true, deviceId };
}

/** 审批回调卡片签名：HMAC-SHA256(hostSecret, approvalId + ":" + expiresAt) */
export function signApprovalCallback(hostSecret: string | Uint8Array, approvalId: string, expiresAt: number): string {
	return createHmac("sha256", hostSecret).update(`${approvalId}:${expiresAt}`).digest("hex");
}

export function verifyApprovalCallback(input: {
	readonly hostSecret: string | Uint8Array;
	readonly approvalId: string;
	readonly expiresAt: number;
	readonly signatureHex: string;
	readonly nowMs?: number;
}): boolean {
	if (input.expiresAt <= (input.nowMs ?? Date.now())) return false;
	const expected = Buffer.from(signApprovalCallback(input.hostSecret, input.approvalId, input.expiresAt), "hex");
	let actual: Buffer;
	try {
		actual = Buffer.from(input.signatureHex, "hex");
	} catch {
		return false;
	}
	return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** 审计摘要脱敏：剔除常见密钥与 Bearer Token。 */
export function redactSecrets(text: string, extraSecrets: readonly string[] = []): string {
	let out = text
		.replace(/\b(sk-[A-Za-z0-9_-]{8,})/g, "sk-[REDACTED]")
		.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]")
		.replace(/(token|secret|password|apikey|api_key)\s*[:=]\s*[^\s,"';]+/gi, "$1=[REDACTED]");
	for (const s of extraSecrets) {
		if (s && s.length >= 6) out = out.split(s).join("[REDACTED]");
	}
	return out;
}
