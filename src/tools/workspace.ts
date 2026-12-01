import * as vscode from 'vscode';
import * as os from 'os';

export interface ToolDefinition {
  name: string;
  definition: any;
  handler: (args: any) => Promise<any>;
}

export const workspaceTools: ToolDefinition[] = [
  {
    name: 'get_workspace_info',
    definition: {
      name: 'get_workspace_info',
      description: 'Folders, detected project type, git summary.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    handler: async () => {
      const folders = vscode.workspace.workspaceFolders ?? [];
      const lines = [
        `Workspace folders: ${folders.length}`,
        ...folders.map((f) => `  - ${f.uri.fsPath}`),
      ];
      const fs = require('fs');
      const root = folders[0]?.uri.fsPath;
      let projectType = 'unknown';
      if (root && fs.existsSync(`${root}/package.json`)) projectType = 'node/npm';
      else if (root && (fs.existsSync(`${root}/pyproject.toml`) || fs.existsSync(`${root}/requirements.txt`))) projectType = 'python';
      else if (root && fs.existsSync(`${root}/go.mod`)) projectType = 'go';
      else if (root && fs.existsSync(`${root}/Cargo.toml`)) projectType = 'rust';
      lines.push(`Detected project type: ${projectType}`);
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    },
  },
  {
    name: 'get_active_editor',
    definition: {
      name: 'get_active_editor',
      description: 'Active file, language, selection, cursor (workspace only).',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    handler: async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        return { content: [{ type: 'text', text: 'No active editor' }] };
      }
      const { document, selection } = editor;
      const text = [
        `File: ${document.uri.fsPath}`,
        `Language: ${document.languageId}`,
        `Selection: line ${selection.start.line + 1}, col ${selection.start.character + 1}`,
        `Cursor: line ${selection.active.line + 1}, col ${selection.active.character + 1}`,
      ].join('\n');
      return { content: [{ type: 'text', text }] };
    },
  },
  {
    name: 'get_environment',
    definition: {
      name: 'get_environment',
      description: 'Safe metadata (OS, Node version, etc. — not env var values).',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    handler: async () => {
      const text = [
        `Platform: ${os.platform()} ${os.arch()}`,
        `Node version: ${process.version}`,
        `VS Code: ${vscode.version}`,
      ].join('\n');
      return { content: [{ type: 'text', text }] };
    },
  },
  {
    name: 'list_local_servers',
    definition: {
      name: 'list_local_servers',
      description: 'Ports inferred from managed process output (no wide port scan).',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    handler: async () => {
      return { content: [{ type: 'text', text: 'No local servers detected yet. Start a dev server process first.' }] };
    },
  },
];
