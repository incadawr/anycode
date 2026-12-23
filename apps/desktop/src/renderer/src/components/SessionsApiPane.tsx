/**
 * Settings → Sessions API pane: enable the local MCP that lets an
 * external agent (Claude Code, Codex, an ACP IDE, scripts) list and message the
 * sessions the user switches on. Everything is main-authoritative: the token
 * never reaches this pane, and copied configs point at the stdio adapter / the
 * IDE agent + discovery file. All text is rendered as PLAIN TEXT.
 *
 * Layout (top to bottom): the enable switch with its status chip; one Connect
 * row (agent tabs + Copy config); the compact list of projects where agents
 * may open tasks; a collapsed Advanced disclosure. Every explanation is a help
 * tooltip, never a paragraph. The header title and subtitle come from the
 * Settings shell.
 */
import { InputControl, Button, Checkbox, SegmentedControl, Switch } from "../ui/index.js";
import { useEffect, useId, useState } from "react";
import {
  SESSIONS_API_ACCESS_HELP,
  SESSIONS_API_AGENT_APPROVALS_HINT,
  SESSIONS_API_AGENT_PROJECTS_EMPTY,
  SESSIONS_API_AGENT_PROJECTS_HINT,
  SESSIONS_API_AGENT_PROJECT_SWITCH_LABEL,
  SESSIONS_API_CHANGE_FAILED_TEXT,
  SESSIONS_API_CHANGE_TIMEOUT_TEXT,
  SESSIONS_API_CONNECT_HELP,
  SESSIONS_API_COPY_FAILED_TEXT,
  SESSIONS_API_ENABLE_LABEL,
  SESSIONS_API_ENV_NOTE,
  SESSIONS_API_FOOTER,
  SESSIONS_API_PORT_HINT,
  SESSIONS_API_PROJECTS_TITLE,
  SESSIONS_API_REGENERATE_CONFIRM,
  SESSIONS_API_REGENERATE_HINT,
  SESSIONS_API_RETRY_LABEL,
  SESSIONS_API_STALE_TEXT,
  copyConfigEnabled,
  loadFailureText,
  mutationRefusalText,
  parsePortInput,
  portFieldValue,
  regenerateEnabled,
  sessionsApiStatusLine,
  sessionsApiStatusTone,
  settingsEditable,
} from "./sessions-api-model.js";
import type {
  CommunicationCopyClient,
  CommunicationCopyConfigResult,
  CommunicationGetResult,
  CommunicationMutationResult,
  CommunicationRegenerateResult,
  CommunicationView,
} from "../../../shared/communication-config.js";
import { AGENT_PROJECT_ESCALATION_LABEL } from "./project-agent-switch.js";
import { RowHelp } from "./RowHelp.js";
import {
  loadFailureOf,
  startSessionsApiRefresh,
  withSessionsApiDeadline,
  type SessionsApiLoadFailure,
} from "./sessions-api-refresh.js";

/** Subset of `window.anycode.communication` this pane drives (injectable for tests). */
export interface CommunicationBridge {
  get(): Promise<CommunicationGetResult>;
  setEnabled(enabled: boolean): Promise<CommunicationMutationResult>;
  setPort(port: number | null): Promise<CommunicationMutationResult>;
  regenerateToken(): Promise<CommunicationRegenerateResult>;
  copyConfig(client: CommunicationCopyClient): Promise<CommunicationCopyConfigResult>;
  setDefaultAccess(access: "off" | "on"): Promise<CommunicationMutationResult>;
  setAgentTaskApprovals(enabled: boolean): Promise<CommunicationMutationResult>;
  agentProjectsSetEscalation?(workspace: string, enabled: boolean): Promise<CommunicationMutationResult>;
  agentProjectsOff(key: string): Promise<CommunicationMutationResult>;
}

export interface SessionsApiPaneProps {
  bridge?: CommunicationBridge;
}

const COPY_CLIENTS: ReadonlyArray<{ client: CommunicationCopyClient; label: string }> = [
  { client: "claude-code", label: "Claude Code" },
  { client: "codex", label: "Codex" },
  { client: "ide-acp", label: "IDE (ACP)" },
  { client: "generic", label: "Generic" },
];

function copyClientLabel(client: CommunicationCopyClient): string {
  return COPY_CLIENTS.find((entry) => entry.client === client)?.label ?? client;
}

