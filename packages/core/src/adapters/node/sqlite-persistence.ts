import { checkedRuntimeSettings } from "../../ports/runtime-settings.js";
/**

 * native dependencies, works in the Electron utilityProcess (preflight: Node
 * 22.13 loads node:sqlite without flags, only an ExperimentalWarning; the
 * Electron-side preflight is a task 1.9 criterion; fallback plan is
 * better-sqlite3 behind this same port).
 *
 * Task 1.7 implements: open + WAL, schema v1 + migrations, session CRUD,
 * append/load history (JSON round-trip of HistoryItem), TRANSACTIONAL
 * replaceHistory (a mid-transaction failure must leave the old history
 * intact), close.
 *
 * Also co-located here (design §2.1, R8; avoids a barrel edit — this file is
 * already exported from adapters/node/index.ts): WriteBehindHistorySink, the
 * serialized-queue HistorySink implementation that fans writes out to any
 * PersistencePort without ever blocking or throwing into the turn.
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { HistorySink } from "../../context/history.js";
import type { RuntimeSegment, RuntimeSessionSnapshot, RuntimeSegmentStore, RuntimeSwitchCommit } from "../../ports/runtime-segments.js";
import { scopeRuntimeHistory } from "../../context/runtime-history.js";
import type {
  CheckpointMeta,
  CheckpointReason,
  CheckpointRecord,
  CheckpointStore,
} from "../../ports/checkpoints.js";
import type {
  ContinuationClaim,
  CreateSessionFromSourceResult,
  PersistencePort,
  RuntimeSettingsPersistence,
  SessionDeleteSummary,
  SessionMeta,
  SessionMetaPatch,
  SessionWorktree,
  SessionWorktreeCleanup,
} from "../../ports/persistence.js";
import {
  COMPACTION_RECORD_MAX_PER_SESSION,
  boundCompactionRecord,
  type CompactionRecord,
} from "../../types/compaction.js";
import type { HistoryItem } from "../../types/history.js";
import type { AgentEvent } from "../../types/events.js";
import type { PermissionMode } from "../../types/permissions.js";
import { z } from "zod";
import type { ToolResultPresentation } from "../../types/subagent-card.js";

// ---------------------------------------------------------------------------
// Schema v1 + migration runner

interface Migration {
  version: number;
  statements: readonly string[];
}

/** Additive-only: append new entries here for future schema changes, never edit v1's statements. */
const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    statements: [
      `CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        workspace TEXT NOT NULL,
        model TEXT NOT NULL,
        mode TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        title TEXT
      )`,
      `CREATE TABLE history_items (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL REFERENCES sessions(id),
        item_id TEXT NOT NULL,
        data TEXT NOT NULL,
        UNIQUE (session_id, item_id)
      )`,
      `CREATE INDEX idx_history_items_session ON history_items (session_id, seq)`,
    ],
  },
  {
    version: 2,
    statements: [
      `CREATE TABLE checkpoints (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id),
        commit_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        reason TEXT NOT NULL,
        label TEXT NOT NULL,
        history_json TEXT NOT NULL
      )`,
      `CREATE INDEX idx_checkpoints_session ON checkpoints (session_id, created_at DESC)`,
    ],
  },
  {
    version: 3,
    statements: [
      "ALTER TABLE sessions ADD COLUMN engine_id TEXT",
      "ALTER TABLE sessions ADD COLUMN external_session_ref TEXT",
    ],
  },
  {
    version: 4,
    statements: [
      // Codex shadow command log (codex-fixes, cut §2(e)): the native
      // `thread/read` never persists `commandExecution` items, not even
      // successful ones, so a relaunch would otherwise lose every command's
      // output. `(thread_id, item_id)` is the primary key so a duplicate live
      // write (e.g. a retried notification) can never double a row.
      `CREATE TABLE codex_thread_items (
        thread_id TEXT NOT NULL,
        turn_ordinal INTEGER NOT NULL,
        position_in_turn INTEGER NOT NULL,
        item_id TEXT NOT NULL,
        command TEXT NOT NULL,
        cwd TEXT,
        exit_code INTEGER,
        output_head TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (thread_id, item_id)
      )`,
      `CREATE INDEX idx_codex_thread_items_thread ON codex_thread_items (thread_id, turn_ordinal, position_in_turn)`,
    ],
  },
  {
    version: 5,
    statements: [
      // codex-fixes W6 errata: every row written by the v4-era host writer
      // has `position_in_turn` counted in the WRONG coordinate space (it
      // counted ALL live item completions, including `reasoning`, which
      // `thread/read` never returns — see history-projection.ts's
      // NATIVE_PERSISTED doc). Those rows cannot be converted to the new
      // coordinate space after the fact — the dropped `reasoning`/other
      // completions that would let us recompute the correct anchor are gone.
      // Deleting them is the only sound option; the resume-projection's
      // existing `shadowMissing` marker (history-projection.ts) makes that
      // one-time degradation honest instead of silently misordering forever.
      // The DELETE runs BEFORE the ALTER so a mid-migration failure (the
      // runner's own BEGIN/COMMIT/ROLLBACK, see `migrate()`) undoes it too —
      // a poisoned second statement must never leave stale rows half-deleted.
      "DELETE FROM codex_thread_items",
      // `seq_in_turn`: the raw live-completion-order tiebreaker every future
      // row carries (history-projection.ts's `ShadowCommandItem.seqInTurn`).
      // DEFAULT 0 only satisfies SQLite's NOT-NULL-column-add requirement —
      // the table is empty immediately after the DELETE above, and every
      // future write supplies a real value explicitly.
      "ALTER TABLE codex_thread_items ADD COLUMN seq_in_turn INTEGER NOT NULL DEFAULT 0",
    ],
  },
  {
    version: 6,
    statements: [
      "ALTER TABLE sessions ADD COLUMN project_root TEXT",
      "ALTER TABLE sessions ADD COLUMN worktree_id TEXT",
      "ALTER TABLE sessions ADD COLUMN worktree_path TEXT",
      "ALTER TABLE sessions ADD COLUMN worktree_branch TEXT",
      "ALTER TABLE sessions ADD COLUMN worktree_base_ref TEXT",
      "ALTER TABLE sessions ADD COLUMN worktree_owned_by_anycode INTEGER",
      "ALTER TABLE sessions ADD COLUMN continuation_pending INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE sessions ADD COLUMN continuation_mode TEXT",
      "ALTER TABLE sessions ADD COLUMN worktree_cleanup_path TEXT",
      "ALTER TABLE sessions ADD COLUMN worktree_cleanup_mode TEXT",
      "ALTER TABLE sessions ADD COLUMN worktree_cleanup_owned_by_anycode INTEGER",
      // A legacy session's project identity was its only workspace. Keeping the
      // stored value explicit makes later workspace relocation unambiguous.
      "UPDATE sessions SET project_root = workspace WHERE project_root IS NULL",
    ],
  },
  {
    version: 7,
    statements: ["ALTER TABLE sessions ADD COLUMN worktree_transition_json TEXT"],
  },
  {
    version: 8,
    statements: ["ALTER TABLE sessions ADD COLUMN worktree_exit_notice_pending INTEGER NOT NULL DEFAULT 0"],
  },
  {
    version: 9,
    statements: [
      "ALTER TABLE sessions ADD COLUMN worktree_cleanup_branch TEXT",
      // v7/v8 cleanup ledgers were path-only. Backfill solely when the durable
      // transition journal supplies an exact, path-matching AnyCode branch;
      // malformed/mismatched/foreign JSON remains NULL and is retained by the
      // runtime rather than guessed from a directory basename.
      `UPDATE sessions
       SET worktree_cleanup_branch = json_extract(worktree_transition_json, '$.worktree.branch')
       WHERE worktree_cleanup_branch IS NULL
         AND worktree_cleanup_owned_by_anycode = 1
         AND worktree_cleanup_path IS NOT NULL
         AND json_valid(worktree_transition_json)
         AND json_type(worktree_transition_json, '$.worktree.path') = 'text'
         AND json_type(worktree_transition_json, '$.worktree.branch') = 'text'
         AND json_extract(worktree_transition_json, '$.worktree.path') = worktree_cleanup_path
         AND json_extract(worktree_transition_json, '$.worktree.branch') LIKE 'anycode-wt/%'`,
    ],
  },
  {
    version: 10,
    statements: [
      // Provider connection pinned to a session (W10). Additive-only,
      // nullable: every pre-v10 row reads back NULL (no connectionId), which is
      // the documented legacy-session fallback. New core sessions store their
      // pinned connection id here so resume resolves the same account/credential.
      "ALTER TABLE sessions ADD COLUMN connection_id TEXT",
    ],
  },
  {
    version: 11,
    statements: [
      // Codex account profile pinned to a session (codex-profiles cut §3.3,
      // W3-F). Additive-only, nullable: every pre-v11 row reads back NULL (no
      // codexProfileId), the documented legacy/system-profile fallback. A
      // Codex session created under a real (non-`system`) profile stores its
      // id here so resume re-resolves the same CODEX_HOME.
      "ALTER TABLE sessions ADD COLUMN codex_profile_id TEXT",
    ],
  },
  {
    version: 12,
    statements: [
      // Claude shadow transcript mirror (SLICE-CC D-min, cut §1.5): a MIRROR of
      // codex_thread_items, but the payload is a READY HistoryItem projection
      // (`data`, JSON) rather than structured command/cwd/exitCode columns —
      // Claude's shadow-transcript.ts writes the full turn's already-projected
      // items, not raw bytes (raw carries thinking/truncated deltas). `--resume`
      // never re-emits history on the wire (W0 probe #4), so this table is the
      // ONLY source `history-projection.ts` reads on resume. `(session_ref,
      // item_id)` is the primary key so a duplicate fire-and-forget write can
      // never double a row.
      `CREATE TABLE claude_transcript_items (
        session_ref TEXT NOT NULL,
        turn_ordinal INTEGER NOT NULL,
        position_in_turn INTEGER NOT NULL,
        item_id TEXT NOT NULL,
        data TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (session_ref, item_id)
      )`,
      `CREATE INDEX idx_claude_transcript_items_session ON claude_transcript_items (session_ref, turn_ordinal, position_in_turn)`,
    ],
  },
  {
    // Version 16, not 13, and the gap is deliberate. The runner skips every
    // migration whose version is <= MAX(version) already recorded, so a
    // version number is a claim on a SHARED namespace: any database that has
    // already recorded 13 by some other branch's hand will silently skip this
    // one forever, and the column below never appears. Versions 13-15 are
    // taken by the unmerged orchestrator branch (the `orch_*` tables), which
    // real development databases have already applied. Renumbering above the
    // highest number any live database carries is what makes this migration
    // reachable on an existing install rather than only on a fresh one.
    version: 16,
    statements: [
      // Child-session identity (S2a §2.4): a child session's row
      // carries the parent it was spawned from plus the exact Agent
      // tool-call id that spawned it. Both NULL is a root session (every
      // pre-v16 row, and every root session created after v16) — root-only
      // consumers filter on `parent_session_id IS NULL`, never on absence of
      // a separate flag. No REFERENCES/FK (cut §1 p.4 — PRAGMA foreign_keys
      // stays OFF app-wide; the cascade delete is explicit, see
      // deleteSessionTree).
      "ALTER TABLE sessions ADD COLUMN parent_session_id TEXT",
      // CHECK (S2 review MAJOR, opus+Luna): the pair is structural,
      // not advisory — a one-sided row (parent set, spawn NULL, or vice
      // versa) is invisible to listRootSessions/getRootSession (excluded by
      // `parent_session_id IS NULL`) yet unreachable via getChildSession
      // (which needs an exact spawnToolCallId) and NOT caught by the partial
      // unique index below (a lone NULL never collides). Referencing
      // `parent_session_id` here is legal: it was added by the ALTER
      // immediately above, in the SAME migration, before this one runs.
      // `createSession` additionally normalizes an empty-string id to NULL
      // (empty string is NOT NULL in SQL but reads back as root through
      // rowToSessionMeta's length>0 guard) so this CHECK alone cannot be
      // satisfied by that discrepancy sneaking two non-NULL empty strings in.
      `ALTER TABLE sessions ADD COLUMN spawn_tool_call_id TEXT
         CHECK ((parent_session_id IS NULL) = (spawn_tool_call_id IS NULL))`,
      "CREATE INDEX idx_sessions_parent ON sessions(parent_session_id)",
      // Partial unique index (only when parent_session_id IS NOT NULL): a
      // parent can never spawn two children off the same Agent tool-call id.
      // Two different parents MAY reuse the same spawn_tool_call_id (their
      // own tool-call ids are independent), and any number of root sessions
      // (parent_session_id NULL) are unaffected — SQLite excludes NULL
      // columns from a partial unique index's WHERE-filtered rows.
      `CREATE UNIQUE INDEX idx_sessions_parent_spawn
         ON sessions(parent_session_id, spawn_tool_call_id)
         WHERE parent_session_id IS NOT NULL`,
    ],
  },
  {
    // Version 17 backfills `updated_at` from the history a session already
    // carries. From this version on the column is written by every history
    // append (see touchSessionActivity), but rows written before it hold the
    // time of their last METADATA edit instead. Without this pass the fix
    // would reach only sessions that happen to speak again, and the sidebar
    // would keep ordering the rest by a stale column: measured on the owner's
    // live database, 133 root sessions with a worst lag of 1.6 days.
    //
    // `json_extract(h.data, '$.createdAt')` is the item's own clock — the same
    // expression listSessionsOlderThan already trusts for the irreversible
    // bulk-delete filter. A session with no history, or with items carrying no
    // createdAt, yields NULL from the subquery; `NULL > updated_at` is not
    // true, so those rows are left exactly as they are. The WHERE also makes
    // the pass monotonic: it can only ever move a timestamp forward.
    //
    // 17 and not a higher number: the shared-namespace hazard that forced v13
    // to be renumbered to 16 was re-checked here — no branch in the repository
    // declares a migration above 16, and the live database's highest applied
    // version is 16.
    version: 17,
    statements: [
      `UPDATE sessions
          SET updated_at = (SELECT MAX(json_extract(h.data, '$.createdAt'))
                              FROM history_items h WHERE h.session_id = sessions.id)
        WHERE (SELECT MAX(json_extract(h.data, '$.createdAt'))
                 FROM history_items h WHERE h.session_id = sessions.id) > updated_at`,
    ],
  },
  {
    // Vision-fallback image registry counter (plan §2, slice B1):
    // the NEXT ref reserveImageRef will hand out for this session. An atomic
    // persistent counter, not a history scan — a scan would reuse a number
    // after compaction dropped the highest-ref image (plan §2 finding). Every
    // pre-v18 row (and every row that has never reserved a ref) reads back
    // the column's own default, decoding to "no ref ever reserved" — never a
    // NULL, so no separate legacy-row branch is needed in rowToSessionMeta.
    //
    // FROZEN, and not by preference: this exact statement is ALREADY APPLIED to
    // the owner's live database (`schema_migrations` row 18, 2026-08-30
    // 21:38:45) — a dev run in the shared checkout resolved the db path to
    // `~/.anycode/anycode.sqlite` while it was still uncommitted here. The
    // runner skips any version already recorded, so an edit to this statement
    // would never reach that database and no error would say so: the code
    // would read a schema that matches the draft, not the release. Change the
    // shape only by adding a NEW version below; never by editing this one.
    version: 18,
    statements: ["ALTER TABLE sessions ADD COLUMN next_image_ref INTEGER NOT NULL DEFAULT 1"],
  },
  {
    // Persistent per-step provider-usage audit:
    // append-only, one row per COMPLETED model step (a core `finish`). The
    // PK (session_id, turn_id, step) makes the write idempotent per step —
    // a replayed/duplicate finish after a renderer reconnect writes nothing
    // new (the adapter writes INSERT OR IGNORE, first write wins). A NULL
    // token column means "provider did not report", never 0 — undefined
    // fields stay undefined on read. No API keys, no raw payloads, no
    // prompts — numbers and enums only.
    version: 19,
    statements: [
      `CREATE TABLE provider_usage (
         session_id TEXT NOT NULL,
         turn_id TEXT NOT NULL,
         step INTEGER NOT NULL,
         created_at INTEGER NOT NULL,
         model TEXT,
         reasoning_effort TEXT,
         input_tokens INTEGER,
         cached_input_tokens INTEGER,
         output_tokens INTEGER,
         total_tokens INTEGER,
         finish_reason TEXT NOT NULL,
         transport_retries INTEGER NOT NULL DEFAULT 0,
         PRIMARY KEY (session_id, turn_id, step)
       )`,
      `CREATE INDEX idx_provider_usage_session ON provider_usage (session_id, created_at ASC)`,
    ],
  },
  {
    // (residual): durable pending detached-child reports.
    // The host snapshots ChildReportQueue's whole state here on every mutation
    // and restores it before the Session's first ui_ready. Nullable: NULL (every
    // pre-v20 row, and every session with nothing pending) = nothing to restore.
    // Renumbered v19 -> v20 at release integration: 4083's provider_usage took v19.
    version: 20,
    statements: ["ALTER TABLE sessions ADD COLUMN pending_child_reports_json TEXT"],
  },
  {
    version: 21,
    statements: [
      "ALTER TABLE provider_usage ADD COLUMN cost_usd REAL",
      "ALTER TABLE provider_usage ADD COLUMN cache_savings_usd REAL",
      "ALTER TABLE provider_usage ADD COLUMN price_basis_id TEXT",
    ],
  },
  { version: 22, statements: ["ALTER TABLE provider_usage ADD COLUMN cache_write_tokens INTEGER"] },
  { version: 23, statements: ["ALTER TABLE provider_usage ADD COLUMN subagent_id TEXT"] },
  { version: 24, statements: ["ALTER TABLE sessions ADD COLUMN context_usage_json TEXT"] },
  {
    // GitHub #36: durable presentation records of compactions. Deliberately its
    // OWN table rather than extra `history_items` rows: a compaction REPLACES
    // the history (that is what the swap IS), so anything stored as a history
    // item is exactly what the next compaction deletes — and a refused
    // compaction stores no item at all. Rows are keyed by the per-session
    // record id so a retried write (or a reconnect replay) can never double one.
    version: 25,
    statements: [
      `CREATE TABLE compaction_records (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL REFERENCES sessions(id),
        record_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        data TEXT NOT NULL,
        UNIQUE (session_id, record_id)
      )`,
      `CREATE INDEX idx_compaction_records_session ON compaction_records (session_id, seq)`,
    ],
  },
  {
    // GitHub #36 (review 4): the compaction-record sequence current when this
    // checkpoint's HISTORY SNAPSHOT was taken (the turn start, NOT the row's
    // creation — capture is lazy). A rewind keeps records at or below it and
    // drops the rest, which is the only boundary that answers the question
    // exactly: neither the checkpoint's creation time nor the newest restored
    // item's timestamp can describe "what existed when this snapshot was made"
    // (a failed compaction changes no history; an auto compaction of the same
    // turn predates the row but postdates the snapshot). NULL on every
    // checkpoint written before this column existed.
    version: 26,
    // A SIDE table rather than a column on `checkpoints`: an ALTER would fail
    // outright on any historical database whose fixture/claim says v2 is applied
    // without the table actually being there, and a boundary is optional data
    // (absent = the legacy, history-based rewind rule). Creation cannot fail.
    statements: [
      `CREATE TABLE checkpoint_boundaries (
        checkpoint_id TEXT PRIMARY KEY,
        compaction_seq INTEGER NOT NULL
      )`,
    ],
  },
  {
    // GitHub #36 (review 5): the session's compaction-record sequence HIGH-WATER
    // MARK, kept independently of the records themselves.
    //
    // A sequence is an identity, not a count of what is still stored: a rewind
    // deletes records, and if the counter were re-derived from the survivors the
    // next compaction would reuse a number a still-live checkpoint already covers
    // as "before my snapshot" — so rewinding to that checkpoint would RETAIN the
    // newer row and resurrect the summary of a conversation the user discarded.
    // The mark only ever moves forward, survives record deletion and reopen, and
    // cascades with the session tree.
    version: 27,
    statements: [
      `CREATE TABLE compaction_sequence (
        session_id TEXT PRIMARY KEY REFERENCES sessions(id),
        seq INTEGER NOT NULL
      )`,
    ],
  },
  { version: 30, statements: [
    "ALTER TABLE provider_usage ADD COLUMN generation_duration_ms REAL",
    "ALTER TABLE provider_usage ADD COLUMN time_to_first_token_ms REAL",
  ] },
  { version: 31, statements: ["ALTER TABLE sessions ADD COLUMN codex_fast INTEGER"] },
  {
    version: 32,
    statements: [
      `CREATE TABLE IF NOT EXISTS codex_continuation_claims (
         thread_id TEXT NOT NULL,
         account_id TEXT NOT NULL,
         token TEXT NOT NULL,
         claimed_at INTEGER NOT NULL,
         expires_at INTEGER NOT NULL,
         PRIMARY KEY (thread_id, account_id)
       )`,
    ],
  },
  { version: 33, statements: [
    "ALTER TABLE sessions ADD COLUMN active_runtime_segment TEXT",
    "ALTER TABLE sessions ADD COLUMN runtime_revision INTEGER NOT NULL DEFAULT 0",
    `CREATE TABLE runtime_segments (
      session_id TEXT NOT NULL REFERENCES sessions(id), segment_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL, engine TEXT NOT NULL,
      connection_id TEXT, profile_id TEXT, account_scope TEXT NOT NULL,
      native_ref TEXT, native_state TEXT NOT NULL CHECK(native_state IN ('fresh','materialized')),
      selected_json TEXT NOT NULL, applied_json TEXT NOT NULL,
      started_at INTEGER NOT NULL, ended_at INTEGER, coverage TEXT NOT NULL,
      PRIMARY KEY(session_id, segment_id), UNIQUE(session_id, ordinal))`,
    `CREATE INDEX idx_runtime_native_owner ON runtime_segments(engine, account_scope, native_ref)`,
    `CREATE TABLE runtime_transcript (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
      segment_id TEXT NOT NULL, item_id TEXT NOT NULL, data TEXT NOT NULL,
      FOREIGN KEY(session_id,segment_id) REFERENCES runtime_segments(session_id,segment_id),
      UNIQUE(session_id, segment_id, item_id))`,
    `CREATE INDEX idx_runtime_transcript_session ON runtime_transcript(session_id,seq)`,
    `CREATE TABLE runtime_boundaries (
      session_id TEXT NOT NULL, segment_id TEXT NOT NULL, boundary_id TEXT NOT NULL,
      data TEXT NOT NULL, PRIMARY KEY(session_id,boundary_id),
      FOREIGN KEY(session_id,segment_id) REFERENCES runtime_segments(session_id,segment_id))`,
    `CREATE TABLE runtime_handoffs (
      session_id TEXT NOT NULL, segment_id TEXT NOT NULL, handoff_id TEXT NOT NULL,
      data TEXT NOT NULL, PRIMARY KEY(session_id,segment_id), UNIQUE(session_id,handoff_id),
      FOREIGN KEY(session_id,segment_id) REFERENCES runtime_segments(session_id,segment_id))`,
    `INSERT INTO runtime_segments SELECT id,'legacy',0,COALESCE(engine_id,'core'),connection_id,codex_profile_id,
      COALESCE(codex_profile_id,''),external_session_ref,
      CASE WHEN external_session_ref IS NULL THEN 'fresh' ELSE 'materialized' END,
      json_object('model',model,'mode',mode),json_object('model',model,'mode',mode),created_at,NULL,'available_history' FROM sessions`,
    "UPDATE sessions SET active_runtime_segment='legacy'",
  ] },
  { version: 34, statements: [
    `CREATE TABLE runtime_inputs (
      session_id TEXT NOT NULL, segment_id TEXT NOT NULL, turn_id TEXT NOT NULL,
      native_turn_id TEXT, original_text TEXT NOT NULL, input_text TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','dispatching','accepted','uncertain')),
      PRIMARY KEY(session_id,segment_id,turn_id),
      FOREIGN KEY(session_id,segment_id) REFERENCES runtime_segments(session_id,segment_id))`,
  ] },
  { version: 35, statements: [
    `CREATE INDEX idx_runtime_transcript_turn ON runtime_transcript(session_id,segment_id,json_extract(data,'$.turnId'))`,
    `CREATE INDEX idx_runtime_transcript_native_turn ON runtime_transcript(session_id,segment_id,json_extract(data,'$.nativeTurnId'))`,
    // Remove only reproducible pre-switch copies from the eager backfill.
    // Imported inputs, full compaction coverage and checkpoint watermarks remain owned.
    `DELETE FROM runtime_transcript AS t WHERE segment_id='legacy'
      AND EXISTS (SELECT 1 FROM sessions s WHERE s.id=t.session_id AND s.runtime_revision=0)
      AND NOT EXISTS (SELECT 1 FROM runtime_inputs i WHERE i.session_id=t.session_id)
      AND NOT EXISTS (SELECT 1 FROM runtime_boundaries b WHERE b.session_id=t.session_id)
      AND NOT EXISTS (SELECT 1 FROM temp.runtime_backfill_checkpoint_owners c WHERE c.session_id=t.session_id)
      AND NOT EXISTS (SELECT 1 FROM runtime_transcript x LEFT JOIN history_items h ON h.session_id=x.session_id AND h.item_id=x.item_id
        WHERE x.session_id=t.session_id AND (x.segment_id!='legacy' OR h.data IS NULL OR x.data!=json_set(h.data,'$.id','segment:legacy:' || h.item_id,'$.segmentId','legacy','$.sourceItemId',h.item_id)))`,
    `UPDATE sessions SET active_runtime_segment=NULL WHERE runtime_revision=0
      AND NOT EXISTS (SELECT 1 FROM runtime_transcript t WHERE t.session_id=sessions.id)
      AND NOT EXISTS (SELECT 1 FROM runtime_inputs i WHERE i.session_id=sessions.id)
      AND NOT EXISTS (SELECT 1 FROM runtime_handoffs h WHERE h.session_id=sessions.id)
      AND EXISTS (SELECT 1 FROM runtime_segments r WHERE r.session_id=sessions.id AND r.segment_id='legacy'
        AND r.selected_json=json_object('model',sessions.model,'mode',sessions.mode) AND r.applied_json=r.selected_json)`,
    `DELETE FROM runtime_segments WHERE segment_id='legacy' AND session_id IN (SELECT id FROM sessions WHERE runtime_revision=0 AND active_runtime_segment IS NULL)`,
  ] },
  { version: 36, statements: [
    `CREATE TABLE IF NOT EXISTS session_user_titles (session_id TEXT PRIMARY KEY, user_title TEXT NOT NULL)`,
    `CREATE TRIGGER IF NOT EXISTS delete_session_user_title AFTER DELETE ON sessions BEGIN
      DELETE FROM session_user_titles WHERE session_id = OLD.id;
    END`,
  ] },
  { version: 37, statements: ["ALTER TABLE sessions ADD COLUMN core_reasoning_effort_json TEXT"] },
  { version: 38, statements: ["ALTER TABLE sessions ADD COLUMN core_pending_selection_json TEXT"] },
  // Mirror confirmed model and effort between the v37 row and the active Core segment.
  // A mode-only update leaves the confirmed choice alone.
  { version: 39, statements: [
    `CREATE TRIGGER sync_active_core_selection AFTER UPDATE OF selected_json ON runtime_segments
      WHEN NEW.engine='core' AND json_extract(NEW.selected_json,'$.model') IS NOT NULL
        AND (json_extract(NEW.selected_json,'$.model') IS NOT json_extract(OLD.selected_json,'$.model')
          OR json_extract(NEW.selected_json,'$.effort') IS NOT json_extract(OLD.selected_json,'$.effort'))
      BEGIN
        UPDATE sessions SET model=json_extract(NEW.selected_json,'$.model'),
          core_reasoning_effort_json=json_patch(json_object(
            'model',json_extract(NEW.selected_json,'$.model'),
            'effort',COALESCE(json_extract(NEW.selected_json,'$.effort'),'off')),
            json_object('connectionId',COALESCE(NEW.connection_id,connection_id)))
        WHERE id=NEW.session_id AND active_runtime_segment=NEW.segment_id
          AND COALESCE(engine_id,'core')='core';
      END`,
    `CREATE TRIGGER sync_core_segment_selection AFTER UPDATE OF core_reasoning_effort_json ON sessions
      WHEN COALESCE(NEW.engine_id,'core')='core' AND json_valid(NEW.core_reasoning_effort_json)
      BEGIN
        UPDATE runtime_segments SET
          selected_json=json_set(selected_json,'$.model',NEW.model,'$.effort',json_extract(NEW.core_reasoning_effort_json,'$.effort')),
          applied_json=json_set(applied_json,'$.model',NEW.model,'$.effort',json_extract(NEW.core_reasoning_effort_json,'$.effort'))
        WHERE session_id=NEW.id AND segment_id=NEW.active_runtime_segment AND engine='core'
          AND COALESCE(connection_id,NEW.connection_id) IS json_extract(NEW.core_reasoning_effort_json,'$.connectionId')
          AND NEW.model=json_extract(NEW.core_reasoning_effort_json,'$.model')
          AND json_extract(NEW.core_reasoning_effort_json,'$.effort') IS NOT NULL
          AND (json_extract(selected_json,'$.model') IS NOT NEW.model
            OR json_extract(selected_json,'$.effort') IS NOT json_extract(NEW.core_reasoning_effort_json,'$.effort'));
      END`,
    "UPDATE sessions SET core_reasoning_effort_json=core_reasoning_effort_json WHERE core_reasoning_effort_json IS NOT NULL",
  ] },
  // GitHub #134: the newest history `createdAt` per session, stored so the
  // activity rule (SESSION_LAST_ACTIVITY_SQL) is one primary-key lookup instead
  // of a JSON parse of every history row on every sidebar refresh. A side table,
  // not a `sessions` column, so the session schema (and the CLI's fail-closed
  // column admission) is unchanged. No row = no history item with a createdAt.
  // Triggers keep it current for every writer, including raw SQL and older
  // builds sharing the file: an insert raises it; deleting a session's LAST
  // history row drops it (an old build's runtime switch or empty replace then
  // falls back to updated_at exactly like the scan did). Partial rewrites in
  // this adapter recompute one session exactly (refreshHistoryActivity).
  // Malformed `data` is skipped, never fatal: one bad row must not block open.
  // The table is cleared before the backfill so the pass is a full rebuild.
  { version: 40, statements: [
    `CREATE TABLE IF NOT EXISTS session_history_activity (session_id TEXT PRIMARY KEY, last_item_at INTEGER NOT NULL)`,
    `DELETE FROM session_history_activity`,
    `INSERT INTO session_history_activity (session_id, last_item_at)
      SELECT session_id, MAX(CASE WHEN json_valid(data) THEN json_extract(data, '$.createdAt') END) AS newest FROM history_items
      GROUP BY session_id HAVING newest IS NOT NULL`,
    `CREATE TRIGGER IF NOT EXISTS delete_session_history_activity AFTER DELETE ON sessions BEGIN
      DELETE FROM session_history_activity WHERE session_id = OLD.id;
    END`,
    `CREATE TRIGGER IF NOT EXISTS raise_session_history_activity AFTER INSERT ON history_items
      WHEN json_valid(NEW.data) AND json_extract(NEW.data, '$.createdAt') IS NOT NULL BEGIN
      INSERT INTO session_history_activity (session_id, last_item_at) VALUES (NEW.session_id, json_extract(NEW.data, '$.createdAt'))
        ON CONFLICT(session_id) DO UPDATE SET last_item_at = MAX(last_item_at, excluded.last_item_at);
    END`,
    `CREATE TRIGGER IF NOT EXISTS clear_session_history_activity AFTER DELETE ON history_items
      WHEN NOT EXISTS (SELECT 1 FROM history_items WHERE session_id = OLD.session_id) BEGIN
      DELETE FROM session_history_activity WHERE session_id = OLD.session_id;
    END`,
  ] },
];

