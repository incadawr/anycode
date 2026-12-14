/**
 * Per-session Sessions API switch, shown as rows
 * in the tab's environment dropdown. The unit of exposure is the session: the
 * switch toggles only THIS tab, by tabId; main resolves the session and owns the
 * state. Disabled under the env override or when the tab is unknown.
 *
 * The switch, the External approvals switch and the handle field are three
 * separate rows in the shared environment-menu shape (icon, title, secondary
 * line, control on the right), so nothing is clipped and the text field no
 * longer dangles beside a checkbox.
 */
import { useContext, useEffect, useId, useState } from "react";
import { TabContext } from "../tab-context.js";
import { handleErrorText, mutationRefusalText, sessionApprovalsLabel, sessionEffectiveAccess, sessionSwitchDisabledReason, SESSION_APPROVALS_ARIA_LABEL, SESSION_APPROVALS_DETAIL, SESSION_APPROVALS_NOTE, SESSION_HANDLE_DETAIL, SESSION_HANDLE_HINT, SESSION_HANDLE_LABEL, SESSION_HANDLE_PLACEHOLDER, SESSION_PROJECT_ENABLE_LABEL, SESSION_PROJECT_OFF_DETAIL, SESSION_PROJECT_OFF_TITLE, SESSION_SWITCH_TITLE } from "./sessions-api-model.js";
import type { CommunicationGetResult, CommunicationHandleResult, CommunicationMutationResult } from "../../../shared/communication-config.js";
import { EnvironmentMenuRow } from "./EnvironmentMenuRow.js";
import { RowHelp } from "./RowHelp.js";
import { Button, InputControl, Switch } from "../ui/index.js";
import { Robot } from "./icons.js";

export interface SessionAccessBridge {
  get(): Promise<CommunicationGetResult>;
  setSessionAccess(tabId: string, enabled: boolean): Promise<CommunicationMutationResult>;
  setSessionHandle(tabId: string, handle: string | null): Promise<CommunicationHandleResult>;
  /** the External approvals switch. Refused by main unless the session is shared. */
  setSessionApprovals(tabId: string, enabled: boolean): Promise<CommunicationMutationResult>;
  /** The existing per-project switch ("Allow agents to open tasks here"), by the tab's folder. */
  agentProjectsSet?(workspace: string, enabled: boolean): Promise<CommunicationMutationResult>;
}

/**
 * The External approvals row. Presentational: the caller decides
 * when it is shown (only while the session is shared and the row is not
 * disabled). The row's secondary line stays short; the full sentence is the
 * row's help tooltip, reachable by hover and by keyboard.
 */
export function SessionApprovalsField({ approvals, onChange }: { approvals: boolean; onChange: (next: boolean) => void }) {
  const noteId = useId();
  return (
    <EnvironmentMenuRow
      icon={null}
      title={sessionApprovalsLabel(approvals)}
      detail={SESSION_APPROVALS_DETAIL}
      help={<RowHelp text={SESSION_APPROVALS_NOTE} label="About external approvals" tooltipId={noteId} />}
      ariaLabel="External approvals"
      control={
        <Switch
          aria-label={SESSION_APPROVALS_ARIA_LABEL}
          aria-describedby={noteId}
          data-environment-action="sessions-api-approvals"
          checked={approvals}
          onCheckedChange={onChange}
        />
      }
    />
  );
}

/** The handle row: labelled field on the right; the full explanation is the row's help tooltip. */
export function SessionHandleField({
  value,
  error,
  onChange,
  onCommit,
}: {
  value: string;
  error: string | null;
  onChange: (next: string) => void;
  onCommit: (next: string) => void;
}) {
  const hintId = useId();
  const errorId = useId();
  return (
    <EnvironmentMenuRow
      icon={null}
      title={SESSION_HANDLE_LABEL}
      detail={SESSION_HANDLE_DETAIL}
      help={<RowHelp text={SESSION_HANDLE_HINT} label="About the session handle" tooltipId={hintId} />}
      ariaLabel="Session handle"
      error={error}
      errorId={errorId}
      control={
        <InputControl
          type="text"
          className="environment-menu-text-input"
          aria-label={SESSION_HANDLE_LABEL}
          aria-describedby={error ? `${hintId} ${errorId}` : hintId}
          aria-invalid={error ? true : undefined}
          data-environment-action="sessions-api-handle"
          placeholder={SESSION_HANDLE_PLACEHOLDER}
          maxLength={200}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onBlur={(event) => onCommit(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") onCommit(event.currentTarget.value);
          }}
        />
      }
    />
  );
}

/**
 * Sends one handle write for a tab. Only the tabId and the trimmed text leave
 * the renderer; blank text means "clear". Validation and uniqueness are main's.
 */
