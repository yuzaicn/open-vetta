import {
	activeSessionRuntimeIdAtom,
	modelImageInputNoticeBySessionAtom,
	retryProgressAtom,
	sessionRecoveryRequiredBySessionAtom,
	setSessionRecoveryRequiredAtom,
} from "@shared/store/atoms";
import { MessageListFooter as MessageListFooterPrimitive } from "@vetta-org/theme-ui/chat";
import { useAtomValue, useSetAtom } from "jotai";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { PluginTurnCardHost } from "../../plugins/components/PluginTurnCardHost";
import { fullHistoryToChat } from "../services/chat-service";
import { classifyChatError } from "../services/classifyChatError";
import { dispatchConversationFeed, nextConversationHistoryRevision } from "../services/conversation-feed-store";
import { StreamingIndicator } from "../components/message-list/AssistantMessage";
import { WorkflowFooterItems } from "./WorkflowFooterItems";

export const MessageListFooter = memo(function MessageListFooter({
	isCompacting,
	pendingLabel,
	waiting,
	sessionId,
}: {
	isCompacting: boolean;
	pendingLabel?: string;
	/** Runtime state; true while the live reply has not produced visible content. */
	waiting: boolean;
	/** Workflows only exist for an established live session. */
	sessionId?: string;
}) {
	const { t } = useTranslation("chat");
	const retryProgress = useAtomValue(retryProgressAtom);
	const noticeRuntimeId = useAtomValue(activeSessionRuntimeIdAtom);
	const imageNotices = useAtomValue(modelImageInputNoticeBySessionAtom);
	const setImageNotices = useSetAtom(modelImageInputNoticeBySessionAtom);
	const recoveryRequiredBySession = useAtomValue(sessionRecoveryRequiredBySessionAtom);
	const setSessionRecoveryRequired = useSetAtom(setSessionRecoveryRequiredAtom);
	const imageNotice = noticeRuntimeId ? imageNotices[noticeRuntimeId] : undefined;
	const recoveryRequired = Boolean(noticeRuntimeId && recoveryRequiredBySession[noticeRuntimeId]);
	const [recovering, setRecovering] = useState(false);
	const [recoveryError, setRecoveryError] = useState<string | null>(null);
	const activeRuntimeIdRef = useRef(noticeRuntimeId);
	const mountedRef = useRef(true);
	activeRuntimeIdRef.current = noticeRuntimeId;
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);
	useEffect(() => {
		setRecovering(false);
		setRecoveryError(null);
	}, [noticeRuntimeId]);
	const dismissImageNotice = useCallback(() => {
		if (!noticeRuntimeId) return;
		setImageNotices((previous) => {
			const { [noticeRuntimeId]: _dismissed, ...rest } = previous;
			return rest;
		});
	}, [noticeRuntimeId, setImageNotices]);
	const handleRecoverSession = useCallback(() => {
		if (!noticeRuntimeId || recovering) return;
		const targetRuntimeId = noticeRuntimeId;
		setRecovering(true);
		setRecoveryError(null);
		void (async () => {
			try {
				const recovered = await window.vetta.session.recover(targetRuntimeId);
				setSessionRecoveryRequired({ runtimeId: targetRuntimeId, required: Boolean(recovered.recoveryRequired) });
				if (!mountedRef.current || activeRuntimeIdRef.current !== targetRuntimeId) return;
				const revision = nextConversationHistoryRevision();
				const history = await window.vetta.session.getFullHistory(targetRuntimeId);
				if (!mountedRef.current || activeRuntimeIdRef.current !== targetRuntimeId) return;
				dispatchConversationFeed({
					type: "history.loaded",
					runtimeId: targetRuntimeId,
					items: fullHistoryToChat(history),
					revision,
				});
			} catch (error) {
				if (!mountedRef.current || activeRuntimeIdRef.current !== targetRuntimeId) return;
				const detail = error instanceof Error ? error.message : String(error);
				setRecoveryError(t("messageList.sessionRecoveryFailed", { error: detail }));
			} finally {
				if (mountedRef.current && activeRuntimeIdRef.current === targetRuntimeId) {
					setRecovering(false);
				}
			}
		})();
	}, [noticeRuntimeId, recovering, setSessionRecoveryRequired, t]);
	const retryKind = retryProgress ? classifyChatError(retryProgress.errorMessage, retryProgress.details) : undefined;
	const retryLabel = retryProgress
		? t("messageList.retryIndicator", {
				attempt: retryProgress.attempt,
				maxAttempts: retryProgress.maxAttempts,
			})
		: null;
	const retryDetail = retryKind
		? t("messageList.retryReason", {
				reason: t(`messageList.errorBlock.kinds.${retryKind}.title`),
			})
		: null;
	return (
		<MessageListFooterPrimitive.Root>
			<MessageListFooterPrimitive.Presence>
				{pendingLabel ? (
					<MessageListFooterPrimitive.Pending key="pending" label={pendingLabel} />
				) : null}
				{isCompacting ? (
					<MessageListFooterPrimitive.Compacting
						key="compacting"
						label={t("messageList.compactionIndicator")}
					/>
				) : null}
				{!isCompacting && retryLabel ? (
					<MessageListFooterPrimitive.Retry
						key="retrying"
						label={retryLabel}
						detail={retryDetail}
					/>
				) : null}
				{recoveryRequired ? (
					<MessageListFooterPrimitive.Notice
						key="session-recovery"
						label={recoveryError ?? t("messageList.sessionRecoveryRequired")}
						actionLabel={recovering ? t("messageList.sessionRecovering") : t("messageList.recoverSession")}
						actionDisabled={recovering}
						onAction={handleRecoverSession}
					/>
				) : null}
				{imageNotice ? (
					<MessageListFooterPrimitive.Notice
						key="model-image-input-unsupported"
						label={t("messageList.modelImageInputUnsupported", { model: imageNotice.modelId })}
						dismissLabel={t("messageList.dismissNotice")}
						onDismiss={dismissImageNotice}
					/>
				) : null}
			</MessageListFooterPrimitive.Presence>
			{waiting && !pendingLabel && !isCompacting && !retryLabel ? (
				<MessageListFooterPrimitive.Waiting>
					<StreamingIndicator />
				</MessageListFooterPrimitive.Waiting>
			) : null}
			{sessionId ? <WorkflowFooterItems /> : null}
			<PluginTurnCardHost />
		</MessageListFooterPrimitive.Root>
	);
});
