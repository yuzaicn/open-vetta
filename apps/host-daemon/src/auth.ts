/**
 * 控制面鉴权：两道闸。
 * 1. 传输层：Tailscale WhoIs（本机自访一律拒）。V1 只提供 LocalAPI 实现，接口留出 V2 企业替代。
 * 2. 设备层：Ed25519 请求签名 + 60s 时钟窗 + 120s Nonce 去重（见 @vetta/host-protocol/signing）。
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { TransportAuthAdapter, TransportPeerIdentity } from "@vetta/host-protocol";

const execFileAsync = promisify(execFile);

export interface WhoIsResult {
	readonly StableID: string;
	readonly Name: string;
	readonly User: number;
	readonly UserProfile?: { readonly LoginName?: string };
}

/**
 * 通过宿主机 tailscaled LocalAPI 查来源身份，而不是 tsnet：
 * 整机只占一个 Tailscale 节点，免费额度与运维都省。
 */
export class TailscaleWhoIsAdapter implements TransportAuthAdapter {
	constructor(
		private readonly options: {
			readonly tailscaleBinPath?: string;
			readonly selfNodeId: () => string | undefined;
		},
	) {}

	async verifyPeer(req: unknown): Promise<TransportPeerIdentity | null> {
		const remoteAddress = (req as { socket?: { remoteAddress?: string } })?.socket?.remoteAddress;
		if (!remoteAddress) return null;
		const ip = remoteAddress.replace(/^::ffff:/, "");
		// 回环来源只可能是本机进程；控制面不接受本机自访，否则沙箱逃逸即等于提权。
		if (ip === "127.0.0.1" || ip === "::1") return null;

		let whois: WhoIsResult;
		try {
			const { stdout } = await execFileAsync(this.options.tailscaleBinPath ?? "tailscale", ["whois", "--json", ip], {
				timeout: 5000,
			});
			whois = (JSON.parse(stdout) as { Node: WhoIsResult }).Node;
		} catch {
			return null;
		}
		if (!whois?.StableID) return null;
		const self = this.options.selfNodeId();
		return {
			nodeId: whois.StableID,
			userLogin: whois.UserProfile?.LoginName,
			isSelf: self !== undefined && whois.StableID === self,
		};
	}
}

/** 测试与内网 V2 用的静态适配器：仅按代理注入的可信节点头判定。 */
export class StaticPeerAuthAdapter implements TransportAuthAdapter {
	constructor(private readonly resolve: (req: unknown) => TransportPeerIdentity | null) {}
	async verifyPeer(req: unknown): Promise<TransportPeerIdentity | null> {
		return this.resolve(req);
	}
}
