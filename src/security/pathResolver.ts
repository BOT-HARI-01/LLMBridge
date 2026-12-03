import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { equalsIgnoreCase, isPathInside, relativeToRoots } from './pathCompare';

export class PathSecurityError extends Error {}

export interface ResolvedWorkspacePath {
  /** Absolute, realpath-resolved path */
  absolute: string;
  /** The workspace root this path belongs to */
  workspaceRoot: string;
  /** Path relative to the workspace root (posix separators) */
  relative: string;
}

function workspaceRoots(): string[] {
  return workspaceFolders().map((f) => f.root);
}

/** Workspace folders as {root, name} pairs (name falls back to the basename) */
function workspaceFolders(): Array<{ root: string; name: string }> {
  return (vscode.workspace.workspaceFolders ?? []).map((f) => ({
    root: f.uri.fsPath,
    // VS Code always sets name; fall back to the directory basename just in case
    name: typeof f.name === 'string' && f.name !== '' ? f.name : path.basename(f.uri.fsPath),
  }));
}

/** A folder name that can safely be used as a leading path segment */
function isUsableFolderName(name: string): boolean {
  return name !== '' && name !== '.' && name !== '..' && !/[\\/]/.test(name);
}

/**
 * Does a workspace folder name match a `folderName/` prefix?
 *
 * Case-insensitive, so `MyProject/src/x.ts` and `myproject/src/x.ts` select the
 * same folder — matching how VS Code (and our own containment check) treat
 * Windows paths. The prefix is a label selector, not a filesystem path, so the
 * comparison is platform-independent; the resolved path is still confined by
 * the platform-aware `isPathInside`/realpath checks below.
 */
function folderNameMatches(folderName: string, prefix: string): boolean {
  return equalsIgnoreCase(folderName, prefix);
}

/**
 * Resolve a workspace-relative path with:
 *  - ".." traversal rejection
 *  - lexical workspace-root confinement
 *  - symlink escape checks via fs.realpath on the target and existing parents
 *
 * In a multi-root workspace an optional leading `folderName/` segment selects
 * the folder explicitly; `relative` then carries the same `folderName/…`
 * prefix, so anything a tool prints can be fed straight back in. Single-root
 * resolution is unchanged.
 */
export async function resolveWorkspacePath(
  inputPath: string,
  options: { mustExist?: boolean } = {}
): Promise<ResolvedWorkspacePath> {
  if (!inputPath || typeof inputPath !== 'string') {
    throw new PathSecurityError('path is required');
  }

  const folders = workspaceFolders();
  if (folders.length === 0) {
    throw new PathSecurityError('No workspace folder open');
  }
  const multiRoot = folders.length > 1;

  // Reject traversal patterns outright
  if (inputPath.split(/[\\/]/).includes('..')) {
    throw new PathSecurityError('Path traversal not allowed');
  }

  // Reject absolute paths from clients — always workspace-relative
  if (path.isAbsolute(inputPath)) {
    throw new PathSecurityError('Absolute paths are not allowed; use workspace-relative paths');
  }

  // Pick the root that lexically contains the path.
  // Case-insensitive on Windows: VS Code and fs.realpath can disagree on
  // drive-letter and component casing, and a case-sensitive check would
  // reject every legitimate file on Windows.
  let matched: { root: string; absolute: string; name: string } | null = null;
  /** The path as the user typed it, minus any folder prefix, for messages */
  let labelInput = inputPath;

  // Optional explicit `folderName/` prefix — multi-root only, so single-root
  // behavior (including error messages) stays byte-identical.
  if (multiRoot) {
    const segments = inputPath.split(/[\\/]/);
    const prefix = segments[0];
    const rest = segments.slice(1).join('/');
    const named = folders.filter((f) => isUsableFolderName(f.name));
    const byName = named.find((f) => folderNameMatches(f.name, prefix));
    if (byName && rest !== '') {
      matched = { root: byName.root, absolute: path.resolve(byName.root, rest), name: byName.name };
      labelInput = rest;
    } else if (byName && rest === '') {
      // Just the folder name: the folder itself
      matched = { root: byName.root, absolute: byName.root, name: byName.name };
    }
  }

  if (!matched) {
    for (const folder of folders) {
      const absolute = path.resolve(folder.root, inputPath);
      if (isPathInside(absolute, folder.root)) {
        matched = { root: folder.root, absolute, name: folder.name };
        break;
      }
    }
  }
  if (!matched) {
    throw new PathSecurityError('Path is outside the workspace');
  }

  // Symlink escape check: realpath the closest existing ancestor, then re-verify
  let realAbsolute: string;
  try {
    realAbsolute = await realpathOrSelf(matched.absolute);
  } catch {
    realAbsolute = matched.absolute;
  }

  // A dangling symlink anywhere on the path must be refused before anything
  // reads or writes through it — otherwise realpathOrSelf's fallback to the
  // link's own path makes containment pass and the write escapes the workspace.
  await assertNoDanglingSymlink(matched.absolute, matched.root, labelInput);

  if (options.mustExist) {
    try {
      await fs.promises.stat(matched.absolute);
    } catch {
      throw new PathSecurityError(`Path does not exist: ${labelInput}`);
    }
  }

  const realRoot = await realpathOrSelf(matched.root);
  if (!isPathInside(realAbsolute, realRoot)) {
    throw new PathSecurityError('Path escapes the workspace via symlink');
  }

  const rawRel = path.relative(realRoot, realAbsolute).split(path.sep).join('/');
  return {
    absolute: realAbsolute,
    workspaceRoot: realRoot,
    // Namespace the label in multi-root so it round-trips; single-root is untouched
    relative: multiRoot ? (rawRel ? `${matched.name}/${rawRel}` : matched.name) : rawRel,
  };
}

