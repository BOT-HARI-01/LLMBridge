import * as fs from 'fs';
import * as path from 'path';
import { redactSecrets } from '../security/sensitivePathDetector';
import { boundAndRedact } from '../security/outputRedactor';
import type { PendingApproval } from '../security/approvalBroker';

/** What kind of thing a feed entry describes */
export type ActivityKind = 'tool' | 'approval';

/** Lifecycle of one feed entry */
export type ActivityStatus =
  | 'running'
  | 'ok'
  | 'error'
  | 'pending'
  | 'allowed'
  | 'denied'
  | 'timeout';

/**
 * One row of the activity feed.
 *
 * Local only: this is the action timeline for the sidebar, never sent to the
 * AI client. `detail` holds a redacted, bounded preview only: file contents,
 * patch bodies, tokens, and full command output are excluded by the helpers in
 * this module.
 */
export interface ActivityEvent {
  /** Correlation id: the tool call id, or the pending approval id */
  id: string;
  /** Epoch milliseconds */
  ts: number;
  kind: ActivityKind;
  status: ActivityStatus;
  /** Tool name for kind === 'tool' */
  tool?: string;
  /** Short, safe one-line summary (from describeToolCall or the approval action) */
  title: string;
  /** Redacted, bounded preview of the outcome */
  detail?: string;
  durationMs?: number;
}

/** Minimal handle a change listener needs, so tests do not need the vscode mock */
export interface ActivitySubscription {
  dispose(): void;
}

/** The slice of ExtensionContext the store uses (keeps it testable) */
export interface ActivityStorageContext {
  globalStorageUri?: { fsPath: string };
}

/** Events kept in memory (and in the persisted file) */
export const MAX_ACTIVITY_EVENTS = 200;

/** Upper bound for the persisted file, so a long-lived window cannot grow it forever */
export const MAX_ACTIVITY_FILE_BYTES = 1024 * 1024;

/** Bounded preview size for tool results */
const PREVIEW_BYTES = 800;

/** Command output is kept as: first few lines, marker, last few lines */
const OUTPUT_HEAD_LINES = 4;
const OUTPUT_TAIL_LINES = 3;

/** Max length of a one-line summary */
const TITLE_MAX = 180;

/** Max length of a persisted detail preview, so the file bound always converges */
const DETAIL_MAX = 20000;

/** Byte cap for a detail preview written to disk (approval targets, errors) */
const DETAIL_PREVIEW_BYTES = 2048;

/** Every persisted title passes through here: redacted, then clipped */
function safeTitle(text: string): string {
  return clip(redactSecrets(text));
}

/** Every persisted detail passes through here: redacted, then bounded */
function safeDetail(text: string, maxBytes = DETAIL_PREVIEW_BYTES): string {
  return boundAndRedact(text, maxBytes).text;
}

/** Tools whose results are terminal output: head and tail lines with a marker */
const TERMINAL_LIKE_TOOLS = new Set(['run_command', 'run_tests', 'read_process_output', 'read_terminal']);

/** Tools whose results carry file contents: summarized as metadata only */
const CONTENT_FREE_TOOLS = new Set([
  'read_file',
  'read_files',
  'search_file',
  'find_references',
  'get_definition',
  'get_hover',
  'get_file_outline',
  'find_symbol',
  'git_diff',
  'git_show',
  'git_staged_diff',
  'replace_in_file',
  'apply_patch',
]);

/* ------------------------------------------------------------------ *
 * Safe one-line summaries of tool calls
 * ------------------------------------------------------------------ */

/** Collapse whitespace, cut to a sane length, redact secrets. */
function clip(text: string, max = TITLE_MAX): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Redacted + clipped string argument (never logs raw file contents or tokens) */
function arg(value: unknown): string {
  if (typeof value !== 'string') return '';
  return clip(redactSecrets(value));
}

function argOr(value: unknown, fallback: string): string {
  return arg(value) || fallback;
}

function countOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/** URL with credentials, query string and fragment removed (tokens live there) */
function safeUrl(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') return '(no url)';
  try {
    const parsed = new URL(value);
    return clip(redactSecrets(`${parsed.protocol}//${parsed.host}${parsed.pathname}`));
  } catch {
    return clip(redactSecrets(value.split('?')[0]));
  }
}

/**
 * Paths touched by a unified diff, read from the `---`/`+++` headers only.
 * Hunk bodies are never parsed, so no patch content can leak. A header pair is
 * only accepted when `--- x` is followed by `+++ y`, which keeps a removed line
 * that happens to start with `---` out of the result.
 */
