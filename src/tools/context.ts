import * as vscode from 'vscode';
import { ToolDefinition } from './types';
import { boundAndRedact } from '../security/outputRedactor';

const MAX_CONTEXT = 64 * 1024; // 64 KiB of project notes

/**
 * Per-workspace project context store.
 * Initialized from extension.ts activate() with the ExtensionContext so notes
 * live in workspaceState (agent-independent, per-project) — not in global settings.
 */
class ProjectContextStore {
  private context: vscode.ExtensionContext | null = null;

  init(context: vscode.ExtensionContext): void {
    this.context = context;
  }

  private key(): string {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
    return `projectContext:${root}`;
  }

  get(): string {
    if (!this.context) return '';
    return String(this.context.workspaceState.get(this.key(), '') ?? '');
  }

  async set(value: string): Promise<void> {
    if (!this.context) throw new Error('Project context storage is not initialized');
    await this.context.workspaceState.update(this.key(), value);
  }
}

export const projectContextStore = new ProjectContextStore();

export const contextTools: ToolDefinition[] = [
  {
    name: 'get_project_context',
    definition: {
      name: 'get_project_context',
      description: 'Load agent-independent project notes stored by LLMBridge for this workspace.',
      inputSchema: { type: 'object', properties: {} },
    },
    handler: async () => {
      const context = projectContextStore.get();
      const bounded = boundAndRedact(context, MAX_CONTEXT);
      return { content: [{ type: 'text', text: context ? bounded.text : '(no project context saved)' }] };
    },
  },
  {
    name: 'update_project_context',
    definition: {
      name: 'update_project_context',
      description: 'Update project summary, tasks, todos, conventions, etc. (stored per-workspace).',
      inputSchema: {
        type: 'object',
        properties: {
          context: { type: 'string', description: 'Project context text to save' },
        },
        required: ['context'],
      },
    },
    handler: async (args: any) => {
      if (args.context === undefined || args.context === null) throw new Error('context is required');
      const value = String(args.context);
      if (Buffer.byteLength(value, 'utf8') > MAX_CONTEXT) {
        throw new Error(`Context exceeds max size of ${MAX_CONTEXT} bytes`);
      }
      await projectContextStore.set(value);
      return { content: [{ type: 'text', text: `Project context updated (${value.length} chars)` }] };
    },
  },
];