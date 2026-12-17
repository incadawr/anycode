/**
 * Assistant-message markdown renderer. Walks marked's block-token
 * array (lexer-only — no HTML string, no `dangerouslySetInnerHTML`, guardrail
 * §6.5) and emits React nodes. Every switch has a safe `default:` arm that
 * renders raw text and never throws, so an unknown/future token kind degrades
 * to literal text instead of breaking the transcript.
 *
 * Streaming: `memo` + `useMemo(lexMarkdown, [text])` make every non-tail
 * message a no-op during streaming (the store patches only the tail block in
 * place per rAF flush, keys are stable). Re-lexing tens of KB per frame is
 * trivially cheap; no further caching.
 *
 * Copy feedback is component-local ephemeral state (guardrail §6.7 — no store
 * touch, no new NoticeKind): the code-block button flips its own label, and a
 * clicked link grows a transient inline hint via the Markdown-instance copy
 * slot. No fixed-position toast ⇒ no drag-region hazard (§6.6).
 */
import {
  createContext,
  Fragment,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ReactNode } from "react";
import type { Token, Tokens } from "marked";
import { decodeMarkedText, fenceLabel, lexMarkdown } from "../markdown/lex.js";
import { focusExistingPreview } from "../dock/dock-store.js";
import { isLocalMdHref, localFileUrlPath, resolveDocRelative } from "../markdown/doc-links.js";
import { classifyHtmlToken } from "../markdown/html-token.js";
import { findPathSpans } from "../markdown/path-spans.js";
import {
  fontStyleToCss,
  highlightCode,
  langIdForFenceInfo,
  type DiffTheme,
  type HighlightedLine,
} from "../diff/highlight.js";
import { useResolvedTheme } from "../theme.js";
import {
  artifactActionFailureMessage,
  artifactAllowFailureMessage,
  artifactChipState,
  type ConsentAttemptStatus,
} from "./artifact-messages.js";
import { Button, IconButton } from "../ui/index.js";
import { Check, Copy } from "./icons.js";
import { TabContext } from "../tab-context.js";
import { hasArtifactUriScheme, stripArtifactLocation } from "../../../shared/artifact-path.js";
import { PREVIEWABLE_DOC_EXTENSIONS } from "../../../shared/previewable.js";

/** Single copy slot per Markdown instance (design §4): which link href, if any, is currently showing its transient "Copied" hint. */
interface CopyState {
  linkTarget: string | null;
  copyLink: (href: string) => void;
}

const CopyContext = createContext<CopyState>({ linkTarget: null, copyLink: () => {} });

/**
 * the active tab's id, needed by the artifact IPC (main scopes
 * containment to THAT tab's workspace). Read off the same TabContext
 * MessageList uses; `null` outside a tab (tests, Storybook-ish mounts) —
 * every artifact surface degrades to the plain copy-link in that case.
 */
/**
 * Exported (slice 2) for the same "SSR can't reach an effect-derived
 * value" reason as `BlockTokens`/`InlineTokens`: `MdLink`'s adornment row is
 * gated on a tab being present, so a static render can only exercise the
 * adorned-vs-bare distinction by supplying this context explicitly.
 */
export const MarkdownTabContext = createContext<string | null>(null);

/**
 * M2 (CUT.md CONTRACTS): parameterizes `Markdown` for the native
 * md-doc preview WITHOUT forking the component. Default `null` IS the chat
 * path and is a HARD invariant (risk register #6): every read of this
 * context below is additive-only, gated behind `!== null`, and never changes
 * what renders when it is null — chat rendering stays byte-identical.
 * Set ONLY by `MarkdownPreviewView.tsx`.
 */
export interface MdDocContextValue {
  /** Absolute directory the CURRENT document lives in — the resolver anchor for a doc-relative image href (mirrors `MdDomPreviewRecord.docDir`, preview-host.ts). */
  docDir: string;
  /** A local `.md` link was clicked — the preview replaces its content in place (MD_PREVIEW_NAVIGATE), never opens a second preview. */
  onOpenMdLink(href: string): void;
}

export const MdDocContext = createContext<MdDocContextValue | null>(null);

/** Shared empty set — a single stable reference so a context consumer's own
 *  memoization never sees a "changed" value just because a fresh, equally-
 *  empty Set was allocated on some unrelated render. */
const EMPTY_PATH_SET: ReadonlySet<string> = new Set();

/**
 * slice 2: the set of prose/codespan path candidates THIS render's
 * `Markdown` instance has confirmed real (existing, in-bounds, previewable-
 * extension) via `artifacts.previewable`. Default `EMPTY_PATH_SET` is a HARD
 * invariant, same posture as `MdDocContext` above: every read below is
 * additive-only and gated behind `.has(...)`/`.size`, so a consumer mounted
 * with no provider (this file's own SSR tests, any future non-chat mount)
 * renders byte-identical to before this slice.
 */
export const PathLinkContext = createContext<ReadonlySet<string>>(EMPTY_PATH_SET);

