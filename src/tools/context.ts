import * as vscode from 'vscode';

export interface ToolDefinition {
  name: string;
  definition: any;
  handler: (args: any) => Promise<any>;
}

const CONTEXT_KEY = 'llmbridge.project.context';

export const contextTools: ToolDefinition[] = [
  {
    name: 'get_project_context',
    definition: {
      name: 'get_project_context',
      description: 'Load agent-independent project notes stored by LLMBridge.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    handler: async () => {
      const context = vscode.workspace.getConfiguration().get<string>(CONTEXT_KEY, '');
      return { content: [{ type: 'text', text: context || '(no project context saved)' }] };
    },
  },
  {
    name: 'update_project_context',
    definition: {
      name: 'update_project_context',
      description: 'Update summary, tasks, todos, conventions, etc.',
      inputSchema: {
        type: 'object',
        properties: {
          context: { type: 'string', description: 'Project context text to save' },
        },
        required: ['context'],
        additionalProperties: false,
      },
    },
    handler: async (args: any) => {
      const { context } = args;
      if (context === undefined) throw new Error('context is required');
      await vscode.workspace.getConfiguration().update(CONTEXT_KEY, context, true);
      return { content: [{ type: 'text', text: 'Project context updated' }] };
    },
  },
];
