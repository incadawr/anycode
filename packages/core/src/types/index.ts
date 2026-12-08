export type {
  AgentEvent,
  CeilingRefusalReason,
  CodexRateLimitsWire,
  CompactionPressure,
  FinishReason,
  LoopEndReason,
  ModelStreamEvent,
  ProposedToolCall,
  TokenUsage,
  UsageEndpointSnapshot,
} from "./events.js";
export type {
  AnyToolDefinition,
  RiskLevel,
  SideEffectScope,
  ToolCallOutcome,
  ToolCallStatus,
  ToolContext,
  ToolDeclaration,
  ToolDefinition,
  ToolEmittedEvent,
  ToolMetadata,
  ToolResult,
} from "./tools.js";
export type {
  AssistantPart,
  AssistantReasoningPart,
  AssistantTextPart,
  AssistantToolCallPart,
  ChatMessage,
  HistoryItem,
  TurnErrorRecord,
  ReasoningSource,
  ToolResultPart,
} from "./history.js";
export {
  COMPACTION_RECORD_FIELD_MAX_CHARS,
  COMPACTION_RECORD_MAX_PER_SESSION,
  boundCompactionRecord,
  compactionRecordsDiscardedByRewind,
} from "./compaction.js";
export type { CompactionRecord } from "./compaction.js";
export {
  PERMISSION_MODES,
} from "./permissions.js";
export type {
  PermissionBroker,
  PermissionDecision,
  PermissionEngine,
  PermissionMode,
  PermissionRequest,
  PermissionRuling,
  PlanModeControl,
} from "./permissions.js";
export type {
  AggregatedPreToolUseResult,
  HookEvent,
  HookRegistration,
  HookRunOptions,
  HookRunner,
  PostToolUseHook,
  PostToolUseHookInput,
  PreToolUseHook,
  PreToolUseHookInput,
  PreToolUseHookResult,
  StopHook,
  StopHookInput,
  UserPromptSubmitHook,
  UserPromptSubmitHookInput,
} from "./hooks.js";
export {
  AGENT_PROFILE_PROMPT_MAX_BYTES,
  // desktop main's boot sweep imports it from @anycode/core (curated-list precedent: SUBAGENT_ACTIVITY_MAX_EVENTS).
  ARTIFACT_MAX_AGE_MS,
  BASH_MAX_TIMEOUT_MS,
  COMPACT_BUFFER_TOKENS,
  COMPACT_KEEP_RECENT_MESSAGES,
  COMPACT_THRESHOLD_PERCENT,
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  subagentContextWindow,
  DEFAULT_HOOK_TIMEOUT_MS,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_OUTPUT_RESERVE_TOKENS,
  // review F5: the desktop engine browser bridge clamps its
  // tool results with the SAME default the dispatcher falls back to (the
  // bridge bypasses the dispatcher). Curated-list precedent: SUBAGENT_ACTIVITY_MAX_EVENTS.
  DEFAULT_TOOL_RESULT_BUDGET,
  DEFAULT_SUBAGENT_MAX_TURNS,
  DEFAULT_TOOL_CONCURRENCY,
  DEFAULT_TOOL_TIMEOUT_MS,
  DISPATCH_TIMEOUT_GRACE_MS,
  MAX_AGENT_PROFILES,
  MAX_COMPACTION_FAILURES,
  MAX_CONCURRENT_SUBAGENTS,
  MAX_PLUGINS,
  MAX_SKILLS,
  REPO_MAP_ENRICH_TOP_N,
  REPO_MAP_IGNORED_DIR_NAMES,
  REPO_MAP_MAX_DEPTH,
  REPO_MAP_MAX_FILES,
  REPO_MAP_MAX_TOKENS,
  REPO_MAP_MIN_TOKENS,
  REPO_MAP_WINDOW_FRACTION,
  MCP_CALL_TIMEOUT_MS,
  MCP_CONNECT_TIMEOUT_MS,
  MCP_DECL_BUDGET_BYTES_PER_SERVER,
  MCP_DISPOSE_DEADLINE_MS,
  MCP_MAX_TOOLS_PER_SERVER,
  MCP_RESULT_MAX_BYTES,
  MCP_STDERR_CAP_BYTES,
  MCP_TOOL_DESCRIPTION_MAX_BYTES,
  MICROCOMPACT_ESCALATE_AFTER_STEPS,
  MICROCOMPACT_KEEP_RECENT_TOOL_RESULTS,
  MICROCOMPACT_MIN_SAVINGS_TOKENS,
  SIGKILL_GRACE_MS,
  SKILL_BODY_MAX_BYTES,
  SKILL_DESCRIPTION_MAX_CHARS,
  SKILL_NAME_MAX_CHARS,
  SKILLS_PROMPT_SECTION_MAX_CHARS,
  // CUT-S2 §10.7 п.7: additive addition to this curated list so the
  // desktop host's child-mode Session (host/session.ts) can cap its activity
  // feed at the SAME count the in-process inline runner enforces
  // (runner.ts:519), imported from @anycode/core's root — the host never
  // imports a core subpath.
  SUBAGENT_ACTIVITY_MAX_EVENTS,
  SUBAGENT_ACTIVITY_TOOL_NAME_MAX_CHARS,
  SUBAGENT_CARD_ACTIVITY_MAX_BYTES,
  SUBAGENT_CARD_ACTIVITY_RING,
  SUBAGENT_CARD_AGENT_TYPE_MAX_CHARS,
  SUBAGENT_CARD_DESCRIPTION_MAX_CHARS,
  SUBAGENT_CARD_MODEL_MAX_CHARS,
  SUBAGENT_LOOP_DEADLINE_MS,
  SUBAGENT_OUTCOME_DEADLINE_MS,
  SUBAGENT_MAX_OUTPUT_TOKENS,
  CHILD_NETWORK_RETRY_BUDGET_MS,
  SUBAGENT_OUTPUT_MAX_BYTES,
  clampSubagentMaxOutputTokens,
  SUBAGENT_STALL_TIMEOUT_MS,
  // same additive reason as SUBAGENT_STALL_TIMEOUT_MS above —
  // the desktop host's SupervisorIdleWatchdog (host/supervisor-idle-watchdog.ts)
  // imports its default thresholds/markers from @anycode/core's root; the host
  // never imports a core subpath.
  SUPERVISOR_IDLE_FIRST_MS,
  SUPERVISOR_IDLE_REPEAT_MS,
  SUPERVISOR_IDLE_ESCALATE_AFTER,
  SUBAGENT_TIME_BUDGET_MS,
  SUBAGENT_WRAPUP_MIN_WINDOW_MS,
  SUBAGENT_WRAPUP_MODEL_TIMEOUT_MS,
  MAX_WORKFLOWS,
  MAX_WORKFLOW_STEPS,
  // slice S5: same additive reason as the SUBAGENT_CARD_* entries
  // above — the desktop renderer's workflow-card decode/project module
  // re-declares these two caps locally (a value import of core would pull the
  // whole module graph into the browser bundle) and pins the local copies
  // against these exports in its own test, which runs on node. Without them
  // on this curated list that parity test can only compare against a hand-
  // copied literal, which detects nothing when the real constant changes.
  WORKFLOW_CARD_ACTIVITY_MAX_BYTES,
  WORKFLOW_CARD_ACTIVITY_RING,
  WEBFETCH_CACHE_TTL_MS,
  WEBFETCH_MAX_BYTES,
  WEBFETCH_TIMEOUT_MS,
  WORKFLOW_OUTPUT_MAX_BYTES,
  // same additive reason as the WORKFLOW_CARD_* entries above — the
  // desktop renderer's workflow-card decode module re-declares this cap locally
  // (a value import of core would pull the whole module graph into the browser
  // bundle) and pins the local copy against this export in its own node test.
  WORKFLOW_STEP_FAILURE_TEXT_MAX_BYTES,
  WORKFLOW_STEP_PROMPT_MAX_BYTES,
  WORKFLOW_STEP_TIMEOUT_MS,
  WORKFLOW_TEMPLATE_MAX_BYTES,
  WORKFLOW_TOOL_TIMEOUT_MS,
  WORKFLOWS_PROMPT_SECTION_MAX_CHARS,
} from "./config.js";
export type { CoreEnvConfig, ImplicitPromptCache, ReasoningEffort } from "./config.js";
export type { DiagnosticEvent, DiagnosticSink } from "./diagnostics.js";
export { consoleDiagnosticSink } from "./diagnostics.js";