/**
 * Positive-only probe cache, keyed `${tabId}\u0000${path}` — module-level
 * (not component state) because the SAME file path is routinely repeated
 * across many messages in one transcript (an agent narrating the same file
 * across several turns), and there is no reason to re-probe an already-
 * confirmed path just because a different `Markdown` instance mounted.
 * NEGATIVE results are never cached: a path the model is ABOUT to write does
 * not exist yet at the moment its containing message first renders, but it
 * may exist by the next render (streaming, or a later poll) — caching "no"
 * would freeze that file out of ever becoming a link for the lifetime of the
 * renderer process.
 */
const previewableCache = new Map<string, true>();

function previewableCacheKey(tabId: string, path: string): string {
  return `${tabId}\u0000${path}`;
}

/**
 * Recursively collects path candidates from a lexed token tree: `text`
 * leaves (their DECODED content, via `findPathSpans`) and `codespan` tokens
 * whose entire trimmed content is a single candidate. Mirrors exactly the
 * shapes `BlockTokens`/`InlineTokens` themselves recurse into (heading/
 * paragraph/strong/em/del/blockquote/list-item/table-cell) so a path is
 * findable anywhere prose can legally appear.
 *
 * Two shapes are deliberately never visited, matching `InlineTokens`' own
 * `linkify` rule: a `link` token's children (already have their own
 * click-to-open affordance — nesting a second one would be an `<a>` inside
 * an `<a>`) and a block `code` token (a fenced/indented block is source
 * text, e.g. a shell transcript or a diff, not a place names are "stated" in
 * the sense this feature targets).
 *
 * Exported (this package's renderer tests are pure-logic + SSR only, see
 * ToolCallCard.test.ts's file header) so the collector can be unit-tested
 * directly against hand-built token arrays, not only through a full render.
 */
export function collectPathCandidates(tokens: Token[]): string[] {
  const found = new Set<string>();
  collectPathCandidatesInto(tokens, found);
  return [...found];
}

function collectPathCandidatesInto(tokens: Token[], found: Set<string>): void {
  for (const token of tokens) {
    switch (token.type) {
      case "link":
      case "code":
        continue;
      case "codespan": {
        const trimmed = (token as Tokens.Codespan).text.trim();
        const spans = findPathSpans(trimmed);
        // Whole-content match only: a codespan that merely CONTAINS a path
        // among other code stays inert — `` `cd docs/plan.md` `` is a shell
        // command, not a stated path, and must not partially linkify.
        if (spans.length === 1 && spans[0]!.start === 0 && spans[0]!.end === trimmed.length) {
          found.add(spans[0]!.path);
        }
        continue;
      }
      case "text": {
        const t = token as Tokens.Text;
        if (t.tokens) {
          collectPathCandidatesInto(t.tokens, found);
        } else {
          for (const span of findPathSpans(decodeMarkedText(t.text))) {
            found.add(span.path);
          }
        }
        continue;
      }
      case "heading":
      case "paragraph":
      case "strong":
      case "em":
      case "del":
      case "blockquote": {
        const nested = (token as { tokens?: Token[] }).tokens;
        if (nested) {
          collectPathCandidatesInto(nested, found);
        }
        continue;
      }
      case "list":
        for (const item of (token as Tokens.List).items) {
          collectPathCandidatesInto(item.tokens, found);
        }
        continue;
      case "table": {
        const t = token as Tokens.Table;
        for (const cell of t.header) {
          collectPathCandidatesInto(cell.tokens, found);
        }
        for (const row of t.rows) {
          for (const cell of row) {
            collectPathCandidatesInto(cell.tokens, found);
          }
        }
        continue;
      }
      default:
        continue;
    }
  }
}

/** One rendered fragment of a `text` leaf, split around its verified path spans. */
export type TextSegment = { kind: "text"; value: string } | { kind: "link"; path: string };

/**
 * Pure split of DECODED text into plain/link fragments, in source order.
 * `verified.size === 0` short-circuits to a single plain-text segment
 * BEFORE `findPathSpans` even runs — the empty-set case is the common one
 * (most messages carry no confirmed path candidate) and this is also the
 * exact condition `InlineTokens`' "byte-identical when empty" invariant
 * needs, satisfied structurally rather than by a separate check at the call
 * site. Exported for direct testing (same "prefer pure helpers" rationale as
 * `collectPathCandidates` above) — a static SSR render can observe the
 * OUTPUT of this logic but not exercise every span-boundary case as directly.
 */
export function splitTextByVerifiedPaths(text: string, verified: ReadonlySet<string>): TextSegment[] {
  if (verified.size === 0) {
    return [{ kind: "text", value: text }];
  }
  const spans = findPathSpans(text).filter((span) => verified.has(span.path));
  if (spans.length === 0) {
    return [{ kind: "text", value: text }];
  }
  const segments: TextSegment[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) {
      segments.push({ kind: "text", value: text.slice(cursor, span.start) });
    }
    segments.push({ kind: "link", path: span.path });
    cursor = span.end;
  }
  if (cursor < text.length) {
    segments.push({ kind: "text", value: text.slice(cursor) });
  }
  return segments;
}

