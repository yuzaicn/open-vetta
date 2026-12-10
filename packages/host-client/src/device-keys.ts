import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	type DeviceRecord,
	DeviceRecordSchema,
	fingerprintPublicKey,
	generateDeviceKeyPair,
} from "@vetta/host-protocol";

export interface DeviceKeyStoreOptions {
	/** 设备密钥目录，权限 0700。默认 <vettaHome>/managed-hosts/devices。 */
	readonly baseDir: string;
	readonly deviceId: string;
}

interface StoredDeviceKey {
	readonly deviceId: string;
	readonly label: string;
	readonly publicKeyPem: string;
	readonly privateKeyPem: string;
	readonly fingerprint: string;
	readonly pairedAt: number;
}

/**
 * 设备私钥只落本机 0600 文件，不进 keychain 也不进 env：
 * 无头主机侧不存在可用的 Electron 保险库，而设备签名本身就是发起方一侧的信任根。
 */
export class DeviceKeyStore {
	private readonly keyFile: string;
	private readonly recordFile: string;

	constructor(private readonly options: DeviceKeyStoreOptions) {
		this.keyFile = join(options.baseDir, `${options.deviceId}.key.json`);
		this.recordFile = join(options.baseDir, `${options.deviceId}.record.json`);
	}

	static createDirs(baseDir: string): void {
		mkdirSync(baseDir, { recursive: true, mode: 0o700 });
		chmodSync(baseDir, 0o700);
	}

	load(): StoredDeviceKey | null {
		try {
			const raw = JSON.parse(readFileSync(this.keyFile, "utf8")) as StoredDeviceKey;
			if (!raw.privateKeyPem || !raw.publicKeyPem) return null;
			return raw;
		} catch {
			return null;
		}
	}

	/** 首次配对时生成；已有密钥则原样返回，绝不在配对重试时换密钥。 */
	ensure(label: string): StoredDeviceKey {
		const existing = this.load();
		if (existing) return existing;
		const kp = generateDeviceKeyPair();
		const stored: StoredDeviceKey = {
			deviceId: this.options.deviceId,
			label,
			publicKeyPem: kp.publicKeyPem,
			privateKeyPem: kp.privateKeyPem,
			fingerprint: kp.fingerprint,
			pairedAt: Date.now(),
		};
		DeviceKeyStore.createDirs(this.options.baseDir);
		writeFileSync(this.keyFile, JSON.stringify(stored), { mode: 0o600 });
		chmodSync(this.keyFile, 0o600);
		return stored;
	}

	saveHostRecord(
		hostId: string,
		record: Omit<DeviceRecord, "publicKeyFingerprint"> & { publicKeyFingerprint?: string },
	): void {
		const dir = join(this.options.baseDir, "records");
		DeviceKeyStore.createDirs(dir);
		const parsed = DeviceRecordSchema.parse({
			...record,
			publicKeyFingerprint: record.publicKeyFingerprint ?? fingerprintPublicKey(record.publicKey),
		});
		const target = join(dir, `${hostId}.json`);
		mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
		writeFileSync(target, JSON.stringify(parsed), { mode: 0o600 });
		chmodSync(target, 0o600);
	}

	readHostRecord(hostId: string): DeviceRecord | null {
		try {
			return DeviceRecordSchema.parse(
				JSON.parse(readFileSync(join(this.options.baseDir, "records", `${hostId}.json`), "utf8")),
			);
		} catch {
			return null;
		}
	}

	/** 离线吊销队列：主机不在线时先入队，重连后首包补发。 */
	enqueueRevocation(deviceId: string): void {
		const path = join(this.options.baseDir, "revoked-queue.json");
		let queue: string[] = [];
		try {
			queue = JSON.parse(readFileSync(path, "utf8")) as string[];
		} catch {
			queue = [];
		}
		if (!queue.includes(deviceId)) queue.push(deviceId);
		DeviceKeyStore.createDirs(this.options.baseDir);
		writeFileSync(path, JSON.stringify(queue), { mode: 0o600 });
		chmodSync(path, 0o600);
	}

	drainRevocations(): string[] {
		const path = join(this.options.baseDir, "revoked-queue.json");
		try {
			const queue = JSON.parse(readFileSync(path, "utf8")) as string[];
			writeFileSync(path, "[]", { mode: 0o600 });
			return queue;
		} catch {
			return [];
		}
	}

	get recordPath(): string {
		return this.recordFile;
	}
}
