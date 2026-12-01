import * as vscode from 'vscode';
import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';
import { ToolDefinition } from './types';
import { detectedPorts } from './processes';

function detectProjectType(root: string | undefined): string {
  if (!root) return 'unknown';
  if (fs.existsSync(`${root}/package.json`)) return 'node/npm';
  if (fs.existsSync(`${root}/pyproject.toml`) || fs.existsSync(`${root}/requirements.txt`) || fs.existsSync(`${root}/setup.py`)) return 'python';
  if (fs.existsSync(`${root}/go.mod`)) return 'go';
  if (fs.existsSync(`${root}/Cargo.toml`)) return 'rust';
  if (fs.existsSync(`${root}/pom.xml`) || fs.existsSync(`${root}/build.gradle`)) return 'java';
  if (fs.existsSync(`${root}/.git`)) return 'git repository (no known build system)';
  return 'unknown';
}

export const workspaceTools: ToolDefinition[] = [
  {
    name: 'get_workspace_info',
    definition: {
      name: 'get_workspace_info',
      description: 'Workspace folders, detected project type, git summary.',
      inputSchema: { type: 'object', properties: {} },
    },
    handler: async () => {
      const folders = vscode.workspace.workspaceFolders ?? [];
      if (folders.length === 0) {
        return { content: [{ type: 'text', text: 'No workspace folder open' }] };
      }
      const lines = [`Workspace folders: ${folders.length}`];
      for (const f of folders) {
        lines.push(`  - ${f.uri.fsPath}`);
      }
      lines.push(`Detected project type: ${detectProjectType(folders[0].uri.fsPath)}`);
      const gitDir = path.join(folders[0].uri.fsPath, '.git');
      lines.push(`Git repository: ${fs.existsSync(gitDir) ? 'yes' : 'no'}`);
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    },
  },
  {
    name: 'get_active_editor',
    definition: {
      name: 'get_active_editor',
      description: 'Active file, language, selection, cursor (workspace files only).',
      inputSchema: { type: 'object', properties: {} },
    },
    handler: async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        return { content: [{ type: 'text', text: 'No active editor' }] };
      }
      const { document, selection } = editor;
      const lines = [
        `File: ${vscode.workspace.asRelativePath(document.uri)}`,
        `Language: ${document.languageId}`,
        `Selection: line ${selection.start.line + 1}, col ${selection.start.character + 1} → line ${selection.end.line + 1}, col ${selection.end.character + 1}`,
        `Cursor: line ${selection.active.line + 1}, col ${selection.active.character + 1}`,
        `Dirty: ${document.isDirty}`,
      ];
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    },
  },
  {
    name: 'get_environment',
    definition: {
      name: 'get_environment',
      description: 'Safe metadata (OS, Node version, VS Code version) — never env var values.',
      inputSchema: { type: 'object', properties: {} },
    },
    handler: async () => {
      const lines = [
        `Platform: ${os.platform()} ${os.arch()} (${os.release()})`,
        `Node version: ${process.version}`,
        `VS Code version: ${vscode.version}`,
        `Remote: ${vscode.env.remoteName ?? 'local'}`,
      ];
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    },
  },
  {
    name: 'list_local_servers',
    definition: {
      name: 'list_local_servers',
      description: 'Local dev server ports inferred from managed process output (no wide port scan).',
      inputSchema: { type: 'object', properties: {} },
    },
    handler: async () => {
      const detected = detectedPorts().filter((p) => p.ports.length > 0);
      if (detected.length === 0) {
        return {
          content: [{
            type: 'text',
            text: 'No local servers detected. Start a dev server with start_process (e.g. npm run dev) so LLMBridge can infer its port from its output.',
          }],
        };
      }
      const lines: string[] = [];
      for (const p of detected) {
        lines.push(`Process ${p.id} (${p.command}):`);
        for (const port of p.ports) {
          lines.push(`  http://localhost:${port}`);
        }
      }
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    },
  },
];