const INLINE_PREVIEW_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
const OPENABLE_IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".avif", ".tiff", ".tif", ".heic"]);


function extensionOfHref(href: string): string {
  const path = stripArtifactLocation(href);
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot).toLowerCase();
}

/**
 * is this link target a local filesystem path the artifact IPC can
 * act on (vs a URL — http/mailto/any scheme — or an anchor)? Absolute POSIX
 * (`/…`), absolute win32 (`C:\…` / `C:/…`), home-anchored (`~/…`), and
 * bare relative paths (`out/icon.png`, `./icon.png`, `../x.png`) all
 * qualify; main resolves the relative form against the tab's workspace.
 */
function isLocalFileHref(href: string): boolean {
  if (!href || href.startsWith("#") || /^[\\/]{2}/.test(href)) {
    return false;
  }
  if (hasArtifactUriScheme(href)) {
    return false; // has a URI scheme and is not a win32 drive path
  }
  return true;
}

function isInlinePreviewHref(href: string): boolean {
  return isLocalFileHref(href) && INLINE_PREVIEW_EXTENSIONS.has(extensionOfHref(href));
}

/**
 * Night-track wave-1 (owner ask): a local `.html`/`.htm`/`.md` link the click
 * can open directly in the PreviewHost window, closing the "closed the
 * preview, now stuck" gap — today the window is reachable only via an agent
 * tool or turn-end auto-open.
 */
function isPreviewableArtifactHref(href: string): boolean {
  return isLocalFileHref(href) && PREVIEWABLE_DOC_EXTENSIONS.has(extensionOfHref(href));
}

/** Writes to the clipboard if available, swallowing rejection (no error theater for a clipboard edge). Returns whether a write was attempted. */
function tryClipboardWrite(text: string, onSuccess: () => void): void {
  const write = navigator.clipboard?.writeText(text);
  if (!write) {
    return;
  }
  void write.then(onSuccess).catch(() => {});
}

export const Markdown = memo(function Markdown({ text, breaks = true }: { text: string; breaks?: boolean }) {
  const tokens = useMemo(() => lexMarkdown(text, breaks), [text, breaks]);
  const [linkTarget, setLinkTarget] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tabId = useContext(TabContext)?.tabId ?? null;

  useEffect(
    () => () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
      }
    },
    [],
  );

  // slice 2: candidates come off the SAME `tokens` streaming already
  // memoizes on `text` — no separate re-lex. `candidateKey` (not `candidates`
  // itself) is what the effect below keys on: during an actively-streaming
  // tail message `tokens` gets a fresh array identity on every rAF tick even
  // when the CONTENT of the candidate list hasn't changed yet, and re-probing
  // main on every tick for the same names would be pure waste — a joined
  // string collapses that back to real content-equality.
  const candidates = useMemo(() => collectPathCandidates(tokens), [tokens]);
  const candidateKey = candidates.join("\u0000");
  const api = typeof window !== "undefined" ? window.anycode?.artifacts : undefined;
  // Bumped after a probe adds a positive to the module cache — its VALUE is
  // never read, only its CHANGE re-runs the memo below so a result that
  // arrived after this component's last render becomes visible (same
  // "deliberate re-fetch trigger" idiom as `ArtifactPreview`'s `attempt`
  // state further down this file).
  const [probeVersion, setProbeVersion] = useState(0);
  const verifiedPaths = useMemo<ReadonlySet<string>>(() => {
    if (tabId === null || candidates.length === 0) {
      return EMPTY_PATH_SET;
    }
    const set = new Set<string>();
    for (const path of candidates) {
      if (previewableCache.has(previewableCacheKey(tabId, path))) {
        set.add(path);
      }
    }
    return set.size === 0 ? EMPTY_PATH_SET : set;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on
    // candidateKey (content), not the `candidates` array identity; probeVersion
    // is a pure invalidation signal, see its own comment above.
  }, [candidateKey, tabId, probeVersion]);

  useEffect(() => {
    if (tabId === null || api === undefined || candidates.length === 0) {
      return;
    }
    const unresolved = candidates.filter((path) => !previewableCache.has(previewableCacheKey(tabId, path)));
    if (unresolved.length === 0) {
      return;
    }
    let cancelled = false;
    void api.previewable(tabId, unresolved).then((result) => {
      if (cancelled || result.paths.length === 0) {
        return;
      }
      for (const path of result.paths) {
        previewableCache.set(previewableCacheKey(tabId, path), true);
      }
      setProbeVersion((version) => version + 1);
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on
    // candidateKey (content, see the memo above), not the `candidates` array
    // identity.
  }, [candidateKey, tabId, api]);

  const copyLink = useCallback((href: string) => {
    tryClipboardWrite(href, () => {
      setLinkTarget(href);
      if (timerRef.current) {
        clearTimeout(timerRef.current);
      }
      timerRef.current = setTimeout(() => setLinkTarget(null), 1500);
    });
  }, []);

  const copyState = useMemo<CopyState>(() => ({ linkTarget, copyLink }), [linkTarget, copyLink]);

  return (
    <CopyContext.Provider value={copyState}>
      <MarkdownTabContext.Provider value={tabId}>
        <PathLinkContext.Provider value={verifiedPaths}>
          <BlockTokens tokens={tokens} />
        </PathLinkContext.Provider>
      </MarkdownTabContext.Provider>
    </CopyContext.Provider>
  );
});

