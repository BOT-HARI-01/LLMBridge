import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { isPathInside } from './pathCompare';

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
  return (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
}

/**
 * Resolve a workspace-relative path with:
 *  - ".." traversal rejection
 *  - lexical workspace-root confinement
 *  - symlink escape checks via fs.realpath on the target and existing parents
 */
export async function resolveWorkspacePath(
  inputPath: string,
  options: { mustExist?: boolean } = {}
): Promise<ResolvedWorkspacePath> {
  if (!inputPath || typeof inputPath !== 'string') {
    throw new PathSecurityError('path is required');
  }

  const roots = workspaceRoots();
  if (roots.length === 0) {
    throw new PathSecurityError('No workspace folder open');
  }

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
  let matched: { root: string; absolute: string } | null = null;
  for (const root of roots) {
    const absolute = path.resolve(root, inputPath);
    if (isPathInside(absolute, root)) {
      matched = { root, absolute };
      break;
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

  if (options.mustExist) {
    try {
      await fs.promises.stat(matched.absolute);
    } catch {
      throw new PathSecurityError(`Path does not exist: ${inputPath}`);
    }
  }

  const realRoot = await realpathOrSelf(matched.root);
  if (!isPathInside(realAbsolute, realRoot)) {
    throw new PathSecurityError('Path escapes the workspace via symlink');
  }

  return {
    absolute: realAbsolute,
    workspaceRoot: realRoot,
    relative: path.relative(realRoot, realAbsolute).split(path.sep).join('/'),
  };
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

export function hasGitDeletionRisk(target: string): boolean {
  const base = path.basename(target);
  return base === '.git';
}