/**
 * Advances `sessions.updated_at` to the newest item of a history write.
 *
 * The column names the last time the session was ACTIVE — that is how every
 * consumer already reads it: the sidebar's row order and its `7d` age label,
 * the session picker, the maintenance sweep. Until only metadata
 * edits (title/model/mode/worktree) ever wrote it, so a session could talk for
 * hours without its own row moving. Measured on the owner's live database
 * before this fix: `updated_at` lagged the last message by up to 3.3 days, and
 * one session sat inside a top-10 by that column that did not belong there.
 *
 * Monotonic by construction (`WHERE updated_at < ?`): a metadata edit stamped
 * AFTER the newest item keeps the later time, and a history rewrite that drops
 * items (compaction via replaceHistory) can never walk the timestamp
 * backwards. Costs one primary-key UPDATE per write batch — not per item —
 * inside the transaction the caller has already opened.
 */
function touchSessionActivity(db: DatabaseSync, sessionId: string, items: readonly HistoryItem[]): void {
  let newest = 0;
  for (const item of items) {
    if (item.createdAt > newest) {
      newest = item.createdAt;
    }
  }
  if (newest === 0) {
    return;
  }
  db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ? AND updated_at < ?").run(newest, sessionId, newest);
}

/**
 * the ONE activity-read rule, shared by listRootSessions (row order
 * + the projected `updatedAt` the sidebar's age label reads) and
 * listSessionsOlderThan (bulk-delete cutoff) — one rule, not two. Writes keep
 * the shipped monotonic `updated_at` (touchSessionActivity + migration 17);
 * this expression only narrows the read when a metadata touchSession stamped
 * the row AFTER the last history record. `s` must alias the sessions table.
 *
 * The value is MAX(history createdAt) for the session, read from the stored
 * session_history_activity row (migration 40) — never a scan of history_items,
 * which blocked the main process for seconds on large databases (GitHub #134).
 */
const SESSION_LAST_ACTIVITY_SQL = "COALESCE(a.last_item_at, s.updated_at)";
/** The join SESSION_LAST_ACTIVITY_SQL reads: at most one row per session (primary key), looked up once. */
const SESSION_ACTIVITY_JOIN = "LEFT JOIN session_history_activity a ON a.session_id = s.id";

/** The same rule for read-only preflight of a database not yet at migration 40 (no join). */
const LEGACY_SESSION_LAST_ACTIVITY_SQL =
  "COALESCE((SELECT MAX(json_extract(h.data, '$.createdAt')) FROM history_items h WHERE h.session_id = s.id), s.updated_at)";

/**
 * After history rows were deleted or rewritten: recompute one session's value
 * exactly (inserts alone are covered by the raise_session_history_activity trigger).
 */
function refreshHistoryActivity(db: DatabaseSync, sessionId: string): void {
  db.prepare("DELETE FROM session_history_activity WHERE session_id = ?").run(sessionId);
  db.prepare(`INSERT INTO session_history_activity (session_id, last_item_at)
    SELECT session_id, MAX(CASE WHEN json_valid(data) THEN json_extract(data, '$.createdAt') END) AS newest FROM history_items WHERE session_id = ?
    GROUP BY session_id HAVING newest IS NOT NULL`).run(sessionId);
}

class RollbackFailure extends AggregateError {}

function rollbackAndRethrow(db: DatabaseSync, original: unknown): never {
  try {
    db.exec("ROLLBACK");
  } catch (rollbackError) {
    // Node 22 does not expose sqlite3_get_autocommit / transaction state.
    // Even the usual no-active-transaction message is not proof of rollback;
    // preserve the original diagnostic but quarantine on every rollback error.
    const describe = (error: unknown): string => error instanceof Error ? error.message : String(error);
    const message = rollbackError instanceof Error && rollbackError.message === "cannot rollback - no transaction is active"
      ? describe(original) : `${describe(original)}; rollback failed: ${describe(rollbackError)}`;
    throw new RollbackFailure([original, rollbackError], message, {cause: original});
  }
  throw original;
}

/**
 * Idempotent migration runner: tracks applied versions in schema_migrations
 * and runs each pending migration's statements inside its own BEGIN/COMMIT
 * (a failure rolls back that migration's DDL and rethrows).
 */
/** Once the canonical user record owns normalization, retain no duplicate input text. */
function pruneResolvedRuntimeInputs(db: DatabaseSync, sessionId?: string, segmentId?: string): void {
  let cursor = 0;
  for (;;) {
    const inputs = db.prepare(`SELECT rowid AS cursor,* FROM runtime_inputs WHERE state='accepted' AND rowid>?
      AND (? IS NULL OR session_id=?) AND (? IS NULL OR segment_id=?) ORDER BY rowid LIMIT 100`).all(cursor,sessionId ?? null,sessionId ?? null,segmentId ?? null,segmentId ?? null);
    if (!inputs.length) return;
    for (const input of inputs) {
      cursor = input.cursor as number;
      const session = input.session_id as string, segment = input.segment_id as string, turn = input.turn_id as string;
      const rows = db.prepare("SELECT item_id,data FROM runtime_transcript WHERE session_id=? AND segment_id=? AND json_extract(data,'$.turnId')=?").all(session,segment,turn);
      const user = rows.find(row => { const item = JSON.parse(row.data as string) as HistoryItem; return item.message.role === "user" && (item.message.content === input.original_text || item.message.content === input.input_text || item.step === 0); });
      if (!user) continue; // Never prune an acceptance whose canonical user write has not committed.
      for (const row of rows) {
        const item = JSON.parse(row.data as string) as HistoryItem;
        item.nativeTurnId = (input.native_turn_id ?? turn) as string;
        if (row.item_id === user.item_id) {
          const delivered = item.message.role === "user" && item.message.content !== input.original_text ? item.message.content : input.input_text as string;
          item.runtimeInputDigest ??= createHash("sha256").update(delivered).digest("hex");
          item.message = {...item.message,role:"user",content:input.original_text as string};
        }
        db.prepare("UPDATE runtime_transcript SET data=? WHERE session_id=? AND segment_id=? AND item_id=?").run(JSON.stringify(item),session,segment,row.item_id as string);
      }
      db.prepare("DELETE FROM runtime_inputs WHERE session_id=? AND segment_id=? AND turn_id=?").run(session,segment,turn);
      const raw = db.prepare("SELECT data FROM runtime_handoffs WHERE session_id=? AND segment_id=?").get(session,segment);
      if (raw) {
        const handoff = JSON.parse(raw.data as string);
        if (handoff.state === "accepted" && handoff.turnId === turn) {
          delete handoff.originalText; delete handoff.injectedText;
          db.prepare("UPDATE runtime_handoffs SET data=? WHERE session_id=? AND segment_id=?").run(JSON.stringify(handoff),session,segment);
        }
      }
    }
  }
}