/**
 * Block-token array → elements. `default:` renders raw text in a `.md-p` —
 * unknown/future kinds never throw.
 *
 * Exported (slice 2, same rationale as ToolCallCard's `AgentCardBody`/
 * `ToolCallHeaderRow`): `Markdown`'s own `PathLinkContext` value is derived
 * from an effect (the `artifacts.previewable` probe), and effects never run
 * during `renderToStaticMarkup` — a static render has no path from
 * `Markdown`'s own props to a populated verified set. Tests reach it instead
 * by rendering `BlockTokens`/`InlineTokens` directly under an explicit
 * `<PathLinkContext.Provider>`.
 */
export function BlockTokens({ tokens }: { tokens: Token[] }) {
  const mdDoc = useContext(MdDocContext);
  return (
    <>
      {tokens.map((token, index) => {
        switch (token.type) {
          case "space":
          case "def":
          case "checkbox":
            // Whitespace, link-reference metadata (already resolved by the
            // lexer), and the list-item checkbox marker (we render our own
            // native checkbox from `item.task`) carry no rendered output.
            return null;
          case "code": {
            const t = token as Tokens.Code;
            return (
              <CodeBlock
                key={index}
                code={t.text}
                langId={langIdForFenceInfo(t.lang)}
                label={fenceLabel(t.lang)}
              />
            );
          }
          case "heading": {
            const t = token as Tokens.Heading;
            const depth = Math.min(Math.max(Math.trunc(t.depth), 1), 6);
            const HeadingTag = `h${depth}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
            return (
              <HeadingTag key={index} className={`md-h${depth}`}>
                <InlineTokens tokens={t.tokens} />
              </HeadingTag>
            );
          }
          case "paragraph": {
            const t = token as Tokens.Paragraph;
            return (
              <p key={index} className="md-p">
                <InlineTokens tokens={t.tokens} />
              </p>
            );
          }
          case "blockquote": {
            const t = token as Tokens.Blockquote;
            return (
              <blockquote key={index} className="md-blockquote">
                <BlockTokens tokens={t.tokens} />
              </blockquote>
            );
          }
          case "list":
            return <MdList key={index} list={token as Tokens.List} />;
          case "table":
            return <Table key={index} table={token as Tokens.Table} />;
          case "hr":
            return <hr key={index} className="md-hr" />;
          case "html": {
            // Raw block HTML is never interpreted as an HTML string (CSP/XSS
            // law, guardrail §6.5 — this never changes, no
            // `dangerouslySetInnerHTML`). The DOCUMENT path (`mdDoc !== null`,
            // owner smoke-test fix #2) additionally asks the pure classifier
            // for a verdict: a comment renders as nothing, an allowlisted
            // inert tag's OWN markup renders as nothing (its content, if any,
            // is a separate sibling token already rendering normally — `br`
            // renders as a line break instead). Anything else, and the chat
            // path (`mdDoc === null`) unconditionally, keeps the literal
            // source text — byte-identical to before this fix.
            const t = token as Tokens.HTML;
            if (mdDoc !== null) {
              const verdict = classifyHtmlToken(t.raw);
              if (verdict.kind === "hidden") {
                return null;
              }
              if (verdict.kind === "unwrap") {
                return verdict.tag === "br" ? <br key={index} /> : null;
              }
            }
            return (
              <p key={index} className="md-p">
                {t.raw}
              </p>
            );
          }
          case "text": {
            const t = token as Tokens.Text;
            return <InlineTokens key={index} tokens={t.tokens ?? [t]} />;
          }
          default:
            return (
              <p key={index} className="md-p">
                {token.raw}
              </p>
            );
        }
      })}
    </>
  );
}

/**
 * Inline-token array → elements. `default:` renders decoded raw text —
 * unknown/future kinds never throw.
 *
 * `linkify` (slice 2, default `true`): whether a `text`/`codespan`
 * leaf here may become a `PathLinkContext`-verified click-to-open link.
 * `false` ONLY inside a `link` token's own children (the "link" case below
 * sets it, and every other recursive call in this function propagates
 * whatever it was handed) — a real markdown link already has its own anchor,
 * and nesting a second `<a>` inside it is invalid HTML.
 *
 * Exported — same "SSR can't reach an effect-derived context value"
 * rationale as `BlockTokens` above.
 */
export function InlineTokens({ tokens, linkify = true }: { tokens: Token[]; linkify?: boolean }) {
  const mdDoc = useContext(MdDocContext);
  const verifiedPaths = useContext(PathLinkContext);
  return (
    <>
      {tokens.map((token, index) => {
        switch (token.type) {
          case "text": {
            const t = token as Tokens.Text;
            if (t.tokens) {
              return <InlineTokens key={index} tokens={t.tokens} linkify={linkify} />;
            }
            const decoded = decodeMarkedText(t.text);
            if (!linkify) {
              return <Fragment key={index}>{decoded}</Fragment>;
            }
            // `verifiedPaths` empty is the overwhelmingly common case (most
            // text carries no confirmed path) and `splitTextByVerifiedPaths`
            // already short-circuits to one plain segment for it — this is
            // also exactly the condition the "byte-identical when the
            // verified set is empty" invariant needs, so it holds
            // structurally rather than via a separate check here.
            return (
              <Fragment key={index}>
                {splitTextByVerifiedPaths(decoded, verifiedPaths).map((segment, segIndex) =>
                  segment.kind === "link" ? (
                    <MdLink key={segIndex} href={segment.path} adorned={false}>
                      {segment.path}
                    </MdLink>
                  ) : (
                    <Fragment key={segIndex}>{segment.value}</Fragment>
                  ),
                )}
              </Fragment>
            );
          }
          case "escape":
            return <Fragment key={index}>{decodeMarkedText((token as Tokens.Escape).text)}</Fragment>;
          case "strong":
            return (
              <strong key={index}>
                <InlineTokens tokens={(token as Tokens.Strong).tokens} linkify={linkify} />
              </strong>
            );
          case "em":
            return (
              <em key={index}>
                <InlineTokens tokens={(token as Tokens.Em).tokens} linkify={linkify} />
              </em>
            );
          case "del":
            return (
              <del key={index}>
                <InlineTokens tokens={(token as Tokens.Del).tokens} linkify={linkify} />
              </del>
            );
          case "codespan": {
            // Code-span content is verbatim (CommonMark): entity references are
            // NOT processed inside inline code. marked 18 leaves `codespan.text`
            // as literal source, so it is rendered raw — decoding here would
            // wrongly collapse an author's literal `&lt;`/`&amp;` in inline code.
            const codespanText = (token as Tokens.Codespan).text;
            // slice 2: verified against the TRIMMED text (matching
            // `collectPathCandidates`' own whole-content rule) — a codespan's
            // padding whitespace is presentational, never part of the path
            // main resolved and confirmed.
            const trimmed = linkify ? codespanText.trim() : "";
            if (linkify && verifiedPaths.has(trimmed)) {
              return (
                <code key={index} className="md-code-inline">
                  <MdLink href={trimmed} adorned={false}>
                    {trimmed}
                  </MdLink>
                </code>
              );
            }
            return (
              <code key={index} className="md-code-inline">
                {codespanText}
              </code>
            );
          }
          case "br":
            return <br key={index} />;
          case "checkbox":
            // A GFM task item's checkbox token also appears nested inside a
            // paragraph's inline tokens for LOOSE (blank-line-separated) list
            // items; the native <input> is already rendered by MdList from
            // `item.task`, so drop the inline token to avoid a stray "[ ] ".
            return null;
          case "link": {
            const t = token as Tokens.Link;
            return (
              <MdLink key={index} href={t.href}>
                <InlineTokens tokens={t.tokens} linkify={false} />
              </MdLink>
            );
          }
          case "image": {
            const t = token as Tokens.Image;
            // a LOCAL image (`![alt](/path/in/workspace.png)`)
            // renders the real inline preview (main-side containment-checked
            // read). A remote/URL image keeps the honest alt-text label —
            // CSP blocks remote loads, and a broken-image glyph is worse
            // than an honest label.
            const path = localFileUrlPath(t.href) ?? t.href;
            if (isInlinePreviewHref(path)) {
              return <ArtifactPreview key={index} path={path} alt={t.text} />;
            }
            if (isLocalFileHref(path)) {
              return (
                <span key={index} className="md-image-alt">
                  Image: {t.text || path}
                  <ArtifactReveal path={path} />
                </span>
              );
            }
            return (
              <span key={index} className="md-image-alt">
                Image: {t.text || path}
              </span>
            );
          }
          case "html": {
            // Inline raw HTML (e.g. `<span>`) is never interpreted as an HTML
            // string (CSP/XSS law, guardrail §6.5 — unchanged). The DOCUMENT
            // path (`mdDoc !== null`, owner smoke-test fix #2) asks the same
            // pure classifier as the block arm above for a verdict — see its
            // comment for the hidden/unwrap/literal rundown. The chat path
            // (`mdDoc === null`) always falls through to the original literal
            // text node, byte-identical to before this fix.
            const t = token as Tokens.HTML;
            if (mdDoc !== null) {
              const verdict = classifyHtmlToken(t.raw);
              if (verdict.kind === "hidden") {
                return null;
              }
              if (verdict.kind === "unwrap") {
                return verdict.tag === "br" ? <br key={index} /> : null;
              }
            }
            return <Fragment key={index}>{t.raw}</Fragment>;
          }
          default:
            return <Fragment key={index}>{decodeMarkedText(token.raw)}</Fragment>;
        }
      })}
    </>
  );
}

/** Ordered/unordered list; task items get a leading disabled native checkbox (state → screen readers, `color-scheme`-themed). */
function MdList({ list }: { list: Tokens.List }) {
  const start = list.ordered && typeof list.start === "number" && list.start !== 1 ? list.start : undefined;
  const items = list.items.map((item, index) => (
    <li key={index} className="md-li">
      {item.task && (
        <input
          type="checkbox"
          className="md-task-checkbox"
          aria-label={(item.checked ?? false) ? "Completed" : "Incomplete"}
          checked={item.checked ?? false}
          disabled
          readOnly
        />
      )}
      <BlockTokens tokens={item.tokens} />
    </li>
  ));
  return list.ordered ? (
    <ol className="md-list" start={start}>
      {items}
    </ol>
  ) : (
    <ul className="md-list">{items}</ul>
  );
}

/** GFM table; scrolls inside its own wrapper so a wide table never scrolls the page body sideways. */
function Table({ table }: { table: Tokens.Table }) {
  return (
    <div className="md-table-wrap">
      <table className="md-table">
        <thead>
          <tr>
            {table.header.map((cell, index) => (
              <th key={index} style={{ textAlign: cell.align ?? undefined }}>
                <InlineTokens tokens={cell.tokens} />
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {table.rows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {row.map((cell, cellIndex) => (
                <td key={cellIndex} style={{ textAlign: cell.align ?? undefined }}>
                  <InlineTokens tokens={cell.tokens} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Local documents use PreviewHost, images go through the consent-checked
 * artifact opener and other local files are revealed without executing them.
 * Keep the original URL intact for the clipboard and for non-local links. */
/**
 * `adorned` (slice 2, default `true`): whether this link carries its
 * sibling affordances — the copy-link button, the "Copied" hint, and the
 * inline preview / "Reveal in folder" row. `false` for a link MINTED from
 * prose or inline code by the path scan, where the anchor sits mid-sentence:
 * a real markdown link is authored deliberately and usually stands alone, so
 * a button row beside it reads as belonging to it, but the same row injected
 * between the words of a sentence (four of them, for a sentence listing four
 * files) destroys the prose — and inside a codespan it would additionally
 * put a `<button>` in the middle of `<code>`. The click behaviour and the
 * failure message are IDENTICAL either way; only the adornments differ.
 */
function MdLink({ href, children, adorned = true }: { href: string; children: ReactNode; adorned?: boolean }) {
  const copy = useContext(CopyContext);
  const tabId = useContext(MarkdownTabContext);
  const mdDoc = useContext(MdDocContext);
  const api = typeof window !== "undefined" ? window.anycode?.artifacts : undefined;
  const copied = copy.linkTarget === href;
  const [previewError, setPreviewError] = useState<string | null>(null);
  const target = localFileUrlPath(href) ?? href;
  const local = isLocalFileHref(target);
  const actionable = local && tabId !== null && api !== undefined;

  const onClick = async (event: { preventDefault: () => void }): Promise<void> => {
    event.preventDefault();
    if (mdDoc !== null && isLocalMdHref(target)) {
      mdDoc.onOpenMdLink(target);
      return;
    }
    if (!actionable) {
      copy.copyLink(href);
      return;
    }
    const path = mdDoc ? resolveDocRelative(mdDoc.docDir, target) ?? target : target;
    try {
      if (isPreviewableArtifactHref(path)) {
        const result = await api.preview(tabId, path);
        if (result.ok) focusExistingPreview(tabId, result.value.previewId);
        if (!result.ok && result.errorKind === "unsupported_extension") {
          const reveal = await api.reveal(tabId, path);
          setPreviewError(reveal.ok ? null : artifactActionFailureMessage(reveal.reason));
        } else {
          setPreviewError(result.ok ? null : result.error);
        }
      } else {
        const result = OPENABLE_IMAGE_EXTENSIONS.has(extensionOfHref(path))
          ? await api.open(tabId, path)
          : await api.reveal(tabId, path);
        if (!result.ok && result.reason === "not_openable") {
          const reveal = await api.reveal(tabId, path);
          setPreviewError(reveal.ok ? null : artifactActionFailureMessage(reveal.reason));
        } else {
          setPreviewError(result.ok ? null : artifactActionFailureMessage(result.reason));
        }
      }
    } catch {
      setPreviewError(artifactActionFailureMessage("io_error"));
    }
  };

  return (
    <>
      <a className="md-link" href={href} title={href} onClick={onClick}>
        {children}
      </a>
      {adorned && actionable && (
        <IconButton
          className="md-link-copy"
          label="Copy link"
          onClick={() => copy.copyLink(href)}
          icon={copied ? <Check /> : <Copy />}
        />
      )}
      {adorned && copied && <span className="md-copied-hint">Copied</span>}
      {previewError !== null && <span className="md-artifact-error">{previewError}</span>}
      {adorned ? (isInlinePreviewHref(target) ? <ArtifactPreview path={target} /> : local ? <ArtifactReveal path={mdDoc ? resolveDocRelative(mdDoc.docDir, target) ?? target : target} /> : null) : null}
    </>
  );
}

// ── chat-artifact preview (inline thumbnail + open/reveal) ──

type ArtifactState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; url: string; sizeBytes: number; dimensions?: string }
  // `reason` is the RAW IPC reason code (e.g. "outside_allowed_roots"), not
  // pre-formatted text: the chip-state machine (artifact-messages.ts) needs
  // the code to decide whether to offer "Allow preview", and formats the
  // row's copy itself.
  | { status: "unavailable"; reason: string };

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Inline preview of an image the agent created on disk, with Open (system
 * default viewer) and Reveal (show in folder) actions. Bytes are fetched
 * lazily — main re-checks containment (tab workspace / ~/.anycode / tmpdir,
 * symlink-resolved) and the image allowlist before every read/open/reveal,
 * so this component never holds a `file://` URL (CSP) and never triggers an
 * execution-capable open itself. Without a tab context (or without the
 * preload API in a test mount) it renders nothing — the link alone stays.
 *
 * M2: inside a native md-doc preview, `path` (the AUTHORED href) is
 * resolved against `MdDocContext.docDir` BEFORE it reaches any IPC call
 * below — the existing containment/size-cap/data:-URI custody chain
 * (`api.readImage` et al.) is reused completely unchanged, only the STRING
 * handed to it differs. `mdDoc === null` (chat) makes `resolvedPath === path`
 * unconditionally, so chat rendering is byte-identical to pre-M2.
 */
function ArtifactPreview({ path, alt }: { path: string; alt?: string }) {
  const tabId = useContext(MarkdownTabContext);
  const mdDoc = useContext(MdDocContext);
  const resolvedPath = mdDoc !== null ? (resolveDocRelative(mdDoc.docDir, path) ?? path) : path;
  const api = typeof window !== "undefined" ? window.anycode?.artifacts : undefined;
  const rootRef = useRef<HTMLSpanElement>(null);
  const [shouldLoad, setShouldLoad] = useState(false);
  const [state, setState] = useState<ArtifactState>({ status: "idle" });
  // Open/Reveal failures are reported beside the buttons rather than through
  // `state`: the preview above may be perfectly fine while the action is refused.
  const [actionError, setActionError] = useState<string | null>(null);
  // bumped after a successful Allow grant to re-run the read below
  // for the SAME path — the grant itself lives main-side; this is only the
  // renderer's retry trigger.
  const [attempt, setAttempt] = useState(0);
  const [consentAttempt, setConsentAttempt] = useState<ConsentAttemptStatus>("idle");
  const startLoad = () => {
    setState({ status: "loading" });
    setShouldLoad(true);
  };

  useEffect(() => {
    const element = rootRef.current;
    if (!element || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        startLoad();
        observer.disconnect();
      }
    }, { rootMargin: "240px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!tabId || !api || !shouldLoad) {
      return;
    }
    let cancelled = false;
    setState({ status: "loading" });
    void api.readImage(tabId, resolvedPath).then((result) => {
      if (cancelled) {
        return;
      }
      if (result.ok) {
        setState({ status: "ready", url: `data:${result.mime};base64,${result.dataBase64}`, sizeBytes: result.sizeBytes });
      } else {
        setState({ status: "unavailable", reason: result.reason });
      }
    });
    return () => {
      cancelled = true;
    };
 // `attempt` is a deliberate re-fetch trigger (Allow retry) —
    // its value is never read, only its change matters.
  }, [tabId, api, resolvedPath, shouldLoad, attempt]);

  if (!tabId || !api) {
    return null;
  }

  const runAction = async (action: "open" | "reveal"): Promise<void> => {
    const result = action === "open" ? await api.open(tabId, resolvedPath) : await api.reveal(tabId, resolvedPath);
    setActionError(result.ok ? null : artifactActionFailureMessage(result.reason));
  };
  const open = () => void runAction("open");
  const reveal = () => void runAction("reveal");
  // an explicit click on this ONE path is the consent the OS
  // "open outside the workspace" modal exists to collect — main widens WHERE
  // (never WHAT: the extension/size gates are untouched) for this realPath,
  // then the read is retried so a successful grant renders the real preview.
  const allowPreview = async (): Promise<void> => {
    setConsentAttempt("pending");
    const result = await api.allow(tabId, resolvedPath);
    if (result.ok) {
      setConsentAttempt("idle");
      setAttempt((n) => n + 1);
    } else {
      setConsentAttempt("failed");
      setActionError(artifactAllowFailureMessage(result.reason));
    }
  };
  // night-track wave-1 fix cut §1.8 (F7): a model-authored `alt` may only ever
  // title a successfully rendered image — every other state names the
  // resolved path so a friendly `alt` can never mask what location is being
  // asked about (consent legibility; M2 — the RESOLVED path is the
  // actual location, more informative than the authored doc-relative href).
  const label = state.status === "ready" ? alt || resolvedPath : resolvedPath;
  const openable = OPENABLE_IMAGE_EXTENSIONS.has(extensionOfHref(resolvedPath));
  const chip = artifactChipState(state.status, state.status === "unavailable" ? state.reason : undefined, consentAttempt);

  return (
    <span ref={rootRef} className="md-artifact" data-status={state.status}>
      {state.status === "idle" && <Button variant="ghost" className="md-artifact-load" onClick={startLoad}>Load preview</Button>}
      {state.status === "loading" && <span className="md-artifact-loading">Loading preview…</span>}
      {state.status === "ready" && (
        <img className="md-artifact-img" src={state.url} alt={label} onClick={openable ? open : undefined}
          onLoad={(event) => {
            const { naturalHeight, naturalWidth } = event.currentTarget;
            setState((current) => current.status === "ready" ? { ...current, dimensions: `${naturalWidth}×${naturalHeight}` } : current);
          }} title={openable ? `${resolvedPath} — click to open` : resolvedPath} />
      )}
      {state.status === "unavailable" && (
        <>
          <span className="md-artifact-error">{chip.label}</span>
          {chip.showPath && <code className="md-artifact-path">{resolvedPath}</code>}
          {chip.showAllow && (
            <Button
              variant="ghost"
              size="sm"
              className="md-artifact-btn"
              disabled={consentAttempt === "pending"}
              onClick={() => void allowPreview()}
            >
              {consentAttempt === "pending" ? "Allowing…" : "Allow preview"}
            </Button>
          )}
        </>
      )}
      <span className="md-artifact-meta">
        <span className="md-artifact-name" title={resolvedPath}>
          {label}
          {state.status === "ready" ? ` — ${state.dimensions ? `${state.dimensions} ` : ""}${formatBytes(state.sizeBytes)}` : ""}
        </span>
        <span className="md-artifact-actions">
          {openable && chip.showOpen && <Button variant="ghost" size="sm" className="md-artifact-btn" onClick={open}>Open</Button>}
          {chip.showReveal && (
            <Button variant="ghost" size="sm" className="md-artifact-btn" onClick={reveal}>
              Reveal
            </Button>
          )}
          {actionError !== null && <span className="md-artifact-error">{actionError}</span>}
        </span>
      </span>
    </span>
  );
}

/**
 * Local non-images get a Reveal action. `.html`/`.htm`/`.md` links used to
 * also render a Preview button here (night-track wave-1, owner ask), but it
 * made the exact same `api.preview` call the artifact link's own click
 * handler (`MdLink.onClick` above) already makes — once that click started
 * opening previews itself, this button was a redundant second control for
 * an identical action, so it was removed (owner smoke-test defect fix).
 */
function ArtifactReveal({ path }: { path: string }) {
  const tabId = useContext(MarkdownTabContext);
  const api = typeof window !== "undefined" ? window.anycode?.artifacts : undefined;
  const [failure, setFailure] = useState<string | null>(null);
  if (!tabId || !api) return null;
  const reveal = async (): Promise<void> => {
    const result = await api.reveal(tabId, path);
    setFailure(result.ok ? null : artifactActionFailureMessage(result.reason));
  };
  return (
    <>
      <Button variant="ghost" size="sm" className="md-artifact-btn md-artifact-reveal-link" onClick={() => void reveal()}>Reveal in folder</Button>
      {failure !== null && <span className="md-artifact-error">{failure}</span>}
    </>
  );
}

/**
 * Fenced/indented code well. Renders plain mono text synchronously (same font
 * and size as the eventual tokens, so colorization is an upgrade, never a
 * flash), then upgrades to Shiki token spans behind a 150 ms debounce — a block
 * streaming per-rAF collapses to ~one tokenization per pause. The DiffView
 * cancellation pattern (latest-wins `cancelled` flag) keeps a live theme flip
 * and rapid streaming coherent.
 */
function CodeBlock({ code, langId, label }: { code: string; langId: string | null; label: string | null }) {
  const resolvedTheme = useResolvedTheme();
  const shikiTheme: DiffTheme = resolvedTheme === "light" ? "github-light" : "github-dark";
  const [lines, setLines] = useState<HighlightedLine[] | null>(null);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      void highlightCode(code, langId, shikiTheme).then((result) => {
        if (!cancelled) {
          setLines(result.highlighted ? result.lines : null);
        }
      });
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [code, langId, shikiTheme]);

  useEffect(
    () => () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
    },
    [],
  );

  const onCopy = () => {
    tryClipboardWrite(code, () => {
      setCopied(true);
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="md-codeblock">
      <div className="md-codeblock-head">
        {label && <span className="md-codeblock-lang">{label}</span>}
        <IconButton
          label="Copy code"
          className="md-codeblock-copy"
          data-copied={copied}
          icon={copied ? <Check /> : <Copy />}
          onClick={onCopy}
        />
      </div>
      <pre className="md-codeblock-pre">
        <code>
          {lines
            ? lines.map((line, lineIndex) => (
                <Fragment key={lineIndex}>
                  {lineIndex > 0 && "\n"}
                  {line.map((tok, tokIndex) => (
                    <span key={tokIndex} style={{ color: tok.color, ...fontStyleToCss(tok.fontStyle) }}>
                      {tok.content}
                    </span>
                  ))}
                </Fragment>
              ))
            : code}
        </code>
      </pre>
    </div>
  );
}
