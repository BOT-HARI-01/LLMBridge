import * as vscode from 'vscode';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

export interface ToolDefinition {
  name: string;
  definition: any;
  handler: (args: any) => Promise<any>;
}

function rootPath(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

export const diagnosticTools: ToolDefinition[] = [
  {
    name: 'get_diagnostics',
    definition: {
      name: 'get_diagnostics',
      description: 'VS Code language diagnostics for workspace files.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Optional workspace-relative file path' },
        },
        additionalProperties: false,
      },
    },
    handler: async (args: any) => {
      const { path: filePath } = args ?? {};
      let diagnostics: vscode.Diagnostic[] = [];
      if (filePath) {
        const uri = vscode.Uri.joinPath(vscode.workspace.workspaceFolders![0].uri, filePath);
        diagnostics = vscode.languages.getDiagnostics(uri);
      } else {
        for (const diag of vscode.languages.getDiagnostics()) {
          diagnostics.push(...diag[1]);
        }
      }
      const text = diagnostics
        .map((d) => `${d.range.start.line + 1}:${d.range.start.character + 1} [${vscode.DiagnosticSeverity[d.severity]}] ${d.message}`)
        .join('\n');
      return { content: [{ type: 'text', text: text || 'No diagnostics' }] };
    },
  },
  {
    name: 'run_tests',
    definition: {
      name: 'run_tests',
      description: 'Detect project type and run tests (npm/pytest/go/cargo/etc.; no auto-install).',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Optional override test command' },
        },
        additionalProperties: false,
      },
    },
    handler: async (args: any) => {
      const root = rootPath();
      if (!root) throw new Error('No workspace folder open');

      let testCommand: string;
      if (args?.command) {
        testCommand = args.command;
      } else {
        // Auto-detect
        const fs = await import('fs');
        if (fs.existsSync(`${root}/package.json`)) {
          testCommand = 'npm test';
        } else if (fs.existsSync(`${root}/pyproject.toml`) || fs.existsSync(`${root}/requirements.txt`)) {
          testCommand = 'pytest';
        } else if (fs.existsSync(`${root}/go.mod`)) {
          testCommand = 'go test ./...';
        } else if (fs.existsSync(`${root}/Cargo.toml`)) {
          testCommand = 'cargo test';
        } else {
          throw new Error('Could not detect project type. Please provide a test command.');
        }
      }

      const { exec } = await import('child_process');
      const { promisify } = await import('util');
      const execAsync = promisify(exec);

      try {
        const { stdout, stderr } = await execAsync(testCommand, { cwd: root, maxBuffer: 10 * 1024 * 1024, timeout: 120000 });
        return { content: [{ type: 'text', text: (stdout || '') + (stderr ? `\nSTDERR:\n${stderr}` : '') }] };
      } catch (err: any) {
        const message = err instanceof Error ? err.message : String(err);
        if (err.killed) {
          throw new Error('Test command timed out');
        }
        throw new Error(`Tests failed: ${message}`);
      }
    },
  },
];
