import { useEffect, useRef, useState } from "react";
import { describeExpiredAsk, expiredAskAsRequest, retryPromptText } from "../approval-expired.js";
import { useTabContextTabId, useTabSend, useTabStore, useTabStoreApi } from "../tab-context.js";
import { useOverlayFlag } from "../preview/overlay-flag.js";
import { Banner, Button } from "../ui/index.js";
import { PermissionModal } from "./PermissionModal.js";

/** How long the host has to answer `approval_retry` before the buttons come back (the answer is still waited for). */
const RETRY_ANSWER_TIMEOUT_MS = 4000;

/** The time an ask expired, as the banner prints it. */
function clockTime(epochMs: number): string {
  return new Date(epochMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/**
 * Shown while the session is unattended: an approval request expired unanswered and later asks are denied without asking.
 * It names the request that expired and offers what can be done about it. The ask itself is settled (the agent was told it was
 * denied), so every way back is a retry: look at it again and approve that call once, have the agent retry and be asked again
 * with whatever it asks for now, or just let approvals resume.
 */
function ExpiredApprovalBanner() {
  const tabId = useTabContextTabId();
  const unattended = useTabStore((state) => state.unattended);
  const expired = useTabStore((state) => state.expiredApproval);
  const denied = useTabStore((state) => state.deniedWhileUnattended);
  const workspace = useTabStore((state) => state.workspace);
  const store = useTabStoreApi();
  const send = useTabSend();
  const [reviewing, setReviewing] = useState(false);
  // One action per banner: a second click would queue a second retry.
  const [busy, setBusy] = useState(false);
  const busyNow = useRef(false);
  const begin = (): boolean => {
    if (busyNow.current) return false;
    // Whatever an earlier click is still waiting for is given up: a late answer to it must not queue a second retry.
    pendingAnswer.current?.stop();
    busyNow.current = true;
    setBusy(true);
    return true;
  };
  const pendingAnswer = useRef<{ stop: () => void } | null>(null);
  const expiredId = expired?.requestId;
  const showing = unattended && reviewing && expired !== null;
  useOverlayFlag(showing);
  // The modal and the busy state belong to one expired request of one tab.
  useEffect(() => {
    setReviewing(false);
    busyNow.current = false;
    setBusy(false);
  }, [tabId, expiredId, unattended]);
  useEffect(() => () => pendingAnswer.current?.stop(), []);
  if (!unattended) return null;

  const notice = (kind: "permission_settled" | "approvals_resumed", text: string): void => store.getState().setNotice({ kind, text });

  /** The prompt goes through the prompt queue: it starts a turn at once when the agent is idle, and waits for the running turn otherwise. */
  const queueRetry = (mode: "review" | "ask"): void => {
    if (expired === null) return;
    store.getState().enqueuePrompt({ text: retryPromptText(mode, expired), images: [] });
    if (store.getState().queuePaused) notice("permission_settled", "The retry is in your prompt queue, which is paused. Resume the queue to send it.");
  };

  /** A retry that did not go through leaves the banner usable again. */
  const release = (): void => {
    busyNow.current = false;
    setBusy(false);
  };

  const askAgain = (): void => {
    if (!begin()) return;
    send({ type: "approval_recover" });
    queueRetry("ask");
  };

  const resume = (): void => {
    if (!begin()) return;
    send({ type: "approval_recover" });
    notice("approvals_resumed", expired === null
      ? "Approvals are on again. Ask the agent to retry what was denied."
      : `Approvals are on again. ${describeExpiredAsk(expired)} was not retried: ask the agent to try again.`);
  };

  /**
   * Approves the expired call once for the turn that starts with the retry prompt, and sends the agent back to it only after the
   * host says it was approved. A host that is slow to answer gets the buttons back after a while, and is still listened to: a late
   * "approved" sends the agent back then.
   */
  const approveAndRetry = (): void => {
    if (expired === null || !begin()) return;
    const requestId = expired.requestId;
    const prompt = retryPromptText("review", expired);
    pendingAnswer.current?.stop();
    // An answer already in the store (an earlier, refused click) is not the answer to this one.
    const earlier = store.getState().approvalRetry;
    const unsubscribe = store.subscribe((state) => {
      if (state.approvalRetry === earlier || state.approvalRetry?.requestId !== requestId) return;
      stop();
      if (state.approvalRetry.approved) queueRetry("review");
      else {
        release();
        notice("permission_settled", "That request is no longer current, so nothing was approved. Ask the agent to retry it.");
      }
    });
    const timer = setTimeout(() => {
      release();
      notice("permission_settled", "The session has not answered yet. If it approved the retry, the agent is sent back to it as soon as it does.");
    }, RETRY_ANSWER_TIMEOUT_MS);
    const stop = (): void => { unsubscribe(); clearTimeout(timer); if (pendingAnswer.current?.stop === stop) pendingAnswer.current = null; };
    pendingAnswer.current = { stop };
    send({ type: "approval_retry", requestId, prompt });
  };

  const text = expired === null
    ? "An unanswered request expired. New approval requests are being denied automatically."
    : (
      <>
        {/* The target is the model's text and may run the other way: it is isolated from the sentence around it. */}
        <bdi>{describeExpiredAsk(expired)}</bdi>
        {` was denied: its approval request expired unanswered at ${clockTime(expired.expiredAt)}.`}
        {denied > 0 ? ` ${denied === 1 ? "1 more request was" : `${denied} more requests were`} denied without asking.` : ""}
        {" New approval requests are denied until you choose."}
        {!expired.canApproveOnce ? " Review again is not available for this request; Retry, ask me first shows it in full when the agent asks." : ""}
      </>
    );

  return (
    <>
      <Banner
        tone="warning"
        className="approval-status"
        action={(
          <span className="approval-status-actions">
            {expired !== null && (
              <Button
                size="sm"
                disabled={busy || !expired.canApproveOnce}
                title={expired.canApproveOnce ? "Show the request again; if you allow it, the agent retries that exact call once" : "This request always needs a fresh approval"}
                onClick={() => setReviewing(true)}
              >
                Review again
              </Button>
            )}
            {expired !== null && (
              <Button size="sm" disabled={busy} title="The agent retries the step and you are asked again, with what it asks for now" onClick={askAgain}>
                Retry, ask me first
              </Button>
            )}
            <Button size="sm" variant="ghost" disabled={busy} title="Approvals continue; nothing is retried" onClick={resume}>Resume approvals</Button>
          </span>
        )}
      >
        {text}
      </Banner>
      {showing && expired !== null && (
        <PermissionModal
          request={expiredAskAsRequest(expired)}
          ownerLabel="Expired request: if you allow it, the agent retries this exact call once."
          // "Always allow" is not offered here: the one-time approval is all this window grants, and a rule saved from it would not reach this session.
          allowRemember={false}
          workspace={workspace}
          onAllow={() => { setReviewing(false); approveAndRetry(); }}
          onDeny={() => setReviewing(false)}
        />
      )}
    </>
  );
}

/** A child pane keeps what it always had: one button that lets approvals ask again. The retry options are for the tab's own session. */
function LegacyApprovalStatus() {
  const unattended = useTabStore((state) => state.unattended);
  const send = useTabSend();
  if (!unattended) return null;
  return (
    <Banner
      tone="warning"
      className="approval-status"
      action={<Button size="sm" onClick={() => send({ type: "approval_recover" })}>Ask me again</Button>}
    >
      An unanswered request expired. New approval requests are being denied automatically.
    </Banner>
  );
}

export interface ApprovalExpiredBannerProps {
  /** A child pane: the old single button, none of the retry options. */
  legacy?: boolean;
}

export function ApprovalExpiredBanner({ legacy = false }: ApprovalExpiredBannerProps) {
  return legacy ? <LegacyApprovalStatus /> : <ExpiredApprovalBanner />;
}
