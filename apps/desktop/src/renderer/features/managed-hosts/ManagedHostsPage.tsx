import type { AuditEvent, DeviceRecord, HostHealthResponse, ManagedHost, TaskReceipt } from "@vetta/host-protocol";
import { useCallback, useEffect, useState } from "react";
import type { ManagedAgentOverview } from "../../../main/managed-hosts/ipc-contract.js";

type TabId = "agents" | "approvals" | "devices" | "audit";

interface ApprovalView {
	readonly approvalId?: string;
	readonly agentId?: string;
	readonly summary?: string;
	readonly status?: string;
	readonly expiresAt?: number;
}

const STATUS_LABEL: Record<ManagedHost["status"], string> = {
	online: "在线",
	degraded: "降级",
	offline: "离线",
	bootstrapping: "配对中",
	unverifiable: "待校验",
};

/**
 * 托管主机独立控制面板（路由 `/managed-hosts`）。
 * 纯异步经 `window.vetta.managedHosts` 调用主机控制面，不侵入本地 RuntimeHost。
 */
export function ManagedHostsPage() {
	const api = window.vetta?.managedHosts;
	const [hosts, setHosts] = useState<ManagedHost[]>([]);
	const [selectedHostId, setSelectedHostId] = useState<string | null>(null);
	const [tab, setTab] = useState<TabId>("agents");
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);

	const [health, setHealth] = useState<HostHealthResponse | null>(null);
	const [agents, setAgents] = useState<ManagedAgentOverview[]>([]);
	const [epochWarning, setEpochWarning] = useState(false);
	const [devices, setDevices] = useState<DeviceRecord[]>([]);
	const [approvals, setApprovals] = useState<ApprovalView[]>([]);
	const [auditEvents, setAuditEvents] = useState<AuditEvent[]>([]);

	// 配对表单
	const [showPair, setShowPair] = useState(false);
	const [pairLabel, setPairLabel] = useState("");
	const [pairDns, setPairDns] = useState("");
	const [pairPort, setPairPort] = useState("18790");
	const [pairNonce, setPairNonce] = useState("");
	const [pairing, setPairing] = useState(false);

	// 派单表单
	const [promptAgentId, setPromptAgentId] = useState("");
	const [promptText, setPromptText] = useState("");
	const [lastReceipt, setLastReceipt] = useState<TaskReceipt | null>(null);
	const [sending, setSending] = useState(false);

	// 只写凭据下发（明文提交后即清空）
	const [secretRef, setSecretRef] = useState("");
	const [secretValue, setSecretValue] = useState("");
	const [secretNotice, setSecretNotice] = useState<string | null>(null);

	// Agent 规格 CAS 推送表单
	const [bindAgentId, setBindAgentId] = useState("");
	const [bindModelKey, setBindModelKey] = useState("anthropic/claude-sonnet-4-5");
	const [bindRelayUrl, setBindRelayUrl] = useState("");
	const [bindSubKeyRef, setBindSubKeyRef] = useState("");
	const [bindWorkspace, setBindWorkspace] = useState("/srv/agents/ops/workspace");
	const [bindStatus, setBindStatus] = useState<string | null>(null);

	const selectedHost = hosts.find((h) => h.hostId === selectedHostId) ?? null;

	const refreshHosts = useCallback(async () => {
		if (!api) return;
		setLoading(true);
		setError(null);
		try {
			const list = await api.listHosts();
			setHosts(list);
			setSelectedHostId((prev) => (prev && list.some((h) => h.hostId === prev) ? prev : (list[0]?.hostId ?? null)));
		} catch (e) {
			setError(String(e));
		} finally {
			setLoading(false);
		}
	}, [api]);

	const refreshSelected = useCallback(
		async (hostId: string) => {
			if (!api) return;
			setError(null);
			try {
				const probe = await api.probeHost(hostId);
				setHealth(probe.health);
				setEpochWarning(probe.epochChanged);
				const [agentList, devs, apprs, audits] = await Promise.all([
					api.listAgents(hostId),
					api.listDevices(hostId),
					api.listApprovals(hostId),
					api.listAuditEvents(hostId, { limit: 100 }),
				]);
				setAgents(agentList);
				setPromptAgentId((prev) => prev || agentList[0]?.agentId || probe.health.agents[0]?.agentId || "");
				setDevices(devs);
				setApprovals(apprs as ApprovalView[]);
				setAuditEvents(audits);
			} catch (e) {
				setHealth(null);
				setAgents([]);
				setError(String(e));
			}
		},
		[api],
	);

	useEffect(() => {
		void refreshHosts();
	}, [refreshHosts]);

	useEffect(() => {
		if (selectedHostId) void refreshSelected(selectedHostId);
	}, [selectedHostId, refreshSelected]);

	async function handlePairSubmit(e: React.FormEvent) {
		e.preventDefault();
		if (!api || !pairDns.trim() || !pairNonce.trim()) return;
		setPairing(true);
		setError(null);
		try {
			const added = await api.pairHost({
				label: pairLabel.trim() || pairDns.trim(),
				dnsName: pairDns.trim(),
				tailnetIp: pairDns.trim(),
				controlPort: Number(pairPort) || 18790,
				bootstrapNonce: pairNonce.trim(),
			});
			setShowPair(false);
			setPairLabel("");
			setPairDns("");
			setPairNonce("");
			await refreshHosts();
			setSelectedHostId(added.hostId);
		} catch (err) {
			setError(String(err));
		} finally {
			setPairing(false);
		}
	}

	async function handlePutSecret(e: React.FormEvent) {
		e.preventDefault();
		if (!api || !selectedHost || !secretRef.trim() || !secretValue.trim()) return;
		setError(null);
		setSecretNotice(null);
		try {
			await api.putSecret(selectedHost.hostId, secretRef.trim(), secretValue);
			setSecretNotice(`已加密写入 ${secretRef.trim()}（只写不读，明文已清空）`);
			setSecretValue("");
		} catch (err) {
			setError(String(err));
		}
	}

	async function handleBindSpec(e: React.FormEvent) {
		e.preventDefault();
		if (!api || !selectedHost || !bindAgentId.trim() || !bindRelayUrl.trim() || !bindSubKeyRef.trim()) return;
		setError(null);
		setBindStatus(null);
		try {
			const agentId = bindAgentId.trim();
			const current = await api.getSpec(selectedHost.hostId, agentId);
			const nextRev = current.revision + 1;
			const spec = {
				tenantId: "default",
				agentId,
				hostId: selectedHost.hostId,
				enabled: true,
				specRevision: nextRev,
				specHash: `ui-${nextRev}`,
				workspacePath: bindWorkspace.trim() || `/srv/agents/${agentId}/workspace`,
				agentDir: `/var/lib/vetta-hostd/agents/${agentId}/agent`,
				profileSnapshot: {
					name: agentId,
					modelKey: bindModelKey.trim(),
					skillRefs: [],
					mcpServers: [],
				},
				modelAuth: {
					relayBaseUrl: bindRelayUrl.trim(),
					subKeyCredentialRef: bindSubKeyRef.trim(),
					attributionTags: { hostId: selectedHost.hostId, agentId },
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
					authorizedApprovers: [],
					tier1Patterns: [],
					tier2DenyPatterns: [],
				},
				ingress: current.spec?.ingress ?? { imBindings: [], schedules: [], inboundWebhooks: [] },
			};
			const res = await api.putSpec(selectedHost.hostId, agentId, {
				expectedRevision: current.revision,
				hostEpoch: health?.hostEpoch ?? selectedHost.hostEpoch,
				spec,
			});
			if ("error" in res) {
				setBindStatus(`同步冲突（${res.error}），远端当前 revision=${res.currentRevision}，已阻止覆盖。`);
				return;
			}
			setBindStatus(`规格已推送（revision=${res.revision}）`);
			await refreshSelected(selectedHost.hostId);
		} catch (err) {
			setError(String(err));
		}
	}

	async function handleDispatch(e: React.FormEvent) {
		e.preventDefault();
		if (!api || !selectedHost || !promptAgentId.trim() || !promptText.trim()) return;
		setSending(true);
		setError(null);
		try {
			const id = `desk-${Date.now()}`;
			const receipt = await api.submitTrigger(selectedHost.hostId, promptAgentId.trim(), {
				protocolVersion: 1,
				triggerId: id,
				tenantId: "default",
				hostId: selectedHost.hostId,
				agentId: promptAgentId.trim(),
				source: "desktop",
				idempotencyKey: id,
				sessionKey: `interactive:${promptAgentId.trim()}:desktop`,
				actor: { tenantId: "default", actorKind: "human_tailscale", actorId: "desktop", scopes: ["session:prompt"] },
				unattended: false,
				payload: { text: promptText.trim() },
				createdAt: Date.now(),
			});
			setLastReceipt(receipt);
			setPromptText("");
		} catch (err) {
			setError(String(err));
		} finally {
			setSending(false);
		}
	}

	if (!api) {
		return (
			<div className="p-6 text-sm text-foreground">
				当前运行环境未挂载托管主机接口（`window.vetta.managedHosts` 不可用）。
			</div>
		);
	}

	return (
		<div className="flex h-full min-h-0 flex-col bg-background text-foreground">
			<header className="flex items-center justify-between border-b border-border px-5 py-3">
				<div>
					<h1 className="text-base font-semibold">托管主机</h1>
					<p className="text-xs text-muted-foreground">
						自有 Linux 主机 7×24 常驻 Bot，经 Tailscale 控制面直连。跨地域若走境外 DERP（实测 162–244ms）操作会有顿感。
					</p>
				</div>
				<div className="flex items-center gap-2">
					<button
						type="button"
						onClick={() => void refreshHosts()}
						className="rounded border border-border px-3 py-1.5 text-xs hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
					>
						刷新列表
					</button>
					<button
						type="button"
						onClick={() => setShowPair((v) => !v)}
						className="rounded bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90 focus-visible:outline-2 focus-visible:outline-ring"
					>
						{showPair ? "收起配对" : "配对新主机"}
					</button>
				</div>
			</header>

			{error && (
				<div role="alert" className="border-b border-destructive/40 bg-destructive/10 px-5 py-2 text-xs text-destructive">
					{error}
				</div>
			)}

			{showPair && (
				<form
					onSubmit={handlePairSubmit}
					className="grid grid-cols-1 gap-3 border-b border-border bg-muted/30 px-5 py-4 md:grid-cols-4"
				>
					<label className="flex flex-col gap-1 text-xs">
						<span>主机名称</span>
						<input
							value={pairLabel}
							onChange={(e) => setPairLabel(e.target.value)}
							placeholder="如 HK VPS"
							className="rounded border border-border bg-background px-2.5 py-1.5 text-xs focus-visible:outline-2 focus-visible:outline-ring"
						/>
					</label>
					<label className="flex flex-col gap-1 text-xs">
						<span>Tailscale 域名或 IP</span>
						<input
							required
							value={pairDns}
							onChange={(e) => setPairDns(e.target.value)}
							placeholder="host.tailnet.ts.net"
							className="rounded border border-border bg-background px-2.5 py-1.5 text-xs focus-visible:outline-2 focus-visible:outline-ring"
						/>
					</label>
					<label className="flex flex-col gap-1 text-xs">
						<span>一次性 Bootstrap Nonce</span>
						<input
							required
							value={pairNonce}
							onChange={(e) => setPairNonce(e.target.value)}
							placeholder="经 vetta-hostd pair-nonce 注入后取得"
							className="rounded border border-border bg-background px-2.5 py-1.5 text-xs font-mono focus-visible:outline-2 focus-visible:outline-ring"
						/>
					</label>
					<div className="flex items-end gap-2">
						<label className="flex w-20 flex-col gap-1 text-xs">
							<span>端口</span>
							<input
								value={pairPort}
								onChange={(e) => setPairPort(e.target.value)}
								className="rounded border border-border bg-background px-2 py-1.5 text-xs font-mono focus-visible:outline-2 focus-visible:outline-ring"
							/>
						</label>
						<button
							type="submit"
							disabled={pairing}
							className="rounded bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-ring"
						>
							{pairing ? "配对中..." : "完成配对"}
						</button>
					</div>
				</form>
			)}

			<div className="flex min-h-0 flex-1">
				<aside className="w-64 shrink-0 overflow-y-auto border-r border-border p-3">
					{loading ? (
						<p className="px-2 py-4 text-xs text-muted-foreground">正在读取托管主机...</p>
					) : hosts.length === 0 ? (
						<p className="px-2 py-4 text-xs text-muted-foreground">
							尚无已配对主机。先在主机运行 install.sh，再点右上角「配对新主机」。
						</p>
					) : (
						<ul className="space-y-1.5">
							{hosts.map((host) => {
								const active = host.hostId === selectedHostId;
								return (
									<li key={host.hostId}>
										<button
											type="button"
											onClick={() => setSelectedHostId(host.hostId)}
											className={`flex w-full flex-col rounded border px-3 py-2 text-left text-xs focus-visible:outline-2 focus-visible:outline-ring ${
												active ? "border-primary bg-muted" : "border-transparent hover:bg-muted/50"
											}`}
										>
											<div className="flex items-center justify-between gap-2">
												<span className="truncate font-medium">{host.label}</span>
												<span className="shrink-0 rounded border border-border px-1.5 py-0.5 text-[10px]">
													{STATUS_LABEL[host.status]}
												</span>
											</div>
											<span className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
												{host.tailscale.dnsName}:{host.tailscale.controlPort}
											</span>
										</button>
									</li>
								);
							})}
						</ul>
					)}
				</aside>

				<main className="flex min-w-0 flex-1 flex-col overflow-y-auto p-5">
					{!selectedHost ? (
						<p className="text-xs text-muted-foreground">在左侧选择一台主机以查看智能体、审批队列、设备与审计日志。</p>
					) : (
						<>
							<div className="mb-4 flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
								<div>
									<h2 className="text-sm font-semibold">{selectedHost.label}</h2>
									<p className="font-mono text-[11px] text-muted-foreground">
										hostId={selectedHost.hostId} · epoch={selectedHost.hostEpoch.slice(0, 8)} · v
										{selectedHost.daemonVersion}
									</p>
								</div>
								<div className="flex items-center gap-2">
									<button
										type="button"
										onClick={() => void refreshSelected(selectedHost.hostId)}
										className="rounded border border-border px-2.5 py-1 text-xs hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
									>
										重新探活
									</button>
									<button
										type="button"
										onClick={async () => {
											await api.removeHost(selectedHost.hostId);
											await refreshHosts();
										}}
										className="rounded border border-destructive/40 px-2.5 py-1 text-xs text-destructive hover:bg-destructive/10 focus-visible:outline-2 focus-visible:outline-ring"
									>
										移除登记
									</button>
								</div>
							</div>

							{epochWarning && (
								<div role="alert" className="mb-4 rounded border border-amber-500/50 bg-amber-500/10 p-3 text-xs">
									检测到主机 `hostEpoch` 已变化（可能重装或快照回滚）。同步 Agent 规格前请先核对远端状态，系统已阻止自动覆盖。
								</div>
							)}

							<nav className="mb-4 flex gap-2 border-b border-border pb-2" aria-label="主机管理页签">
								{(
									[
										["agents", `智能体与派单 (${agents.length})`],
										["approvals", `审批队列 (${approvals.filter((a) => a.status === "pending").length})`],
										["devices", `设备与安全 (${devices.length})`],
										["audit", `审计日志 (${auditEvents.length})`],
									] as const
								).map(([id, label]) => (
									<button
										key={id}
										type="button"
										onClick={() => setTab(id)}
										className={`rounded px-3 py-1 text-xs focus-visible:outline-2 focus-visible:outline-ring ${
											tab === id ? "bg-muted font-medium" : "text-muted-foreground hover:bg-muted/40"
										}`}
									>
										{label}
									</button>
								))}
							</nav>

							{tab === "agents" && (
								<div className="space-y-4">
									<section>
										<h3 className="mb-2 text-xs font-medium text-muted-foreground">主机上的智能体</h3>
										{agents.length === 0 ? (
											<p className="text-xs text-muted-foreground">该主机尚无已配置的智能体，可在下方推送规格并写入子 Key。</p>
										) : (
											<div className="space-y-2">
												{agents.map((ag) => (
													<div
														key={ag.agentId}
														className="flex items-center justify-between rounded border border-border px-3 py-2 text-xs"
													>
														<div>
															<span className="font-medium">{ag.agentId}</span>
															<span className="ml-2 text-muted-foreground">
																{ag.running ? "运行中" : "已停止"} · rev {ag.appliedRevision} · 活跃回合 {ag.activeTurns ?? 0}
																{ag.imGateways && ag.imGateways.length > 0
																	? ` · IM ${ag.imGateways.map((g) => `${g.channel}:${g.status}`).join(", ")}`
																	: ""}
															</span>
														</div>
														<div className="flex gap-1.5">
															<button
																type="button"
																onClick={async () => {
																	await api.agentAction(selectedHost.hostId, ag.agentId, ag.running ? "stop" : "start");
																	await refreshSelected(selectedHost.hostId);
																}}
																className="rounded border border-border px-2 py-1 text-xs hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
															>
																{ag.running ? "停止" : "启动"}
															</button>
															<button
																type="button"
																onClick={() => void api.abortSession(selectedHost.hostId, `interactive:${ag.agentId}:desktop`)}
																className="rounded border border-destructive/40 px-2 py-1 text-xs text-destructive hover:bg-destructive/10 focus-visible:outline-2 focus-visible:outline-ring"
															>
																急停
															</button>
														</div>
													</div>
												))}
											</div>
										)}
									</section>

									<form onSubmit={handleBindSpec} className="space-y-2 rounded border border-border p-3">
										<h3 className="text-xs font-medium">绑定 / 同步智能体规格（CAS）</h3>
										<div className="grid grid-cols-1 gap-2 md:grid-cols-3">
											<input
												required
												value={bindAgentId}
												onChange={(e) => setBindAgentId(e.target.value)}
												placeholder="agentId（如 ops）"
												className="rounded border border-border bg-background px-2.5 py-1.5 text-xs focus-visible:outline-2 focus-visible:outline-ring"
											/>
											<input
												required
												value={bindModelKey}
												onChange={(e) => setBindModelKey(e.target.value)}
												placeholder="provider/model"
												className="rounded border border-border bg-background px-2.5 py-1.5 text-xs font-mono focus-visible:outline-2 focus-visible:outline-ring"
											/>
											<input
												required
												value={bindSubKeyRef}
												onChange={(e) => setBindSubKeyRef(e.target.value)}
												placeholder="子 Key 引用（如 cred:ops）"
												className="rounded border border-border bg-background px-2.5 py-1.5 text-xs font-mono focus-visible:outline-2 focus-visible:outline-ring"
											/>
											<input
												required
												value={bindRelayUrl}
												onChange={(e) => setBindRelayUrl(e.target.value)}
												placeholder="AI 中转站 URL（https://.../v1）"
												className="rounded border border-border bg-background px-2.5 py-1.5 text-xs font-mono md:col-span-2 focus-visible:outline-2 focus-visible:outline-ring"
											/>
											<input
												value={bindWorkspace}
												onChange={(e) => setBindWorkspace(e.target.value)}
												placeholder="工作目录"
												className="rounded border border-border bg-background px-2.5 py-1.5 text-xs font-mono focus-visible:outline-2 focus-visible:outline-ring"
											/>
										</div>
										<div className="flex items-center justify-between gap-2">
											<span className="text-[11px] text-muted-foreground">{bindStatus ?? "默认加固 bwrap 无网络隔离"}</span>
											<button
												type="submit"
												className="rounded bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground focus-visible:outline-2 focus-visible:outline-ring"
											>
												推送规格
											</button>
										</div>
									</form>

									<form onSubmit={handlePutSecret} className="space-y-2 rounded border border-border p-3">
										<h3 className="text-xs font-medium">下发凭据（只写不读）</h3>
										<div className="flex flex-wrap gap-2">
											<input
												required
												value={secretRef}
												onChange={(e) => setSecretRef(e.target.value)}
												placeholder="credentialRef（如 cred:ops 或 im:feishu）"
												className="w-56 rounded border border-border bg-background px-2.5 py-1.5 text-xs font-mono focus-visible:outline-2 focus-visible:outline-ring"
											/>
											<input
												required
												type="password"
												value={secretValue}
												onChange={(e) => setSecretValue(e.target.value)}
												placeholder="虚拟子 Key 或 IM 凭据 JSON"
												className="min-w-48 flex-1 rounded border border-border bg-background px-2.5 py-1.5 text-xs font-mono focus-visible:outline-2 focus-visible:outline-ring"
											/>
											<button
												type="submit"
												className="rounded border border-border px-3 py-1.5 text-xs hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
											>
												加密写入主机
											</button>
										</div>
										{secretNotice && <p className="text-[11px] text-muted-foreground">{secretNotice}</p>}
									</form>

									<form onSubmit={handleDispatch} className="space-y-2 rounded border border-border p-3">
										<h3 className="text-xs font-medium">向远端智能体派单</h3>
										<div className="flex gap-2">
											<input
												required
												value={promptAgentId}
												onChange={(e) => setPromptAgentId(e.target.value)}
												placeholder="agentId（如 ops）"
												className="w-40 rounded border border-border bg-background px-2.5 py-1.5 text-xs focus-visible:outline-2 focus-visible:outline-ring"
											/>
											<input
												required
												value={promptText}
												onChange={(e) => setPromptText(e.target.value)}
												placeholder="输入任务或指令..."
												className="flex-1 rounded border border-border bg-background px-2.5 py-1.5 text-xs focus-visible:outline-2 focus-visible:outline-ring"
											/>
											<button
												type="submit"
												disabled={sending}
												className="rounded bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-ring"
											>
												{sending ? "发送中..." : "派发"}
											</button>
										</div>
										{lastReceipt && (
											<pre className="max-h-40 overflow-auto rounded bg-muted p-2 font-mono text-[11px]">
												{`[${lastReceipt.status}] ${lastReceipt.outputText ?? lastReceipt.error ?? lastReceipt.turnId}`}
											</pre>
										)}
									</form>
								</div>
							)}

							{tab === "approvals" && (
								<div className="space-y-3">
									<p className="rounded border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
										审批超时或主机重启一律按拒绝处理（fail-closed）。微信 iLink 受 24 小时 / 10 条被动窗限制，不可作为审批主通道。
									</p>
									{approvals.length === 0 ? (
										<p className="text-xs text-muted-foreground">当前没有审批记录。</p>
									) : (
										<ul className="space-y-2">
											{approvals.map((item) => (
												<li
													key={item.approvalId}
													className="flex items-center justify-between rounded border border-border px-3 py-2 text-xs"
												>
													<div>
														<div className="font-medium">
															{item.agentId} · {item.summary || item.approvalId}
														</div>
														<div className="text-[11px] text-muted-foreground">状态：{item.status}</div>
													</div>
													{item.status === "pending" && item.approvalId && (
														<div className="flex gap-1.5">
															<button
																type="button"
																onClick={async () => {
																	await api.decideApproval(selectedHost.hostId, item.approvalId!, {
																		decision: "approved",
																	});
																	await refreshSelected(selectedHost.hostId);
																}}
																className="rounded bg-primary px-2.5 py-1 text-xs text-primary-foreground focus-visible:outline-2 focus-visible:outline-ring"
															>
																批准
															</button>
															<button
																type="button"
																onClick={async () => {
																	await api.decideApproval(selectedHost.hostId, item.approvalId!, {
																		decision: "denied",
																	});
																	await refreshSelected(selectedHost.hostId);
																}}
																className="rounded border border-destructive/40 px-2.5 py-1 text-xs text-destructive focus-visible:outline-2 focus-visible:outline-ring"
															>
																拒绝
															</button>
														</div>
													)}
												</li>
											))}
										</ul>
									)}
								</div>
							)}

							{tab === "devices" && (
								<div className="space-y-2">
									{devices.length === 0 ? (
										<p className="text-xs text-muted-foreground">暂无已配对设备。</p>
									) : (
										devices.map((dev) => (
											<div
												key={dev.deviceId}
												className="flex items-center justify-between rounded border border-border px-3 py-2 text-xs"
											>
												<div>
													<div className="font-medium">
														{dev.label} <span className="font-mono text-muted-foreground">({dev.deviceId})</span>
													</div>
													<div className="font-mono text-[11px] text-muted-foreground">
														{dev.revokedAt ? "已吊销" : `指纹 ${dev.publicKeyFingerprint.slice(0, 16)}...`}
													</div>
												</div>
												{!dev.revokedAt && (
													<button
														type="button"
														onClick={async () => {
															await api.revokeDevice(selectedHost.hostId, dev.deviceId);
															await refreshSelected(selectedHost.hostId);
														}}
														className="rounded border border-destructive/40 px-2.5 py-1 text-xs text-destructive hover:bg-destructive/10 focus-visible:outline-2 focus-visible:outline-ring"
													>
														吊销设备
													</button>
												)}
											</div>
										))
									)}
								</div>
							)}

							{tab === "audit" && (
								<div className="space-y-2">
									{auditEvents.length === 0 ? (
										<p className="text-xs text-muted-foreground">暂无审计记录。</p>
									) : (
										<ul className="space-y-1.5">
											{auditEvents.map((ev) => (
												<li key={ev.eventId} className="rounded border border-border px-3 py-2 text-xs">
													<div className="flex items-center justify-between gap-2">
														<span className="font-mono font-medium">
															[{ev.category}] {ev.action} · {ev.outcome}
														</span>
														<span className="font-mono text-[11px] text-muted-foreground">
															{new Date(ev.ts).toLocaleString()}
														</span>
													</div>
													<div className="mt-0.5 text-[11px] text-muted-foreground">
														{ev.actor.actorKind}:{ev.actor.actorId}
														{ev.agentId ? ` · agent=${ev.agentId}` : ""} · {ev.summary}
													</div>
												</li>
											))}
										</ul>
									)}
								</div>
							)}
						</>
					)}
				</main>
			</div>
		</div>
	);
}
