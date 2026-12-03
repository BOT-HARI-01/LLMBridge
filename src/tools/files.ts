import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { ToolDefinition } from './types';
import { isSensitivePath } from '../security/sensitivePathDetector';
import {
  resolveWorkspacePath,
  PathSecurityError,
  hasGitDeletionRisk,
  workspaceRelativePath,
  workspaceFolderPrefix,
} from '../security/pathResolver';
import { boundAndRedact } from '../security/outputRedactor';
import { requireApproval } from '../security/approvalPolicy';
import { checkpointStore } from '../security/checkpointStore';
import { clampInt, compareNames } from './format';

/** Directories never listed, walked, or searched at any depth */
const SKIPPED_DIRECTORIES = new Set(['.git', 'node_modules']);

/** Total read_files output ceiling (roughly 2 MB) */
const MAX_BATCH_OUTPUT = 2 * 1024 * 1024;

function maxFileSize(setting: string): number {
  return vscode.workspace.getConfiguration('llmbridge').get<number>(setting, 5 * 1024 * 1024);
}

/**
 * Prompt for a sensitive-file read. Exported so the other read-only tools
 * (codeNav: outlines, hover, references) reuse the exact same approval UX.
 */
export async function confirmSensitiveRead(target: string): Promise<void> {
  if (!isSensitivePath(target)) return;
  const allowed = await requireApproval({
    action: 'read a sensitive file',
    detail: `\`${path.basename(target)}\``,
    kind: 'read',
  });
  if (!allowed) {
    throw new PathSecurityError('Access blocked by user');
  }
}

/** Prompt for a destructive operation */
async function confirmDestructive(action: string, detail: string): Promise<void> {
  const allowed = await requireApproval({ action, detail, kind: 'destructive' });
  if (!allowed) {
    throw new PathSecurityError('Operation blocked by user');
  }
}