export function commitSessionHandle(bridge: Pick<SessionAccessBridge, "setSessionHandle">, tabId: string, text: string): Promise<CommunicationHandleResult> {
  const trimmed = text.trim();
  return bridge.setSessionHandle(tabId, trimmed === "" ? null : trimmed);
}

export function SessionAccessRow({ bridge = window.anycode.communication, onEnabledChange }: { bridge?: SessionAccessBridge; onEnabledChange?: (enabled: boolean) => void }) {
  const tabContext = useContext(TabContext);
  const tabId = tabContext?.tabId;
  const [enabled, setEnabled] = useState(false);
  const [approvals, setApprovals] = useState(false);
  const [envControlled, setEnvControlled] = useState(false);
  const [known, setKnown] = useState(false);
  const [projectEnabled, setProjectEnabled] = useState(true);
  const [projectRoot, setProjectRoot] = useState<string | undefined>(undefined);
  const [handle, setHandle] = useState("");
  const [handleError, setHandleError] = useState<string | null>(null);
  const [enableError, setEnableError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void bridge.get().then((result) => {
      if (cancelled || !result.ok) return;
      setEnvControlled(result.envControlled);
      const tab = result.view.tabs.find((candidate) => candidate.tabId === tabId);
      setKnown(tab !== undefined);
      setEnabled(tab?.enabled ?? false);
      setApprovals(tab?.approvals ?? false);
      setProjectEnabled(tab?.projectEnabled ?? true);
      setProjectRoot(tab?.projectRoot);
      setHandle(tab?.handle ?? "");
    });
    return () => {
      cancelled = true;
    };
  }, [bridge, tabId]);

  useEffect(() => { if (known) onEnabledChange?.(enabled); }, [enabled, known, onEnabledChange]);

  const effective = sessionEffectiveAccess(enabled, projectEnabled);
  const reason = sessionSwitchDisabledReason(envControlled, tabId !== undefined && known);

  const commitHandle = (text: string) => {
    if (tabId === undefined) return;
    void commitSessionHandle(bridge, tabId, text).then((result) => {
      if (result.ok) {
        setHandle(result.view.tabs.find((tab) => tab.tabId === tabId)?.handle ?? "");
        setHandleError(null);
      } else {
        setHandleError(handleErrorText(result.reason));
      }
    });
  };

  return (
    <div className="environment-menu-section">
      <EnvironmentMenuRow
        icon={<Robot />}
        title={SESSION_SWITCH_TITLE}
        detail={reason ?? effective.detail}
        ariaLabel="Sessions API"
        control={
          <Switch
            aria-label="Share this session with the Sessions API"
            data-environment-action="sessions-api-access"
            checked={enabled}
            disabled={reason !== null}
            onCheckedChange={(next) => {
              if (tabId === undefined) return;
              void bridge.setSessionAccess(tabId, next).then((result) => {
                if (result.ok) {
                  const tab = result.view.tabs.find((candidate) => candidate.tabId === tabId);
                  setEnabled(tab?.enabled ?? next);
                  setApprovals(tab?.approvals ?? false);
                  setProjectEnabled(tab?.projectEnabled ?? true);
                  setProjectRoot(tab?.projectRoot);
                }
              });
            }}
          />
        }
      />
      {enabled && reason === null && effective.blockedByProject && (
        <EnvironmentMenuRow
          icon={null}
          title={SESSION_PROJECT_OFF_TITLE}
          detail={SESSION_PROJECT_OFF_DETAIL}
          detailTone="warning"
          error={enableError}
          ariaLabel={SESSION_PROJECT_OFF_TITLE}
          control={
            bridge.agentProjectsSet && tabContext ? (
              <Button
                size="sm"
                type="button"
                data-environment-action="sessions-api-enable-project"
                onClick={() => {
                  if (!projectRoot) return;
                  setEnableError(null);
                  void bridge.agentProjectsSet?.(projectRoot, true).then((result) => {
                    if (result.ok) setProjectEnabled(result.view.tabs.find((tab) => tab.tabId === tabId)?.projectEnabled ?? true);
                    else if (result.reason !== "cancelled") setEnableError(mutationRefusalText(result.reason) || "The project switch could not be changed.");
                  }).catch(() => setEnableError("The project switch could not be changed."));
                }}
              >
                {SESSION_PROJECT_ENABLE_LABEL}
              </Button>
            ) : null
          }
        />
      )}
      {enabled && reason === null && (
        <div className="environment-menu-dependents">
          <SessionApprovalsField
            approvals={approvals}
            onChange={(next) => {
              if (tabId === undefined) return;
              void bridge.setSessionApprovals(tabId, next).then((result) => {
                if (result.ok) setApprovals(result.view.tabs.find((tab) => tab.tabId === tabId)?.approvals ?? false);
              });
            }}
          />
          <SessionHandleField value={handle} error={handleError} onChange={setHandle} onCommit={commitHandle} />
        </div>
      )}
    </div>
  );
}
