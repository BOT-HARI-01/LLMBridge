import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { isSensitivePath, redactSecrets } from '../security/sensitivePathDetector';

const MAX_READ_DEFAULT = 5 * 1024 * 1024; // 5 MiB

export interface ToolDefinition {
  name: string;
  definition: any;
  handler: (args: any) => Promise<any>;
}

function isUnderWorkspace(filePath: string, workspaceFolders: readonly vscode.WorkspaceFolder[]): boolean {
  const resolved = path.resolve(filePath);
  return workspaceFolders.some((wf) => {
    const root = path.resolve(wf.uri.fsPath);
    return resolved === root || resolved.startsWith(root + path.sep);
  });
}

function hasTraversal(filePath: string): boolean {
  return filePath.includes('..') || filePath.includes('\\..\\');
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
      const { path: filePath } = args;
      if (!filePath) throw new Error('path is required');

      const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
      if (workspaceFolders.length === 0) throw new Error('No workspace folder open');

      if (hasTraversal(filePath)) {
        throw new Error('Path traversal not allowed');
      }

      const resolved = path.resolve(filePath);
      if (!isUnderWorkspace(resolved, workspaceFolders)) {
        throw new Error('Path is outside the workspace');
      }

      if (isSensitivePath(resolved)) {
        const choice = await vscode.window.showWarningMessage(
          `'${filePath}' is a sensitive file. Read anyway?`,
          { modal: true },
          'Read'
        );
        if (choice !== 'Read') {
          throw new Error('Read blocked by user');
        }
      }

      const maxSize = vscode.workspace.getConfiguration('llmbridge').get<number>('maxReadFileSize', MAX_READ_DEFAULT);
      try {
        const content = await vscode.workspace.fs.readFile(vscode.Uri.file(resolved));
        let text = Buffer.from(content).toString('utf8');
        if (text.length > maxSize) {
          text = text.slice(0, maxSize) + '\n... [TRUNCATED]';
        }
        return { content: [{ type: 'text', text }] };
      } catch (err) {
        throw new Error(`Failed to read file: ${err}`);
      }
    },
  },
  {
    name: 'search_file',
    definition: {
      name: 'search_file',
      description: 'Search file contents in the workspace. Sensitive paths excluded from whole-repo search.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query' },
          path: { type: 'string', description: 'Optional workspace-relative path to scope search' },
        },
        required: ['query'],
      },
    },
    handler: async (args: any) => {
      const { query, path: scopePath } = args;
      if (!query) throw new Error('query is required');

      const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
      if (workspaceFolders.length === 0) throw new Error('No workspace folder open');

      const results: string[] = [];
      for (const wf of workspaceFolders) {
        const searchUri = scopePath ? vscode.Uri.file(path.resolve(wf.uri.fsPath, scopePath)) : wf.uri;
        try {
          const found = await vscode.workspace.findFiles(
            new vscode.RelativePattern(searchUri, '**/*'),
            null,
            50
          );
          for (const uri of found) {
            const fp = uri.fsPath;
            if (isSensitivePath(fp)) continue; // exclude sensitive paths from whole-repo search
            try {
              const content = await vscode.workspace.fs.readFile(uri);
              const text = Buffer.from(content).toString('utf8');
              if (text.includes(query)) {
                results.push(`${fp}: matched`);
              }
            } catch {
              // skip unreadable files
            }
          }
        } catch {
          // skip
        }
      }
      return { content: [{ type: 'text', text: results.join('\n') || 'No matches' }] };
    },
  },
  {
    name: 'write_file',
    definition: {
      name: 'write_file',
      description: 'Replace an existing file. Always prompts.',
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
      const { path: filePath, content } = args;
      if (!filePath) throw new Error('path is required');
      if (content === undefined) throw new Error('content is required');

      const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
      if (workspaceFolders.length === 0) throw new Error('No workspace folder open');

      if (hasTraversal(filePath)) {
        throw new Error('Path traversal not allowed');
      }

      const resolved = path.resolve(filePath);
      if (!isUnderWorkspace(resolved, workspaceFolders)) {
        throw new Error('Path is outside the workspace');
      }

      if (isSensitivePath(resolved)) {
        const choice = await vscode.window.showWarningMessage(
          `'${filePath}' is a sensitive file. Write anyway?`,
          { modal: true },
          'Write'
        );
        if (choice !== 'Write') {
          throw new Error('Write blocked by user');
        }
      }

      const maxSize = vscode.workspace.getConfiguration('llmbridge').get<number>('maxWriteFileSize', MAX_READ_DEFAULT);
      if (Buffer.byteLength(content) > maxSize) {
        throw new Error(`Content exceeds max size of ${maxSize} bytes`);
      }

      try {
        await vscode.workspace.fs.writeFile(vscode.Uri.file(resolved), Buffer.from(content));
        return { content: [{ type: 'text', text: `Wrote ${filePath}` }] };
      } catch (err) {
        throw new Error(`Failed to write file: ${err}`);
      }
    },
  },
  {
    name: 'create_file',
    definition: {
      name: 'create_file',
      description: 'Create a new file. Prompts.',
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
      const { path: filePath, content = '' } = args;
      if (!filePath) throw new Error('path is required');

      const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
      if (workspaceFolders.length === 0) throw new Error('No workspace folder open');

      if (hasTraversal(filePath)) {
        throw new Error('Path traversal not allowed');
      }

      const resolved = path.resolve(filePath);
      if (!isUnderWorkspace(resolved, workspaceFolders)) {
        throw new Error('Path is outside the workspace');
      }

      try {
        await vscode.workspace.fs.stat(vscode.Uri.file(resolved));
        throw new Error('File already exists');
      } catch {
        // file doesn't exist, proceed
      }

      const choice = await vscode.window.showWarningMessage(
        `Create new file '${filePath}'?`,
        { modal: true },
        'Create'
      );
      if (choice !== 'Create') {
        throw new Error('Create blocked by user');
      }

      try {
        await vscode.workspace.fs.writeFile(vscode.Uri.file(resolved), Buffer.from(content));
        return { content: [{ type: 'text', text: `Created ${filePath}` }] };
      } catch (err) {
        throw new Error(`Failed to create file: ${err}`);
      }
    },
  },
  {
    name: 'delete_file',
    definition: {
      name: 'delete_file',
      description: 'Delete a file. Prompts.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative file path' },
        },
        required: ['path'],
      },
    },
    handler: async (args: any) => {
      const { path: filePath } = args;
      if (!filePath) throw new Error('path is required');

      const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
      if (workspaceFolders.length === 0) throw new Error('No workspace folder open');

      if (hasTraversal(filePath)) {
        throw new Error('Path traversal not allowed');
      }

      const resolved = path.resolve(filePath);
      if (!isUnderWorkspace(resolved, workspaceFolders)) {
        throw new Error('Path is outside the workspace');
      }

      const choice = await vscode.window.showWarningMessage(
        `Delete file '${filePath}'?`,
        { modal: true },
        'Delete'
      );
      if (choice !== 'Delete') {
        throw new Error('Delete blocked by user');
      }

      try {
        await vscode.workspace.fs.delete(vscode.Uri.file(resolved));
        return { content: [{ type: 'text', text: `Deleted ${filePath}` }] };
      } catch (err) {
        throw new Error(`Failed to delete file: ${err}`);
      }
    },
  },
  {
    name: 'create_directory',
    definition: {
      name: 'create_directory',
      description: 'Create a directory. Prompts.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative directory path' },
        },
        required: ['path'],
      },
    },
    handler: async (args: any) => {
      const { path: dirPath } = args;
      if (!dirPath) throw new Error('path is required');

      const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
      if (workspaceFolders.length === 0) throw new Error('No workspace folder open');

      if (hasTraversal(dirPath)) {
        throw new Error('Path traversal not allowed');
      }

      const resolved = path.resolve(dirPath);
      if (!isUnderWorkspace(resolved, workspaceFolders)) {
        throw new Error('Path is outside the workspace');
      }

      const choice = await vscode.window.showWarningMessage(
        `Create directory '${dirPath}'?`,
        { modal: true },
        'Create'
      );
      if (choice !== 'Create') {
        throw new Error('Create blocked by user');
      }

      try {
        await vscode.workspace.fs.createDirectory(vscode.Uri.file(resolved));
        return { content: [{ type: 'text', text: `Created directory ${dirPath}` }] };
      } catch (err) {
        throw new Error(`Failed to create directory: ${err}`);
      }
    },
  },
  {
    name: 'delete_directory',
    definition: {
      name: 'delete_directory',
      description: 'Delete a directory tree. High-risk prompt; .git blocked.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative directory path' },
        },
        required: ['path'],
      },
    },
    handler: async (args: any) => {
      const { path: dirPath } = args;
      if (!dirPath) throw new Error('path is required');

      const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
      if (workspaceFolders.length === 0) throw new Error('No workspace folder open');

      if (hasTraversal(dirPath)) {
        throw new Error('Path traversal not allowed');
      }

      const resolved = path.resolve(dirPath);
      if (!isUnderWorkspace(resolved, workspaceFolders)) {
        throw new Error('Path is outside the workspace');
      }

      // Block .git
      if (path.basename(resolved) === '.git' || resolved.endsWith(path.sep + '.git')) {
        throw new Error('.git directory deletion is blocked');
      }

      const choice = await vscode.window.showWarningMessage(
        `DELETE directory tree '${dirPath}'? This cannot be undone.`,
        { modal: true },
        'Delete'
      );
      if (choice !== 'Delete') {
        throw new Error('Delete blocked by user');
      }

      try {
        await vscode.workspace.fs.delete(vscode.Uri.file(resolved), { recursive: true });
        return { content: [{ type: 'text', text: `Deleted directory ${dirPath}` }] };
      } catch (err) {
        throw new Error(`Failed to delete directory: ${err}`);
      }
    },
  },
];