function migrate(db: DatabaseSync, strictSessionSchema = false, outerTransaction = false): void {
  db.exec(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at INTEGER NOT NULL
    )`,
  );
  const row = db
    .prepare("SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations")
    .get() as { version: number } | undefined;
  const current = row?.version ?? 0;
  const supported = MIGRATIONS.at(-1)!.version;
  if (strictSessionSchema && current > supported) {
    throw new Error(`Database schema ${current} is newer than supported schema ${supported}; update AnyCode before opening sessions.`);
  }

  for (const migration of MIGRATIONS) {
    if (migration.version <= current) {
      continue;
    }
    if (!outerTransaction) db.exec("BEGIN IMMEDIATE");
    try {
      // Another connection may have migrated since the initial version read.
      // Recheck while holding the write lock before applying this migration.
      const locked = db.prepare("SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations").get() as { version: number };
      if (strictSessionSchema && locked.version > supported) {
        throw new Error(`Database schema ${locked.version} is newer than supported schema ${supported}; update AnyCode before opening sessions.`);
      }
      if (migration.version <= locked.version) {
        if (!outerTransaction) db.exec("COMMIT");
        continue;
      }
      if (migration.version === 35) {
        db.exec("CREATE TEMP TABLE runtime_backfill_checkpoint_owners (session_id TEXT PRIMARY KEY)");
        // Some historical partial schemas legitimately contain no checkpoints.
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='checkpoints' AND type='table'").get()) db.exec("INSERT OR IGNORE INTO temp.runtime_backfill_checkpoint_owners SELECT session_id FROM checkpoints WHERE json_extract(history_json,'$.runtimeBoundary') IS NOT NULL");
      }
      for (const statement of migration.statements) {
        db.exec(statement);
      }
      if (migration.version === 35) {
        pruneResolvedRuntimeInputs(db);
        db.exec("DROP TABLE temp.runtime_backfill_checkpoint_owners");
      }
      db.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(
        migration.version,
        Date.now(),
      );
      if (!outerTransaction) db.exec("COMMIT");
    } catch (err) {
      if (!outerTransaction) rollbackAndRethrow(db, err);
      throw err;
    }
  }
}

interface SessionRow {
  id: string;
  workspace: string;
  model: string;
  core_reasoning_effort_json: string | null;
  core_pending_selection_json: string | null;
  mode: string;
  created_at: number;
  updated_at: number;
  title: string | null;
  user_title?: string | null;
  engine_id: string | null;
  external_session_ref: string | null;
  project_root: string | null;
  worktree_id: string | null;
  worktree_path: string | null;
  worktree_branch: string | null;
  worktree_base_ref: string | null;
  worktree_owned_by_anycode: number | null;
  continuation_pending: number;
  continuation_mode: string | null;
  worktree_exit_notice_pending: number;
  worktree_cleanup_path: string | null;
  worktree_cleanup_mode: string | null;
  worktree_cleanup_owned_by_anycode: number | null;
  worktree_cleanup_branch: string | null;
  worktree_transition_json: string | null;
  connection_id: string | null;
  codex_profile_id: string | null;
  codex_fast: number | null;
  parent_session_id: string | null;
  spawn_tool_call_id: string | null;
  next_image_ref: number;
  pending_child_reports_json: string | null;
}

function parseWorktreeTransitionJson(raw: string | null): SessionMeta["worktreeTransition"] {
  if (typeof raw !== "string") return undefined;
  try {
    const value = JSON.parse(raw) as Partial<NonNullable<SessionMeta["worktreeTransition"]>>;
    if (
      (value.kind !== "enter_worktree" && value.kind !== "exit_worktree") ||
      (value.origin !== "tool" && value.origin !== "chrome") ||
      typeof value.projectRoot !== "string" ||
      typeof value.fromWorkspace !== "string" ||
      typeof value.toWorkspace !== "string" ||
      value.worktree === undefined ||
      typeof value.worktree.id !== "string" ||
      typeof value.worktree.path !== "string" ||
      typeof value.worktree.branch !== "string" ||
      typeof value.worktree.baseRef !== "string" ||
      typeof value.worktree.ownedByAnyCode !== "boolean"
    ) return undefined;
    return value as NonNullable<SessionMeta["worktreeTransition"]>;
  } catch {
    return undefined;
  }
}

function rowToWorktreeTransition(row: SessionRow): SessionMeta["worktreeTransition"] {
  return parseWorktreeTransitionJson(row.worktree_transition_json);
}

function rowToWorktreeCleanup(row: SessionRow): SessionWorktreeCleanup | undefined {
  if (
    typeof row.worktree_cleanup_path !== "string" ||
    row.worktree_cleanup_path.length === 0 ||
    (row.worktree_cleanup_mode !== "auto" && row.worktree_cleanup_mode !== "remove") ||
    (row.worktree_cleanup_owned_by_anycode !== 0 && row.worktree_cleanup_owned_by_anycode !== 1)
  ) {
    return undefined;
  }
  return {
    path: row.worktree_cleanup_path,
    mode: row.worktree_cleanup_mode,
    ownedByAnyCode: row.worktree_cleanup_owned_by_anycode === 1,
    ...(typeof row.worktree_cleanup_branch === "string" && row.worktree_cleanup_branch.length > 0
      ? { branch: row.worktree_cleanup_branch }
      : {}),
  };
}

function rowToSessionWorktree(row: SessionRow): SessionWorktree | undefined {
  if (
    typeof row.worktree_id !== "string" ||
    row.worktree_id.length === 0 ||
    typeof row.worktree_path !== "string" ||
    row.worktree_path.length === 0 ||
    typeof row.worktree_branch !== "string" ||
    row.worktree_branch.length === 0 ||
    typeof row.worktree_base_ref !== "string" ||
    row.worktree_base_ref.length === 0 ||
    (row.worktree_owned_by_anycode !== 0 && row.worktree_owned_by_anycode !== 1)
  ) {
    return undefined;
  }
  return {
    id: row.worktree_id,
    path: row.worktree_path,
    branch: row.worktree_branch,
    baseRef: row.worktree_base_ref,
    ownedByAnyCode: row.worktree_owned_by_anycode === 1,
  };
}

const coreReasoningEffortSchema = z.object({
  effort: z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]),
  model: z.string(),
  connectionId: z.string().optional(),
});

function readCoreSelection<T>(raw: string | null, schema: z.ZodType<T>): T | undefined {
  if (raw == null) return undefined;
  try { return schema.safeParse(JSON.parse(raw)).data; }
  catch { return undefined; }
}

function rowToSessionMeta(row: SessionRow): SessionMeta {
  const worktree = rowToSessionWorktree(row);
  const worktreeCleanup = rowToWorktreeCleanup(row);
  const worktreeTransition = rowToWorktreeTransition(row);
  const projectRoot = typeof row.project_root === "string" ? row.project_root : row.workspace;
  const coreReasoningEffort = readCoreSelection(row.core_reasoning_effort_json, coreReasoningEffortSchema);
  const corePendingSelection = readCoreSelection(row.core_pending_selection_json, coreReasoningEffortSchema.partial().extend({
    sourceModel: z.string().optional(),
    baseModel: z.string().optional(),
    baseEffort: coreReasoningEffortSchema.shape.effort.optional(),
  }));
  return {
    ...(row.codex_fast === 0 || row.codex_fast === 1 ? { codexFast: row.codex_fast === 1 } : {}),
    id: row.id,
    workspace: row.workspace,
    model: row.model,
    ...(corePendingSelection !== undefined ? { corePendingSelection } : {}),
    ...(coreReasoningEffort !== undefined ? { coreReasoningEffort } : {}),
    mode: row.mode as PermissionMode,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    title: row.title ?? undefined,
    ...(row.user_title != null ? { userTitle: row.user_title } : {}),
    // Preserve strict legacy projections for ordinary sessions. Consumers use
    // `projectRoot ?? workspace` as the semantic project identity.
    ...(projectRoot !== row.workspace || worktree !== undefined ? { projectRoot } : {}),
    ...(worktree !== undefined ? { worktree } : {}),
    ...(row.continuation_pending === 1 ? { continuationPending: true } : {}),
    ...(row.continuation_mode === "model" || row.continuation_mode === "none"
      ? { continuationMode: row.continuation_mode }
      : {}),
    ...(row.worktree_exit_notice_pending === 1 ? { worktreeExitNoticePending: true } : {}),
    ...(worktreeCleanup !== undefined ? { worktreeCleanup } : {}),
    ...(worktreeTransition !== undefined ? { worktreeTransition } : {}),
    ...(row.engine_id !== null && row.engine_id !== undefined ? { engineId: row.engine_id } : {}),
    ...(row.external_session_ref !== null && row.external_session_ref !== undefined
      ? { externalSessionRef: row.external_session_ref }
      : {}),
    ...(typeof row.connection_id === "string" && row.connection_id.length > 0
      ? { connectionId: row.connection_id }
      : {}),
    ...(typeof row.codex_profile_id === "string" && row.codex_profile_id.length > 0
      ? { codexProfileId: row.codex_profile_id }
      : {}),
    ...(typeof row.parent_session_id === "string" && row.parent_session_id.length > 0
      ? { parentSessionId: row.parent_session_id }
      : {}),
    ...(typeof row.spawn_tool_call_id === "string" && row.spawn_tool_call_id.length > 0
      ? { spawnToolCallId: row.spawn_tool_call_id }
      : {}),
    // Surfaced only once a ref has actually been reserved (plan §2) — an
    // untouched/legacy session decodes to the column's DEFAULT 1 and omits
    // the field, matching every other NOT-NULL-DEFAULT bookkeeping column
    // above (continuation_pending, worktree_exit_notice_pending, ...).
    ...(row.next_image_ref !== 1 ? { nextImageRef: row.next_image_ref } : {}),
  };
}

interface CheckpointRow {
  id: string;
  session_id: string;
  commit_hash: string;
  created_at: number;
  reason: string;
  label: string;
  history_json: string;
  /** Migration v26 (GitHub #36): absent/NULL on checkpoints written before it. */
  compaction_seq?: number | null;
}

/**
 * An empty string is NOT NULL in SQL (it would sail past the migration v13
 * CHECK's `IS NULL` comparisons on both sides at once) but reads back as
 * root through `rowToSessionMeta`'s `length > 0` guard — the exact
 * SQL-vs-projection discrepancy S2 review flagged (opus+Luna).
 * Folding an empty string to `null` here, at the single write site, keeps
 * "absent" meaning exactly one thing on disk.
 */
function nonEmptyOrNull(value: string | undefined): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function rowToCheckpointMeta(row: CheckpointRow): CheckpointMeta {
  return {
    id: row.id,
    sessionId: row.session_id,
    commitHash: row.commit_hash,
    createdAt: row.created_at,
    reason: row.reason as CheckpointReason,
    label: row.label,
    // GitHub #36: a legacy row has no boundary — the rewind then falls back to
    // judging by the restored history.
    ...(typeof row.compaction_seq === "number" ? { compactionSeq: row.compaction_seq } : {}),
  };
}

/** Default checkpoint retention per session (design slice-4.7-cut.md §2.1). */
const CHECKPOINTS_KEEP_PER_SESSION = 50;

// ---------------------------------------------------------------------------
// Codex shadow command log (migration v4, codex-fixes cut §2(e);
// `seq_in_turn` added + all pre-existing rows deleted by migration v5, W6 —
// v4-era rows were written in a coordinate space `thread/read`'s actual
// native-item subset cannot be reconciled against, see MIGRATIONS above)

/** One `commandExecution` completion the host observed live, keyed by the native thread it belongs to. */
export interface CodexShadowCommandItem {
  itemId: string;
  turnOrdinal: number;
  positionInTurn: number;
  /** Raw live-completion-order tiebreaker (migration v5) — see history-projection.ts's `ShadowCommandItem.seqInTurn`. */
  seqInTurn: number;
  command: string;
  cwd?: string;
  exitCode?: number;
  outputHead?: string;
}

interface CodexThreadItemRow {
  thread_id: string;
  turn_ordinal: number;
  position_in_turn: number;
  seq_in_turn: number;
  item_id: string;
  command: string;
  cwd: string | null;
  exit_code: number | null;
  output_head: string | null;
  created_at: number;
}

function rowToCodexShadowCommandItem(row: CodexThreadItemRow): CodexShadowCommandItem {
  return {
    itemId: row.item_id,
    turnOrdinal: row.turn_ordinal,
    positionInTurn: row.position_in_turn,
    seqInTurn: row.seq_in_turn,
    command: row.command,
    ...(row.cwd !== null ? { cwd: row.cwd } : {}),
    ...(row.exit_code !== null ? { exitCode: row.exit_code } : {}),
    ...(row.output_head !== null ? { outputHead: row.output_head } : {}),
  };
}

// ---------------------------------------------------------------------------
// Provider usage audit — migration v19. One row per
// completed core model step, written fire-and-forget by the desktop host's
// write-behind recorder. Numbers and enums only — no keys, no payloads, no
// prompts; a NULL token column means "provider did not report", never 0.

/** One completed model step's provider-reported usage (migration v19, append-only). */
export interface ProviderUsageRecord {
  subagentId?: string;
  generationDurationMs?: number;
  /** Time from request start to the first output token (stored in the legacy-named column); absent when the step never streamed one. */
  timeToFirstEventMs?: number;
  sessionId: string;
  turnId: string;
  step: number;
  createdAt: number;
  model?: string;
  reasoningEffort?: string;
  inputTokens?: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  finishReason: string;
  transportRetries: number;
  costUsd?: number;
  cacheSavingsUsd?: number;
  priceBasisId?: string;
}

interface ProviderUsageRow {
  subagent_id: string | null;
  generation_duration_ms: number | null;
  time_to_first_token_ms: number | null;
  session_id: string;
  turn_id: string;
  step: number;
  created_at: number;
  model: string | null;
  reasoning_effort: string | null;
  input_tokens: number | null;
  cached_input_tokens: number | null;
  cache_write_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
  finish_reason: string;
  transport_retries: number;
  cost_usd: number | null;
  cache_savings_usd: number | null;
  price_basis_id: string | null;
}

/** Mirrors rowToCodexShadowCommandItem: optional fields spread only when non-null (undefined never decodes as 0). */
function rowToProviderUsage(row: ProviderUsageRow): ProviderUsageRecord {
  return {
    ...(row.subagent_id !== null ? { subagentId: row.subagent_id } : {}),
    ...(row.generation_duration_ms !== null ? { generationDurationMs: row.generation_duration_ms } : {}),
    ...(row.time_to_first_token_ms !== null ? { timeToFirstEventMs: row.time_to_first_token_ms } : {}),
    sessionId: row.session_id,
    turnId: row.turn_id,
    step: row.step,
    createdAt: row.created_at,
    ...(row.model !== null ? { model: row.model } : {}),
    ...(row.reasoning_effort !== null ? { reasoningEffort: row.reasoning_effort } : {}),
    ...(row.input_tokens !== null ? { inputTokens: row.input_tokens } : {}),
    ...(row.cached_input_tokens !== null ? { cachedInputTokens: row.cached_input_tokens } : {}),
    ...(row.cache_write_tokens !== null ? { cacheWriteTokens: row.cache_write_tokens } : {}),
    ...(row.output_tokens !== null ? { outputTokens: row.output_tokens } : {}),
    ...(row.total_tokens !== null ? { totalTokens: row.total_tokens } : {}),
    finishReason: row.finish_reason,
    transportRetries: row.transport_retries,
    ...(row.cost_usd !== null ? { costUsd: row.cost_usd } : {}),
    ...(row.cache_savings_usd !== null ? { cacheSavingsUsd: row.cache_savings_usd } : {}),
    ...(row.price_basis_id !== null ? { priceBasisId: row.price_basis_id } : {}),
  };
}

// ---------------------------------------------------------------------------
// Claude shadow transcript mirror (migration v12, cut §1.5) — mirrors the
// codex_thread_items shape above, but the payload is a ready HistoryItem
// projection rather than structured command fields.

/** One turn's projected HistoryItem, keyed by the native Claude session it belongs to. */
export interface ClaudeTranscriptItem {
  itemId: string;
  turnOrdinal: number;
  positionInTurn: number;
  /** A single ready `HistoryItem` (JSON round-trip) — the projected form shadow-transcript.ts writes, never raw wire bytes. */
  data: unknown;
}

interface ClaudeTranscriptItemRow {
  session_ref: string;
  turn_ordinal: number;
  position_in_turn: number;
  item_id: string;
  data: string;
  created_at: number;
}

function rowToClaudeTranscriptItem(row: ClaudeTranscriptItemRow): ClaudeTranscriptItem {
  return {
    itemId: row.item_id,
    turnOrdinal: row.turn_ordinal,
    positionInTurn: row.position_in_turn,
    data: JSON.parse(row.data) as unknown,
  };
}

// CLI resume must fail closed if a newer or out-of-band session lifecycle
// field exists. This intentionally requires an explicit admission update when
// the session schema grows; older schemas are checked before migration too.
const CLI_SUPPORTED_SESSION_COLUMNS = new Set([
  "active_runtime_segment", "runtime_revision",
  "id", "workspace", "model", "mode", "created_at", "updated_at", "title",
  "engine_id", "external_session_ref", "project_root", "worktree_id", "worktree_path", "worktree_branch", "worktree_base_ref", "worktree_owned_by_anycode",
  "continuation_pending", "continuation_mode", "worktree_exit_notice_pending", "worktree_cleanup_path", "worktree_cleanup_mode", "worktree_cleanup_owned_by_anycode",
  "worktree_cleanup_branch", "worktree_transition_json", "connection_id", "codex_profile_id", "codex_fast", "parent_session_id", "spawn_tool_call_id",
  "next_image_ref", "pending_child_reports_json", "context_usage_json", "core_reasoning_effort_json", "core_pending_selection_json",
]);

function assertCliSchemaCompatible(db: DatabaseSync): void {
  const migrations = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (migrations) {
    const rows = db.prepare("SELECT version FROM schema_migrations").all() as unknown as Array<{version:number}>;
    // Versions 13–15 belong to the historic orchestrator branch and occur in
    // existing development databases. Unknown session fields are still rejected.
    const known = new Set([...MIGRATIONS.map(migration => migration.version), 13, 14, 15]);
    for (const {version} of rows) {
      if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0) throw new Error("Database schema version is invalid; cannot open sessions safely.");
      if (version > MIGRATIONS.at(-1)!.version) throw new Error("Database schema is newer than supported; update AnyCode before opening sessions.");
      if (!known.has(version)) throw new Error("Database contains an unsupported migration; update AnyCode before opening sessions.");
    }
  }
  const columns = db.prepare("PRAGMA table_xinfo(sessions)").all() as unknown as Array<{name:string; hidden:number}>;
  if (columns.some(column => column.hidden !== 0 || !CLI_SUPPORTED_SESSION_COLUMNS.has(column.name))) {
    throw new Error("Session database contains unsupported session fields; update AnyCode before opening sessions.");
  }
}

type CliAdmission = { id?: string; latestWorkspace?: string };

/** Reads old and current schemas without migrating or writing the database. */
function cliPreflightRows(db: DatabaseSync, opts: { id?: string; workspace?: string; limit?: number } = {}): SessionMeta[] {
  assertCliSchemaCompatible(db);
  const columns = db.prepare("PRAGMA table_xinfo(sessions)").all() as unknown as Array<{name:string}>;
  if (columns.length === 0) {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
    if (tables.length) throw new Error("Session database has no sessions table; cannot open safely.");
    return [];
  }
  const names = new Set(columns.map(column => column.name));
  const hasMigrations = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get();
  if (!hasMigrations) throw new Error("Session database has no migration history; cannot open safely.");
  const version = (db.prepare("SELECT COALESCE(MAX(version),0) AS version FROM schema_migrations").get() as {version:number}).version;
  if (["id","workspace","model","mode","created_at","updated_at","title"].some(name => !names.has(name)) ||
      (version >= 3 && (!names.has("engine_id") || !names.has("external_session_ref"))) ||
      (version >= 16 && !names.has("parent_session_id"))) throw new Error("Session database schema is incomplete; cannot open safely.");
  const parent = names.has("parent_session_id") ? "s.parent_session_id IS NULL" : "1=1";
  const stored = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_history_activity'").get() !== undefined;
  let sql = stored
    ? `SELECT s.*, ${SESSION_LAST_ACTIVITY_SQL} AS last_activity FROM sessions s ${SESSION_ACTIVITY_JOIN} WHERE ${parent}`
    : `SELECT s.*, ${LEGACY_SESSION_LAST_ACTIVITY_SQL} AS last_activity FROM sessions s WHERE ${parent}`;
  const params: (string | number)[] = [];
  if (opts.id !== undefined) { sql += " AND s.id = ?"; params.push(opts.id); }
  if (opts.workspace !== undefined) { sql += " AND s.workspace = ?"; params.push(opts.workspace); }
  sql += " ORDER BY last_activity DESC";
  if (opts.limit !== undefined) { sql += " LIMIT ?"; params.push(opts.limit); }
  return (db.prepare(sql).all(...params) as unknown as Array<SessionRow & {last_activity:number}>)
    .map(row => rowToSessionMeta({...row,updated_at:row.last_activity}));
}

export function readCliSessionPreflight(dbPath: string, opts: { id?: string; workspace?: string; limit?: number } = {}): SessionMeta[] {
  if (dbPath === ":memory:" || !existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath, {readOnly:true});
  try { return cliPreflightRows(db, opts); } finally { db.close(); }
}

function assertCliAdmission(db: DatabaseSync, admission: CliAdmission): void {
  const selected = admission.latestWorkspace !== undefined
    ? cliPreflightRows(db, {workspace:admission.latestWorkspace,limit:1})[0]
    : admission.id !== undefined ? cliPreflightRows(db, {id:admission.id,limit:1})[0] : undefined;
  if (admission.latestWorkspace !== undefined && selected?.id !== admission.id) throw new Error("Latest session changed before admission; choose again.");
  if (admission.id !== undefined && !selected) throw new Error("Selected session is no longer available; choose again.");
  if (selected && ((selected.engineId !== undefined && selected.engineId !== "core") || selected.externalSessionRef !== undefined)) {
    throw new Error("Cannot resume: this session belongs to another engine or has incompatible native session metadata. Choose a core session or start a new session explicitly.");
  }
}

export class SqlitePersistenceAdapter implements PersistencePort, CheckpointStore, RuntimeSegmentStore, RuntimeSettingsPersistence {
  private db: DatabaseSync | undefined;
  private quarantined = false;

  private assertUsable(): void {
    if (this.quarantined) throw new Error("SQLite adapter is quarantined after a rollback or connection cleanup failure; close it and check database state before reopening.");
  }

  private failTransaction(db: DatabaseSync, original: unknown): never {
    try {
      rollbackAndRethrow(db, original);
    } catch (error) {
      if (error instanceof RollbackFailure) {
        this.quarantined = true;
        try {
          db.close();
          if (this.db === db) this.db = undefined;
        } catch (closeError) {
          // Keep the quarantined handle so close() may retry cleanup.
          throw new AggregateError([error, closeError], `${error.message}; connection cleanup failed: ${closeError instanceof Error ? closeError.message : String(closeError)}`, {cause:error});
        }
      }
      throw error;
    }
  }

  /** dbPath: file path or ":memory:"; the database is opened lazily on first use. */
  constructor(private readonly dbPath: string, private readonly options?: { strictSessionSchema?: boolean; cliAdmission?: CliAdmission }) {}

  /** Opens (once) + migrates the database, creating the parent directory for file-backed paths. */
  private open(): DatabaseSync {
    this.assertUsable();
    if (this.db) {
      return this.db;
    }
    if (this.dbPath !== ":memory:") {
      mkdirSync(dirname(this.dbPath), { recursive: true });
    }
    const db = new DatabaseSync(this.dbPath);
    // CUT-S2 §10.15.2: without a busy handler, a second concurrent
    // writer's write-lock acquisition (below, and every write this adapter
    // does afterwards) fails IMMEDIATELY with "database is locked" instead of
    // waiting for the first writer to release it. Must be set before the WAL
    // pragma and migrate() — both take a write lock on open and are exactly
    // where the live smoke caught concurrently-forked children colliding.
    try {
      db.exec("PRAGMA busy_timeout = 5000;");
      if (this.options?.strictSessionSchema === true) assertCliSchemaCompatible(db);
      if (this.options?.cliAdmission) {
        // Recheck the read-only selection while excluding SQLite writers, and
        // keep that lock through all migrations. This is not a session lease:
        // another process may modify the database after COMMIT.
        db.exec("BEGIN IMMEDIATE");
        try {
          assertCliSchemaCompatible(db);
          assertCliAdmission(db, this.options.cliAdmission);
          migrate(db, this.options.strictSessionSchema === true, true);
          db.exec("COMMIT");
        } catch (error) { rollbackAndRethrow(db, error); }
        // WAL is a no-op on :memory: databases.
        db.exec("PRAGMA journal_mode = WAL;");
      } else {
        db.exec("PRAGMA journal_mode = WAL;");
        migrate(db, this.options?.strictSessionSchema === true);
      }
      if (this.options?.strictSessionSchema === true) assertCliSchemaCompatible(db);
    } catch (error) {
      if (error instanceof RollbackFailure) this.quarantined = true;
      try { db.close(); }
      catch (closeError) {
        this.quarantined = true;
        this.db = db;
        throw new AggregateError([error,closeError], `${error instanceof Error ? error.message : String(error)}; connection cleanup failed: ${closeError instanceof Error ? closeError.message : String(closeError)}`, {cause:error});
      }
      throw error;
    }
    this.db = db;
    return db;
  }

  /** Runs fn in a transaction; failures roll back. Immediate mode reserves the writer before reading. */
  private transaction<T>(fn: (db: DatabaseSync) => T, mode: "deferred" | "immediate" = "deferred"): T {
    const db = this.open();
    db.exec(mode === "immediate" ? "BEGIN IMMEDIATE" : "BEGIN");
    try {
      const result = fn(db);
      db.exec("COMMIT");
      return result;
    } catch (err) {
      this.failTransaction(db, err);
    }
  }

  async createSession(meta: Omit<SessionMeta, "createdAt" | "updatedAt">): Promise<SessionMeta> {
    return this.createSessionInDb(this.open(), meta);
  }

  ensureRuntimeSession(sessionId: string): RuntimeSessionSnapshot {
    this.transaction(db => {
      const row = db.prepare("SELECT * FROM sessions WHERE id=?").get(sessionId) as unknown as (SessionRow & {active_runtime_segment:string | null}) | undefined;
      if (!row) throw new Error("Session is missing");
      if (row.active_runtime_segment) return;
      db.prepare(`INSERT OR IGNORE INTO runtime_segments VALUES (?,?,0,?,?,?,?,?,?,?,?,?,NULL,'available_history')`).run(
        sessionId, "legacy", row.engine_id ?? "core", row.connection_id, row.codex_profile_id,
        row.codex_profile_id ?? "", row.external_session_ref, row.external_session_ref ? "materialized" : "fresh",
        JSON.stringify({ model: row.model, mode: row.mode }), JSON.stringify({ model: row.model, mode: row.mode }), row.created_at);
      db.prepare("UPDATE sessions SET active_runtime_segment=COALESCE(active_runtime_segment,'legacy') WHERE id=?").run(sessionId);
      // Opt in only when runtime history is actually requested. Flag-off
      // sessions continue to own one model-history copy through migrations.
      db.prepare(`INSERT INTO runtime_transcript(session_id,segment_id,item_id,data)
        SELECT session_id,'legacy',item_id,json_set(data,'$.id','segment:legacy:' || item_id,'$.segmentId','legacy','$.sourceItemId',item_id)
        FROM history_items WHERE session_id=? AND COALESCE(json_extract(data,'$.kind'),'')!='turn_error' ORDER BY seq`).run(sessionId);
    }, "immediate");
    return this.loadRuntimeSession(sessionId)!;
  }

  loadRuntimeSession(sessionId: string): RuntimeSessionSnapshot | null {
    return this.transaction(db => {
      const row = db.prepare("SELECT active_runtime_segment AS active, runtime_revision AS revision FROM sessions WHERE id=?").get(sessionId) as { active: string | null; revision: number } | undefined;
      if (!row?.active) return null;
      const segments = db.prepare("SELECT * FROM runtime_segments WHERE session_id=? ORDER BY ordinal").all(sessionId).map(raw => {
        const value = raw as Record<string, string | number | null>;
        return { sessionId, id: value.segment_id, ordinal: value.ordinal, engine: value.engine,
          ...(value.connection_id ? { connectionId: value.connection_id } : {}), ...(value.profile_id ? { profileId: value.profile_id } : {}),
          accountScope: value.account_scope, ...(value.native_ref ? { nativeRef: value.native_ref } : {}), nativeState: value.native_state,
          selected: JSON.parse(value.selected_json as string), applied: JSON.parse(value.applied_json as string),
          startedAt: value.started_at, ...(value.ended_at !== null ? { endedAt: value.ended_at } : {}), coverage: value.coverage } as RuntimeSegment;
      });
      const items = db.prepare("SELECT data FROM runtime_transcript WHERE session_id=? ORDER BY seq").all(sessionId).map(raw => JSON.parse(raw.data as string) as HistoryItem);
      const boundaries = db.prepare("SELECT data FROM runtime_boundaries WHERE session_id=? ORDER BY rowid").all(sessionId).map(raw => JSON.parse(raw.data as string));
      const handoff = db.prepare("SELECT data FROM runtime_handoffs WHERE session_id=? AND segment_id=?").get(sessionId,row.active);
      return { revision: row.revision, activeSegmentId: row.active, segments, items, boundaries, handoff: handoff ? JSON.parse(handoff.data as string) : null };
    });
  }

  /** Full replacements clear unsupported settings. Retired runtime writers are rejected. */
  updateRuntimeSettings(sessionId: string, segmentId: string, selected: import("../../ports/runtime-segments.js").RuntimeSettings, applied: import("../../ports/runtime-segments.js").RuntimeSettings, preserveCoreSelection = false, codexFastOverride?: boolean | null): void {
    this.transaction(db => {
      const row = db.prepare("SELECT active_runtime_segment, connection_id, core_reasoning_effort_json FROM sessions WHERE id=?").get(sessionId);
      if (row?.active_runtime_segment !== segmentId) throw new Error("Stale runtime settings writer");
      const segment = db.prepare("SELECT engine, connection_id, selected_json, applied_json FROM runtime_segments WHERE session_id=? AND segment_id=?").get(sessionId,segmentId);
      if (!segment) throw new Error("Missing runtime segment");
      selected = checkedRuntimeSettings(selected,String(segment.engine));
      applied = checkedRuntimeSettings(applied,String(segment.engine));
      if (segment.engine === "core" && preserveCoreSelection) {
        const keepSelection = (settings: typeof selected, json: string) => {
          const previous = checkedRuntimeSettings(JSON.parse(json), "core");
          return { ...settings, model: previous.model, effort: previous.effort };
        };
        db.prepare("UPDATE runtime_segments SET selected_json=?,applied_json=? WHERE session_id=? AND segment_id=?").run(
          JSON.stringify(keepSelection(selected, segment.selected_json as string)),
          JSON.stringify(keepSelection(applied, segment.applied_json as string)), sessionId, segmentId);
        db.prepare("UPDATE sessions SET mode=?,updated_at=? WHERE id=?").run(selected.mode, Date.now(), sessionId);
        return;
      }
      db.prepare("UPDATE runtime_segments SET selected_json=?,applied_json=? WHERE session_id=? AND segment_id=?").run(JSON.stringify(selected),JSON.stringify(applied),sessionId,segmentId);
      const core = segment.engine === "core";
      const saved = readCoreSelection(row.core_reasoning_effort_json as string | null, coreReasoningEffortSchema);
      const choice = coreReasoningEffortSchema.safeParse({ ...selected, effort: selected.effort ?? "off", connectionId: row.connection_id ?? segment.connection_id ?? saved?.connectionId });
      db.prepare(`UPDATE sessions SET model=?,mode=?,codex_fast=?,updated_at=?,
        core_reasoning_effort_json=COALESCE(?,core_reasoning_effort_json) WHERE id=?`).run(
        selected.model, selected.mode, segment.engine === "codex" && codexFastOverride !== undefined
          ? (codexFastOverride === null ? null : codexFastOverride ? 1 : 0)
          : selected.fast === undefined ? null : selected.fast ? 1 : 0, Date.now(),
        core && choice.success ? JSON.stringify(choice.data) : null, sessionId);
    },"immediate");
  }

  /** Persist only the deferred Codex speed; never publish other pending controls. */
  updateRuntimeCodexFast(sessionId: string, segmentId: string, effective: boolean | undefined, override: boolean | null): void {
    this.transaction(db => {
      const row = db.prepare("SELECT active_runtime_segment FROM sessions WHERE id=?").get(sessionId);
      if (row?.active_runtime_segment !== segmentId) throw new Error("Stale runtime settings writer");
      const segment = db.prepare("SELECT engine, selected_json FROM runtime_segments WHERE session_id=? AND segment_id=?").get(sessionId, segmentId);
      if (!segment || segment.engine !== "codex") throw new Error("Missing Codex runtime segment");
      const selected = checkedRuntimeSettings(JSON.parse(segment.selected_json as string), "codex");
      if (effective === undefined) delete selected.fast;
      else selected.fast = effective;
      db.prepare("UPDATE runtime_segments SET selected_json=? WHERE session_id=? AND segment_id=?").run(JSON.stringify(selected), sessionId, segmentId);
      db.prepare("UPDATE sessions SET codex_fast=?,updated_at=? WHERE id=?").run(override === null ? null : override ? 1 : 0, Date.now(), sessionId);
    }, "immediate");
  }

  /** Allocate a fresh native artifact without changing the logical segment or its handoff. */
  setRuntimeNativeReference(sessionId: string, segmentId: string, revision: number, nativeRef: string, materialized = false): void {
    this.transaction(db => {
      const row = db.prepare("SELECT active_runtime_segment,runtime_revision FROM sessions WHERE id=?").get(sessionId);
      if (row?.active_runtime_segment !== segmentId || row.runtime_revision !== revision) throw new Error("Stale native runtime registration");
      db.prepare("UPDATE runtime_segments SET native_ref=?,native_state=? WHERE session_id=? AND segment_id=?").run(nativeRef,materialized ? "materialized" : "fresh",sessionId,segmentId);
      db.prepare("UPDATE sessions SET external_session_ref=? WHERE id=?").run(nativeRef,sessionId);
    },"immediate");
  }

  runtimeInputRecoveryNeeded(sessionId: string, segmentId: string): boolean {
    return !!this.open().prepare("SELECT 1 FROM runtime_inputs WHERE session_id=? AND segment_id=? AND state IN ('dispatching','uncertain')").get(sessionId,segmentId);
  }

  runtimeInputRecoveries(sessionId: string, segmentId: string): {turnId:string; text:string; input:string; state:string}[] {
    return this.open().prepare("SELECT turn_id,original_text,input_text,state FROM runtime_inputs WHERE session_id=? AND segment_id=? AND state!='accepted'").all(sessionId,segmentId)
      .map(row => ({turnId:row.turn_id as string,text:row.original_text as string,input:row.input_text as string,state:row.state as string}));
  }

  /** Only a checked native absence permits a resend. An unavailable mirror proves nothing. */
  resetRuntimeInput(sessionId: string, segmentId: string, turnId: string, discard = false): void {
    this.transaction(db => {
      if (db.prepare("SELECT active_runtime_segment FROM sessions WHERE id=?").get(sessionId)?.active_runtime_segment !== segmentId) throw new Error("Stale runtime input recovery");
      const input = db.prepare("SELECT state FROM runtime_inputs WHERE session_id=? AND segment_id=? AND turn_id=?").get(sessionId,segmentId,turnId);
      if (!input || input.state === "accepted" || (discard && input.state !== "pending")) return;
      if (discard) db.prepare("DELETE FROM runtime_inputs WHERE session_id=? AND segment_id=? AND turn_id=?").run(sessionId,segmentId,turnId);
      else db.prepare("UPDATE runtime_inputs SET state='pending' WHERE session_id=? AND segment_id=? AND turn_id=?").run(sessionId,segmentId,turnId);
      const raw = db.prepare("SELECT data FROM runtime_handoffs WHERE session_id=? AND segment_id=?").get(sessionId,segmentId);
      if (raw) {
        const handoff = JSON.parse(raw.data as string);
        if (handoff.turnId === turnId) {
          delete handoff.turnId; delete handoff.originalText; delete handoff.injectedText;
          db.prepare("UPDATE runtime_handoffs SET data=? WHERE session_id=? AND segment_id=?").run(JSON.stringify({...handoff,state:"pending"}),sessionId,segmentId);
        }
      }
    },"immediate");
  }

  prepareRuntimeInput(sessionId: string, turnId: string, originalText: string, input: string, importConversation: boolean, importPayload?: string): string {
    return this.transaction(db => {
      const row = db.prepare("SELECT active_runtime_segment FROM sessions WHERE id=?").get(sessionId);
      if (!row?.active_runtime_segment) throw new Error("Runtime session is missing");
      const raw = db.prepare("SELECT data FROM runtime_handoffs WHERE session_id=? AND segment_id=?").get(sessionId,row.active_runtime_segment);
      const state = { activeSegmentId: row.active_runtime_segment as string, handoff: raw ? JSON.parse(raw.data as string) as import("../../ports/runtime-segments.js").RuntimeHandoff : null };
      if (state.handoff?.state === "dispatching" || state.handoff?.state === "uncertain") throw new Error("Input acceptance is uncertain. Recovery is required before another turn.");
      const handoff = state.handoff;
      const inject = importConversation && handoff?.state === "pending";
      if (inject && importPayload !== undefined) {
        if (Buffer.byteLength(importPayload,"utf8") > 65536) throw new Error("Invalid handoff payload");
        handoff.payload = importPayload;
        handoff.digest = createHash("sha256").update(importPayload).digest("hex");
      }
      const text = inject ? `${handoff.payload}\n\n# user (current message)\n${input}` : input;
      db.prepare("INSERT INTO runtime_inputs VALUES(?,?,?,NULL,?,?, 'pending')").run(sessionId,state.activeSegmentId,turnId,originalText,text);
      if (inject) {
        db.prepare("UPDATE runtime_handoffs SET data=? WHERE session_id=? AND segment_id=?").run(JSON.stringify({...handoff,turnId,originalText,injectedText:text}),sessionId,state.activeSegmentId);
      }
      return text;
    },"immediate");
  }

  transitionRuntimeInput(sessionId: string, segmentId: string, turnId: string, next: "dispatching" | "accepted" | "uncertain", nativeTurnId?: string): void {
    this.transaction(db => {
      const row = db.prepare("SELECT active_runtime_segment FROM sessions WHERE id=?").get(sessionId);
      if (row?.active_runtime_segment !== segmentId) throw new Error("Stale runtime input acknowledgement");
      const input = db.prepare("SELECT state FROM runtime_inputs WHERE session_id=? AND segment_id=? AND turn_id=?").get(sessionId,segmentId,turnId);
      if (!input || (next === "dispatching" && input.state !== "pending") || (next === "accepted" && input.state === "pending")) throw new Error("Invalid runtime input transition");
      if (input.state === "accepted") return;
      db.prepare("UPDATE runtime_inputs SET state=?,native_turn_id=COALESCE(?,native_turn_id) WHERE session_id=? AND segment_id=? AND turn_id=?").run(next,nativeTurnId ?? null,sessionId,segmentId,turnId);
      const raw = db.prepare("SELECT data FROM runtime_handoffs WHERE session_id=? AND segment_id=?").get(sessionId,segmentId);
      if (raw) {
        const handoff = JSON.parse(raw.data as string);
        if (handoff.turnId === turnId) db.prepare("UPDATE runtime_handoffs SET data=? WHERE session_id=? AND segment_id=?").run(JSON.stringify({...handoff,state:next}),sessionId,segmentId);
      }
      // A real native acknowledgement (or a reconciled checked mirror) proves materialization.
      if (next === "accepted") db.prepare("UPDATE runtime_segments SET native_state='materialized' WHERE session_id=? AND segment_id=?").run(sessionId,segmentId);
    },"immediate");
  }

  reconcileRuntimeInputs(sessionId: string, segmentId: string, live: readonly HistoryItem[]): void {
    const inputs = this.open().prepare("SELECT * FROM runtime_inputs WHERE session_id=? AND segment_id=? AND state IN ('dispatching','uncertain')").all(sessionId,segmentId);
    for (const input of inputs) {
      const raw = this.open().prepare("SELECT data FROM runtime_handoffs WHERE session_id=? AND segment_id=?").get(sessionId,segmentId);
      const handoff = raw ? JSON.parse(raw.data as string) : null;
      const found = live.find(item => item.message.role === "user" && item.message.content === input.input_text &&
        (item.turnId === input.turn_id || (typeof input.native_turn_id === "string" && (item.turnId === input.native_turn_id || item.id.startsWith(`${input.native_turn_id}:`))) || (handoff?.turnId === input.turn_id && handoff.injectedText === input.input_text)));
      this.transitionRuntimeInput(sessionId,segmentId,input.turn_id as string,found ? "accepted" : "uncertain",found?.turnId);
    }
  }

  private mergeRuntimeHistoryInDb(db: DatabaseSync, sessionId: string, segmentId: string, items: readonly HistoryItem[]): void {
    const handoff = db.prepare("SELECT data FROM runtime_handoffs WHERE session_id=? AND segment_id=?").get(sessionId,segmentId);
    const inputs = db.prepare("SELECT * FROM runtime_inputs WHERE session_id=? AND segment_id=? ORDER BY rowid").all(sessionId,segmentId);
    const normalized = items.filter(item => {
      if (!item.segmentId || item.segmentId === segmentId) return true;
      // Rewind may restore model context captured by an earlier core runtime.
      // Its surviving display rows keep their original segment identity.
      const retained = db.prepare("SELECT data FROM runtime_transcript WHERE session_id=? AND segment_id=? AND item_id=?").get(sessionId,item.segmentId,item.sourceItemId ?? item.id);
      if (!retained) throw new Error("Transcript item belongs to another runtime segment");
      return false;
    }).map(item => {
      const input = inputs.find(value => item.turnId === value.turn_id || (typeof value.native_turn_id === "string" && (item.turnId === value.native_turn_id || item.id.startsWith(`${value.native_turn_id}:`))));
      if (input) return {...item,turnId:input.turn_id as string,...(item.message.role === "user" && (item.message.content === input.input_text || item.step === 0) ? {
        runtimeInputDigest:createHash("sha256").update(item.message.content).digest("hex"),message:{...item.message,content:input.original_text as string},
      } : {})};
      const previous = db.prepare("SELECT data FROM runtime_transcript WHERE session_id=? AND segment_id=? AND item_id=?").get(sessionId,segmentId,item.sourceItemId ?? item.id);
      const receipt = previous ? JSON.parse(previous.data as string) as HistoryItem : undefined;
      const turnReceipt = receipt ?? (item.turnId ? (() => {
        const raw = db.prepare("SELECT data FROM runtime_transcript WHERE session_id=? AND segment_id=? AND json_extract(data,'$.nativeTurnId')=? LIMIT 1").get(sessionId,segmentId,item.turnId!);
        return raw ? JSON.parse(raw.data as string) as HistoryItem : undefined;
      })() : undefined);
      const original = receipt?.message.role === "user" && item.message.role === "user" && receipt.runtimeInputDigest && createHash("sha256").update(item.message.content).digest("hex") === receipt.runtimeInputDigest;
      return turnReceipt ? {...item,turnId:turnReceipt.turnId,nativeTurnId:turnReceipt.nativeTurnId,
        ...(receipt?.runtimeInputDigest ? {runtimeInputDigest:receipt.runtimeInputDigest} : {}),
        ...(original ? {message:receipt!.message} : {})} : item;
    });
    const scoped = scopeRuntimeHistory(segmentId,normalized,handoff ? JSON.parse(handoff.data as string) : null);
    const insert = db.prepare(`INSERT INTO runtime_transcript(session_id,segment_id,item_id,data) VALUES(?,?,?,?)
      ON CONFLICT(session_id,segment_id,item_id) DO UPDATE SET data=excluded.data`);
    for (const item of scoped) insert.run(sessionId,segmentId,item.sourceItemId!,JSON.stringify(item));
    pruneResolvedRuntimeInputs(db,sessionId,segmentId);
    touchSessionActivity(db,sessionId,items);
  }

  mergeRuntimeTranscript(sessionId: string, segmentId: string, items: readonly HistoryItem[]): void {
    this.transaction(db => {
      const row = db.prepare("SELECT active_runtime_segment FROM sessions WHERE id=?").get(sessionId);
      if (row?.active_runtime_segment !== segmentId) throw new Error("Stale runtime history writer");
      this.mergeRuntimeHistoryInDb(db,sessionId,segmentId,items);
    },"immediate");
  }

  /** Only the active core segment owns executable model history; display history is never replaced. */
  writeRuntimeModelHistory(sessionId: string, segmentId: string, items: readonly HistoryItem[], replace: boolean): void {
    this.transaction(db => {
      const active = db.prepare(`SELECT r.engine FROM runtime_segments r JOIN sessions s ON s.id=r.session_id
        WHERE s.id=? AND s.active_runtime_segment=r.segment_id AND r.segment_id=?`).get(sessionId,segmentId);
      if (active?.engine !== "core") throw new Error("Stale core model history writer");
      if (replace) db.prepare("DELETE FROM history_items WHERE session_id=? AND COALESCE(json_extract(data,'$.kind'),'')!='turn_error'").run(sessionId);
      const insert = db.prepare("INSERT INTO history_items(session_id,item_id,data) VALUES(?,?,?)");
      for (const item of items) insert.run(sessionId,item.id,JSON.stringify(item));
      if (replace) refreshHistoryActivity(db,sessionId);
      this.mergeRuntimeHistoryInDb(db,sessionId,segmentId,items);
    },"immediate");
  }

  /** One durable boundary: source snapshot, archived ref, fresh target and handoff commit together. */
  commitRuntimeSwitch(sessionId: string, expectedEngine: string, record: RuntimeSwitchCommit): void {
    this.transaction(db => {
      const source = db.prepare("SELECT * FROM sessions WHERE id=? AND parent_session_id IS NULL").get(sessionId) as unknown as (SessionRow & {active_runtime_segment:string;runtime_revision:number}) | undefined;
      if (!source || source.active_runtime_segment !== record.sourceSegmentId || source.runtime_revision !== record.expectedRevision || (source.engine_id ?? "core") !== expectedEngine) throw new Error("Source runtime revision changed");
      const next = { ...record.segment, selected: checkedRuntimeSettings(record.segment.selected, record.segment.engine), applied: checkedRuntimeSettings(record.segment.applied, record.segment.engine) };
      if (next.id === record.sourceSegmentId || next.id !== record.boundary.segmentId || next.id !== record.handoff.segmentId || record.handoff.state !== "pending" || next.nativeState !== "fresh") throw new Error("Invalid runtime boundary");
      if (Buffer.byteLength(record.handoff.payload,"utf8") > 65536 || createHash("sha256").update(record.handoff.payload).digest("hex") !== record.handoff.digest) throw new Error("Invalid handoff payload");
      this.mergeRuntimeHistoryInDb(db,sessionId,record.sourceSegmentId,record.sourceItems);
      db.prepare(`UPDATE runtime_segments SET ended_at=?,native_ref=COALESCE(?,native_ref)
        WHERE session_id=? AND segment_id=?`).run(next.startedAt,source.external_session_ref,sessionId,record.sourceSegmentId);
      const ordinal = (db.prepare("SELECT COALESCE(MAX(ordinal),-1)+1 AS ordinal FROM runtime_segments WHERE session_id=?").get(sessionId) as {ordinal:number}).ordinal;
      db.prepare("INSERT INTO runtime_segments VALUES(?,?,?,?,?,?,?,?,?,?,?,?,NULL,?)").run(sessionId,next.id,ordinal,next.engine,next.connectionId ?? null,next.profileId ?? null,next.accountScope,next.nativeRef ?? null,next.nativeState,JSON.stringify(next.selected),JSON.stringify(next.applied),next.startedAt,next.coverage);
      db.prepare("INSERT INTO runtime_boundaries VALUES(?,?,?,?)").run(sessionId,next.id,record.boundary.id,JSON.stringify(record.boundary));
      db.prepare("INSERT INTO runtime_handoffs VALUES(?,?,?,?)").run(sessionId,next.id,record.handoff.id,JSON.stringify(record.handoff));
      // Context belongs only to the new segment. The canonical display rows above remain intact.
      db.prepare("DELETE FROM history_items WHERE session_id=? AND COALESCE(json_extract(data,'$.kind'),'')!='turn_error'").run(sessionId);
      refreshHistoryActivity(db,sessionId);
      const coreSelection = coreReasoningEffortSchema.safeParse({ effort: next.selected.effort ?? "off",
        model: next.selected.model, connectionId: next.connectionId ?? source.connection_id ?? undefined });
      const changed = db.prepare(`UPDATE sessions SET engine_id=?,model=?,mode=?,external_session_ref=?,connection_id=COALESCE(?,connection_id),codex_profile_id=?,codex_fast=NULL,
        core_reasoning_effort_json=CASE WHEN ?='core' THEN ? ELSE core_reasoning_effort_json END,
        core_pending_selection_json=NULL,active_runtime_segment=?,runtime_revision=runtime_revision+1,updated_at=? WHERE id=? AND runtime_revision=? AND active_runtime_segment=?`).run(
        next.engine,next.selected.model,next.applied.mode,next.nativeRef ?? null,next.connectionId ?? null,next.profileId ?? null,
        next.engine,coreSelection.success ? JSON.stringify(coreSelection.data) : null,next.id,next.startedAt,sessionId,record.expectedRevision,record.sourceSegmentId);
      if (changed.changes !== 1) throw new Error("Source runtime revision changed");
    },"immediate");
  }

  /** Atomically transfer a native reference only while its source still owns it.
   * Reserve the writer before reading so another writer cannot invalidate the snapshot. */
  async createSessionFromSource(
    sourceId: string,
    meta: Omit<SessionMeta, "createdAt" | "updatedAt">,
  ): Promise<CreateSessionFromSourceResult> {
    if ((meta.engineId !== "codex" && meta.engineId !== "claude") || !meta.externalSessionRef) {
      return { ok: false, reason: "source_missing" };
    }
    return this.transaction((db) => {
      const source = db
        .prepare(
          "SELECT id, engine_id, external_session_ref, parent_session_id FROM sessions WHERE id = ?",
        )
        .get(sourceId) as
        | { id: string; engine_id: string; external_session_ref: string | null; parent_session_id: string | null }
        | undefined;
      if (source === undefined) return { ok: false as const, reason: "source_missing" as const };
      // Still there, but no longer the same conversation: a re-pointed or
      // re-parented row is a DIFFERENT failure from a deleted one, and the
      // user-facing text has to say which happened.
      if (
        source.parent_session_id !== null ||
        source.engine_id !== meta.engineId ||
        source.external_session_ref !== meta.externalSessionRef
      ) {
        return { ok: false as const, reason: "source_changed" as const };
      }
      const session = this.createSessionInDb(db, meta);
      db.prepare(`INSERT INTO session_user_titles (session_id, user_title)
        SELECT ?, user_title FROM session_user_titles WHERE session_id = ?`).run(meta.id, sourceId);
      const userTitle = db.prepare("SELECT user_title FROM session_user_titles WHERE session_id = ?").get(meta.id) as { user_title: string } | undefined;
      return { ok: true as const, session: userTitle ? { ...session, userTitle: userTitle.user_title } : session };
    }, "immediate");
  }

  /**
   * `(thread_id, account_id)` claim in `BEGIN IMMEDIATE`, so the read of the
   * current holder and the write of the new one cannot interleave with another
   * host process. TTL, not a heartbeat: a claim is short-lived by construction
   * (it covers one copy + one insert), so an expiry means the holder died.
   */
  async claimContinuation(threadId: string, accountId: string, ttlMs: number): Promise<ContinuationClaim> {
    return this.transaction((db) => {
      const now = Date.now();
      const existing = db
        .prepare("SELECT expires_at FROM codex_continuation_claims WHERE thread_id = ? AND account_id = ?")
        .get(threadId, accountId) as { expires_at: number } | undefined;
      if (existing !== undefined && existing.expires_at > now) return { status: "held" as const, token: null };
      // A fresh token per claim: releasing by thread+account alone would let a
      // slow, already-superseded owner delete its successor's claim.
      const token = randomUUID();
      db.prepare(
        `INSERT INTO codex_continuation_claims (thread_id, account_id, token, claimed_at, expires_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(thread_id, account_id) DO UPDATE SET
           token = excluded.token,
           claimed_at = excluded.claimed_at,
           expires_at = excluded.expires_at`,
      ).run(threadId, accountId, token, now, now + ttlMs);
      return { status: existing === undefined ? ("claimed" as const) : ("taken_over" as const), token };
    }, "immediate");
  }

  async holdsContinuation(threadId: string, accountId: string, token: string): Promise<boolean> {
    const row = this.open()
      .prepare("SELECT 1 AS ok FROM codex_continuation_claims WHERE thread_id = ? AND account_id = ? AND token = ? AND expires_at > ?")
      .get(threadId, accountId, token, Date.now()) as { ok: number } | undefined;
    return row !== undefined;
  }

  async releaseContinuation(threadId: string, accountId: string, token: string): Promise<void> {
    this.transaction((db) => {
      db.prepare(
        "DELETE FROM codex_continuation_claims WHERE thread_id = ? AND account_id = ? AND token = ?",
      ).run(threadId, accountId, token);
    }, "immediate");
  }

  private createSessionInDb(db: DatabaseSync, meta: Omit<SessionMeta, "createdAt" | "updatedAt">): SessionMeta {
    const now = Date.now();
    const full: SessionMeta = { ...meta, createdAt: now, updatedAt: now };
    const projectRoot = meta.projectRoot ?? meta.workspace;
    db.prepare(
      `INSERT INTO sessions (
         id, workspace, model, mode, created_at, updated_at, title, engine_id, external_session_ref,
         project_root, worktree_id, worktree_path, worktree_branch, worktree_base_ref, worktree_owned_by_anycode,
         continuation_pending, continuation_mode, worktree_cleanup_path, worktree_cleanup_mode, worktree_cleanup_owned_by_anycode,
         worktree_cleanup_branch,
         worktree_transition_json, worktree_exit_notice_pending, connection_id, codex_profile_id,
         parent_session_id, spawn_tool_call_id, core_reasoning_effort_json, core_pending_selection_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      full.id,
      full.workspace,
      full.model,
      full.mode,
      full.createdAt,
      full.updatedAt,
      full.title ?? null,
      full.engineId ?? null,
      full.externalSessionRef ?? null,
      projectRoot,
      full.worktree?.id ?? null,
      full.worktree?.path ?? null,
      full.worktree?.branch ?? null,
      full.worktree?.baseRef ?? null,
      full.worktree === undefined ? null : full.worktree.ownedByAnyCode ? 1 : 0,
      full.continuationPending === true ? 1 : 0,
      full.continuationMode ?? null,
      full.worktreeCleanup?.path ?? null,
      full.worktreeCleanup?.mode ?? null,
      full.worktreeCleanup === undefined ? null : full.worktreeCleanup.ownedByAnyCode ? 1 : 0,
      full.worktreeCleanup?.branch ?? null,
      full.worktreeTransition === undefined ? null : JSON.stringify(full.worktreeTransition),
      full.worktreeExitNoticePending === true ? 1 : 0,
      full.connectionId ?? null,
      full.codexProfileId ?? null,
      nonEmptyOrNull(full.parentSessionId),
      nonEmptyOrNull(full.spawnToolCallId),
      full.coreReasoningEffort === undefined ? null : JSON.stringify(full.coreReasoningEffort),
      full.corePendingSelection === undefined ? null : JSON.stringify(full.corePendingSelection),
    );
    // Return the same backward-compatible projection as get/list.
    return rowToSessionMeta(
      db.prepare("SELECT * FROM sessions WHERE id = ?").get(full.id) as unknown as SessionRow,
    );
  }

  /**
   * Root-only, filtered BEFORE any LIMIT (S2a A2): the WHERE clause
   * carries `parent_session_id IS NULL` in the SAME query as the optional
   * workspace filter and the LIMIT, so SQLite excludes every child row before
   * counting rows toward the limit. A post-query JS `.filter()` here would be
   * the exact anti-facade CUT-S2 §5.6 warns about — an old root session could
   * silently starve a `limit:1` page out from behind a pile of fresh children.
   *
   * row order and the returned `updatedAt` both follow the shared
   * activity rule (SESSION_LAST_ACTIVITY_SQL) — a metadata edit after the
   * last history record no longer floats the row.
   *
   * `perWorkspaceLimit` pages WITHIN each project: a ROW_NUMBER window
   * partitions by the project-identity key (COALESCE(project_root, workspace)
   * — the sidebar's grouping key, the same rule listSessionsOlderThan trusts)
   * and keeps only each partition's N most recent roots, so one busy project
   * cannot push other projects' folders out of the page. Children are still
   * excluded by the same WHERE clause before any window is ranked.
   */
  async listRootSessions(opts?: { workspace?: string; limit?: number; perWorkspaceLimit?: number }): Promise<SessionMeta[]> {
    const db = this.open();
    const params: (string | number)[] = [];
    let sql: string;
    if (opts?.perWorkspaceLimit !== undefined) {
      // last_activity is computed once in the innermost query; the window ranks that column.
      sql = `SELECT * FROM (
        SELECT r.*, ROW_NUMBER() OVER (PARTITION BY COALESCE(r.project_root, r.workspace) ORDER BY r.last_activity DESC) AS rn
        FROM (SELECT s.*, (SELECT user_title FROM session_user_titles WHERE session_id = s.id) AS user_title, ${SESSION_LAST_ACTIVITY_SQL} AS last_activity
          FROM sessions s ${SESSION_ACTIVITY_JOIN} WHERE s.parent_session_id IS NULL`;
      if (opts.workspace !== undefined) {
        sql += " AND s.workspace = ?";
        params.push(opts.workspace);
      }
      sql += ") r) WHERE rn <= ?";
      params.push(opts.perWorkspaceLimit);
      sql += " ORDER BY last_activity DESC";
      if (opts.limit !== undefined) {
        sql += " LIMIT ?";
        params.push(opts.limit);
      }
    } else {
      sql = `SELECT s.*, (SELECT user_title FROM session_user_titles WHERE session_id = s.id) AS user_title, ${SESSION_LAST_ACTIVITY_SQL} AS last_activity FROM sessions s ${SESSION_ACTIVITY_JOIN} WHERE s.parent_session_id IS NULL`;
      if (opts?.workspace !== undefined) {
        sql += " AND s.workspace = ?";
        params.push(opts.workspace);
      }
      sql += " ORDER BY last_activity DESC";
      if (opts?.limit !== undefined) {
        sql += " LIMIT ?";
        params.push(opts.limit);
      }
    }
    const rows = db.prepare(sql).all(...params) as unknown as (SessionRow & { last_activity: number })[];
    return rows.map((row) => rowToSessionMeta({ ...row, updated_at: row.last_activity }));
  }

  async getRootSession(id: string): Promise<SessionMeta | null> {
    const db = this.open();
    const row = db.prepare("SELECT s.*, (SELECT user_title FROM session_user_titles WHERE session_id = s.id) AS user_title FROM sessions s WHERE s.id = ? AND s.parent_session_id IS NULL").get(id) as
      | SessionRow
      | undefined;
    return row ? rowToSessionMeta(row) : null;
  }

  readSessionTitles(sessionId: string): { title: string | null; userTitle: string | null } {
    const row = this.open().prepare(`SELECT
      (SELECT title FROM sessions WHERE id = ? AND parent_session_id IS NULL) AS title,
      (SELECT user_title FROM session_user_titles WHERE session_id = ?) AS user_title`).get(sessionId, sessionId) as { title: string | null; user_title: string | null };
    return { title: row.title, userTitle: row.user_title };
  }

  setSessionUserTitle(sessionId: string, title: string | null, allowUnmaterialized: boolean): boolean {
    return this.transaction((db) => {
      const row = db.prepare("SELECT parent_session_id FROM sessions WHERE id = ?").get(sessionId) as { parent_session_id: string | null } | undefined;
      if (row ? row.parent_session_id !== null : !allowUnmaterialized) return false;
      if (title === null) db.prepare("DELETE FROM session_user_titles WHERE session_id = ?").run(sessionId);
      else db.prepare("INSERT INTO session_user_titles (session_id, user_title) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET user_title = excluded.user_title").run(sessionId, title);
      return true;
    }, "immediate");
  }

  clearUnmaterializedSessionUserTitle(sessionId: string): void {
    this.open().prepare("DELETE FROM session_user_titles WHERE session_id = ? AND NOT EXISTS (SELECT 1 FROM sessions WHERE id = ?)").run(sessionId, sessionId);
  }

  /** A consistent read snapshot, not a lease against subsequent writers. */
  async loadCliCoreRootSnapshot(id: string): Promise<{ session: SessionMeta; history: HistoryItem[] } | null> {
    return this.transaction((db) => {
      assertCliSchemaCompatible(db);
      const row = db.prepare(`SELECT s.*, ${SESSION_LAST_ACTIVITY_SQL} AS last_activity FROM sessions s ${SESSION_ACTIVITY_JOIN} WHERE s.id = ? AND s.parent_session_id IS NULL`).get(id) as (SessionRow & {last_activity:number}) | undefined;
      if (!row) return null;
      const session = rowToSessionMeta({...row,updated_at:row.last_activity});
      if ((session.engineId !== undefined && session.engineId !== "core") || session.externalSessionRef !== undefined) {
        throw new Error("Cannot resume: this session belongs to another engine or has incompatible native session metadata. Choose a core session or start a new session explicitly.");
      }
      const rows = db.prepare("SELECT data FROM history_items WHERE session_id = ? AND COALESCE(json_extract(data, '$.kind'), '') != 'turn_error' ORDER BY seq ASC").all(id) as unknown as { data: string }[];
      return { session, history: rows.map((item) => JSON.parse(item.data) as HistoryItem) };
    });
  }

  /**
   * Maintenance selection: every row, including children — no filter; an
   * optional `limit` caps the page (S2 review MINOR) without
   * narrowing WHICH rows are eligible — omitting it still returns everyone.
   */
  async listSessionsForMaintenance(opts?: { limit?: number }): Promise<SessionMeta[]> {
    const db = this.open();
    let sql = "SELECT * FROM sessions ORDER BY updated_at DESC";
    const params: number[] = [];
    if (opts?.limit !== undefined) {
      sql += " LIMIT ?";
      params.push(opts.limit);
    }
    const rows = db.prepare(sql).all(...params) as unknown as SessionRow[];
    return rows.map(rowToSessionMeta);
  }

  /**
   * Metadata-only claim scan: every row bearing any of the three
   * worktree claim sources `buildClaims` consumes, at ANY age. No filesystem
   * access, no recency bound — the caller only needs the in-memory claim map.
   */
  async listWorktreeClaims(): Promise<SessionMeta[]> {
    const db = this.open();
    const rows = db.prepare(
      "SELECT * FROM sessions WHERE worktree_path IS NOT NULL OR worktree_cleanup_path IS NOT NULL OR worktree_transition_json IS NOT NULL",
    ).all() as unknown as SessionRow[];
    return rows.map(rowToSessionMeta);
  }

  async getSessionById(id: string): Promise<SessionMeta | null> {
    const db = this.open();
    const row = db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRow | undefined;
    return row ? rowToSessionMeta(row) : null;
  }

  /**
   * Authorized child access (S2a §2.4): the WHERE clause matches
   * BOTH `parent_session_id` and `spawn_tool_call_id` against the caller's
   * claimed parent — a row that belongs to a DIFFERENT parent simply never
   * matches, so this is authorization by construction, not a permission
   * check bolted onto a bare id lookup.
   */
  async getChildSession(parentSessionId: string, spawnToolCallId: string): Promise<SessionMeta | null> {
    const db = this.open();
    const row = db
      .prepare("SELECT * FROM sessions WHERE parent_session_id = ? AND spawn_tool_call_id = ?")
      .get(parentSessionId, spawnToolCallId) as SessionRow | undefined;
    return row ? rowToSessionMeta(row) : null;
  }

  async listChildSessions(parentSessionId: string): Promise<SessionMeta[]> {
    const db = this.open();
    const rows = db
      .prepare("SELECT * FROM sessions WHERE parent_session_id = ? ORDER BY created_at ASC")
      .all(parentSessionId) as unknown as SessionRow[];
    return rows.map(rowToSessionMeta);
  }

  /**
   * Transactional cascade delete (S2a §2.4, cut §1 p.4 — no PRAGMA
   * foreign_keys, explicit DELETEs instead). The recursive CTE walks
   * `parent_session_id` links from `rootId` outward (root sessions have no
   * children of their own children in S2, but this does not assume that —
   * any depth is handled); the outer SELECT then drops the seed value when
   * `rootId` does not name an actual session, making an unknown id a clean
   * no-op rather than a special case.
   *
   * `UNION` (not `UNION ALL`, S2 review MAJOR, opus): nothing in the
   * schema forbids `parent_session_id` from forming a cycle (no CHECK, no
   * FK — cut §1 p.4), and `DatabaseSync` is synchronous, so a `UNION ALL`
   * recursive step re-deriving the same id forever would not throw or time
   * out — it would hang the whole event loop indefinitely while holding the
   * WAL write lock inside this transaction, with no exception `transaction()`
   * could ever catch. SQLite's recursive-CTE dedup rule for plain `UNION` is
   * exactly "stop deriving a row already produced", which both terminates on
   * a cycle and is byte-identical to `UNION ALL` on any acyclic tree (every
   * id in a real parent chain is already distinct, so there is nothing for
   * dedup to remove).
   */
  async deleteSessionTree(rootId: string): Promise<{ deletedSessionIds: string[]; externalSessionRefs: string[] }> {
    return this.transaction((db) => {
      const { deletedSessionIds, externalSessionRefs } = this.deleteSessionTreeInTx(db, rootId);
      return { deletedSessionIds, externalSessionRefs };
    });
  }

  /**
   * The cascade ENGINE (body of `deleteSessionTree` above), factored out to
   * run inside an ALREADY-open transaction — `deleteSessions`
   * batch-delete calls it per root inside ONE transaction. Adds per-table
   * `counts` (rows each DELETE removed) for `SessionDeleteSummary`; the
   * public `deleteSessionTree` contract (three reviews + live smoke) drops
   * them and returns exactly what it always did.
   */
  private deleteSessionTreeInTx(
    db: DatabaseSync,
    rootId: string,
  ): { deletedSessionIds: string[]; externalSessionRefs: string[]; counts: SessionDeleteSummary["counts"] } {
    const treeRows = db
      .prepare(
        `WITH RECURSIVE tree(id) AS (
           SELECT ? AS id
           UNION
           SELECT s.id FROM sessions s JOIN tree t ON s.parent_session_id = t.id
         )
         SELECT s.id AS id, s.external_session_ref AS external_session_ref, s.engine_id AS engine_id
         FROM sessions s WHERE s.id IN (SELECT id FROM tree)`,
      )
      .all(rootId) as unknown as { id: string; external_session_ref: string | null; engine_id: string | null }[];

    const deletedSessionIds = treeRows.map((row) => row.id);
    const counts = { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 };
    if (deletedSessionIds.length === 0) {
      return { deletedSessionIds, externalSessionRefs: [], counts };
    }
    const archivedRefs = db.prepare(`SELECT session_id AS id,engine AS engine_id,native_ref AS external_session_ref
      FROM runtime_segments WHERE session_id IN (${deletedSessionIds.map(() => "?").join(",")}) AND native_ref IS NOT NULL`).all(...deletedSessionIds) as unknown as typeof treeRows;
    const ownedRefs = [...treeRows,...archivedRefs];
    const externalSessionRefs = [...new Set(ownedRefs.map(row => row.external_session_ref).filter((ref): ref is string => typeof ref === "string" && ref.length > 0))];

    const idPlaceholders = deletedSessionIds.map(() => "?").join(", ");
    counts.historyItems = Number(db.prepare(`DELETE FROM history_items WHERE session_id IN (${idPlaceholders})`).run(...deletedSessionIds).changes);
    counts.checkpoints = Number(db.prepare(`DELETE FROM checkpoints WHERE session_id IN (${idPlaceholders})`).run(...deletedSessionIds).changes);
    // the usage audit is keyed by the AnyCode session
    // id directly (unlike the shadow logs' native engine refs), so it cascades
    // with the same placeholders as history/checkpoints.
    counts.providerUsage = Number(db.prepare(`DELETE FROM provider_usage WHERE session_id IN (${idPlaceholders})`).run(...deletedSessionIds).changes);
    // GitHub #36: the compaction presentation records are keyed by the AnyCode
    // session id, like history/usage above.
    db.prepare(`DELETE FROM compaction_records WHERE session_id IN (${idPlaceholders})`).run(...deletedSessionIds);
    db.prepare(`DELETE FROM compaction_sequence WHERE session_id IN (${idPlaceholders})`).run(...deletedSessionIds);

    // The shadow-log tables are keyed by the native engine ref (thread_id /
    // session_ref), never the AnyCode session id — see codex/shadow-log.ts
    // and claude/shadow-transcript.ts. That ref is opaque and nothing
    // enforces its uniqueness ACROSS engines, so the SAME literal ref can
    // legally name a codex thread on one session and an unrelated claude
    // transcript on another (S2 review BLOCKER, Luna). Scoping
    // each ref's DELETE to the deleted row's OWN `engine_id` — rather than
    // trying both tables for every ref — means a collision with a
    // SURVIVING sibling's ref in the other engine's table can never be
    // touched by this cascade. A ref can also be shared by multiple sessions
    // of the same engine. Remove its rows only when no owner survives this
    // subtree; the owner check and deletion share the same transaction.
    const codexRefs = ownedRefs
      .filter((row) => row.engine_id === "codex" && typeof row.external_session_ref === "string" && row.external_session_ref.length > 0)
      .map((row) => row.external_session_ref as string);
    const claudeRefs = ownedRefs
      .filter((row) => row.engine_id === "claude" && typeof row.external_session_ref === "string" && row.external_session_ref.length > 0)
      .map((row) => row.external_session_ref as string);

    if (codexRefs.length > 0) {
      const refPlaceholders = codexRefs.map(() => "?").join(", ");
      counts.codexThreadItems = Number(
        db.prepare(`DELETE FROM codex_thread_items
          WHERE thread_id IN (${refPlaceholders})
            AND thread_id NOT IN (SELECT s.external_session_ref FROM sessions s
              WHERE s.engine_id = 'codex' AND s.external_session_ref IS NOT NULL
                AND s.id NOT IN (${idPlaceholders})
              UNION SELECT r.native_ref FROM runtime_segments r WHERE r.engine='codex' AND r.native_ref IS NOT NULL AND r.session_id NOT IN (${idPlaceholders}))`).run(...codexRefs, ...deletedSessionIds, ...deletedSessionIds).changes,
      );
    }
    if (claudeRefs.length > 0) {
      const refPlaceholders = claudeRefs.map(() => "?").join(", ");
      counts.claudeTranscriptItems = Number(
        db.prepare(`DELETE FROM claude_transcript_items
          WHERE session_ref IN (${refPlaceholders})
            AND session_ref NOT IN (SELECT s.external_session_ref FROM sessions s
              WHERE s.engine_id = 'claude' AND s.external_session_ref IS NOT NULL
                AND s.id NOT IN (${idPlaceholders})
              UNION SELECT r.native_ref FROM runtime_segments r WHERE r.engine='claude' AND r.native_ref IS NOT NULL AND r.session_id NOT IN (${idPlaceholders}))`).run(...claudeRefs, ...deletedSessionIds, ...deletedSessionIds).changes,
      );
    }

    // Legacy shadow tables have no account column: retain a shared literal ref
    // conservatively even when its surviving owner uses another account.
    for (const table of ["runtime_inputs","runtime_handoffs","runtime_boundaries","runtime_transcript","runtime_segments"]) {
      db.prepare(`DELETE FROM ${table} WHERE session_id IN (${idPlaceholders})`).run(...deletedSessionIds);
    }
    db.prepare(`DELETE FROM sessions WHERE id IN (${idPlaceholders})`).run(...deletedSessionIds);

    return { deletedSessionIds, externalSessionRefs, counts };
  }

  /** Commit the active identity without changing transcript, title or workspace ownership. */
  commitEngineIdentity(id: string, expectedEngine: string, identity: {
    engine: string; model: string; mode: string; externalSessionRef?: string;
    connectionId?: string; codexProfileId?: string; workspace?: string;
  }): void {
    const db = this.open();
    db.exec("BEGIN IMMEDIATE");
    try {
      if (expectedEngine === "claude" && identity.workspace && !db.prepare("SELECT 1 FROM sessions WHERE id = ?").get(id)) {
        this.createSessionInDb(db, { id, workspace: identity.workspace, model: identity.model, mode: "plan", engineId: "claude" });
      }
      const result = db.prepare(`UPDATE sessions SET engine_id = ?, model = ?, mode = ?,
        external_session_ref = ?, connection_id = ?, codex_profile_id = ?, codex_fast = NULL, updated_at = ?
        WHERE id = ? AND parent_session_id IS NULL AND COALESCE(engine_id, 'core') = ?`).run(
          identity.engine, identity.model, identity.mode, identity.externalSessionRef ?? null,
          identity.connectionId ?? null, identity.codexProfileId ?? null, Date.now(), id, expectedEngine,
        );
      if (Number(result.changes) !== 1) throw new Error("Source session identity changed or is unavailable");
      db.exec("COMMIT");
    } catch (error) { this.failTransaction(db, error); }
  }

  async touchSession(id: string, patch?: SessionMetaPatch): Promise<void> {
    this.updateSession(id, patch);
  }

  /** Commit the selection before the host acknowledges it or starts another model call. */
  saveCoreSessionSelection(id: string, choice: NonNullable<SessionMeta["coreReasoningEffort"]>, rebind = false): boolean {
    return this.transaction(db => {
      if (!this.updateSession(id, { model: choice.model, connectionId: rebind ? choice.connectionId : undefined, coreReasoningEffort: choice, corePendingSelection: rebind ? null : undefined }, true)) return false;
      db.prepare(`UPDATE runtime_segments SET connection_id=COALESCE(?,connection_id),
        selected_json=json_set(selected_json,'$.model',?,'$.effort',?),
        applied_json=json_set(applied_json,'$.model',?,'$.effort',?)
        WHERE session_id=? AND engine='core' AND segment_id=(SELECT active_runtime_segment FROM sessions WHERE id=?)`).run(
        choice.connectionId ?? null, choice.model, choice.effort, choice.model, choice.effort, id, id);
      return true;
    }, "immediate");
  }

  saveCorePendingSelection(id: string, choice: SessionMeta["corePendingSelection"] | null): void {
    if (choice == null) {
      this.updateSession(id, { corePendingSelection: null }, true);
      return;
    }
    this.transaction(db => {
      const row = db.prepare("SELECT model,core_reasoning_effort_json FROM sessions WHERE id=?").get(id);
      if (!row) return;
      const confirmed = readCoreSelection(row.core_reasoning_effort_json as string | null, coreReasoningEffortSchema);
      this.updateSession(id, { corePendingSelection: { ...choice, baseModel: String(row.model), baseEffort: confirmed?.effort } }, true);
    }, "immediate");
  }

  private updateSession(id: string, patch?: SessionMetaPatch, coreOnly = false): boolean {
    const db = this.open();
    const sets: string[] = ["updated_at = ?"];
    const params: (string | number | null)[] = [Date.now()];
    if (patch?.title !== undefined) {
      sets.push("title = ?");
      params.push(patch.title);
    }
    if (patch?.mode !== undefined) {
      sets.push("mode = ?");
      params.push(patch.mode);
    }
    if (patch?.codexFast !== undefined) {
      sets.push("codex_fast = ?");
      params.push(patch.codexFast === null ? null : patch.codexFast ? 1 : 0);
    }
    if (patch?.model !== undefined) {
      sets.push("model = ?");
      params.push(patch.model);
    }
    if (patch?.corePendingSelection !== undefined) {
      sets.push("core_pending_selection_json = ?");
      params.push(patch.corePendingSelection === null ? null : JSON.stringify(patch.corePendingSelection));
    }
    if (patch?.coreReasoningEffort !== undefined) {
      sets.push("core_reasoning_effort_json = ?");
      params.push(patch.coreReasoningEffort === null ? null : JSON.stringify(patch.coreReasoningEffort));
    }
    if (patch?.engineId !== undefined) {
      sets.push("engine_id = ?");
      params.push(patch.engineId);
    }
    if (patch?.externalSessionRef !== undefined) {
      sets.push("external_session_ref = ?");
      params.push(patch.externalSessionRef);
    }
    if (patch?.workspace !== undefined) {
      sets.push("workspace = ?");
      params.push(patch.workspace);
    }
    if (patch?.projectRoot !== undefined) {
      sets.push("project_root = ?");
      params.push(patch.projectRoot);
    }
    if (patch?.worktree !== undefined) {
      sets.push(
        "worktree_id = ?",
        "worktree_path = ?",
        "worktree_branch = ?",
        "worktree_base_ref = ?",
        "worktree_owned_by_anycode = ?",
      );
      params.push(
        patch.worktree?.id ?? null,
        patch.worktree?.path ?? null,
        patch.worktree?.branch ?? null,
        patch.worktree?.baseRef ?? null,
        patch.worktree === null ? null : patch.worktree.ownedByAnyCode ? 1 : 0,
      );
    }
    if (patch?.continuationPending !== undefined) {
      sets.push("continuation_pending = ?");
      params.push(patch.continuationPending ? 1 : 0);
    }
    if (patch?.continuationMode !== undefined) {
      sets.push("continuation_mode = ?");
      params.push(patch.continuationMode);
    }
    if (patch?.worktreeExitNoticePending !== undefined) {
      sets.push("worktree_exit_notice_pending = ?");
      params.push(patch.worktreeExitNoticePending ? 1 : 0);
    }
    if (patch?.worktreeCleanup !== undefined) {
      sets.push(
        "worktree_cleanup_path = ?",
        "worktree_cleanup_mode = ?",
        "worktree_cleanup_owned_by_anycode = ?",
        "worktree_cleanup_branch = ?",
      );
      params.push(
        patch.worktreeCleanup?.path ?? null,
        patch.worktreeCleanup?.mode ?? null,
        patch.worktreeCleanup === null ? null : patch.worktreeCleanup.ownedByAnyCode ? 1 : 0,
        patch.worktreeCleanup?.branch ?? null,
      );
    }
    if (patch?.worktreeTransition !== undefined) {
      sets.push("worktree_transition_json = ?");
      params.push(patch.worktreeTransition === null ? null : JSON.stringify(patch.worktreeTransition));
    }
    if (patch?.connectionId !== undefined) {
      sets.push("connection_id = ?");
      params.push(patch.connectionId);
    }
    if (patch?.codexProfileId !== undefined) {
      sets.push("codex_profile_id = ?");
      params.push(patch.codexProfileId);
    }
    params.push(id);
    const result = db.prepare(`UPDATE sessions SET ${sets.join(", ")} WHERE id = ?${coreOnly ? " AND COALESCE(engine_id, 'core') = 'core'" : ""}`).run(...params);
    return result.changes === 1;
  }

  async claimWorktree(id: string, target: string, patch: SessionMetaPatch): Promise<boolean> {
    this.assertUsable();
    if (
      (patch.worktree === undefined || patch.worktree === null || patch.workspace === undefined) &&
      patch.worktreeCleanup?.path !== target
    ) {
      throw new Error("claimWorktree requires an active identity or cleanup resource patch");
    }
    const db = this.open();
    // IMMEDIATE serializes competing claims across host processes before the
    // read, so two sessions can never both observe an unclaimed canonical path.
    db.exec("BEGIN IMMEDIATE");
    try {
      const claims = db.prepare(
        `SELECT id, worktree_path, worktree_cleanup_path, worktree_transition_json
         FROM sessions`,
      ).all() as Array<{
        id: string;
        worktree_path: string | null;
        worktree_cleanup_path: string | null;
        worktree_transition_json: string | null;
      }>;
      const conflict = claims.some((candidate) => {
        const transition = parseWorktreeTransitionJson(candidate.worktree_transition_json);
        // A malformed non-null transition is an unknown durable claim. Refuse
        // every new owner rather than risk overwriting an unparseable resource.
        if (candidate.worktree_transition_json !== null && transition === undefined) return true;
        if (candidate.id === id) {
          // The only legal self-upgrade is creation-intent -> active identity
          // for the exact same target. Active or transitioning sessions cannot
          // overwrite their own ledger with a retry.
          if (candidate.worktree_path !== null || transition !== undefined) return true;
          return candidate.worktree_cleanup_path !== null && candidate.worktree_cleanup_path !== target;
        }
        return candidate.worktree_path === target ||
          candidate.worktree_cleanup_path === target ||
          transition?.worktree.path === target;
      });
      if (conflict) {
        // This branch performed only reads; committing releases the lock.
        db.exec("COMMIT");
        return false;
      }
      if (patch.worktree !== undefined && patch.worktree !== null && patch.workspace !== undefined) {
        db.prepare(
          `UPDATE sessions SET
             updated_at = ?, project_root = ?, workspace = ?,
             worktree_id = ?, worktree_path = ?, worktree_branch = ?, worktree_base_ref = ?, worktree_owned_by_anycode = ?,
             continuation_pending = ?, continuation_mode = ?,
             worktree_cleanup_path = ?, worktree_cleanup_mode = ?, worktree_cleanup_owned_by_anycode = ?, worktree_cleanup_branch = ?,
             worktree_transition_json = ?
           WHERE id = ?`,
        ).run(
          Date.now(), patch.projectRoot ?? patch.workspace, patch.workspace,
          patch.worktree.id, patch.worktree.path, patch.worktree.branch, patch.worktree.baseRef,
          patch.worktree.ownedByAnyCode ? 1 : 0,
          patch.continuationPending === true ? 1 : 0, patch.continuationMode ?? null,
          patch.worktreeCleanup?.path ?? null, patch.worktreeCleanup?.mode ?? null,
          patch.worktreeCleanup === undefined || patch.worktreeCleanup === null
            ? null : patch.worktreeCleanup.ownedByAnyCode ? 1 : 0,
          patch.worktreeCleanup?.branch ?? null,
          patch.worktreeTransition === undefined || patch.worktreeTransition === null
            ? null : JSON.stringify(patch.worktreeTransition),
          id,
        );
      } else {
        db.prepare(
          `UPDATE sessions SET updated_at = ?, project_root = ?,
             continuation_pending = ?, continuation_mode = ?,
             worktree_cleanup_path = ?, worktree_cleanup_mode = ?, worktree_cleanup_owned_by_anycode = ?, worktree_cleanup_branch = ?,
             worktree_transition_json = ?
           WHERE id = ?`,
        ).run(
          Date.now(), patch.projectRoot ?? null,
          patch.continuationPending === true ? 1 : 0, patch.continuationMode ?? null,
          patch.worktreeCleanup!.path, patch.worktreeCleanup!.mode,
          patch.worktreeCleanup!.ownedByAnyCode ? 1 : 0,
          patch.worktreeCleanup!.branch ?? null,
          patch.worktreeTransition === undefined || patch.worktreeTransition === null
            ? null : JSON.stringify(patch.worktreeTransition),
          id,
        );
      }
      db.exec("COMMIT");
      return true;
    } catch (error) {
      this.failTransaction(db, error);
    }
  }

  async appendHistory(sessionId: string, items: readonly HistoryItem[]): Promise<void> {
    this.assertUsable();
    if (items.length === 0) {
      return;
    }
    this.transaction((db) => {
      const stmt = db.prepare("INSERT INTO history_items (session_id, item_id, data) VALUES (?, ?, ?)");
      for (const item of items) {
        stmt.run(sessionId, item.id, JSON.stringify(item));
      }
      touchSessionActivity(db, sessionId, items);
    });
  }

  /** Atomic swap of the whole history (compaction): DELETE + re-INSERT in one transaction. */
  async replaceHistory(sessionId: string, items: readonly HistoryItem[]): Promise<void> {
    this.transaction((db) => {
      db.prepare("DELETE FROM history_items WHERE session_id = ? AND COALESCE(json_extract(data, '$.kind'), '') != 'turn_error'").run(sessionId);
      const stmt = db.prepare("INSERT INTO history_items (session_id, item_id, data) VALUES (?, ?, ?)");
      for (const item of items) {
        stmt.run(sessionId, item.id, JSON.stringify(item));
      }
      refreshHistoryActivity(db, sessionId);
      touchSessionActivity(db, sessionId, items);
    });
  }

  async loadHistory(sessionId: string): Promise<HistoryItem[]> {
    const db = this.open();
    const rows = db
      .prepare("SELECT data FROM history_items WHERE session_id = ? AND COALESCE(json_extract(data, '$.kind'), '') != 'turn_error' ORDER BY seq ASC")
      .all(sessionId) as unknown as { data: string }[];
    return rows.map((row) => JSON.parse(row.data) as HistoryItem);
  }

  async appendTurnError(sessionId: string, record: import("../../types/history.js").TurnErrorRecord): Promise<void> {
    const db = this.open();
    db.prepare("INSERT INTO history_items (session_id, item_id, data) VALUES (?, ?, ?)").run(sessionId, record.id, JSON.stringify(record));
  }

  async loadTurnErrors(sessionId: string): Promise<import("../../types/history.js").TurnErrorRecord[]> {
    const rows = this.open().prepare("SELECT data FROM history_items WHERE session_id = ? AND json_extract(data, '$.kind') = 'turn_error' ORDER BY seq ASC").all(sessionId) as unknown as { data: string }[];
    return rows.map((row) => JSON.parse(row.data) as import("../../types/history.js").TurnErrorRecord);
  }

  async restoreHistoryAndTurnErrors(sessionId: string, history: readonly HistoryItem[], turnErrorIds?: readonly string[], runtimeBoundary?: import("../../ports/checkpoints.js").RuntimeCheckpointBoundary): Promise<string[]> {
    return this.transaction((db) => {
      const active = db.prepare("SELECT active_runtime_segment FROM sessions WHERE id=?").get(sessionId)?.active_runtime_segment as string | null;
      if (active) {
        // Old checkpoints have no explicit watermark. Match their last retained
        // item in the active segment; an empty snapshot means its start.
        const last = history.at(-1);
        const matched = last ? db.prepare("SELECT seq FROM runtime_transcript WHERE session_id=? AND segment_id=? AND item_id=?").get(sessionId,active,last.sourceItemId ?? last.id)?.seq as number | undefined : undefined;
        const before = db.prepare("SELECT COALESCE(MAX(t.seq),0) AS seq FROM runtime_transcript t JOIN runtime_segments r ON r.session_id=t.session_id AND r.segment_id=t.segment_id WHERE t.session_id=? AND r.ordinal<(SELECT ordinal FROM runtime_segments WHERE session_id=? AND segment_id=?)").get(sessionId,sessionId,active)!.seq as number;
        db.prepare("DELETE FROM runtime_transcript WHERE session_id=? AND seq>?").run(sessionId,runtimeBoundary?.transcriptSeq ?? matched ?? before);
        const boundaryIds = runtimeBoundary?.boundaryIds ?? db.prepare("SELECT boundary_id FROM runtime_boundaries WHERE session_id=? AND segment_id IN (SELECT segment_id FROM runtime_segments WHERE session_id=? AND ordinal<=(SELECT ordinal FROM runtime_segments WHERE session_id=? AND segment_id=?))").all(sessionId,sessionId,sessionId,active).map(row => row.boundary_id as string);
        const keepBoundaries = new Set(boundaryIds);
        const activeBoundary = db.prepare("SELECT boundary_id FROM runtime_boundaries WHERE session_id=? AND segment_id=?").get(sessionId,active)?.boundary_id as string | undefined;
        for (const row of db.prepare("SELECT boundary_id FROM runtime_boundaries WHERE session_id=?").all(sessionId)) if (!keepBoundaries.has(row.boundary_id as string)) db.prepare("DELETE FROM runtime_boundaries WHERE session_id=? AND boundary_id=?").run(sessionId,row.boundary_id as string);
        if (!activeBoundary || !keepBoundaries.has(activeBoundary)) {
          // This runtime began after the restored point: its imported tail is obsolete.
          db.prepare("DELETE FROM runtime_handoffs WHERE session_id=? AND segment_id=?").run(sessionId,active);
        } else {
          const raw = db.prepare("SELECT data FROM runtime_handoffs WHERE session_id=? AND segment_id=?").get(sessionId,active);
          if (raw) {
            const handoff = JSON.parse(raw.data as string);
            if (handoff.turnId && !db.prepare("SELECT 1 FROM runtime_transcript WHERE session_id=? AND segment_id=? AND json_extract(data,'$.turnId')=?").get(sessionId,active,handoff.turnId)) {
              // Rewinding before the first imported turn restores the pending
              // handoff, including a lazily captured checkpoint from that turn.
              delete handoff.turnId; delete handoff.originalText; delete handoff.injectedText;
              db.prepare("UPDATE runtime_handoffs SET data=? WHERE session_id=? AND segment_id=?").run(JSON.stringify({...handoff,state:"pending"}),sessionId,active);
            }
          }
        }
        const keptTurns = new Set(history.flatMap(item => item.turnId ? [item.turnId] : []));
        for (const row of db.prepare("SELECT turn_id FROM runtime_inputs WHERE session_id=? AND segment_id=?").all(sessionId,active)) if (!keptTurns.has(row.turn_id as string)) db.prepare("DELETE FROM runtime_inputs WHERE session_id=? AND segment_id=? AND turn_id=?").run(sessionId,active,row.turn_id as string);
      }
      const rows = db.prepare("SELECT data FROM history_items WHERE session_id = ? AND json_extract(data, '$.kind') = 'turn_error'").all(sessionId) as unknown as { data: string }[];
      const errors = rows.map((row) => JSON.parse(row.data) as import("../../types/history.js").TurnErrorRecord);
      const keep = turnErrorIds === undefined ? undefined : new Set(turnErrorIds);
      const removed = errors.filter((record) => keep ? !keep.has(record.id) : !history.some((item) =>
        item.turnId === record.turnId ||
        (record.nativeTurnId !== undefined && item.id.startsWith(`${record.nativeTurnId}:`)) ||
        (record.afterItemId === item.id && item.turnId === undefined) ||
        (item.kind === "compact_summary" && record.createdAt <= item.createdAt)
      ));
      db.prepare("DELETE FROM history_items WHERE session_id = ? AND COALESCE(json_extract(data, '$.kind'), '') != 'turn_error'").run(sessionId);
      const insert = db.prepare("INSERT INTO history_items (session_id, item_id, data) VALUES (?, ?, ?)");
      for (const item of history) {
        const retained = active ? db.prepare("SELECT data FROM runtime_transcript WHERE session_id=? AND item_id=? ORDER BY seq DESC").all(sessionId,item.sourceItemId ?? item.id).map(row => JSON.parse(row.data as string) as HistoryItem).find(row => row.turnId === item.turnId && row.createdAt === item.createdAt) : undefined;
        insert.run(sessionId,item.id,JSON.stringify(retained ? {...item,segmentId:retained.segmentId,sourceItemId:retained.sourceItemId} : item));
      }
      const remove = db.prepare("DELETE FROM history_items WHERE session_id = ? AND item_id = ? AND json_extract(data, '$.kind') = 'turn_error'");
      for (const record of removed) remove.run(sessionId, record.id);
      refreshHistoryActivity(db, sessionId);
      touchSessionActivity(db, sessionId, history);
      return removed.map((record) => record.id);
    });
  }

  /**
   * GitHub #36: appends one durable compaction presentation record, keeping at
   * most `COMPACTION_RECORD_MAX_PER_SESSION` per session (the table is a view of
   * recent compactions, not an audit log — the oldest rows roll off, see that
   * constant's own doc for the agreed degradation this implies).
   *
   * Idempotent by `(session_id, record_id)`: a retried write replaces, and a
   * reconnect that replays the same outcome can never double the row.
   */
  async appendCompactionRecord(sessionId: string, record: CompactionRecord): Promise<void> {
    const bounded = boundCompactionRecord(record);
    this.transaction((tx) => {
      tx.prepare(
        `INSERT INTO compaction_records (session_id, record_id, created_at, data)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (session_id, record_id) DO UPDATE SET data = excluded.data`,
      ).run(sessionId, bounded.id, bounded.createdAt, JSON.stringify(bounded));
      tx.prepare(
        `DELETE FROM compaction_records
          WHERE session_id = ?
            AND seq NOT IN (
              SELECT seq FROM compaction_records WHERE session_id = ? ORDER BY seq DESC LIMIT ?
            )`,
      ).run(sessionId, sessionId, COMPACTION_RECORD_MAX_PER_SESSION);
    });
  }

  /**
   * GitHub #36: drops the named records of this session — the ones a
   * conversation rewind discarded. The caller decides WHICH via
   * `compactionRecordsDiscardedByRewind` (packages/core/src/types/compaction.ts),
   * because that decision is about the checkpoint's conversation state, not
   * about a clock: an automatic checkpoint is created lazily, at a turn's
   * first write-effect tool, while the snapshot it holds is the history from
   * BEFORE that turn — so a compaction earlier in the same turn is newer than
   * the snapshot but older than the checkpoint row.
   *
   * Ids deleted here are gone for good: the row (and the summary of the
   * discarded conversation in it) must not come back on the next reconnect or
   * the next reopen.
   */
  async discardCompactionRecords(sessionId: string, ids: readonly string[]): Promise<void> {
    this.assertUsable();
    if (ids.length === 0) return;
    this.transaction((tx) => {
      const placeholders = ids.map(() => "?").join(", ");
      tx.prepare(
        `DELETE FROM compaction_records WHERE session_id = ? AND record_id IN (${placeholders})`,
      ).run(sessionId, ...ids);
    });
  }

  /**
   * GitHub #36: the highest sequence ever handed out for this session, kept
   * apart from the records so a rewind (which deletes rows) can never make the
   * counter go back. 0 when the session never recorded one.
   */
  async compactionSeqHighWater(sessionId: string): Promise<number> {
    const db = this.open();
    const row = db
      .prepare("SELECT seq FROM compaction_sequence WHERE session_id = ?")
      .get(sessionId) as { seq: number } | undefined;
    return row === undefined ? 0 : Number(row.seq);
  }

  /**
   * Raises the high-water mark. Monotonic by construction (`MAX`): a late or
   * replayed write can never lower it, and two writers racing can only ever move
   * it forward.
   */
  async raiseCompactionSeqHighWater(sessionId: string, seq: number): Promise<void> {
    this.transaction((tx) => {
      tx.prepare(
        `INSERT INTO compaction_sequence (session_id, seq) VALUES (?, ?)
         ON CONFLICT (session_id) DO UPDATE SET seq = MAX(compaction_sequence.seq, excluded.seq)`,
      ).run(sessionId, seq);
    });
  }

  /** Every kept record for one session, oldest first. Malformed rows are skipped, never thrown. */
  async listCompactionRecords(sessionId: string): Promise<CompactionRecord[]> {
    const db = this.open();
    const rows = db
      .prepare("SELECT data FROM compaction_records WHERE session_id = ? ORDER BY seq ASC")
      .all(sessionId) as unknown as { data: string }[];
    const records: CompactionRecord[] = [];
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.data) as CompactionRecord;
        if (typeof parsed?.id === "string" && typeof parsed?.createdAt === "number") records.push(parsed);
      } catch {
        // A corrupt blob must not make a session unreadable.
      }
    }
    return records;
  }

  /**
   * Atomically reserves and returns the session's next vision-fallback image
   * ref (plan §2). ONE UPDATE statement does the whole job: the
   * RETURNING expression is evaluated against the row's POST-update state
   * (SQLite semantics), so `next_image_ref - 1` there is exactly the
   * pre-increment value — the number to hand out — while the stored column
   * already holds the next caller's number. No read-then-write window
   * exists for a concurrent caller to land in. Deliberately NOT built on
   * touchSession: that method issues a partial UPDATE with last-write-wins
   * semantics on a caller-supplied snapshot, which could replay a stale
   * counter value after a crash and hand out the same ref twice.
   */
  async reserveImageRef(sessionId: string): Promise<number> {
    const db = this.open();
    const row = db
      .prepare("UPDATE sessions SET next_image_ref = next_image_ref + 1 WHERE id = ? RETURNING next_image_ref - 1 AS reserved")
      .get(sessionId) as { reserved: number } | undefined;
    if (row === undefined) {
      throw new Error(`reserveImageRef: unknown session ${sessionId}`);
    }
    return row.reserved;
  }

  /**
   * (residual): writes the parent session's pending
   * detached-child-report queue snapshot. Deliberately does NOT touch
   * updated_at — that column is the sidebar's LAST-ACTIVITY order
   * (touchSessionActivity's contract) and a durability bookkeeping write
   * is not activity.
   */
  async savePendingChildReports(id: string, json: string | null): Promise<void> {
    const db = this.open();
    db.prepare("UPDATE sessions SET pending_child_reports_json = ? WHERE id = ?").run(json, id);
  }

  /** Reads the snapshot back; null for an unknown id or a never-written row. */
  async loadPendingChildReports(id: string): Promise<string | null> {
    const db = this.open();
    const row = db.prepare("SELECT pending_child_reports_json AS json FROM sessions WHERE id = ?")
      .get(id) as { json: string | null } | undefined;
    return row?.json ?? null;
  }

  /** Bookkeeping snapshot; does not change session activity. */
  async saveContextUsage(id: string, json: string | null): Promise<void> {
    this.open().prepare("UPDATE sessions SET context_usage_json = ? WHERE id = ?").run(json, id);
  }

  async loadContextUsage(id: string): Promise<string | null> {
    const row = this.open().prepare("SELECT context_usage_json AS json FROM sessions WHERE id = ?")
      .get(id) as { json: string | null } | undefined;
    return row?.json ?? null;
  }

  // -------------------------------------------------------------------------
  // CheckpointStore (design slice-4.7-cut.md §2.1/§2.3). Additive to
  // PersistencePort — the shadow-git service persists checkpoint metadata +
  // the pre-turn conversation snapshot here.

  /** INSERTs the record and prunes the session's oldest checkpoints past keepPerSession in ONE transaction. */
  async saveCheckpoint(record: CheckpointRecord, opts?: { keepPerSession?: number }): Promise<void> {
    const keep = opts?.keepPerSession ?? CHECKPOINTS_KEEP_PER_SESSION;
    this.transaction((db) => {
      let historyJson = record.historyJson;
      const active = db.prepare("SELECT active_runtime_segment FROM sessions WHERE id=?").get(record.sessionId)?.active_runtime_segment as string | null;
      if (active) {
        const snapshot = JSON.parse(historyJson) as HistoryItem[] | {items:HistoryItem[];turnErrorIds?:string[]};
        const items = Array.isArray(snapshot) ? snapshot : snapshot.items;
        const last = items.at(-1);
        const seq = last ? db.prepare("SELECT seq FROM runtime_transcript WHERE session_id=? AND segment_id=? AND item_id=?").get(record.sessionId,active,last.sourceItemId ?? last.id)?.seq as number | undefined : undefined;
        const before = db.prepare("SELECT COALESCE(MAX(t.seq),0) AS seq FROM runtime_transcript t JOIN runtime_segments r ON r.session_id=t.session_id AND r.segment_id=t.segment_id WHERE t.session_id=? AND r.ordinal<(SELECT ordinal FROM runtime_segments WHERE session_id=? AND segment_id=?)").get(record.sessionId,record.sessionId,active)!.seq as number;
        const boundaryIds = db.prepare("SELECT boundary_id FROM runtime_boundaries WHERE session_id=?").all(record.sessionId).map(row => row.boundary_id as string);
        historyJson = JSON.stringify({...(!Array.isArray(snapshot) ? snapshot : {}),items,runtimeBoundary:{transcriptSeq:seq ?? before,boundaryIds}});
      }
      db.prepare(
        `INSERT INTO checkpoints (id, session_id, commit_hash, created_at, reason, label, history_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        record.id,
        record.sessionId,
        record.commitHash,
        record.createdAt,
        record.reason,
        record.label,
        historyJson,
      );
      // GitHub #36: the compaction boundary this checkpoint captured at its
      // turn start (absent when the caller keeps no records).
      if (record.compactionSeq !== undefined) {
        db.prepare(
          `INSERT INTO checkpoint_boundaries (checkpoint_id, compaction_seq) VALUES (?, ?)
           ON CONFLICT (checkpoint_id) DO UPDATE SET compaction_seq = excluded.compaction_seq`,
        ).run(record.id, record.compactionSeq);
      }
      // Keep only the newest `keep` rows for this session; the subquery pins the
      // survivors by (created_at DESC, rowid DESC) so ties break deterministically.
      db.prepare(
        `DELETE FROM checkpoints
         WHERE session_id = ?
           AND id NOT IN (
             SELECT id FROM checkpoints
             WHERE session_id = ?
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?
           )`,
      ).run(record.sessionId, record.sessionId, keep);
      // A pruned checkpoint must not leave its boundary behind: an orphan row is
      // unreachable (lookups are by checkpoint id) but would outlive the table's
      // own retention forever.
      db.prepare(
        `DELETE FROM checkpoint_boundaries
          WHERE checkpoint_id NOT IN (SELECT id FROM checkpoints)`,
      ).run();
    });
  }

  /** Newest-first checkpoint metadata for a session; history_json is not loaded. */
  async listCheckpoints(sessionId: string, opts?: { limit?: number }): Promise<CheckpointMeta[]> {
    const db = this.open();
    let sql =
      `SELECT c.id, c.session_id, c.commit_hash, c.created_at, c.reason, c.label, c.history_json,
              b.compaction_seq
         FROM checkpoints c
         LEFT JOIN checkpoint_boundaries b ON b.checkpoint_id = c.id
        WHERE c.session_id = ? ORDER BY c.created_at DESC, c.rowid DESC`;
    const params: (string | number)[] = [sessionId];
    if (opts?.limit !== undefined) {
      sql += " LIMIT ?";
      params.push(opts.limit);
    }
    const rows = db.prepare(sql).all(...params) as unknown as CheckpointRow[];
    return rows.map(rowToCheckpointMeta);
  }

  /** Full checkpoint record (including the pre-turn history snapshot) by id, or null. */
  async getCheckpoint(id: string): Promise<CheckpointRecord | null> {
    const db = this.open();
    const row = db
      .prepare(
        `SELECT c.id, c.session_id, c.commit_hash, c.created_at, c.reason, c.label, c.history_json,
                b.compaction_seq
           FROM checkpoints c
           LEFT JOIN checkpoint_boundaries b ON b.checkpoint_id = c.id
          WHERE c.id = ?`,
      )
      .get(id) as CheckpointRow | undefined;
    if (!row) {
      return null;
    }
    return { ...rowToCheckpointMeta(row), historyJson: row.history_json };
  }

  // -------------------------------------------------------------------------
  // Codex shadow command log (migration v4 + v5, cut §2(e)/W6). Additive to
  // PersistencePort — host-only usage, never consumed through that interface.

  /**
   * First-write-wins for the ANCHOR (`turn_ordinal`/`position_in_turn`/
   * `seq_in_turn`/`created_at` are NEVER in the `DO UPDATE SET` clause — the
   * anchor and the row's first-recorded time are permanent for the life of
   * the shadow log; see the W7 regression test below, which this upsert must
   * keep green unmodified: a conflicting second write's anchor must never
   * win).
   *
   * The PAYLOAD columns are NOT one class (W9 — supersedes W8 MEDIUM-1(b)'s
   * `COALESCE(excluded.col, col)` rule, which was itself unsound: an empty
   * string is NOT NULL, so a re-delivered `outputHead: ""` blanked an
   * already-recorded `"all passed\n"`, and a conflicting non-null redelivery
   * could overwrite `command` itself — showing the user a false command under
   * a correctly-frozen anchor. The mirror-image fix, `COALESCE(col,
   * excluded.col)` ("fill only a NULL hole"), is ALSO unsound: a sparse first
   * delivery's non-null `outputHead: ""` would then permanently block
   * enrichment from a later, richer delivery of the SAME item — see the
   * "shield" regression test below, which any single fill-direction rule
   * fails). Four classes, no `DO UPDATE SET` entry may ever let a redelivery
   * DECREASE the information already recorded:
   *   - `command`: IMMUTABLE. Absent from `DO UPDATE SET` entirely — the
   *     first recorded value stands forever. A different command string
   *     under the same `item.id` is not enrichment, it is identity
   *     corruption; the writer only ever calls this with a real string
   *     `command` (the column is `NOT NULL`), so there is no hole to fill by
   *     construction.
   *   - `cwd`/`exit_code`: fill-only-if-NULL, `COALESCE(col, excluded.col)`
   *     — unknown (NULL) is filled by the first value learned; an already-
   *     known value is never replaced (a terminal exit code is a fact, it
   *     only ever transitions from unknown to known).
   *   - `output_head`: NUL-SANITIZED, then MONOTONIC GROWTH BY BYTE LENGTH
   *     (W10 — supersedes W9's `length(TEXT)` comparison, which two NUL
   *     hazards defeat together). Before binding, every NUL (U+0000) in the
   *     incoming `outputHead` is replaced with U+FFFD (REPLACEMENT
   *     CHARACTER) at this single write site, so the column is NUL-free by
   *     construction and every prior write already went through the same
   *     substitution. This is required because (a) the `node:sqlite` driver
   *     does not round-trip a NUL through a TEXT column on read — it
   *     truncates the returned JS string at the first NUL even though the
   *     full bytes reached storage — so an unsanitized value reads back
   *     truncated regardless of what is stored; and (b) SQLite's
   *     `length(TEXT)` is itself NUL-terminated (`length('a\0') ==
   *     length('a\0b')`), which independently defeats the growth comparison
   *     below for any value containing a NUL. The comparison itself measures
   *     BYTES, via `length(CAST(col AS BLOB))` — not `octet_length()`, which
   *     requires SQLite >= 3.43 and the SQLite version bundled with the
   *     Electron runtime is not under this codebase's control — so
   *     multi-byte UTF-8 (including the replacement character just
   *     substituted in) is measured correctly. Updates only when the
   *     incoming value is non-null AND strictly longer in bytes than what is
   *     already stored (or nothing is stored yet). An empty or shorter
   *     redelivery can never shrink a longer recorded output; an
   *     equal-length redelivery keeps the already-stored value
   *     (deterministic tie-break).
   */
  async recordCodexThreadItem(threadId: string, item: CodexShadowCommandItem): Promise<void> {
    const db = this.open();
    // NUL-free by construction: SQLite's length(TEXT) is NUL-terminated and
    // node:sqlite truncates TEXT on read at the first NUL, so a raw NUL
    // byte would both defeat the growth comparison below and read back
    // silently shortened. Substituting (not stripping) keeps the column
    // 1:1 with the incoming code units, so cap/length math elsewhere is
    // unaffected and the substitution is visible rather than silent.
    const outputHead = item.outputHead == null ? null : item.outputHead.replaceAll("\u0000", "\uFFFD");
    db.prepare(
      `INSERT INTO codex_thread_items
         (thread_id, turn_ordinal, position_in_turn, seq_in_turn, item_id, command, cwd, exit_code, output_head, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(thread_id, item_id) DO UPDATE SET
         cwd = COALESCE(cwd, excluded.cwd),
         exit_code = COALESCE(exit_code, excluded.exit_code),
         output_head = CASE
           WHEN excluded.output_head IS NOT NULL
             AND (output_head IS NULL OR length(CAST(excluded.output_head AS BLOB)) > length(CAST(output_head AS BLOB)))
           THEN excluded.output_head
           ELSE output_head
         END`,
    ).run(
      threadId,
      item.turnOrdinal,
      item.positionInTurn,
      item.seqInTurn,
      item.itemId,
      item.command,
      item.cwd ?? null,
      item.exitCode ?? null,
      outputHead,
      Date.now(),
    );
  }

  /** Ordered for direct consumption by `projectCodexHistory`'s merge: (turnOrdinal, then positionInTurn). */
  async listCodexThreadItems(threadId: string): Promise<CodexShadowCommandItem[]> {
    const db = this.open();
    const rows = db
      .prepare("SELECT * FROM codex_thread_items WHERE thread_id = ? ORDER BY turn_ordinal ASC, position_in_turn ASC")
      .all(threadId) as unknown as CodexThreadItemRow[];
    return rows.map(rowToCodexShadowCommandItem);
  }

  // -------------------------------------------------------------------------
  // Provider usage audit (migration v19). Additive to
  // PersistencePort — host-only usage, never consumed through that interface
  // (mirrors the shadow-log precedents above).

  /**
   * Appends one completed-step usage row. INSERT OR IGNORE by the
   * (session_id, turn_id, step) PK: idempotent per step, first write wins —
   * a replayed/duplicate finish after a reconnect writes nothing new.
   *
   * Append-only BY DESIGN across a conversation-restoring rewind (cross-
   * review finding 2): a rewind truncates history but NEVER this table —
   * the provider genuinely billed every audited step, so the audit is a
   * spend ledger, not a mirror of the live conversation (the live
   * counterpart, checkpointSessionTokens, IS rewound). Consequence: after a
   * rewind, `summary()`/`listProviderUsage` still total pre-rewind rows —
   * honest spend, deliberately not reset. Callers that rewind MAY pass the
   * returned-history epoch through `turn_id` scoping instead of deleting
   * rows; deleting here would destroy the only durable record of spend.
   */
  async recordProviderUsage(record: ProviderUsageRecord): Promise<void> {
    const db = this.open();
    db.prepare(
      `INSERT OR IGNORE INTO provider_usage
         (session_id, turn_id, step, created_at, model, reasoning_effort,
          input_tokens, cached_input_tokens, output_tokens, total_tokens,
          finish_reason, transport_retries, cost_usd, cache_savings_usd, price_basis_id, cache_write_tokens, subagent_id, generation_duration_ms, time_to_first_token_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      record.sessionId,
      record.turnId,
      record.step,
      record.createdAt,
      record.model ?? null,
      record.reasoningEffort ?? null,
      record.inputTokens ?? null,
      record.cachedInputTokens ?? null,
      record.outputTokens ?? null,
      record.totalTokens ?? null,
      record.finishReason,
      record.transportRetries,
      record.costUsd ?? null,
      record.cacheSavingsUsd ?? null,
      record.priceBasisId ?? null,
      record.cacheWriteTokens ?? null,
      record.subagentId ?? null,
      record.generationDurationMs ?? null,
      record.timeToFirstEventMs ?? null,
    );
  }

  /** Ordered oldest-first: (created_at ASC, then step ASC). */
  async listProviderUsage(sessionId: string): Promise<ProviderUsageRecord[]> {
    const db = this.open();
    const rows = db
      .prepare("SELECT * FROM provider_usage WHERE session_id = ? ORDER BY created_at ASC, step ASC")
      .all(sessionId) as unknown as ProviderUsageRow[];
    return rows.map(rowToProviderUsage);
  }

  // -------------------------------------------------------------------------
  // Claude shadow transcript mirror (migration v12, cut §1.5). Additive to
  // PersistencePort — host-only usage, never consumed through that interface
  // (mirrors the codex_thread_items precedent immediately above).

  /**
   * Mirror rows are first-write-wins. A background launch can acquire its
   * terminal card later. Enrich only a pending card on the same call,
   * including a provisional cancellation while its outcome is still pending.
   */
  async recordClaudeTranscriptItem(sessionRef: string, item: ClaudeTranscriptItem): Promise<void> {
    const db = this.open();
    db.prepare(
      `INSERT INTO claude_transcript_items
         (session_ref, turn_ordinal, position_in_turn, item_id, data, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_ref, item_id) DO UPDATE SET data=CASE
         WHEN json_extract(excluded.data, '$.message.content[0].presentation.subagentOutcomePending')=1
         THEN json_set(claude_transcript_items.data,
           '$.message.content[0].presentation.subagent', json_extract(excluded.data, '$.message.content[0].presentation.subagent'),
           '$.message.content[0].presentation.subagentOutcomePending', json('true'))
         ELSE json_remove(json_set(claude_transcript_items.data,
           '$.message.content[0].presentation.subagent', json_extract(excluded.data, '$.message.content[0].presentation.subagent')),
           '$.message.content[0].presentation.subagentOutcomePending')
         END
       WHERE json_extract(claude_transcript_items.data,'$.message.content[0].presentation.subagentOutcomePending')=1
         AND (json_extract(claude_transcript_items.data,'$.message.content[0].presentation.subagent') IS NULL
           OR json_extract(claude_transcript_items.data,'$.message.content[0].presentation.subagent.final.status')='cancelled')
         AND json_extract(excluded.data,'$.message.content[0].presentation.subagent.kind')='subagent'
         AND json_extract(claude_transcript_items.data,'$.message.content[0].toolCallId')
             =json_extract(excluded.data,'$.message.content[0].toolCallId')`,
    ).run(sessionRef, item.turnOrdinal, item.positionInTurn, item.itemId, JSON.stringify(item.data), Date.now());
  }

  /** Enrich the Bash result in place, preserving the owner-side result. */
  async recordClaudeBashOutcome(
    sessionRef: string,
    toolCallId: string,
    launch: string,
    outcome: NonNullable<ToolResultPresentation["claudeBashOutcome"]>,
  ): Promise<boolean> {
    const result = this.open().prepare(
      `UPDATE claude_transcript_items
       SET data=json_set(data, '$.message.content[0].presentation.claudeBashOutcome', json(?))
       WHERE session_ref=? AND item_id=(
         SELECT item_id FROM claude_transcript_items
         WHERE session_ref=? AND json_extract(data,'$.message.role')='tool'
           AND json_extract(data,'$.message.content[0].toolName')='Bash'
           AND json_extract(data,'$.message.content[0].toolCallId')=?
           AND json_extract(data,'$.message.content[0].presentation.claudeBashLaunch')=?
         ORDER BY turn_ordinal DESC, position_in_turn DESC LIMIT 1)`,
    ).run(JSON.stringify(outcome), sessionRef, sessionRef, toolCallId, launch);
    return Number(result.changes) > 0;
  }

  /** Settle a previously persisted provisional inline Claude card after reconnect. */
  async recordClaudeSubagentEnd(sessionRef: string, end: Extract<AgentEvent, { type: "subagent_end" }>): Promise<void> {
    if (end.claudeProvisional) return;
    const row = this.open().prepare(
      `SELECT * FROM claude_transcript_items
       WHERE session_ref=? AND json_extract(data,'$.message.role')='tool'
         AND json_extract(data,'$.message.content[0].toolName') IN ('Agent', 'Task', 'SendMessage')
         AND json_extract(data,'$.message.content[0].toolCallId')=?
       ORDER BY turn_ordinal DESC, position_in_turn DESC LIMIT 1`,
    ).get(sessionRef, end.toolCallId) as ClaudeTranscriptItemRow | undefined;
    if (!row) return;
    const item = rowToClaudeTranscriptItem(row);
    const { message } = item.data as HistoryItem;
    const part = message.role === "tool" ? message.content[0] : undefined;
    const snapshot = part?.presentation?.subagent;
    if (!part || !snapshot || !part.presentation?.subagentOutcomePending ||
        snapshot.target?.kind !== "inline" || snapshot.identity?.engine !== "claude" ||
        snapshot.final?.status !== "cancelled" || !snapshot.counters || !snapshot.activity) return;
    const { subagentOutcomePending: _pending, ...presentation } = part.presentation;
    part.presentation = {
      ...presentation,
      subagent: {
        ...snapshot,
        counters: { ...snapshot.counters, turns: end.turns, toolCalls: end.toolCalls ?? snapshot.counters.toolCalls },
        activity: { ...snapshot.activity, dropped: snapshot.activity.dropped + (end.activitySuppressed ?? 0) },
        final: { status: end.status, durationMs: end.durationMs,
          ...(end.responseModel !== undefined ? { responseModel: end.responseModel } : {}),
          ...(end.finalTurnFinishReason !== undefined ? { finalTurnFinishReason: end.finalTurnFinishReason } : {}) },
      },
    };
    await this.recordClaudeTranscriptItem(sessionRef, item);
  }

  /** Ordered for direct consumption by `history-projection.ts`: (turnOrdinal, then positionInTurn). */
  async listClaudeTranscriptItems(sessionRef: string): Promise<ClaudeTranscriptItem[]> {
    const db = this.open();
    const rows = db
      .prepare("SELECT * FROM claude_transcript_items WHERE session_ref = ? ORDER BY turn_ordinal ASC, position_in_turn ASC")
      .all(sessionRef) as unknown as ClaudeTranscriptItemRow[];
    return rows.map(rowToClaudeTranscriptItem);
  }

  // -------------------------------------------------------------------------
  // Session hard-delete. The cascade ENGINE is `deleteSessionTree`
  // above (S2a §2.4 — recursive CTE, cycle guard via plain UNION,
  // per-engine scoping of shadow-table ref deletes; three reviews + live
  // smoke). The methods below are THIN WRAPPERS over that engine:
  // they add the `SessionDeleteSummary` aggregate (deleted roots, every
  // removed row, per-table counts) and the bulk "older than" selection.
  // The active-session gate is the caller's job (main/tab-ipc.ts).

  private static emptyDeleteSummary(): SessionDeleteSummary {
    return {
      deleted: [],
      removedIds: [],
      counts: { historyItems: 0, checkpoints: 0, claudeTranscriptItems: 0, codexThreadItems: 0, providerUsage: 0 },
    };
  }

  private static mergeDeleteSummary(target: SessionDeleteSummary, add: SessionDeleteSummary): void {
    target.deleted.push(...add.deleted);
    target.removedIds.push(...add.removedIds);
    target.counts.historyItems += add.counts.historyItems;
    target.counts.checkpoints += add.counts.checkpoints;
    target.counts.claudeTranscriptItems += add.counts.claudeTranscriptItems;
    target.counts.codexThreadItems += add.counts.codexThreadItems;
    target.counts.providerUsage += add.counts.providerUsage;
  }

  /** one root — `deleteSessionTree`'s engine + the summary aggregate. */
  async deleteSession(rootId: string): Promise<SessionDeleteSummary> {
    return this.deleteSessions([rootId]);
  }

  /**
   * every root's cascade in ONE transaction (a mid-batch failure
   * rolls back all earlier roots of the same call). `deleted` names only the
   * roots that actually left the table; unknown ids are a no-op.
   */
  async deleteSessions(ids: readonly string[]): Promise<SessionDeleteSummary> {
    this.assertUsable();
    const summary = SqlitePersistenceAdapter.emptyDeleteSummary();
    if (ids.length === 0) {
      return summary;
    }
    this.transaction((db) => {
      for (const id of ids) {
        const part = this.deleteSessionTreeInTx(db, id);
        SqlitePersistenceAdapter.mergeDeleteSummary(summary, {
          deleted: part.deletedSessionIds.length > 0 ? [id] : [],
          removedIds: part.deletedSessionIds,
          counts: part.counts,
        });
      }
    });
    return summary;
  }

  async listSessionsOlderThan(workspace: string, cutoffMs: number): Promise<SessionMeta[]> {
    const db = this.open();
    // Children leave with their root's cascade, never as standalone bulk
    // candidates — the sidebar's grouping key (`projectRoot ?? workspace`)
    // is the match key. The CTE walk lives in deleteSessionTree's engine.
    //
    // REVIEW 15.08 DEFECT 2: age is measured by the LAST HISTORY RECORD's
    // `createdAt` (max over history_items.data JSON), NOT `sessions.updated_at`
    // — that column is not touched by history writes and on the
    // live DB lags the real last activity by up to 3+ days, which would sweep
    // a week-fresh session under a "older than 7 days" filter for an
    // IRREVERSIBLE bulk delete. Fallback to `updated_at` for sessions with
    // no history (never resumed/flushed) — their only activity witness.
    // the expression lives in SESSION_LAST_ACTIVITY_SQL, shared
    // with listRootSessions.
    const rows = db
      .prepare(
        `SELECT * FROM (
           SELECT s.*, ${SESSION_LAST_ACTIVITY_SQL} AS last_activity
             FROM sessions s ${SESSION_ACTIVITY_JOIN}
            WHERE COALESCE(s.project_root, s.workspace) = ?
              AND s.parent_session_id IS NULL)
          WHERE last_activity < ?
          ORDER BY last_activity DESC`,
      )
      .all(workspace, cutoffMs) as unknown as SessionRow[];
    return rows.map(rowToSessionMeta);
  }

  async close(): Promise<void> {
    try { this.db?.close(); }
    catch (error) { this.quarantined = true; throw error; }
    this.db = undefined;
  }
}

// ---------------------------------------------------------------------------
// Write-behind HistorySink (design §2.1, R8)

export interface HistorySinkLogger {
  error(message: string, error: unknown): void;
}

const defaultHistorySinkLogger: HistorySinkLogger = {
  error(message, error) {
    console.error(message, error);
  },
};

/**
 * Serialized async queue wrapping a PersistencePort + sessionId. append and
 * replaceAll enqueue their write and return immediately (never block the
 * turn); operations run strictly in submission order off a single queue, so
 * replaceAll can never overtake a queued append. A failed write is logged
 * and swallowed — it never throws outward into the loop. flush() awaits the
 * current queue tail with that legacy fail-soft behaviour. flushChecked() is
 * the explicit durability barrier: it rejects when any queued write since the
 * previous checked barrier failed, then resets that checked failure window.
 */
export class WriteBehindHistorySink implements HistorySink {
  private tail: Promise<void> = Promise.resolve();
  private failureCount = 0;
  private checkedFailureCount = 0;
  private lastFailure: unknown;
  private readonly logger: HistorySinkLogger;

  constructor(
    private readonly persistence: Pick<PersistencePort, "appendHistory" | "replaceHistory">,
    private readonly sessionId: string,
    opts?: { logger?: HistorySinkLogger },
  ) {
    this.logger = opts?.logger ?? defaultHistorySinkLogger;
  }

  append(items: readonly HistoryItem[]): void {
    this.enqueueSnapshot("append", items, (snapshot) => this.persistence.appendHistory(this.sessionId, snapshot));
  }

  replaceAll(items: readonly HistoryItem[]): void {
    this.enqueueSnapshot("replaceAll", items, (snapshot) => this.persistence.replaceHistory(this.sessionId, snapshot));
  }

  flush(): Promise<void> {
    return this.tail;
  }

  /**
   * Waits for the writes queued at call time and rejects if any write failed
   * since the previous checked barrier. The failure window is acknowledged
   * before rejection, so a following barrier reports only newer failures.
   */
  async flushChecked(): Promise<void> {
    const barrier = this.tail;
    await barrier;
    if (this.failureCount === this.checkedFailureCount) {
      return;
    }
    this.checkedFailureCount = this.failureCount;
    throw new Error(`WriteBehindHistorySink: persistence failed for session ${this.sessionId}`, {
      cause: this.lastFailure,
    });
  }

  private enqueueSnapshot(op: "append" | "replaceAll", items: readonly HistoryItem[], write: (snapshot: readonly HistoryItem[]) => Promise<void>): void {
    try {
      // Match SQLite's per-item JSON representation while detaching nested data
      // before the caller can mutate it or append to a replaced history array.
      const snapshot = items.map((item) => JSON.parse(JSON.stringify(item)) as HistoryItem);
      this.enqueue(op, () => write(snapshot));
    } catch (error) {
      // Keep serialization failures in the same ordered, fail-soft queue.
      this.enqueue(op, async () => { throw error; });
    }
  }

  private enqueue(op: "append" | "replaceAll", run: () => Promise<void>): void {
    // Chaining off `this.tail` (rather than firing independently) is what
    // guarantees ordering: `run` only starts once every previously-enqueued
    // write has settled (successfully or not).
    this.tail = this.tail.then(run).catch((error: unknown) => {
      this.failureCount += 1;
      this.lastFailure = error;
      try {
        this.logger.error(`WriteBehindHistorySink: ${op} failed for session ${this.sessionId}`, error);
      } catch {
        // A broken logger must not poison the queue for subsequent writes.
      }
    });
  }
}

export class RuntimeHistorySink extends WriteBehindHistorySink {
  constructor(store: SqlitePersistenceAdapter, sessionId: string, segmentId: string, opts?: { logger?: HistorySinkLogger }) {
    super({ appendHistory: async (_id,items) => store.writeRuntimeModelHistory(sessionId,segmentId,items,false),
      replaceHistory: async (_id,items) => store.writeRuntimeModelHistory(sessionId,segmentId,items,true) },sessionId,opts);
  }
}
