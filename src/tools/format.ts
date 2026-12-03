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