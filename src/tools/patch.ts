/**
 * Pure unified-diff parser/applier — no `vscode` import, so it is unit-testable
 * on any OS.
 *
 * Scope is deliberately narrow: text file patches with `---`/`+++` headers and
 * `@@ -a,b +c,d @@` hunks, supporting modify, create (`--- /dev/null`) and
 * delete (`+++ /dev/null`). Anything else — binary patches, rename/mode-only
 * headers, malformed counts — is rejected before a single byte is written.
 *
 * Everything is validated in memory first, so applying a patch is all-or-nothing
 * across files: `parsePatch` + `applyParsedPatch` either succeed for every file
 * or fail, and the caller writes nothing.
 */

/** One `@@ -oldStart,oldCount +newStart,newCount @@` hunk */
export interface PatchHunk {
  /** 1-based line number in the old file where the hunk applies */
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  /** Lines as they appear in the patch, INCLUDING the leading ' ', '-', '+' or '\' */
  lines: string[];
  /** Did the patch itself use CRLF line endings? */
  crlf: boolean;
}

/** What a patch does to one file */
export type PatchOperation = 'modify' | 'create' | 'delete';

export interface PatchFile {
  /** Path exactly as written in the patch header, with a/ and b/ stripped */
  rawPath: string;
  operation: PatchOperation;
  hunks: PatchHunk[];
}

/** A parsed patch, or a rejection describing exactly what is wrong */
export type ParsedPatch =
  | { ok: true; files: PatchFile[] }
  | { ok: false; error: string };

/** The result of applying one file's hunks */
export interface FilePatchResult {
  path: string;
  operation: PatchOperation;
  /** Resulting content, or null for a delete */
  content: string | null;
  /** Lines added / removed, summed over hunks */
  added: number;
  removed: number;
  /**
   * The unified diff body for this file, exactly as the hunks describe it.
   * Built while applying so the output diff always matches what was applied.
   */
  diff: string;
}

export type AppliedPatch =
  | { ok: true; results: FilePatchResult[] }
  | { ok: false; error: string };

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
/** `diff --git`, `index`, mode lines, rename/copy lines */
const NON_TEXT_HEADER = /^(diff --git|index |old mode |new mode |similarity index |rename from |rename to |copy from |copy to |deleted file mode |new file mode )/;
const BINARY_MARKER = /^(GIT binary patch|Binary files )/;

/** Normalize a patch (or file) line to have no trailing line terminator */
function stripEol(line: string): string {
  return line.replace(/\r$/, '');
}

/** Strip any trailing \r and/or \n left over from a mixed-terminator split */
function stripTerminator(line: string): string {
  return line.replace(/[\r\n]+$/, '');
}

/**
 * Does a hunk body agree with its declared counts?
 * `@@ -a,b +c,d @@` must contain exactly `b` context-or-removed lines and
 * exactly `d` context-or-added lines. A mismatch means the patch is truncated
 * or hand-edited, and applying it would silently corrupt the file.
 */
export function validateHunkCounts(hunk: PatchHunk): { ok: true } | { ok: false; error: string } {
  let oldActual = 0;
  let newActual = 0;
  for (const line of hunk.lines) {
    if (line.startsWith('+')) newActual++;
    else if (line.startsWith('-')) oldActual++;
    else if (line.startsWith(' ')) {
      oldActual++;
      newActual++;
    }
    // '\' consumes nothing
  }
  if (oldActual !== hunk.oldCount || newActual !== hunk.newCount) {
    return {
      ok: false,
      error: `hunk \`@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@\` declares ${hunk.oldCount} old and ${hunk.newCount} new lines but the body has ${oldActual} and ${newActual}`,
    };
  }
  return { ok: true };
}

/** Is this diff line a patch payload line (as opposed to prose or a header)? */
function isPayload(line: string): boolean {
  return line === '' || line.startsWith(' ') || line.startsWith('-') || line.startsWith('+') || line.startsWith('\\');
}

/** Count the +/- lines of a hunk body */
function hunkDelta(lines: string[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.startsWith('+')) added++;
    else if (line.startsWith('-')) removed++;
  }
  return { added, removed };
}

/**
 * The dominant line terminator of a text: CRLF when CRLF endings outnumber bare
 * LF ones, else LF. Keeps a CRLF file CRLF after an edit instead of silently
 * rewriting the last line's terminator. Ties go to LF (the common default).
 */
export function dominantEol(text: string): string {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/(^|[^\r])\n/g) ?? []).length;
  return crlf > lf ? '\r\n' : '\n';
}

/**
 * Reject anything we cannot faithfully apply.
 * Absolute paths, Windows drive letters, `..` segments and non-text (binary)
 * markers are all refused here so the caller never has to re-check.
 */
