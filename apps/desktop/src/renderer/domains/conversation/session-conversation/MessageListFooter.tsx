import {
	activeSessionRuntimeIdAtom,
	modelImageInputNoticeBySessionAtom,
	retryProgressAtom,
	sessionRecoveryRequiredBySessionAtom,
	setSessionRecoveryRequiredAtom,
} from "@shared/store/atoms";
import { MessageListFooter as MessageListFooterPrimitive } from "@vetta-org/theme-ui/chat";
import { useAtomValue, useSetAtom } from "jotai";
import { memo, useCallback, useEffect, useState } from "react";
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
		setRecovering(true);
		setRecoveryError(null);
		void (async () => {
			try {
				const recovered = await window.vetta.session.recover(noticeRuntimeId);
				setSessionRecoveryRequired({ runtimeId: noticeRuntimeId, required: Boolean(recovered.recoveryRequired) });
				const revision = nextConversationHistoryRevision();
				const history = await window.vetta.session.getFullHistory(noticeRuntimeId);
				dispatchConversationFeed({
					type: "history.loaded",
					runtimeId: noticeRuntimeId,
					items: fullHistoryToChat(history),
					revision,
				});
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				setRecoveryError(t("messageList.sessionRecoveryFailed", { error: detail }));
			} finally {
				setRecovering(false);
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
