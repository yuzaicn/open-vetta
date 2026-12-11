/**
 * 凭据存储：无头主机没有 Electron safeStorage，可用路径有三条，按优先级回退。
 *
 * 1. systemd 凭据（LoadCredentialEncrypted=）：由 systemd 解密后以 0400 文件放在 $CREDENTIALS_DIRECTORY。
 *    密钥从不落我们的磁盘，也不进进程 env。
 * 2. 本机 0600 信封加密文件：用于 macOS launchd 与非 systemd 场景。
 * 3. 内存注入：由调用方（桌面/安装脚本）经 stdin 或 fd 3 传入，进程退出即消失。
 *
 * 绝不使用 /etc/vetta/host.key：PoC 1 实测加固沙箱仍只读挂载整个 /etc。
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface CredentialStoreOptions {
	/** 0700 目录，通常 /var/lib/vetta-hostd/secrets。 */
	readonly secretsDir: string;
	/** systemd 注入的凭据目录；存在 host-master 时自动启用 AES-256-GCM 落盘信封加密。 */
	readonly systemdCredentialsDir?: string;
}

const REF_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const ENVELOPE_PREFIX = "v1:gcm:";

export class CredentialStore {
	private readonly masterKey: Buffer | null;

	constructor(private readonly options: CredentialStoreOptions) {
		this.masterKey = this.loadMasterKey();
	}

	private loadMasterKey(): Buffer | null {
		if (!this.options.systemdCredentialsDir) return null;
		const masterPath = join(this.options.systemdCredentialsDir, "host-master");
		if (!existsSync(masterPath)) return null;
		const raw = readFileSync(masterPath);
		return createHash("sha256").update(raw).digest();
	}

	get isEnvelopeEncrypted(): boolean {
		return this.masterKey !== null;
	}

	private assertValidRef(credentialRef: string): void {
		// credentialRef 会拼进文件路径，必须限制字符集，杜绝 ../ 穿越。
		if (!REF_PATTERN.test(credentialRef) || credentialRef.includes("..")) {
			throw new Error(`invalid credentialRef: ${credentialRef}`);
		}
	}

	private fileFor(credentialRef: string): string {
		// Windows 文件名不允许冒号（NTFS 会当成备用数据流），落盘名统一转义。
		return join(this.options.secretsDir, `${credentialRef.replaceAll(":", "%3A")}.secret`);
	}

	/** 只写不读：控制面只暴露写入，读取仅在本进程内发生。 */
	put(credentialRef: string, value: string): void {
		this.assertValidRef(credentialRef);
		mkdirSync(this.options.secretsDir, { recursive: true, mode: 0o700 });
		chmodSync(this.options.secretsDir, 0o700);
		const path = this.fileFor(credentialRef);
		let payload = value;
		if (this.masterKey) {
			const iv = randomBytes(12);
			const cipher = createCipheriv("aes-256-gcm", this.masterKey, iv);
			cipher.setAAD(Buffer.from(credentialRef, "utf8"));
			const enc = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
			const tag = cipher.getAuthTag();
			payload = `${ENVELOPE_PREFIX}${iv.toString("base64")}:${tag.toString("base64")}:${enc.toString("base64")}`;
		}
		writeFileSync(path, payload, { mode: 0o600 });
		chmodSync(path, 0o600);
	}

	/** 进程内读取；调用方必须立即用完并从内存清除，不得写入 env 或 argv。 */
	read(credentialRef: string): string | null {
		this.assertValidRef(credentialRef);
		if (this.options.systemdCredentialsDir) {
			const sysd = join(this.options.systemdCredentialsDir, credentialRef);
			if (existsSync(sysd)) return readFileSync(sysd, "utf8").trim();
		}
		const path = this.fileFor(credentialRef);
		if (!existsSync(path)) return null;
		const raw = readFileSync(path, "utf8").trim();
		if (raw.startsWith(ENVELOPE_PREFIX)) {
			if (!this.masterKey) throw new Error(`encrypted credential ${credentialRef} requires host-master`);
			const [ivB64, tagB64, ctB64] = raw.slice(ENVELOPE_PREFIX.length).split(":");
			const decipher = createDecipheriv("aes-256-gcm", this.masterKey, Buffer.from(ivB64, "base64"));
			decipher.setAAD(Buffer.from(credentialRef, "utf8"));
			decipher.setAuthTag(Buffer.from(tagB64, "base64"));
			return Buffer.concat([decipher.update(Buffer.from(ctB64, "base64")), decipher.final()]).toString("utf8");
		}
		return raw;
	}

	remove(credentialRef: string): void {
		this.assertValidRef(credentialRef);
		rmSync(this.fileFor(credentialRef), { force: true });
	}

	listRefs(): string[] {
		try {
			return readFileSync(join(this.options.secretsDir, ".index"), "utf8").split("\n").filter(Boolean);
		} catch {
			return [];
		}
	}
}
