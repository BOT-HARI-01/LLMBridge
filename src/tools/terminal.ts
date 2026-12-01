import * as vscode from 'vscode';
import { exec } from 'child_process';
import { promisify } from 'util';

const execAsync = promisify(exec);

export interface ToolDefinition {
  name: string;
  definition: any;
  handler: (args: any) => Promise<any>;
}

const DEFAULT_TIMEOUT_MS = 120000;
const MAX_OUTPUT = 10 * 1024 * 1024; // 10 MiB

export const terminalTools: ToolDefinition[] = [
  {
    name: 'run_command',
    definition: {
      name: 'run_command',
      description: 'Run a finite shell command in the workspace with timeout and bounded output.',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to run' },
          timeoutMs: { type: 'integer', description: 'Timeout in milliseconds', default: DEFAULT_TIMEOUT_MS },
          cwd: { type: 'string', description: 'Workspace-relative working directory' },
        },
        required: ['command'],
        additionalProperties: false,
      },
    },
    handler: async (args: any) => {
      const { command, timeoutMs = DEFAULT_TIMEOUT_MS, cwd } = args;
      if (!command) throw new Error('command is required');

      const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
      if (workspaceFolders.length === 0) throw new Error('No workspace folder open');

      const workDir = cwd ? vscode.Uri.joinPath(workspaceFolders[0].uri, cwd).fsPath : workspaceFolders[0].uri.fsPath;

      try {
        const { stdout, stderr } = await execAsync(command, {
          cwd: workDir,
          timeout: timeoutMs,
          maxBuffer: MAX_OUTPUT,
        });
        const output = (stdout || '') + (stderr ? `\nSTDERR:\n${stderr}` : '');
        return { content: [{ type: 'text', text: output || '(no output)' }] };
      } catch (err: any) {
        const message = err instanceof Error ? err.message : String(err);
        if (err.killed) {
          throw new Error(`Command timed out after ${timeoutMs}ms`);
        }
        throw new Error(`Command failed: ${message}`);
      }
    },
  },
];