export const fileTools: ToolDefinition[] = [
  {
    name: 'read_file',
    definition: {
      name: 'read_file',
      description: 'Read a workspace-relative file. Sensitive paths prompt first.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative file path' },
        },
        required: ['path'],
      },
    },
    handler: async (args: any) => {
      const resolved = await resolveWorkspacePath(args.path, { mustExist: true });
      await confirmSensitiveRead(resolved.absolute);

      const maxSize = maxFileSize('maxReadFileSize');
      const content = await fs.promises.readFile(resolved.absolute);
      const raw = content.toString('utf8');
      const bounded = boundAndRedact(raw, maxSize);

      return {
        content: [{
          type: 'text',
          text: `File: ${resolved.relative}\n${bounded.text}`,
        }],
      };
    },
  },
  {
    name: 'search_file',
    definition: {
      name: 'search_file',
      description: 'Search file contents in the workspace (plain-text substring match). Sensitive paths are excluded from whole-repo search and require approval when explicitly targeted. Returns matching lines with line numbers.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query (plain text or regex)' },
          path: { type: 'string', description: 'Optional workspace-relative path to scope the search' },
        },
        required: ['query'],
      },
    },
    handler: async (args: any) => {
      const { query } = args;
      if (!query || typeof query !== 'string') {
        throw new Error('query is required');
      }

      const matches: string[] = [];
      const MAX_MATCHES = 200;
      const MAX_FILE_BYTES = 5 * 1024 * 1024; // skip very large files
      /** Absolute paths already scanned — de-duplicates overlapping roots */
      const scanned = new Set<string>();
      // In a multi-root workspace every label is namespaced with its folder
      // name, so what's printed can be fed straight back into any path-taking
      // tool (`folderName/rel`). Single-root keeps the plain relative label.
      const multiRoot = (vscode.workspace.workspaceFolders ?? []).length > 1;

      /**
       * Scan one file. `skipSensitive` is true for every file discovered by
       * walking (whole-repo or directory scope) and false only for a file the
       * caller explicitly targeted (which already passed sensitive-read approval).
       * `labelBase` is the directory labels are made relative to.
       */
      const scanFile = async (file: string, labelBase: string, skipSensitive: boolean): Promise<void> => {
        if (scanned.has(file)) return;
        scanned.add(file);
        if (skipSensitive && isSensitivePath(file)) return; // excluded from whole-repo search
        const stat = await fs.promises.stat(file).catch(() => null);
        if (!stat || !stat.isFile() || stat.size > MAX_FILE_BYTES) return;
        const label = multiRoot
          ? (workspaceRelativePath(file) ?? path.basename(file))
          // Posix separators on every platform, like every other tool's labels
          : path.relative(labelBase, file).split(path.sep).join('/');
        try {
          const content = await fs.promises.readFile(file, 'utf8');
          if (content.includes(query)) {
            const lines = content.split('\n');
            for (let i = 0; i < lines.length && matches.length < MAX_MATCHES; i++) {
              if (lines[i].includes(query)) {
                matches.push(`${label}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
              }
            }
          }
        } catch {
          // unreadable/binary file — skip
        }
      };

      const walk = async (dir: string, root: string): Promise<void> => {
        if (matches.length >= MAX_MATCHES) return;
        let entries: fs.Dirent[];
        try {
          entries = await fs.promises.readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          if (matches.length >= MAX_MATCHES) return;
          if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            await walk(full, root);
          } else if (entry.isFile()) {
            await scanFile(full, root, true);
          }
        }
      };

      // Scope must stay inside the workspace
      let searchRoots: string[];
      if (args.path) {
        const scoped = await resolveWorkspacePath(args.path, { mustExist: true });
        // Explicitly scoping a search to a sensitive path requires approval,
        // otherwise the whole-repo sensitive-path exclusion could be bypassed.
        if (isSensitivePath(scoped.absolute)) {
          await confirmSensitiveRead(scoped.absolute);
        }
        searchRoots = [scoped.absolute];
      } else {
        const folders = vscode.workspace.workspaceFolders ?? [];
        if (folders.length === 0) throw new Error('No workspace folder open');
        // Whole-repo search covers EVERY folder, not just the first one
        searchRoots = folders.map((f) => f.uri.fsPath);
      }

      for (const root of searchRoots) {
        if (matches.length >= MAX_MATCHES) break;
        const stat = await fs.promises.stat(root).catch(() => null);
        if (!stat) continue;
        if (stat.isFile()) {
          // Scoped to a single file — still respect the file-size limit
          if (stat.size > MAX_FILE_BYTES) {
            return { content: [{ type: 'text', text: `File exceeds ${MAX_FILE_BYTES} byte scan limit` }] };
          }
          await scanFile(root, path.dirname(root), false);
        } else {
          await walk(root, root);
        }
      }

      const bounded = boundAndRedact(matches.join('\n') || 'No matches', 1024 * 1024);
      return {
        content: [{
          type: 'text',
          text: bounded.truncated ? `${bounded.text}\n(Showing first ${MAX_MATCHES} matches)` : bounded.text,
        }],
      };
    },
  },
  {
    name: 'list_directory',
    definition: {
      name: 'list_directory',
      description: 'List directory entries (directories first, then files; directories end with "/"). Depth 1-3; .git/node_modules and symlinks are skipped; capped by maxEntries.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative directory path (default ".")' },
          depth: { type: 'integer', description: 'Depth to descend (1-3, default 1)', default: 1 },
          includeHidden: { type: 'boolean', description: 'Include dotfiles (default false)', default: false },
          maxEntries: { type: 'integer', description: 'Max entries to return (default 300, hard cap 1000)', default: 300 },
        },
      },
    },
    handler: async (args: any) => {
      const requested = typeof args?.path === 'string' && args.path.trim() !== '' ? args.path : '.';
      const depth = clampInt(args?.depth, 1, 3, 1);
      const includeHidden = args?.includeHidden === true;
      const maxEntries = clampInt(args?.maxEntries, 1, 1000, 300);

      const resolved = await resolveWorkspacePath(requested, { mustExist: true });
      const stat = await fs.promises.stat(resolved.absolute);
      if (!stat.isDirectory()) {
        throw new Error(`Not a directory: ${requested}`);
      }

      const lines: string[] = [];
      let truncated = false;
      // Namespace labels with the folder name in multi-root workspaces so they
      // round-trip back into any path-taking tool; single-root is unchanged.
      const prefix = workspaceFolderPrefix(resolved.absolute);

      const walk = async (absDir: string, relDir: string, level: number): Promise<void> => {
        let entries: fs.Dirent[];
        try {
          entries = await fs.promises.readdir(absDir, { withFileTypes: true });
        } catch (err) {
          // Only the requested directory is worth an error message
          if (level === 0) throw new Error(`Cannot read directory: ${(err as Error).message}`);
          return;
        }
        // `.git`/`node_modules` are skipped at every depth; dotfiles only when asked for
        const visible = entries.filter((e) =>
          !SKIPPED_DIRECTORIES.has(e.name) &&
          (includeHidden || !e.name.startsWith('.')) &&
          // Symlinked entries are never followed — no traversal outside the workspace
          !e.isSymbolicLink()
        );
        const dirs = visible.filter((e) => e.isDirectory()).sort((a, b) => compareNames(a.name, b.name));
        const files = visible.filter((e) => !e.isDirectory()).sort((a, b) => compareNames(a.name, b.name));

        for (const dir of dirs) {
          if (lines.length >= maxEntries) { truncated = true; return; }
          const rel = relDir ? `${relDir}/${dir.name}` : dir.name;
          lines.push(`${prefix}${rel}/`);
          if (level < depth) {
            await walk(path.join(absDir, dir.name), rel, level + 1);
          }
        }
        for (const file of files) {
          if (lines.length >= maxEntries) { truncated = true; return; }
          lines.push(`${prefix}${relDir ? `${relDir}/${file.name}` : file.name}`);
        }
      };

      await walk(resolved.absolute, '', 0);

      let text = lines.length > 0 ? lines.join('\n') : '(empty directory)';
      if (truncated) {
        text += `\n(showing first ${lines.length} entries)`;
      }
      const bounded = boundAndRedact(text, 1024 * 1024);
      return { content: [{ type: 'text', text: bounded.text }] };
    },
  },
  {
    name: 'find_files',
    definition: {
      name: 'find_files',
      description: 'Find files by glob (vscode.workspace.findFiles) across every workspace folder. Returns workspace-relative paths; sensitive paths are filtered out.',
      inputSchema: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Glob include pattern (e.g. "**/*.ts")' },
          exclude: { type: 'string', description: 'Optional glob exclude pattern' },
          maxResults: { type: 'integer', description: 'Max paths to return (default 200, hard cap 1000)', default: 200 },
        },
        required: ['pattern'],
      },
    },
    handler: async (args: any) => {
      const pattern = typeof args?.pattern === 'string' ? args.pattern.trim() : '';
      if (!pattern) throw new Error('pattern is required');
      const exclude = typeof args?.exclude === 'string' && args.exclude.trim() !== '' ? args.exclude.trim() : undefined;
      const maxResults = clampInt(args?.maxResults, 1, 1000, 200);

      const folders = vscode.workspace.workspaceFolders ?? [];
      if (folders.length === 0) throw new Error('No workspace folder open');

      // findFiles covers every folder of a multi-root workspace; bound the
      // provider call so a huge workspace can't materialize thousands of URIs
      // before the (much smaller) post-filter cap below is applied.
      const searchLimit = Math.min(maxResults * 5, 5000);
      const uris: any[] = await vscode.workspace.findFiles(pattern, exclude, searchLimit) ?? [];

      const paths: string[] = [];
      /** Absolute paths already emitted — two folders can hold the same rel path */
      const seen = new Set<string>();
      for (const uri of uris) {
        const fsPath = typeof uri === 'string' ? uri : uri?.fsPath;
        if (typeof fsPath !== 'string') continue;
        // De-duplicate by ABSOLUTE path, not by the (possibly colliding) label
        const absolute = path.normalize(fsPath);
        if (seen.has(absolute)) continue;
        seen.add(absolute);
        // Only files inside a workspace folder are reported, and never sensitive
        // ones. .git/node_modules are filtered here too so the result doesn't
        // depend on the user's files.exclude/search.exclude settings.
        const rel = workspaceRelativePath(fsPath);
        if (!rel || isSensitivePath(rel)) continue;
        if (rel.split('/').some((segment) => SKIPPED_DIRECTORIES.has(segment))) continue;
        paths.push(rel);
        if (paths.length >= maxResults) break;
      }
      paths.sort(compareNames);

      let text = paths.length > 0 ? paths.join('\n') : `No files matching \`${pattern}\``;
      if (uris.length > paths.length) {
        // When the provider returned exactly searchLimit URIs the count is a
        // lower bound, not the true number of matches — say so instead of
        // claiming a total we never saw.
        const total = uris.length >= searchLimit ? `at least ${uris.length}` : `${uris.length}`;
        text += `\n(showing first ${paths.length} of ${total} matches)`;
      }
      const bounded = boundAndRedact(text, 1024 * 1024);
      return { content: [{ type: 'text', text: bounded.text }] };
    },
  },
  {
    name: 'read_files',
    definition: {
      name: 'read_files',
      description: 'Read up to 20 workspace-relative files in one call. Each file is bounded separately; a missing or unreadable file is reported inline without aborting the batch. Sensitive paths prompt once for the whole batch.',
      inputSchema: {
        type: 'object',
        properties: {
          paths: {
            type: 'array',
            items: { type: 'string' },
            description: 'Workspace-relative paths (1-20)',
          },
          maxBytesPerFile: { type: 'integer', description: 'Per-file cap (default 262144, hard cap 1048576)', default: 262144 },
        },
        required: ['paths'],
      },
    },
    handler: async (args: any) => {
      const requested = args?.paths;
      if (!Array.isArray(requested) || requested.length === 0) {
        throw new Error('paths is required (array of 1-20 workspace-relative paths)');
      }
      if (requested.length > 20) {
        throw new Error('Too many paths (max 20 per call)');
      }
      const maxBytesPerFile = clampInt(args?.maxBytesPerFile, 1, 1048576, 262144);

      // Resolve everything first so one bad path can't abort the batch
      const targets: Array<{ label: string; absolute: string | null; error?: string }> = [];
      for (const entry of requested) {
        if (typeof entry !== 'string' || entry.trim() === '') {
          targets.push({ label: String(entry), absolute: null, error: 'path must be a non-empty string' });
          continue;
        }
        try {
          const resolved = await resolveWorkspacePath(entry, { mustExist: false });
          targets.push({ label: resolved.relative, absolute: resolved.absolute });
        } catch (err) {
          targets.push({ label: entry, absolute: null, error: (err as Error).message });
        }
      }

      // One approval for the whole batch when any resolved path is sensitive
      const sensitive = targets
        .filter((t) => t.absolute && isSensitivePath(t.absolute))
        .map((t) => t.label);
      if (sensitive.length > 0) {
        const shown = sensitive.slice(0, 5).join(', ');
        const more = sensitive.length > 5 ? `, … (+${sensitive.length - 5} more)` : '';
        const allowed = await requireApproval({
          action: `read ${sensitive.length} sensitive file${sensitive.length === 1 ? '' : 's'}`,
          detail: shown + more,
          kind: 'read',
        });
        if (!allowed) {
          throw new PathSecurityError('Access blocked by user');
        }
      }

      const sections: string[] = [];
      let total = 0;
      let omitted = 0;
      for (const target of targets) {
        if (target.error || !target.absolute) {
          sections.push(`File: ${target.label}\nError: ${target.error ?? 'unresolved path'}`);
          continue;
        }
        let raw: string;
        try {
          raw = (await fs.promises.readFile(target.absolute)).toString('utf8');
        } catch (err) {
          sections.push(`File: ${target.label}\nError: ${(err as Error).message}`);
          continue;
        }
        const section = `File: ${target.label}\n${boundAndRedact(raw, maxBytesPerFile).text}`;
        const bytes = Buffer.byteLength(section, 'utf8') + 1; // + separator newline
        if (total + bytes > MAX_BATCH_OUTPUT) {
          omitted++;
          continue;
        }
        sections.push(section);
        total += bytes;
      }

      let text = sections.join('\n');
      if (omitted > 0) {
        text += `\n... (output capped at ${MAX_BATCH_OUTPUT} bytes; ${omitted} file(s) omitted)`;
      }
      return { content: [{ type: 'text', text }] };
    },
  },
  {
    name: 'write_file',
    definition: {
      name: 'write_file',
      description: 'Replace an existing file. Always prompts for approval.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative file path' },
          content: { type: 'string', description: 'File content' },
        },
        required: ['path', 'content'],
      },
    },
    handler: async (args: any) => {
      if (args.content === undefined || args.content === null) throw new Error('content is required');
      if (typeof args.content !== 'string') throw new Error('content must be a string');
      const resolved = await resolveWorkspacePath(args.path);

      // write_file is for replacing existing files
      let exists = false;
      try {
        await fs.promises.stat(resolved.absolute);
        exists = true;
      } catch {
        exists = false;
      }

      await confirmDestructive(exists ? 'overwrite file' : 'create file with write_file', `\`${resolved.relative}\``);
      await confirmSensitiveRead(resolved.absolute);

      const maxSize = maxFileSize('maxWriteFileSize');
      if (Buffer.byteLength(args.content, 'utf8') > maxSize) {
        throw new Error(`Content exceeds max size of ${maxSize} bytes`);
      }

      // Backup before the mutation so it can be restored
      await checkpointStore.capture([resolved.relative], exists ? 'write_file (overwrite)' : 'write_file (create)');

      await fs.promises.mkdir(path.dirname(resolved.absolute), { recursive: true });
      await fs.promises.writeFile(resolved.absolute, args.content, 'utf8');

      return { content: [{ type: 'text', text: `${exists ? 'Overwrote' : 'Created'} ${resolved.relative} (${Buffer.byteLength(args.content)} bytes)` }] };
    },
  },
  {
    name: 'create_file',
    definition: {
      name: 'create_file',
      description: 'Create a new file. Prompts for approval. Fails if the file already exists.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative file path' },
          content: { type: 'string', description: 'File content' },
        },
        required: ['path'],
      },
    },
    handler: async (args: any) => {
      const resolved = await resolveWorkspacePath(args.path);
      const content: string = args.content ?? '';
      if (typeof content !== 'string') throw new Error('content must be a string');

      // Existence check OUTSIDE try/catch so it actually throws
      try {
        await fs.promises.stat(resolved.absolute);
        throw new Error('File already exists');
      } catch (err) {
        if (err instanceof Error && err.message === 'File already exists') throw err;
        // ENOENT = good, proceed
      }

      await confirmDestructive('create file', `\`${resolved.relative}\``);

      const maxSize = maxFileSize('maxWriteFileSize');
      if (Buffer.byteLength(content, 'utf8') > maxSize) {
        throw new Error(`Content exceeds max size of ${maxSize} bytes`);
      }

      // Capture it as "did not exist" so a restore deletes it again
      await checkpointStore.capture([resolved.relative], 'create_file');

      await fs.promises.mkdir(path.dirname(resolved.absolute), { recursive: true });
      await fs.promises.writeFile(resolved.absolute, content, 'utf8');

      return { content: [{ type: 'text', text: `Created ${resolved.relative} (${Buffer.byteLength(content)} bytes)` }] };
    },
  },
  {
    name: 'delete_file',
    definition: {
      name: 'delete_file',
      description: 'Delete a file. Prompts for approval.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative file path' },
        },
        required: ['path'],
      },
    },
    handler: async (args: any) => {
      const resolved = await resolveWorkspacePath(args.path, { mustExist: true });
      await confirmDestructive('delete file', `\`${resolved.relative}\``);
      // Backup before deleting so it can be restored
      await checkpointStore.capture([resolved.relative], 'delete_file');
      await fs.promises.rm(resolved.absolute);
      return { content: [{ type: 'text', text: `Deleted ${resolved.relative}` }] };
    },
  },
  {
    name: 'create_directory',
    definition: {
      name: 'create_directory',
      description: 'Create a directory. Prompts for approval.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative directory path' },
        },
        required: ['path'],
      },
    },
    handler: async (args: any) => {
      const resolved = await resolveWorkspacePath(args.path);
      await confirmDestructive('create directory', `\`${resolved.relative}\``);
      await fs.promises.mkdir(resolved.absolute, { recursive: true });
      return { content: [{ type: 'text', text: `Created directory ${resolved.relative}` }] };
    },
  },
  {
    name: 'delete_directory',
    definition: {
      name: 'delete_directory',
      description: 'Delete a directory tree. High-risk approval; .git is blocked.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative directory path' },
        },
        required: ['path'],
      },
    },
    handler: async (args: any) => {
      const resolved = await resolveWorkspacePath(args.path, { mustExist: true });
      if (hasGitDeletionRisk(resolved.absolute)) {
        throw new PathSecurityError('.git directory deletion is blocked');
      }
      if (resolved.absolute === resolved.workspaceRoot) {
        throw new PathSecurityError('Deleting the workspace root itself is not allowed');
      }
      await confirmDestructive('DELETE directory tree', `\`${resolved.relative}\` (cannot be undone)`);
      await fs.promises.rm(resolved.absolute, { recursive: true, force: true });
      return { content: [{ type: 'text', text: `Deleted directory ${resolved.relative}` }] };
    },
  },
];