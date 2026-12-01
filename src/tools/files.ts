import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { ToolDefinition } from './types';
import { isSensitivePath } from '../security/sensitivePathDetector';
import { resolveWorkspacePath, PathSecurityError, hasGitDeletionRisk } from '../security/pathResolver';
import { boundAndRedact } from '../security/outputRedactor';

function maxFileSize(setting: string): number {
  return vscode.workspace.getConfiguration('llmbridge').get<number>(setting, 5 * 1024 * 1024);
}

async function confirmSensitiveRead(target: string): Promise<void> {
  if (!isSensitivePath(target)) return;
  const choice = await vscode.window.showWarningMessage(
    `'${path.basename(target)}' is a sensitive file. Allow this AI access?`,
    { modal: true },
    'Allow'
  );
  if (choice !== 'Allow') {
    throw new PathSecurityError('Access blocked by user');
  }
}

async function confirmDestructive(action: string, detail: string): Promise<void> {
  const choice = await vscode.window.showWarningMessage(
    `LLMBridge wants to ${action}: ${detail}. Allow?`,
    { modal: true },
    'Allow'
  );
  if (choice !== 'Allow') {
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

      // Scope must stay inside the workspace
      let searchRoot: string;
      if (args.path) {
        const scoped = await resolveWorkspacePath(args.path, { mustExist: true });
        // Explicitly scoping a search to a sensitive path requires approval,
        // otherwise the whole-repo sensitive-path exclusion could be bypassed.
        if (isSensitivePath(scoped.absolute)) {
          await confirmSensitiveRead(scoped.absolute);
        }
        searchRoot = scoped.absolute;
      } else {
        const folders = vscode.workspace.workspaceFolders ?? [];
        if (folders.length === 0) throw new Error('No workspace folder open');
        // First folder only for whole-repo search (matches single-root expectation)
        searchRoot = folders[0].uri.fsPath;
      }

      const matches: string[] = [];
      const MAX_MATCHES = 200;
      const MAX_FILE_BYTES = 5 * 1024 * 1024; // skip very large files

      const walk = async (dir: string): Promise<void> => {
        if (matches.length >= MAX_MATCHES) return;
        let entries: fs.Dirent[];
        try {
          entries = await fs.promises.readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          if (matches.length >= MAX_MATCHES) return;
          if (entry.name === '.git' || entry.name === 'node_modules') continue;
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            await walk(full);
          } else if (entry.isFile()) {
            if (isSensitivePath(full)) continue; // excluded from whole-repo search
            const stat = await fs.promises.stat(full).catch(() => null);
            if (!stat || stat.size > MAX_FILE_BYTES) continue;
            try {
              const content = await fs.promises.readFile(full, 'utf8');
              if (content.includes(query)) {
                const lines = content.split('\n');
                for (let i = 0; i < lines.length && matches.length < MAX_MATCHES; i++) {
                  if (lines[i].includes(query)) {
                    matches.push(`${path.relative(searchRoot, full)}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
                  }
                }
              }
            } catch {
              // unreadable/binary file — skip
            }
          }
        }
      };

      const stat = await fs.promises.stat(searchRoot);
      if (stat.isFile()) {
        // Scoped to a single file — still respect the file-size limit
        if (stat.size > MAX_FILE_BYTES) {
          return { content: [{ type: 'text', text: `File exceeds ${MAX_FILE_BYTES} byte scan limit` }] };
        }
        const content = await fs.promises.readFile(searchRoot, 'utf8');
        const lines = content.split('\n');
        for (let i = 0; i < lines.length && matches.length < MAX_MATCHES; i++) {
          if (lines[i].includes(query)) {
            matches.push(`${path.basename(searchRoot)}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
          }
        }
      } else {
        await walk(searchRoot);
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