/**
 * Path relative to the workspace folder that contains it (posix separators),
 * or null when the path lies outside every folder.
 *
 * Multi-root safe: each folder is tried in order, so files from any folder get
 * a label instead of a `../sibling` path relative to the first folder. In a
 * multi-root workspace the label is prefixed with the folder name
 * (`folderName/rel`) so it can be passed straight back to any path-taking tool.
 */
export function workspaceRelativePath(absolutePath: string): string | null {
  const folders = workspaceFolders();
  return relativeToRoots(
    absolutePath,
    folders.length > 1
      ? folders.map((f) => ({ root: f.root, name: f.name }))
      : folders.map((f) => f.root)
  );
}

/**
 * Leading folder-name segment for a path (`folderName/`), or '' for
 * single-root workspaces and paths outside every folder. Used to scope labels
 * printed by directory enumeration.
 */
export function workspaceFolderPrefix(absolutePath: string): string {
  const folders = workspaceFolders();
  if (folders.length <= 1) return '';
  const target = path.normalize(absolutePath);
  const folder = folders.find((f) => isPathInside(target, f.root));
  return folder ? `${folder.name}/` : '';
}

/** realpath the deepest existing ancestor; fall back to the input for new paths */
async function realpathOrSelf(target: string): Promise<string> {
  try {
    return await fs.promises.realpath(target);
  } catch {
    // Walk up to the closest existing ancestor
    let dir = path.dirname(target);
    const seen = new Set<string>();
    while (!seen.has(dir)) {
      seen.add(dir);
      try {
        const realDir = await fs.promises.realpath(dir);
        const suffix = path.relative(dir, target);
        return suffix ? path.join(realDir, suffix) : realDir;
      } catch {
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    }
    return target;
  }
}

/**
 * Reject a path whose symlink is dangling.
 *
 * `realpathOrSelf` falls back to a symlink's own path when its target is
 * missing, which makes the containment check below pass — so a later write
 * through that link (`fs.writeFile`, `fs.copyFile`, an apply_patch create)
 * would silently land OUTSIDE the workspace. A link whose target exists is
 * still resolved and confined by the usual realpath check.
 *
 * Every component below the workspace root is checked, not just the last one:
 * `dir-link -> /tmp/outside/missing` plus a write to `dir-link/new.txt` is the
 * same escape by one level of indirection.
 */
async function assertNoDanglingSymlink(
  absolutePath: string,
  workspaceRoot: string,
  label: string
): Promise<void> {
  const relative = path.relative(workspaceRoot, absolutePath);
  // The workspace root itself (or something outside it, which containment
  // already rejects) has no components to walk.
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return;

  let current = workspaceRoot;
  for (const segment of relative.split(path.sep)) {
    if (segment === '') continue;
    current = path.join(current, segment);
    const stat = await fs.promises.lstat(current).catch(() => null);
    if (!stat || !stat.isSymbolicLink()) continue;
    let real: string | null = null;
    try {
      real = await fs.promises.realpath(current);
    } catch {
      real = null;
    }
    if (!real) {
      throw new PathSecurityError(`Path is a symlink with a missing target: ${label}`);
    }
  }
}

export function hasGitDeletionRisk(target: string): boolean {
  const base = path.basename(target);
  return base === '.git';
}