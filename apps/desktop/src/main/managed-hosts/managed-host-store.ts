import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DeviceKeyStore } from "@vetta/host-client";
import { type ManagedHost, ManagedHostSchema } from "@vetta/host-protocol";

export interface ManagedHostRecord extends ManagedHost {
	/** 控制面协议，默认 https（Tailnet Serve）；测试与局域网可设 http。 */
	readonly controlScheme?: "https" | "http";
}

interface StoreFile {
	readonly version: 1;
	readonly deviceId: string;
	readonly hosts: ManagedHostRecord[];
}

/**
 * 托管主机清单独立落盘于 managed-hosts.json，不经 desktop-config.json，
 * 与 SshHost 仅通过可选 sshHostId 关联，保持上游零耦合。
 */
export class ManagedHostStore {
	private readonly storeFile: string;
	private readonly keysDir: string;

	constructor(
		baseDir: string,
		private readonly defaultDeviceId: string = "desktop-local",
	) {
		this.storeFile = join(baseDir, "managed-hosts.json");
		this.keysDir = join(baseDir, "managed-host-devices");
	}

	private readDocument(): StoreFile {
		if (!existsSync(this.storeFile)) {
			return { version: 1, deviceId: this.defaultDeviceId, hosts: [] };
		}
		const raw = JSON.parse(readFileSync(this.storeFile, "utf8")) as Partial<StoreFile>;
		const hosts = (Array.isArray(raw.hosts) ? raw.hosts : []).map((h) => ({
			...ManagedHostSchema.parse(h),
			controlScheme: h.controlScheme === "http" ? ("http" as const) : ("https" as const),
		}));
		return { version: 1, deviceId: raw.deviceId || this.defaultDeviceId, hosts };
	}

	private writeDocument(doc: StoreFile): void {
		const dir = dirname(this.storeFile);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		writeFileSync(this.storeFile, JSON.stringify(doc, null, 2), { mode: 0o600 });
		chmodSync(this.storeFile, 0o600);
	}

	getDeviceKeyStore(): DeviceKeyStore {
		const doc = this.readDocument();
		return new DeviceKeyStore({ baseDir: this.keysDir, deviceId: doc.deviceId });
	}

	list(): ManagedHostRecord[] {
		return this.readDocument().hosts;
	}

	get(hostId: string): ManagedHostRecord | undefined {
		return this.list().find((h) => h.hostId === hostId);
	}

	upsert(host: ManagedHostRecord): ManagedHostRecord {
		const parsed = ManagedHostSchema.parse(host);
		const record: ManagedHostRecord = { ...parsed, controlScheme: host.controlScheme ?? "https" };
		const doc = this.readDocument();
		const idx = doc.hosts.findIndex((h) => h.hostId === record.hostId);
		const next = [...doc.hosts];
		if (idx >= 0) next[idx] = record;
		else next.push(record);
		this.writeDocument({ ...doc, hosts: next });
		return record;
	}

	remove(hostId: string): void {
		const doc = this.readDocument();
		this.writeDocument({ ...doc, hosts: doc.hosts.filter((h) => h.hostId !== hostId) });
	}
}