export function patchHeaderPaths(patch: string): string[] {
  const lines = patch.split('\n');
  const paths: string[] = [];
  for (let i = 0; i < lines.length - 1; i++) {
    if (!lines[i].startsWith('--- ') || !lines[i + 1].startsWith('+++ ')) continue;
    for (const header of [lines[i].slice(4), lines[i + 1].slice(4)]) {
      const raw = header.trim().split('\t')[0].trim();
      if (!raw || raw === '/dev/null') continue;
      const cleaned = raw.replace(/^[ab]\//, '');
      if (cleaned && !paths.includes(cleaned)) paths.push(cleaned);
    }
  }
  return paths;
}

function listPaths(value: unknown, shown: number): string {
  const paths = Array.isArray(value) ? value.filter((p) => typeof p === 'string') : [];
  const head = paths.slice(0, shown).map((p) => arg(p)).filter(Boolean).join(', ');
  const more = paths.length > shown ? `, +${paths.length - shown} more` : '';
  return head ? `: ${head}${more}` : '';
}

/**
 * One-line, safe description of a tool call: what the agent asked for, never
 * the payload. Pure and exported so it can be unit-tested without VS Code.
 */
export function describeToolCall(tool: string, args?: Record<string, unknown>): string {
  return clip(describeToolCallRaw(tool, args));
}

function describeToolCallRaw(tool: string, args?: Record<string, unknown>): string {
  const a = args ?? {};
  switch (tool) {
    case 'run_command':
      return `Ran command: ${argOr(a.command, '(no command)')}`;
    case 'run_tests':
      return a.command ? `Ran tests: ${arg(a.command)}` : 'Ran tests (auto-detected command)';
    case 'apply_patch': {
      const paths = typeof a.patch === 'string' ? patchHeaderPaths(a.patch) : [];
      const head = paths.slice(0, 5).join(', ');
      const more = paths.length > 5 ? `, +${paths.length - 5} more` : '';
      return paths.length > 0 ? `Applied patch: ${head}${more}` : 'Applied patch (no file headers)';
    }
    case 'replace_in_file':
      return `Edited ${argOr(a.path, '(no path)')} (${countOr(a.expectedReplacements, 1)} replacement(s))`;
    case 'write_file':
      return `Wrote ${argOr(a.path, '(no path)')}`;
    case 'create_file':
      return `Created ${argOr(a.path, '(no path)')}`;
    case 'delete_file':
      return `Deleted ${argOr(a.path, '(no path)')}`;
    case 'create_directory':
      return `Created directory ${argOr(a.path, '(no path)')}`;
    case 'delete_directory':
      return `Deleted directory ${argOr(a.path, '(no path)')}`;
    case 'move_file':
      return `Moved ${argOr(a.from, '(no source)')} to ${argOr(a.to, '(no target)')}`;
    case 'copy_file':
      return `Copied ${argOr(a.from, '(no source)')} to ${argOr(a.to, '(no target)')}`;
    case 'read_file':
      return `Read ${argOr(a.path, '(no path)')}`;
    case 'read_files':
      return `Read ${Array.isArray(a.paths) ? a.paths.length : 0} file(s)${listPaths(a.paths, 3)}`;
    case 'search_file':
      return `Searched file contents: ${argOr(a.query, '(no query)')}`;
    case 'find_files':
      return `Searched file names: ${argOr(a.pattern, '(no pattern)')}`;
    case 'http_request':
      return `HTTP ${argOr(a.method, 'GET')} ${safeUrl(a.url)}`;
    case 'restore_checkpoint':
      return `Restored checkpoint ${argOr(a.id, '(no id)')}`;
    case 'start_process':
      return `Started process: ${argOr(a.command, '(no command)')}`;
    case 'list_processes':
      return 'Listed managed processes';
    case 'read_process_output':
    case 'stop_process':
    case 'send_process_input':
      return `Managed process ${countOr(a.id, 0)}`;
    case 'read_terminal':
      return a.id === undefined ? 'Read terminal output (all processes)' : `Read terminal output for process ${countOr(a.id, 0)}`;
    default:
      break;
  }

  if (tool.startsWith('git_')) {
    const sub = tool.slice(4).replace(/_/g, ' ');
    if (tool === 'git_show') return `Git show ${argOr(a.revision, '(no revision)')}`;
    if (tool === 'git_diff' || tool === 'git_staged_diff') {
      return a.path ? `Git ${sub} ${arg(a.path)}` : `Git ${sub}`;
    }
    return `Git ${sub}`;
  }

  if (tool.startsWith('debug_')) {
    if (tool === 'debug_evaluate') return `Debug evaluate: ${argOr(a.expression, '(no expression)')}`;
    const name = tool.slice(6).replace(/_/g, ' ');
    return a.action ? `Debug ${name}: ${arg(a.action)}` : `Debug ${name}`;
  }

  // Unknown tool: the name is all we can safely say
  return tool;
}

/* ------------------------------------------------------------------ *
 * Bounded, redacted result previews
 * ------------------------------------------------------------------ */

function resultText(result: unknown): string {
  const content = (result as { content?: unknown })?.content;
  if (!Array.isArray(content)) return typeof result === 'string' ? result : '';
  return content
    .filter((part) => part && typeof part.text === 'string')
    .map((part) => String(part.text))
    .join('\n');
}

function nonEmptyLines(text: string): string[] {
  return text.split('\n').filter((line) => line.trim() !== '');
}

/** Command output: first few lines, a marker, last few lines */
function commandPreview(text: string): string {
  const lines = text.split('\n');
  if (lines.length <= OUTPUT_HEAD_LINES + OUTPUT_TAIL_LINES + 1) {
    return boundAndRedact(text, PREVIEW_BYTES).text;
  }
  const hidden = lines.length - OUTPUT_HEAD_LINES - OUTPUT_TAIL_LINES;
  const kept = [
    ...lines.slice(0, OUTPUT_HEAD_LINES),
    `... (${hidden} more line(s) not shown)`,
    ...lines.slice(-OUTPUT_TAIL_LINES),
  ];
  return boundAndRedact(kept.join('\n'), PREVIEW_BYTES).text;
}

/**
 * Results that would otherwise echo file contents are reduced to metadata:
 * counts and sizes only, never the text itself.
 */
function contentFreeSummary(tool: string, text: string): string {
  if (tool === 'read_file') {
    const header = /^File:\s*(\S+)/.exec(text);
    const body = text.replace(/^File:[^\n]*\n?/, '');
    const bytes = Buffer.byteLength(body, 'utf8');
    return header ? `Read ${header[1]} (${bytes} bytes, content not shown)` : 'Read file (content not shown)';
  }
  if (tool === 'read_files') {
    const files = (text.match(/^File:/gm) ?? []).length;
    return `Read ${files} file(s), content not shown`;
  }
  if (tool === 'apply_patch') {
    const status = text.split('\n').filter((line) => /^[MAD]\s/.test(line)).slice(0, 8).join('; ');
    return status ? `Patched ${status}` : 'Patched files (no per-file summary)';
  }
  const lines = nonEmptyLines(text).length;
  return `${lines} line(s), content not shown`;
}

/**
 * Short, redacted preview of a successful tool result (about 800 chars).
 * File contents, patch bodies, and full command output never make it through.
 */
export function summarizeToolResult(tool: string, result: unknown): string {
  const text = resultText(result);
  if (!text) return '';
  if (TERMINAL_LIKE_TOOLS.has(tool)) return commandPreview(text);
  if (CONTENT_FREE_TOOLS.has(tool)) return contentFreeSummary(tool, text);
  return boundAndRedact(text, PREVIEW_BYTES).text;
}

/* ------------------------------------------------------------------ *
 * Store
 * ------------------------------------------------------------------ */

/**
 * The activity feed: last 200 events in memory, mirrored to
 * `globalStorage/activity.json` (atomically, size-bounded) so the timeline
 * survives a window reload. Never sent to the AI client.
 */
export class ActivityStore {
  private events: ActivityEvent[] = [];
  private readonly listeners = new Set<() => void>();
  private file: string | null = null;
  private flush: (() => void) | null = null;

  /** Load the persisted feed and start recording into it */
  init(context: ActivityStorageContext): void {
    this.file = null;
    try {
      const dir = context?.globalStorageUri?.fsPath;
      if (dir) {
        fs.mkdirSync(dir, { recursive: true });
        this.file = path.join(dir, 'activity.json');
      }
    } catch {
      this.file = null;
    }
    this.events = this.file ? this.readFile() : [];
  }

  /** Newest last, a copy so callers cannot mutate the store */
  list(): ActivityEvent[] {
    return [...this.events];
  }

  clear(): void {
    this.events = [];
    this.writeFile();
    this.emitChange();
  }

  onDidChange(listener: () => void): ActivitySubscription {
    this.listeners.add(listener);
    return { dispose: () => { this.listeners.delete(listener); } };
  }

  /** A tool call started: record a `running` row */
  toolStarted(id: string, tool: string, args?: Record<string, unknown>): void {
    this.upsert({
      id,
      ts: Date.now(),
      kind: 'tool',
      status: 'running',
      tool,
      title: describeToolCall(tool, args ?? {}),
    });
  }

  /** A tool call finished: update the same row and flush to disk */
  toolFinished(id: string, ok: boolean, detail?: string, durationMs?: number): void {
    const event = this.byId(id);
    if (!event) return;
    event.status = ok ? 'ok' : 'error';
    // The caller may hand us a raw error message: redact before persisting it
    const stored = eventDetail(detail);
    if (stored !== undefined) event.detail = stored;
    if (typeof durationMs === 'number') event.durationMs = durationMs;
    this.flush?.();
    this.writeFile();
    this.emitChange();
  }

  /** An approval is waiting for the user: record a `pending` row */
  approvalPending(pending: PendingApproval): void {
    this.upsert({
      id: pending.id,
      ts: pending.createdAt || Date.now(),
      kind: 'approval',
      status: 'pending',
      tool: pending.tool,
      title: pending.action,
      detail: pending.detail,
    });
  }

  /** The user answered (or the request timed out): update the row */
  approvalResolved(id: string, decision: 'allowed' | 'denied' | 'timeout'): void {
    const event = this.byId(id);
    if (!event) return;
    event.status = decision;
    this.writeFile();
    this.emitChange();
  }

  /* ---- internals ---- */

  private byId(id: string): ActivityEvent | undefined {
    return this.events.find((event) => event.id === id);
  }

  /** Insert, or replace an existing event with the same id, keeping order */
  private upsert(event: ActivityEvent): void {
    // Central gate: nothing reaches memory or disk without redaction + bounds
    event.title = safeTitle(event.title);
    const detail = eventDetail(event.detail);
    if (detail === undefined) delete event.detail;
    else event.detail = detail;
    const existing = this.byId(event.id);
    if (existing) {
      Object.assign(existing, event);
    } else {
      this.events.push(event);
    }
    this.trim();
    this.flush?.();
    this.writeFile();
    this.emitChange();
  }

  /** Cap the in-memory feed at MAX_ACTIVITY_EVENTS */
  private trim(): void {
    if (this.events.length > MAX_ACTIVITY_EVENTS) {
      this.events = this.events.slice(-MAX_ACTIVITY_EVENTS);
    }
  }

  private emitChange(): void {
    for (const listener of [...this.listeners]) listener();
  }

  /** Serialize, dropping the oldest events until the payload fits the bound */
  private serialize(): string {
    return JSON.stringify({ version: 1, events: this.events });
  }

  /** Temp file + rename, so a crash can never leave a half-written feed behind */
  private writeFile(): void {
    if (!this.file) return;
    try {
      let json = this.serialize();
      while (Buffer.byteLength(json, 'utf8') > MAX_ACTIVITY_FILE_BYTES && this.events.length > 1) {
        this.events = this.events.slice(1);
        json = this.serialize();
      }
      this.trim();
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, json, 'utf8');
      fs.renameSync(tmp, this.file);
    } catch {
      // persistence is best effort: the feed is still usable in memory
    }
  }

  /** Parse the persisted feed, ignoring anything malformed */
  private readFile(): ActivityEvent[] {
    if (!this.file) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      return [];
    }
    const raw = Array.isArray(parsed)
      ? parsed
      : Array.isArray((parsed as { events?: unknown })?.events)
        ? (parsed as { events: unknown[] }).events
        : [];
    const events: ActivityEvent[] = [];
    for (const entry of raw) {
      const event = normalizeEvent(entry);
      if (event) events.push(event);
    }
    return events.slice(-MAX_ACTIVITY_EVENTS);
  }
}