export function validatePatchPath(rawPath: string): { ok: true; path: string } | { ok: false; error: string } {
  let p = rawPath.trim();
  if (p === '') return { ok: false, error: 'patch header has an empty path' };
  if (p === '/dev/null') return { ok: true, path: '/dev/null' };
  // Strip an optional `a/` or `b/` prefix that git and `diff -u` emit
  if (p === 'a/' || p === 'b/') return { ok: false, error: `patch header has no path after the \`${p}\` prefix` };
  p = p.replace(/^[ab]\//, '');
  if (p === '') return { ok: false, error: 'patch header has an empty path' };
  if (p === '/dev/null') return { ok: true, path: '/dev/null' };
  // Reject absolute paths and Windows drive letters outright
  if (p.startsWith('/') || p.startsWith('\\')) {
    return { ok: false, error: `absolute path in patch header is not allowed: \`${p}\`` };
  }
  if (/^[A-Za-z]:/.test(p)) {
    return { ok: false, error: `absolute path in patch header is not allowed: \`${p}\`` };
  }
  if (p.startsWith('~') || p.startsWith('\\\\')) {
    return { ok: false, error: `unsupported path in patch header: \`${p}\`` };
  }
  if (p.split(/[\\/]/).includes('..')) {
    return { ok: false, error: `path traversal in patch header is not allowed: \`${p}\`` };
  }
  return { ok: true, path: p };
}

/**
 * Parse a unified diff.
 *
 * Problems are reported with the 1-based line number in the patch text so the
 * caller (and the agent) can see exactly what to fix.
 */
export function parsePatch(patch: string): ParsedPatch {
  if (typeof patch !== 'string' || patch.trim() === '') {
    return { ok: false, error: 'patch is required' };
  }
  const rawLines = patch.split('\n');

  const files: PatchFile[] = [];
  let current: PatchFile | null = null;
  let currentHunk: PatchHunk | null = null;
  /** Line number (1-based) the parser is on, for error messages */
  let lineNo = 0;

  /** Validate the open hunk's counts against its header */
  const closeHunk = (): { ok: false; error: string } | null => {
    if (!currentHunk) return null;
    const check = validateHunkCounts(currentHunk);
    if (!check.ok) return { ok: false, error: `line ${lineNo}: ${check.error}` };
    currentHunk = null;
    return null;
  };

  /** Close out a file with no hunks — rename/mode-only patches */
  const rejectHeaderOnly = (file: PatchFile): { ok: false; error: string } | null => {
    if (file.hunks.length === 0) {
      return {
        ok: false,
        error: `no hunks for \`${file.rawPath}\` — rename/mode-only patches are not supported`,
      };
    }
    return null;
  };

  for (const rawLine of rawLines) {
    lineNo++;
    const line = stripEol(rawLine);

    if (line.startsWith('--- ')) {
      const hunkBad = closeHunk();
      if (hunkBad) return hunkBad;
      if (current) {
        // Previous file is complete — validate and keep it
        const bad = rejectHeaderOnly(current);
        if (bad) return bad;
        files.push(current);
      }
      const raw = line.slice(4).trim();
      const oldPath = validatePatchPath(raw);
      if (!oldPath.ok) return { ok: false, error: `line ${lineNo}: ${oldPath.error}` };
      current = {
        rawPath: oldPath.path === '/dev/null' ? '' : oldPath.path,
        operation: oldPath.path === '/dev/null' ? 'create' : 'modify',
        hunks: [],
      };
      currentHunk = null;
      continue;
    }
    if (line.startsWith('+++ ')) {
      const raw = line.slice(4).trim();
      const newPath = validatePatchPath(raw);
      if (!newPath.ok) return { ok: false, error: `line ${lineNo}: ${newPath.error}` };
      if (!current) {
        return { ok: false, error: `line ${lineNo}: \`+++\` header without a preceding \`---\` header` };
      }
      if (newPath.path === '/dev/null') {
        current.operation = 'delete';
        if (current.rawPath === '') {
          return { ok: false, error: `line ${lineNo}: delete patch (\`+++ /dev/null\`) needs a \`---\` path` };
        }
      } else if (current.rawPath === '') {
        // `--- /dev/null` plus a real +++ path: the created path is the +++ one
        current.rawPath = newPath.path;
      }
      currentHunk = null;
      continue;
    }
    if (line.startsWith('@@')) {
      const hunkBad = closeHunk();
      if (hunkBad) return hunkBad;
      const m = HUNK_HEADER.exec(line);
      if (!m) {
        return { ok: false, error: `line ${lineNo}: malformed hunk header \`${line}\`` };
      }
      if (!current) {
        return { ok: false, error: `line ${lineNo}: hunk header before any file header` };
      }
      const oldStart = parseInt(m[1], 10);
      const oldCount = m[2] === undefined ? 1 : parseInt(m[2], 10);
      const newStart = parseInt(m[3], 10);
      const newCount = m[4] === undefined ? 1 : parseInt(m[4], 10);
      currentHunk = { oldStart, oldCount, newStart, newCount, lines: [], crlf: /\r$/.test(rawLine) };
      current.hunks.push(currentHunk);
      continue;
    }
    // Not a payload line
    if (!isPayload(line)) {
      if (NON_TEXT_HEADER.test(line) || BINARY_MARKER.test(line)) {
        return {
          ok: false,
          error: `line ${lineNo}: unsupported diff header (\`${line.trim()}\`) — only text file patches are supported`,
        };
      }
      // Prose between hunks (commit messages, blank separators): ignore
      currentHunk = null;
      continue;
    }
    // A blank line with no hunk open is a separator (including the trailing
    // empty element produced by a patch that ends with a newline), not body.
    if (line === '' && currentHunk === null) {
      continue;
    }
    // Payload line
    if (!currentHunk) {
      return { ok: false, error: `line ${lineNo}: patch line outside of a hunk: \`${line}\`` };
    }
    currentHunk.lines.push(line);
  }

  if (current !== null) {
    const hunkBad = closeHunk();
    if (hunkBad) return hunkBad;
    const bad = rejectHeaderOnly(current);
    if (bad) return bad;
    files.push(current);
  }

  if (files.length === 0) {
    return { ok: false, error: 'no file patches found in the diff' };
  }

  const seen = new Set<string>();
  for (const file of files) {
    if (seen.has(file.rawPath)) {
      return { ok: false, error: `duplicate patch for the same file: \`${file.rawPath}\`` };
    }
    seen.add(file.rawPath);
  }
  return { ok: true, files };
}

/** Does a hunk fit at `hunk.oldStart - 1 + offset`? Returns the end cursor or null */
function hunkAppliesAt(hunk: PatchHunk, lines: string[], offset: number): number | null {
  let cursor = hunk.oldStart - 1 + offset;
  if (cursor < 0) return null;
  for (const line of hunk.lines) {
    const kind = line[0];
    const body = line.slice(1);
    if (kind === '-' || kind === ' ') {
      const actual = lines[cursor];
      if (actual === undefined || stripTerminator(actual) !== stripTerminator(body)) return null;
      cursor++;
    }
    // '+' consumes nothing; '\' (no-newline marker) consumes nothing
  }
  return cursor;
}

/** Build a per-file unified diff body from the patch's own hunk lines */
function buildFileDiff(path: string, operation: PatchOperation, hunks: PatchHunk[]): string {
  const oldLabel = operation === 'create' ? '/dev/null' : `a/${path}`;
  const newLabel = operation === 'delete' ? '/dev/null' : `b/${path}`;
  const parts: string[] = [`--- ${oldLabel}`, `+++ ${newLabel}`];
  for (const hunk of hunks) {
    parts.push(`@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@`);
    for (const line of hunk.lines) parts.push(stripEol(line));
  }
  return parts.join('\n') + '\n';
}

/**
 * Apply a parsed patch to the given file contents.
 * `contents` maps the patch's path to the current file text (null when absent).
 * Returns per-file results, or the first mismatch as an error.
 */
export function applyParsedPatch(
  parsed: Extract<ParsedPatch, { ok: true }>,
  contents: Map<string, string | null>
): AppliedPatch {
  const results: FilePatchResult[] = [];

  for (const file of parsed.files) {
    const existing = contents.has(file.rawPath) ? (contents.get(file.rawPath) ?? null) : null;
    const diff = buildFileDiff(file.rawPath, file.operation, file.hunks);
    const allLines = file.hunks.flatMap((h) => h.lines);
    const delta = hunkDelta(allLines);

    if (file.operation === 'delete') {
      if (existing === null) {
        return { ok: false, error: `cannot delete \`${file.rawPath}\`: file does not exist` };
      }
      results.push({ path: file.rawPath, operation: 'delete', content: null, added: 0, removed: delta.removed, diff });
      continue;
    }

    if (file.operation === 'create') {
      if (existing !== null) {
        return { ok: false, error: `cannot create \`${file.rawPath}\`: file already exists` };
      }
      const body: string[] = [];
      let trailingNewline = true;
      for (const hunk of file.hunks) {
        // A created file must be described by `@@ -0,0 +1,n @@`
        if (hunk.oldStart !== 0 || hunk.oldCount !== 0) {
          return {
            ok: false,
            error: `hunk header \`@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@\` in \`${file.rawPath}\` is not a valid create hunk (expected \`-0,0\`)`,
          };
        }
        for (const line of hunk.lines) {
          if (line.startsWith('+')) body.push(line.slice(1));
          else if (line.startsWith('-')) {
            return { ok: false, error: `\`-\` line in a create patch for \`${file.rawPath}\`: \`${line}\`` };
          } else if (line.startsWith('\\')) {
            trailingNewline = false;
          } else if (line.startsWith(' ')) {
            return { ok: false, error: `context line in a create patch for \`${file.rawPath}\` — a create patch must only contain \`+\` lines` };
          }
        }
      }
      results.push({
        path: file.rawPath,
        operation: 'create',
        content: body.join(file.hunks[0]?.crlf ? '\r\n' : '\n') + (trailingNewline ? (file.hunks[0]?.crlf ? '\r\n' : '\n') : ''),
        added: delta.added,
        removed: delta.removed,
        diff,
      });
      continue;
    }

    // modify
    if (existing === null) {
      return { ok: false, error: `cannot modify \`${file.rawPath}\`: file does not exist` };
    }
    // Split on the file's own dominant terminator and strip any leftovers, so a
    // CRLF file stays CRLF (added lines get the same terminator) and mixed
    // terminators can't leave a stray \r or \n in a compared line.
    const eol = dominantEol(existing);
    const endsWithNewline = /[\r\n]$/.test(existing);
    let lines = existing
      .split(eol === '\r\n' ? /\r\n/ : /\n/)
      .map(stripTerminator);
    // A trailing newline leaves a final empty element; track it separately so
    // the file's final-newline state is preserved exactly.
    if (endsWithNewline && lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    let finalNewline = endsWithNewline;

    let offset = 0;
    let added = 0;
    let removed = 0;
    for (const hunk of file.hunks) {
      const at = hunkAppliesAt(hunk, lines, offset);
      if (at === null) {
        const where = hunk.lines.find((l) => l.startsWith('-') || l.startsWith(' '));
        const contextHint = where ? ` (expected \`${stripEol(where.slice(1))}\`)` : '';
        return {
          ok: false,
          error: `hunk at old line ${hunk.oldStart} does not apply to \`${file.rawPath}\`${contextHint}`,
        };
      }
      void at;
      const start = hunk.oldStart - 1 + offset;
      const replacement: string[] = [];
      let consumed = 0;
      /** Prefix of the previous body line, to attribute "\ No newline" markers */
      let previousPrefix = '';
      /** Does the NEW file end without a newline, per this hunk's markers? */
      let newEndsWithoutNewline = false;
      for (const line of hunk.lines) {
        if (line.startsWith('+')) {
          replacement.push(line.slice(1));
        } else if (line.startsWith('-')) {
          consumed++;
        } else if (line.startsWith(' ')) {
          // Reuse the ORIGINAL line, not the patch's copy: the patch text is
          // EOL-stripped, so taking it verbatim would rewrite CRLF to LF.
          replacement.push(lines[start + consumed]);
          consumed++;
        } else if (line.startsWith('\\')) {
          // "\ No newline at end of file" describes the version of the line it
          // FOLLOWS: after a '-' line it is the OLD file's end (irrelevant to
          // the new content), after a '+' or ' ' line it is the NEW file's end.
          if (line.includes('No newline at end of file') && previousPrefix !== '-') {
            newEndsWithoutNewline = true;
          }
        }
        previousPrefix = line[0] ?? '';
      }
      // Only a hunk that consumes through the end of the old file decides the
      // new file's final-newline state; otherwise the file simply continues.
      if (start + consumed >= lines.length) {
        finalNewline = !newEndsWithoutNewline;
      }
      lines = [...lines.slice(0, start), ...replacement, ...lines.slice(start + consumed)];
      const hunkDeltaCounts = hunkDelta(hunk.lines);
      added += hunkDeltaCounts.added;
      removed += hunkDeltaCounts.removed;
      offset += hunkDeltaCounts.added - hunkDeltaCounts.removed;
    }
    results.push({
      path: file.rawPath,
      operation: 'modify',
      content: lines.join(eol) + (finalNewline ? eol : ''),
      added,
      removed,
      diff,
    });
  }

  return { ok: true, results };
}

/**
 * Parse and apply against a loader. `load(path)` returns the current content,
 * or null when the file does not exist.
 */
export function applyPatch(
  patch: string,
  load: (path: string) => string | null | Promise<string | null>
): AppliedPatch | Promise<AppliedPatch> {
  const parsed = parsePatch(patch);
  if (!parsed.ok) return parsed;
  const contents = new Map<string, string | null>();
  return (async () => {
    for (const file of parsed.files) {
      contents.set(file.rawPath, await load(file.rawPath));
    }
    return applyParsedPatch(parsed, contents);
  })();
}

/** `M path (+3 -1)` / `A path` / `D path` */
export function summarizeFileResult(result: FilePatchResult): string {
  if (result.operation === 'create') return `A ${result.path}`;
  if (result.operation === 'delete') return `D ${result.path}`;
  return `M ${result.path} (+${result.added} -${result.removed})`;
}