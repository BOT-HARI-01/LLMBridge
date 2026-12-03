/**
 * Small pure formatting helpers shared by the read-only tools.
 *
 * Kept free of the `vscode` import so they're unit-testable on any OS
 * (CI runs Linux; the Windows behavior is driven by an explicit platform arg).
 */

/** Clamp a client-supplied number into [min, max]; falls back when absent/garbage */
export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number'
    ? value
    : (typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.trunc(n), min), max);
}

/**
 * Case-insensitive name compare so directory/file ordering doesn't depend on
 * the platform locale (localeCompare does).
 */
export function compareNames(a: string, b: string): number {
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  if (la < lb) return -1;
  if (la > lb) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Flatten Hover contents into plain text.
 *
 * Handles every shape a provider can return: MarkdownString ({ value }),
 * MarkedString ({ language, value }), plain strings, arbitrarily nested arrays
 * of those, a single Hover, or an array of Hovers.
 */
export function flattenHoverContents(input: unknown): string {
  const parts: string[] = [];
  const visit = (value: unknown): void => {
    if (value === null || value === undefined) return;
    if (typeof value === 'string') {
      parts.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (typeof value === 'object') {
      const record = value as Record<string, unknown>;
      if (typeof record.value === 'string') {
        parts.push(record.value);
        return;
      }
      if (record.contents !== undefined) {
        visit(record.contents);
        return;
      }
      return;
    }
    parts.push(String(value));
  };
  visit(input);
  const joined = parts.map((p) => p.trim()).filter(Boolean).join('\n\n');
  // Collapse runs of blank lines so the output stays compact
  return joined.replace(/\n{3,}/g, '\n\n');
}
const NO_NEWLINE_MARKER = '\\ No newline at end of file';

export function replacementDiff(relative: string, before: string, after: string): string {
  const beforeFinalNewline = before.endsWith('\n');
  const afterFinalNewline = after.endsWith('\n');
  const splitLines = (text: string, finalNewline: boolean): string[] => {
    const lines = text.split('\n');
    return finalNewline ? lines.slice(0, -1) : lines;
  };
  const b = splitLines(before, beforeFinalNewline);
  const a = splitLines(after, afterFinalNewline);
  const limit = Math.max(b.length, a.length);

  let first = -1;
  let last = -1;
  for (let i = 0; i < limit; i++) {
    if (b[i] !== a[i]) {
      if (first === -1) first = i;
      last = i;
    }
  }
  if (first === -1) {
    // A no-op replacement (oldText === newText). Emit a valid, empty diff so
    // the output still parses instead of a prose note that looks like a diff.
    return `--- a/${relative}\n+++ b/${relative}\n@@ -1,0 +1,0 @@\n`;
  }

  /** Context lines are identical in both versions wherever they are in range */
  const contextLine = (i: number): string => (i < a.length ? a[i] : b[i]);

  const CONTEXT = 3;
  const ctxStart = Math.max(0, first - CONTEXT);
  const ctxEnd = Math.min(limit, last + 1 + CONTEXT);

  /** {prefix, text} so the "\ No newline" marker can be placed after a line */
  const body: Array<{ prefix: string; text: string }> = [];
  /** Where each version's LAST line landed in the body, for newline markers */
  let bLastAt = -1;
  let aLastAt = -1;

  for (let i = ctxStart; i < first; i++) {
    body.push({ prefix: ' ', text: contextLine(i) });
    if (i === b.length - 1) bLastAt = body.length - 1;
    if (i === a.length - 1) aLastAt = body.length - 1;
  }
  for (let i = first; i <= last && i < b.length; i++) {
    body.push({ prefix: '-', text: b[i] });
    if (i === b.length - 1) bLastAt = body.length - 1;
  }
  for (let i = first; i <= last && i < a.length; i++) {
    body.push({ prefix: '+', text: a[i] });
    if (i === a.length - 1) aLastAt = body.length - 1;
  }
  for (let i = last + 1; i < ctxEnd; i++) {
    body.push({ prefix: ' ', text: contextLine(i) });
    if (i === b.length - 1) bLastAt = body.length - 1;
    if (i === a.length - 1) aLastAt = body.length - 1;
  }

  // A missing final newline attaches to whichever version's end is in the hunk
  const keepNoNewline = (at: number) => {
    if (at === -1) return;
    if (body[at + 1] && body[at + 1].prefix === '\\') return; // already marked
    body.splice(at + 1, 0, { prefix: '\\', text: 'No newline at end of file' });
  };
  if (!beforeFinalNewline && b.length > 0) keepNoNewline(bLastAt);
  if (!afterFinalNewline && a.length > 0) keepNoNewline(aLastAt);

  // Counts are derived from the body itself, so they always agree with it
  const oldCount = body.filter((l) => l.prefix === ' ' || l.prefix === '-').length;
  const newCount = body.filter((l) => l.prefix === ' ' || l.prefix === '+').length;

  return [
    `--- a/${relative}`,
    `+++ b/${relative}`,
    `@@ -${ctxStart + 1},${oldCount} +${ctxStart + 1},${newCount} @@`,
    ...body.map((l) => (l.prefix === '\\' ? `${l.prefix} ${l.text}` : `${l.prefix}${l.text}`)),
  ].join('\n') + '\n';
}

