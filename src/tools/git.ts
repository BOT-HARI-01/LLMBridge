import * as vscode from 'vscode';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

export interface ToolDefinition {
  name: string;
  definition: any;
  handler: (args: any) => Promise<any>;
}

const workspaceFolders = (): readonly vscode.WorkspaceFolder[] => vscode.workspace.workspaceFolders ?? [];

function rootPath(): string | undefined {
  return workspaceFolders()[0]?.uri.fsPath;
}

export const gitTools: ToolDefinition[] = [
  {
    name: 'git_status',
    definition: {
      name: 'git_status',
      description: 'Porcelain-style git status summary.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    handler: async () => {
      const root = rootPath();
      if (!root) throw new Error('No workspace folder open');
      try {
        const { stdout } = await execFileAsync('git', ['status', '--porcelain'], { cwd: root, maxBuffer: 10 * 1024 * 1024 });
        return { content: [{ type: 'text', text: stdout || 'Clean working tree' }] };
      } catch (err) {
        throw new Error(`git status failed: ${err}`);
      }
    },
  },
  {
    name: 'git_branch',
    definition: {
      name: 'git_branch',
      description: 'Current branch and upstream.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    handler: async () => {
      const root = rootPath();
      if (!root) throw new Error('No workspace folder open');
      try {
        const { stdout } = await execFileAsync('git', ['branch', '--show-current'], { cwd: root });
        const branch = stdout.trim() || 'HEAD';
        let upstream = '';
        try {
          const { stdout: up } = await execFileAsync('git', ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], { cwd: root });
          upstream = ` (upstream: ${up.trim()})`;
        } catch {
          // no upstream configured
        }
        return { content: [{ type: 'text', text: `Current branch: ${branch}${upstream}` }] };
      } catch (err) {
        throw new Error(`git branch failed: ${err}`);
      }
    },
  },
  {
    name: 'git_diff',
    definition: {
      name: 'git_diff',
      description: 'Bounded diff; sensitive paths need read approval.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Optional file path to diff' },
        },
        additionalProperties: false,
      },
    },
    handler: async (args: any) => {
      const root = rootPath();
      if (!root) throw new Error('No workspace folder open');
      const { path: filePath } = args ?? {};
      const cmdArgs = filePath ? ['diff', '--', filePath] : ['diff'];
      try {
        const { stdout } = await execFileAsync('git', cmdArgs, { cwd: root, maxBuffer: 2 * 1024 * 1024 });
        return { content: [{ type: 'text', text: stdout || 'No changes' }] };
      } catch (err) {
        throw new Error(`git diff failed: ${err}`);
      }
    },
  },
  {
    name: 'git_log',
    definition: {
      name: 'git_log',
      description: 'Recent commits (oneline).',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'integer', description: 'Max commits to show', default: 10 },
        },
        additionalProperties: false,
      },
    },
    handler: async (args: any) => {
      const root = rootPath();
      if (!root) throw new Error('No workspace folder open');
      const limit = (args?.limit ?? 10) as number;
      try {
        const { stdout } = await execFileAsync('git', ['log', '--oneline', `-${limit}`], { cwd: root });
        return { content: [{ type: 'text', text: stdout || 'No commits' }] };
      } catch (err) {
        throw new Error(`git log failed: ${err}`);
      }
    },
  },
  {
    name: 'git_show',
    definition: {
      name: 'git_show',
      description: 'Show a revision (default HEAD).',
      inputSchema: {
        type: 'object',
        properties: {
          revision: { type: 'string', description: 'Revision to show', default: 'HEAD' },
        },
        additionalProperties: false,
      },
    },
    handler: async (args: any) => {
      const root = rootPath();
      if (!root) throw new Error('No workspace folder open');
      const revision = (args?.revision ?? 'HEAD') as string;
      try {
        const { stdout } = await execFileAsync('git', ['show', revision], { cwd: root, maxBuffer: 2 * 1024 * 1024 });
        return { content: [{ type: 'text', text: stdout }] };
      } catch (err) {
        throw new Error(`git show failed: ${err}`);
      }
    },
  },
  {
    name: 'git_staged_diff',
    definition: {
      name: 'git_staged_diff',
      description: 'Diff of staged changes.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    handler: async () => {
      const root = rootPath();
      if (!root) throw new Error('No workspace folder open');
      try {
        const { stdout } = await execFileAsync('git', ['diff', '--cached'], { cwd: root, maxBuffer: 2 * 1024 * 1024 });
        return { content: [{ type: 'text', text: stdout || 'No staged changes' }] };
      } catch (err) {
        throw new Error(`git staged diff failed: ${err}`);
      }
    },
  },
];