/** Keep only entries that look like a real event, so a bad file cannot poison the feed */
function normalizeEvent(entry: unknown): ActivityEvent | null {
  if (!entry || typeof entry !== 'object') return null;
  const candidate = entry as Record<string, unknown>;
  if (typeof candidate.id !== 'string' || typeof candidate.title !== 'string') return null;
  if (typeof candidate.ts !== 'number' || !Number.isFinite(candidate.ts)) return null;
  const kind = candidate.kind === 'approval' ? 'approval' : 'tool';
  const status = typeof candidate.status === 'string' ? candidate.status : '';
  const allowed: ActivityStatus[] = ['running', 'ok', 'error', 'pending', 'allowed', 'denied', 'timeout'];
  if (!allowed.includes(status as ActivityStatus)) return null;
  const event: ActivityEvent = {
    id: candidate.id,
    ts: candidate.ts,
    kind,
    status: status as ActivityStatus,
    // Never trust a persisted file: redact what it claims to be a title
    title: safeTitle(candidate.title),
  };
  if (typeof candidate.tool === 'string') event.tool = candidate.tool;
  const detail = eventDetail(typeof candidate.detail === 'string' ? candidate.detail : undefined);
  if (detail !== undefined) event.detail = detail;
  if (typeof candidate.durationMs === 'number') event.durationMs = candidate.durationMs;
  return event;
}

/** Bounded preview text: redacted never here, just kept short for the file bound */
function clampDetail(detail: string): string {
  return detail.length > DETAIL_MAX ? `${detail.slice(0, DETAIL_MAX - 1)}…` : detail;
}

/** Detail for a stored event: redacted, bounded, never empty-or-secret-bearing */
function eventDetail(detail: string | undefined): string | undefined {
  if (typeof detail !== 'string' || detail === '') return undefined;
  return clampDetail(safeDetail(detail));
}

/** Process-wide store shared by the extension, the server, and the sidebar */
export const activityStore = new ActivityStore();