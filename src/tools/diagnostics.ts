import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { ToolDefinition } from './types';
import { resolveWorkspacePath } from '../security/pathResolver';
import { boundAndRedact } from '../security/outputRedactor';
import { requireApproval } from '../security/approvalPolicy';

const MAX_DIAGNOSTICS = 200;

function rootPath(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

function detectTestCommand(root: string): string {
  if (fs.existsSync(`${root}/package.json`)) return 'npm test';
  if (fs.existsSync(`${root}/pyproject.toml`) || fs.existsSync(`${root}/requirements.txt`) || fs.existsSync(`${root}/setup.py`)) return 'pytest';
  if (fs.existsSync(`${root}/go.mod`)) return 'go test ./...';
  if (fs.existsSync(`${root}/Cargo.toml`)) return 'cargo test';
  return '';
}

export const diagnosticTools: ToolDefinition[] = [
  {
    name: 'get_diagnostics',
    definition: {
      name: 'get_diagnostics',
      description: 'VS Code language diagnostics (errors/warnings) for workspace files.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Optional workspace-relative file path' },
        },
      },
    },
    handler: async (args: any) => {
      // Collect (uri, diagnostic) pairs — URI comes from getDiagnostics' tuple
      const pairs: Array<[vscode.Uri, vscode.Diagnostic]> = [];

      if (args?.path) {
        // Confined to the workspace like every other path-taking tool
        const resolved = await resolveWorkspacePath(args.path, { mustExist: false });
        const uri = vscode.Uri.file(resolved.absolute);
        for (const d of vscode.languages.getDiagnostics(uri)) {
          pairs.push([uri, d]);
        }
      } else {
        // All workspace files only. Use path.relative (platform-aware) so it
        // works on Windows backslash paths and doesn't match sibling folders
        // like /x/proj2 when the root is /x/proj.
        const folders = vscode.workspace.workspaceFolders ?? [];
        if (folders.length === 0) throw new Error('No workspace folder open');
        const roots = folders.map((f) => f.uri.fsPath);
        const isInside = (p: string, root: string): boolean => {
          if (p === root) return true;
          const rel = path.relative(root, p);
          return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
        };
        for (const [uri, diags] of vscode.languages.getDiagnostics()) {
          const uriPath = uri.fsPath;
          if (roots.some((r) => isInside(uriPath, r))) {
            for (const d of diags) {
              pairs.push([uri, d]);
            }
          }
        }
      }

      if (pairs.length === 0) {
        return { content: [{ type: 'text', text: 'No diagnostics' }] };
      }

      // Sort by severity (errors first), then cap
      const scored = pairs
        .map(([uri, d]) => ({ uri, d, sev: d.severity ?? 3 }))
        .sort((a, b) => a.sev - b.sev)
        .slice(0, MAX_DIAGNOSTICS);

      const lines = scored.map(({ uri, d }) => {
        const severity = vscode.DiagnosticSeverity[d.severity] ?? 'Info';
        const source = d.source ? ` (${d.source})` : '';
        return `${vscode.workspace.asRelativePath(uri)} ${d.range.start.line + 1}:${d.range.start.character + 1} [${severity}]${source} ${d.message}`;
      });

      let text = lines.join('\n');
      if (pairs.length > MAX_DIAGNOSTICS) {
        text += `\n... and ${pairs.length - MAX_DIAGNOSTICS} more`;
      }

      const bounded = boundAndRedact(text, 1024 * 1024);
      return { content: [{ type: 'text', text: bounded.text }] };
    },
  },
  {
    name: 'run_tests',
    definition: {
      name: 'run_tests',
      description: 'Detect project type and run tests (npm/pytest/go/cargo; no auto-install).',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Optional explicit test command' },
        },
      },
    },
    handler: async (args: any) => {
      const root = rootPath();
      if (!root) throw new Error('No workspace folder open');

      const testCommand: string = args?.command || detectTestCommand(root);
      if (!testCommand) {
        throw new Error('Could not detect project type — pass an explicit test command');
      }

      // Approval — tests execute arbitrary shell commands
      const allowed = await requireApproval({
        action: 'run tests',
        detail: `\`${testCommand}\` in ${root}`,
        kind: 'destructive',
        confirmLabel: 'Run',
      });
      if (!allowed) {
        throw new Error('Test run blocked by user');
      }

      const timeoutMs = vscode.workspace.getConfiguration('llmbridge').get<number>('execution.defaultCommandTimeoutMs', 120000);

      const { exec } = await import('child_process');
      const { promisify } = await import('util');
      const execAsync = promisify(exec);

      try {
        const { stdout, stderr } = await execAsync(testCommand, {
          cwd: root,
          maxBuffer: 10 * 1024 * 1024,
          timeout: timeoutMs,
          shell: process.platform === 'win32' ? 'cmd.exe' : '/bin/bash',
        });
        const out = (stdout ?? '') + (stderr ? `\n--- STDERR ---\n${stderr}` : '');
        const bounded = boundAndRedact(out || '(no output)', 2 * 1024 * 1024);
        return { content: [{ type: 'text', text: bounded.text }] };
      } catch (err: any) {
        if (err.killed) {
          throw new Error(`Tests timed out after ${timeoutMs}ms`);
        }
        const out = `${err.stdout ?? ''}${err.stderr ? `\n--- STDERR ---\n${err.stderr}` : ''}`;
        const bounded = boundAndRedact(out || String(err.message ?? err), 2 * 1024 * 1024);
        return {
          content: [{ type: 'text', text: `\`${testCommand}\` failed (exit ${err.code ?? 'error'})\n${bounded.text}` }],
        };
      }
    },
  },
];