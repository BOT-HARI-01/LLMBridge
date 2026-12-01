/**
 * Platform-aware path containment helpers.
 *
 * Kept free of the `vscode` import so they're unit-testable on any OS
 * (CI runs Linux; the Windows behavior is driven by an explicit platform arg).
 */
import * as path from 'path';

export type Platform = NodeJS.Platform;

/** Normalize for comparison: separators unified; case-insensitive on Windows */
export function normalizeForCompare(p: string, platform: Platform = process.platform): string {
  let normalized = path.normalize(p);
  if (platform === 'win32') {
    normalized = normalized.toLowerCase().replace(/\\/g, '/');
  }
  return normalized;
}

/**
 * Is `target` inside (or equal to) `root`?
 * Windows: case-insensitive, separator-agnostic — fs.realpath and VS Code can
 * disagree on drive-letter and component casing, so a case-sensitive check
 * would reject every legitimate file on Windows.
 */
export function isPathInside(
  target: string,
  root: string,
  platform: Platform = process.platform
): boolean {
  const t = normalizeForCompare(target, platform);
  const r = normalizeForCompare(root, platform);
  if (t === r) return true;
  const rWithSep = r.endsWith('/') ? r : r + '/';
  return t.startsWith(rWithSep);
}