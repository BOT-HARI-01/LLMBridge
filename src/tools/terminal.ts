import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { ToolDefinition } from './types';
import { resolveWorkspacePath } from '../security/pathResolver';
import { boundAndRedact } from '../security/outputRedactor';
import { requireApproval } from '../security/approvalPolicy';

const execFileAsync = promisify(execFile);

const MAX_OUTPUT = 10 * 1024 * 1024;

/**
 * Pick the command shell per platform.
 * Windows: cmd.exe with /d /s /c (no -c switch exists).
 * POSIX: $SHELL, then /bin/bash, then /bin/sh — some distros (NixOS, minimal
 * containers) have no /bin/bash, so a hard failure there is avoided.
 */
function shellCmd(): { command: string; args: (c: string) => string[] } {
  if (process.platform === 'win32') {
    return { command: process.env.COMSPEC || 'cmd.exe', args: (c) => ['/d', '/s', '/c', c] };
  }
  const candidates = [process.env.SHELL, '/bin/bash', '/bin/sh', '/usr/bin/bash'].filter(Boolean) as string[];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        return { command: candidate, args: (c: string) => ['-c', c] };
      }
    } catch {
      // existsSync can throw on exotic mounts — try the next candidate
    }
  }
  return { command: '/bin/sh', args: (c: string) => ['-c', c] };
}

function defaultTimeout(): number {
  return vscode.workspace.getConfiguration('llmbridge').get<number>('execution.defaultCommandTimeoutMs', 120000);
}

export const terminalTools: ToolDefinition[] = [
  {
    name: 'run_command',
    definition: {
      name: 'run_command',
      description: 'Run a shell command in the workspace with approval, timeout, and bounded output.',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to run' },
          timeoutMs: { type: 'integer', description: `Timeout in milliseconds (default: ${defaultTimeout()})` },
          cwd: { type: 'string', description: 'Workspace-relative working directory' },
        },
        required: ['command'],
      },
    },
    handler: async (args: any) => {
      const { command } = args;
      if (!command || typeof command !== 'string') throw new Error('command is required');

      const folders = vscode.workspace.workspaceFolders ?? [];
      if (folders.length === 0) throw new Error('No workspace folder open');

      // cwd must stay inside the workspace
      let workDir: string;
      if (args.cwd) {
        const scoped = await resolveWorkspacePath(args.cwd, { mustExist: true });
        workDir = scoped.absolute;
      } else {
        workDir = folders[0].uri.fsPath;
      }

      // Approval — blocks anonymous remote shell execution
      const allowed = await requireApproval({
        action: 'run a command',
        detail: `\`${command.length > 300 ? command.slice(0, 300) + '…' : command}\` in ${path.basename(workDir)}`,
        kind: 'destructive',
        confirmLabel: 'Run',
      });
      if (!allowed) {
        throw new Error('Command blocked by user');
      }

      const timeoutMs = Math.min(
        typeof args.timeoutMs === 'number' && args.timeoutMs > 0 ? args.timeoutMs : defaultTimeout(),
        600000 // hard cap 10 minutes
      );

      try {
        const shell = shellCmd();
        const { stdout, stderr } = await execFileAsync(
          shell.command,
          shell.args(command),
          { cwd: workDir, timeout: timeoutMs, maxBuffer: MAX_OUTPUT, windowsHide: true }
        );
        const out = (stdout ?? '') + (stderr ? `\n--- STDERR ---\n${stderr}` : '');
        const bounded = boundAndRedact(out || '(no output)');
        return { content: [{ type: 'text', text: bounded.text }] };
      } catch (err: any) {
        if (err.killed) {
          throw new Error(`Command timed out after ${timeoutMs}ms`);
        }
        if (err.code === 'ENOBUFS') {
          throw new Error(`Command output exceeded ${MAX_OUTPUT} bytes`);
        }
        // Non-zero exit: return combined output as content so the agent can see it
        const out = `${err.stdout ?? ''}${err.stderr ? `\n--- STDERR ---\n${err.stderr}` : ''}`;
        const bounded = boundAndRedact(out || String(err));
        return {
          content: [{ type: 'text', text: `Command exited with code ${err.code ?? 'error'}\n${bounded.text}` }],
        };
      }
    },
  },
];