export interface SessionsApiPaneViewProps {
  view: CommunicationView;
  envControlled: boolean;
  error: string | null;
  /** The last refresh failed; kept apart from `error` so neither erases the other. */
  stale?: boolean;
  portText: string;
  copyClient: CommunicationCopyClient;
  copied: { label: string; note: string } | null;
  confirmingRegenerate: boolean;
  onToggle(enabled: boolean): void;
  onPortText(text: string): void;
  onApplyPort(): void;
  onAgentProjectOff(key: string): void;
  onAgentProjectEscalation?(key: string, enabled: boolean): void;
  onDefaultAccess(access: "off" | "on"): void;
  onAgentTaskApprovals(enabled: boolean): void;
  onCopyClient(client: CommunicationCopyClient): void;
  onCopy(client: CommunicationCopyClient, label: string): void;
  onRegenerateAsk(): void;
  onRegenerateConfirm(): void;
  onRegenerateCancel(): void;
}

/** Presentational body: every value arrives as a prop, so the render is testable without state or effects. */
export function SessionsApiPaneView(props: SessionsApiPaneViewProps) {
  const { view, envControlled, error, portText, copyClient, copied, confirmingRegenerate } = props;
  const status = view.status;
  const editable = settingsEditable(envControlled);
  const defaultOn = view.defaultSessionAccess === "on";
  const rowIds = useId();
  return (
    <section className="settings-section sessions-api-pane" aria-label="Sessions API">
      {props.stale && (
        <div className="mcp-problem-strip" role="status">
          <span>{SESSIONS_API_STALE_TEXT}</span>
        </div>
      )}
      {error && (
        <div className="mcp-problem-strip" role="alert">
          <span>{error}</span>
        </div>
      )}

      <div className="settings-field">
        <div className="settings-field-row sessions-api-enable-row">
          <Switch checked={view.enabled} label={SESSIONS_API_ENABLE_LABEL} disabled={!editable} onCheckedChange={() => props.onToggle(!view.enabled)} />
          <span
            className={`settings-secret-status settings-secret-status-${sessionsApiStatusTone(status, envControlled)} sessions-api-status`}
            aria-live="polite"
          >
            {sessionsApiStatusLine(status, envControlled)}
          </span>
          <RowHelp floating text={SESSIONS_API_ACCESS_HELP} label="What agents can reach" />
        </div>
        {envControlled && <p className="settings-field-hint">{SESSIONS_API_ENV_NOTE}</p>}
      </div>

      {view.enabled && (
        <section className="sessions-api-connect" aria-label="Connect an agent">
          <div className="settings-section-title">Connect an agent</div>
          <div className="sessions-api-copy-row">
            <SegmentedControl
              label="Agent"
              value={copyClient}
              options={COPY_CLIENTS.map(({ client, label }) => ({ value: client, label }))}
              onChange={props.onCopyClient}
            />
            <Button variant="primary"
              type="button"
              disabled={!copyConfigEnabled(status, envControlled)}
              onClick={() => props.onCopy(copyClient, copyClientLabel(copyClient))}
            >
              Copy config
            </Button>
            <RowHelp floating text={SESSIONS_API_CONNECT_HELP} label="How to connect" />
          </div>
          {copied && (
            <div className="settings-notice-ok sessions-api-copied">
              <p>{`Copied the ${copied.label} config to the clipboard.`}</p>
              {copied.note !== "" && <pre>{copied.note}</pre>}
            </div>
          )}
        </section>
      )}

      <section className="sessions-api-projects" aria-label="Projects">
        <div className="sessions-api-projects-head">
          <span className="settings-section-title">{SESSIONS_API_PROJECTS_TITLE}</span>
          {/* The button sits at the left of the row: the tooltip opens from its left edge. */}
          <RowHelp floating="start" text={SESSIONS_API_AGENT_PROJECTS_HINT} label="About projects" />
        </div>
        {view.agentProjects.length > 0 ? (
          <ul className="sessions-api-folder-list">
            {view.agentProjects.map((project, index) => (
              <li key={project.key}>
                <span className="sessions-api-folder-path" id={`${rowIds}-${index}`} title={project.displayPath}>{project.name} · {project.displayPath}</span>
                <span className="sessions-api-row-control">
                  <Checkbox
                    className="sessions-api-escalation"
                    label={AGENT_PROJECT_ESCALATION_LABEL}
                    checked={project.allowEscalation === true}
                    disabled={!editable}
                    onCheckedChange={(checked) => props.onAgentProjectEscalation?.(project.key, checked)}
                  />
                  {/* Every listed project is on (main lists only allowed keys); the switch turns it off. */}
                  <Switch
                    label={SESSIONS_API_AGENT_PROJECT_SWITCH_LABEL}
                    labelledBy={`${rowIds}-${index}`}
                    checked
                    disabled={!editable}
                    onCheckedChange={(on) => { if (!on) props.onAgentProjectOff(project.key); }}
                  />
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="settings-field-hint">{SESSIONS_API_AGENT_PROJECTS_EMPTY}</p>
        )}
      </section>

      <details className="connection-drawer-advanced sessions-api-advanced">
        <summary className="settings-section-title">Advanced</summary>

        <div className="sessions-api-row">
          {/* Label and input stay in ONE control group: with `space-between` the
              label drifted to the far left and the empty input read as unlabelled. */}
          <div className="sessions-api-row-control">
            <label className="settings-field-label" htmlFor="sessions-api-port">Port</label>
            <InputControl
              id="sessions-api-port"
              className="settings-field-input sessions-api-port-input"
              type="text"
              inputMode="numeric"
              value={portText}
              disabled={!editable}
              onChange={(event) => props.onPortText(event.target.value)}
            />
            <Button type="button" disabled={!editable} onClick={() => props.onApplyPort()}>Apply</Button>
            <span className="settings-field-hint">{SESSIONS_API_PORT_HINT}</span>
          </div>
        </div>

        <div className="sessions-api-row">
          <div className="sessions-api-row-main">
            <span id="sessions-api-default-caption" className="settings-field-label">New sessions shared by default</span>
            <div className="sessions-api-row-control">
              <Switch checked={defaultOn} aria-labelledby="sessions-api-default-caption" disabled={!editable} onCheckedChange={() => props.onDefaultAccess(defaultOn ? "off" : "on")} />
            </div>
          </div>
        </div>

        <div className="sessions-api-row">
          <div className="sessions-api-row-main">
            <span id="sessions-api-agent-approvals-caption" className="settings-field-label">External approvals on by default for tasks opened by agents</span>
            <div className="sessions-api-row-control">
              <RowHelp floating text={SESSIONS_API_AGENT_APPROVALS_HINT} label="About external approvals" />
              <Switch checked={view.externalApprovalsForAgentTasks} aria-labelledby="sessions-api-agent-approvals-caption" disabled={!editable} onCheckedChange={() => props.onAgentTaskApprovals(!view.externalApprovalsForAgentTasks)} />
            </div>
          </div>
        </div>

        <div className="sessions-api-row">
          {!confirmingRegenerate ? (
            <div className="sessions-api-row-main">
              <span className="settings-field-label">Regenerate token</span>
              <div className="sessions-api-row-control">
                <RowHelp floating text={`${SESSIONS_API_REGENERATE_HINT} ${SESSIONS_API_FOOTER}`} label="About the token" />
                <Button variant="danger"
                  type="button"
                  disabled={!regenerateEnabled(status, envControlled)}
                  onClick={() => props.onRegenerateAsk()}
                >
                  Regenerate token
                </Button>
              </div>
            </div>
          ) : (
            <div role="group" aria-label="Confirm token regeneration" className="sessions-api-confirm">
              <p className="settings-field-hint">{SESSIONS_API_REGENERATE_CONFIRM}</p>
              <div className="sessions-api-row-control">
                <Button variant="danger" type="button" onClick={() => props.onRegenerateConfirm()}>Regenerate now</Button>
                <Button type="button" onClick={() => props.onRegenerateCancel()}>Cancel</Button>
              </div>
            </div>
          )}
        </div>
      </details>
    </section>
  );
}

/** Why a copy refused: the two "this build does not carry the script" reasons name their script. */
function copyRefusalText(reason: Extract<CommunicationCopyConfigResult, { ok: false }>["reason"]): string | null {
  if (reason === "no_adapter") return "The stdio adapter script is not found in this build.";
  if (reason === "no_acp_agent") return "The IDE agent (anycode-acp) is not found in this build.";
  return mutationRefusalText(reason) || null;
}

export function SessionsApiPane({ bridge = window.anycode.communication }: SessionsApiPaneProps) {
  const [view, setView] = useState<CommunicationView | null>(null);
  const [envControlled, setEnvControlled] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [portText, setPortText] = useState("");
  const [copyClient, setCopyClient] = useState<CommunicationCopyClient>("claude-code");
  const [copied, setCopied] = useState<{ label: string; note: string } | null>(null);
  const [confirmingRegenerate, setConfirmingRegenerate] = useState(false);

  const [loadFailure, setLoadFailure] = useState<SessionsApiLoadFailure | null>(null);
  const [stale, setStale] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let shown = false;
    // Every read lands here: the first one and the live refreshes (see
    // sessions-api-refresh.ts), so a folder that disappears or returns while
    // this pane stays open updates its mark without reopening Settings.
    const apply = (result: Extract<CommunicationGetResult, { ok: true }>): void => {
      if (cancelled) return;
      setView(result.view);
      setEnvControlled(result.envControlled);
      setLoadFailure(null);
      setStale(false);
      // The port FIELD is the user's draft (Apply commits it): only the first
      // view seeds it, refreshes leave it alone while it is being edited.
      if (!shown) setPortText(portFieldValue(result.view.port));
      shown = true;
    };
    const fail = (failure: SessionsApiLoadFailure): void => {
      if (cancelled) return;
      if (shown) setStale(true);
      else setLoadFailure(failure);
    };
    // A failed first read is not a failed refresh: it says nothing once a view is up.
    const failFirst = (failure: SessionsApiLoadFailure): void => { if (!shown) fail(failure); };
    void withSessionsApiDeadline(bridge.get()).then(
      (result) => (result.ok ? apply(result) : failFirst("refused")),
      (failure: unknown) => failFirst(loadFailureOf(failure)),
    );
    const stopRefresh = startSessionsApiRefresh({ get: () => bridge.get(), onView: apply, onFailure: fail });
    return () => {
      cancelled = true;
      stopRefresh();
    };
  }, [bridge, attempt]);

  function take(result: CommunicationMutationResult | CommunicationRegenerateResult): void {
    if (result.ok) {
      setView(result.view);
      setPortText(portFieldValue(result.view.port));
      setError(null);
      return;
    }
    setError(mutationRefusalText(result.reason) || null);
  }

  function change(work: Promise<CommunicationMutationResult | CommunicationRegenerateResult>): void {
    void withSessionsApiDeadline(work).then(take, (failure: unknown) => {
      setError(loadFailureOf(failure) === "timeout" ? SESSIONS_API_CHANGE_TIMEOUT_TEXT : SESSIONS_API_CHANGE_FAILED_TEXT);
    });
  }

  if (view === null) {
    return (
      <section className="settings-section sessions-api-pane" aria-label="Sessions API">
        {loadFailure === null ? <p>Loading…</p> : (
          <>
            <div className="mcp-problem-strip" role="alert">
              <span>{loadFailureText(loadFailure)}</span>
            </div>
            <Button type="button" onClick={() => { setLoadFailure(null); setAttempt(attempt + 1); }}>{SESSIONS_API_RETRY_LABEL}</Button>
          </>
        )}
      </section>
    );
  }

  return (
    <SessionsApiPaneView
      view={view}
      envControlled={envControlled}
      error={error}
      stale={stale}
      portText={portText}
      copyClient={copyClient}
      copied={copied}
      confirmingRegenerate={confirmingRegenerate}
      onToggle={(enabled) => change(bridge.setEnabled(enabled))}
      onPortText={setPortText}
      onApplyPort={() => {
        const parsed = parsePortInput(portText);
        if (parsed === undefined) {
          setError(mutationRefusalText("invalid"));
          return;
        }
        change(bridge.setPort(parsed));
      }}
      onAgentProjectEscalation={(key, enabled) => { const work = bridge.agentProjectsSetEscalation?.(key, enabled); if (work) change(work); }}
      onAgentProjectOff={(key) => change(bridge.agentProjectsOff(key))}
      onDefaultAccess={(access) => change(bridge.setDefaultAccess(access))}
      onAgentTaskApprovals={(enabled) => change(bridge.setAgentTaskApprovals(enabled))}
      onCopyClient={setCopyClient}
      onCopy={(client, label) => {
        void withSessionsApiDeadline(bridge.copyConfig(client)).then((result) => {
          if (!result.ok) {
            setError(copyRefusalText(result.reason));
            return;
          }
          navigator.clipboard?.writeText(result.json)?.catch(() => undefined);
          setCopied({ label, note: result.note });
          setError(null);
        }, (failure: unknown) => {
          setError(loadFailureOf(failure) === "timeout" ? loadFailureText("timeout") : SESSIONS_API_COPY_FAILED_TEXT);
        });
      }}
      onRegenerateAsk={() => setConfirmingRegenerate(true)}
      onRegenerateConfirm={() => {
        setConfirmingRegenerate(false);
        change(bridge.regenerateToken());
      }}
      onRegenerateCancel={() => setConfirmingRegenerate(false)}
    />
  );
}
