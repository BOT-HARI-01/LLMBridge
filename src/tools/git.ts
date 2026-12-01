import * as vscode from 'vscode';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import { ToolDefinition } from './types';
import { isSensitivePath } from '../security/sensitivePathDetector';
import { resolveWorkspacePath, PathSecurityError } from '../security/pathResolver';
import { boundAndRedact } from '../security/outputRedactor';
import { requireApproval } from '../security/approvalPolicy';

const execFileAsync = promisify(execFile);

const MAX_GIT_OUTPUT = 2 * 1024 * 1024;

function rootPath(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

function requireGitRepo(root: string | undefined): string {
  if (!root) throw new Error('No workspace folder open');
  if (!fs.existsSync(path.join(root, '.git'))) {
    throw new Error('Not a git repository');
  }
  return root;
}

async function runGit(root: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd: root,
      maxBuffer: MAX_GIT_OUTPUT,
      timeout: 30000,
      windowsHide: true,
    });
    return stdout;
  } catch (err: any) {
    if (err.code === 'ENOBUFS') {
      throw new Error(`git output exceeded ${MAX_GIT_OUTPUT} bytes`);
    }
    throw new Error(`git ${args[0]} failed: ${err.stderr || err.message}`);
  }
}

/** Diff-bearing commands touching a specific file need sensitive-path approval */
async function guardSensitiveGitPath(root: string, relPath: string | undefined): Promise<void> {
  if (!relPath) return;
  const resolved = await resolveWorkspacePath(relPath);
  if (isSensitivePath(resolved.absolute)) {
    const allowed = await requireApproval({
      action: 'view the diff of a sensitive file',
      detail: `\`${resolved.relative}\``,
      kind: 'read',
    });
    if (!allowed) {
      throw new PathSecurityError('Access blocked by user');
    }
  }
}

/** For a whole-revision show: detect sensitive files in the revision, then ask once */
async function guardSensitiveRevision(root: string, revision: string): Promise<void> {
  let files: string;
  try {
    files = await runGit(root, ['show', '--name-only', '--format=', revision]);
  } catch {
    return; // the main git show will surface a proper error
  }
  const touched = files.split('\n').map((f) => f.trim()).filter(Boolean);
  const sensitive = touched.filter((f) => isSensitivePath(f));
  if (sensitive.length === 0) return;
  const allowed = await requireApproval({
    action: `show revision ${revision}`,
    detail: `touches sensitive files: ${sensitive.slice(0, 5).join(', ')}${sensitive.length > 5 ? ', …' : ''}`,
    kind: 'read',
  });
  if (!allowed) {
    throw new PathSecurityError('Access blocked by user');
  }
}

export const gitTools: ToolDefinition[] = [
  {
    name: 'git_status',
    definition: {
      name: 'git_status',
      description: 'Porcelain-style git status summary.',
      inputSchema: { type: 'object', properties: {} },
    },
    handler: async () => {
      const root = requireGitRepo(rootPath());
      const stdout = await runGit(root, ['status', '--porcelain']);
      const bounded = boundAndRedact(stdout || 'Clean working tree', MAX_GIT_OUTPUT);
      return { content: [{ type: 'text', text: bounded.text }] };
    },
  },
  {
    name: 'git_branch',
    definition: {
      name: 'git_branch',
      description: 'Current branch and upstream (if configured).',
      inputSchema: { type: 'object', properties: {} },
    },
    handler: async () => {
      const root = requireGitRepo(rootPath());
      const branch = (await runGit(root, ['branch', '--show-current'])).trim() || 'HEAD (detached)';
      let upstream = '';
      try {
        upstream = (await runGit(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])).trim();
      } catch {
        // no upstream configured
      }
      return {
        content: [{
          type: 'text',
          text: upstream ? `Current branch: ${branch} (upstream: ${upstream})` : `Current branch: ${branch} (no upstream)`,
        }],
      };
    },
  },
  {
    name: 'git_diff',
    definition: {
      name: 'git_diff',
      description: 'Bounded working-tree diff. Sensitive paths need read approval.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Optional workspace-relative file path' },
        },
      },
    },
    handler: async (args: any) => {
      const root = requireGitRepo(rootPath());
      const relPath: string | undefined = args?.path;
      if (relPath) await guardSensitiveGitPath(root, relPath);
      const stdout = await runGit(root, relPath ? ['diff', '--', relPath] : ['diff']);
      const bounded = boundAndRedact(stdout || 'No changes', MAX_GIT_OUTPUT);
      return { content: [{ type: 'text', text: bounded.text }] };
    },
  },
  {
    name: 'git_log',
    definition: {
      name: 'git_log',
      description: 'Recent commits (oneline format).',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'integer', description: 'Max commits to show', default: 10 },
        },
      },
    },
    handler: async (args: any) => {
      const root = requireGitRepo(rootPath());
      const limit = typeof args?.limit === 'number' && args.limit > 0 ? Math.min(args.limit, 100) : 10;
      const stdout = await runGit(root, ['log', '--oneline', `-${limit}`]);
      // Redact: commit messages can contain pasted secrets
      const bounded = boundAndRedact(stdout || 'No commits', MAX_GIT_OUTPUT);
      return { content: [{ type: 'text', text: bounded.text }] };
    },
  },
  {
    name: 'git_show',
    definition: {
      name: 'git_show',
      description: 'Show a revision (default HEAD). Sensitive files in the diff need approval.',
      inputSchema: {
        type: 'object',
        properties: {
          revision: { type: 'string', description: 'Revision to show', default: 'HEAD' },
        },
      },
    },
    handler: async (args: any) => {
      const root = requireGitRepo(rootPath());
      const revision = (args?.revision ?? 'HEAD') as string;
      if (!/^[A-Za-z0-9._/^~{}\]:@-]+$/.test(revision)) {
        throw new Error('Invalid revision format');
      }
      await guardSensitiveRevision(root, revision);
      const stdout = await runGit(root, ['show', revision]);
      const bounded = boundAndRedact(stdout, MAX_GIT_OUTPUT);
      return { content: [{ type: 'text', text: bounded.text }] };
    },
  },
  {
    name: 'git_staged_diff',
    definition: {
      name: 'git_staged_diff',
      description: 'Diff of staged changes.',
      inputSchema: { type: 'object', properties: {} },
    },
    handler: async () => {
      const root = requireGitRepo(rootPath());
      const stdout = await runGit(root, ['diff', '--cached']);
      const bounded = boundAndRedact(stdout || 'No staged changes', MAX_GIT_OUTPUT);
      return { content: [{ type: 'text', text: bounded.text }] };
    },
  },
];