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

/**
 * Case-insensitive comparison of two path-ish strings.
 *
 * Used for selector tokens (like the multi-root `folderName/` prefix), which
 * are workspace-folder *labels* rather than real filesystem paths — so unlike
 * `isPathInside` the comparison must not depend on the host platform. Windows
 * normalization (lowercase + `/` separators) gives that behavior everywhere.
 */
export function equalsIgnoreCase(a: string, b: string): boolean {
  return normalizeForCompare(a, 'win32') === normalizeForCompare(b, 'win32');
}

/**
 * Path relative to the first root in `roots` that contains `target`
 * (posix separators), or null when no root contains it.
 *
 * Multi-root safe: a file in a sibling folder gets a label relative to its own
 * root instead of a `../sibling/...` path relative to the first folder.
 *
 * Pass `{ root, name }` entries to namespace the label with the folder name
 * (`folderName/rel`). Callers do that only for multi-root workspaces, where
 * two folders can otherwise hold the same relative path — the prefixed label
 * round-trips straight back into resolveWorkspacePath().
 */
export function relativeToRoots(
  target: string,
  roots: Array<string | { root: string; name?: string }>,
  platform: Platform = process.platform
): string | null {
  const normalized = path.normalize(target);
  for (const entry of roots) {
    const root = typeof entry === 'string' ? entry : entry.root;
    if (!isPathInside(normalized, root, platform)) continue;
    const rel = path.relative(root, normalized).split(path.sep).join('/');
    const name = typeof entry === 'string' ? undefined : entry.name;
    if (!name) return rel === '' ? '.' : rel;
    return rel === '' ? name : `${name}/${rel}`;
  }
  return null;
}
