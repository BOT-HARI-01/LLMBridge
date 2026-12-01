import * as vscode from 'vscode';
import { spawn, ChildProcess } from 'child_process';

export interface ToolDefinition {
  name: string;
  definition: any;
  handler: (args: any) => Promise<any>;
}

interface ProcessHandle {
  id: number;
  process: ChildProcess;
  stdoutChunks: Buffer[];
  stderrChunks: Buffer[];
}

const processes = new Map<number, ProcessHandle>();
let nextProcessId = 1;

export const processTools: ToolDefinition[] = [
  {
    name: 'start_process',
    definition: {
      name: 'start_process',
      description: 'Start a long-running managed process.',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Command to run' },
          args: { type: 'array', items: { type: 'string' }, description: 'Command arguments', default: [] },
          cwd: { type: 'string', description: 'Workspace-relative working directory' },
        },
        required: ['command'],
        additionalProperties: false,
      },
    },
    handler: async (args: any) => {
      const { command, args: cmdArgs = [], cwd } = args;
      if (!command) throw new Error('command is required');

      const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
      if (workspaceFolders.length === 0) throw new Error('No workspace folder open');

      const workDir = cwd ? vscode.Uri.joinPath(workspaceFolders[0].uri, cwd).fsPath : workspaceFolders[0].uri.fsPath;

      const child = spawn(command, cmdArgs, { cwd: workDir });
      const id = nextProcessId++;

      const handle: ProcessHandle = { id, process: child, stdoutChunks: [], stderrChunks: [] };

      child.stdout.on('data', (chunk: Buffer) => handle.stdoutChunks.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => handle.stderrChunks.push(chunk));
      child.on('close', () => processes.delete(id));

      processes.set(id, handle);

      return { content: [{ type: 'text', text: `Process started with id ${id}` }] };
    },
  },
  {
    name: 'read_process_output',
    definition: {
      name: 'read_process_output',
      description: 'Read stdout/stderr from a managed process.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'integer', description: 'Process id' },
        },
        required: ['id'],
        additionalProperties: false,
      },
    },
    handler: async (args: any) => {
      const { id } = args;
      if (!id) throw new Error('id is required');
      const handle = processes.get(id);
      if (!handle) throw new Error(`Process ${id} not found`);
      const stdout = Buffer.concat(handle.stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(handle.stderrChunks).toString('utf8');
      return { content: [{ type: 'text', text: `STDOUT:\n${stdout}\nSTDERR:\n${stderr}` }] };
    },
  },
  {
    name: 'send_process_input',
    definition: {
      name: 'send_process_input',
      description: 'Write to process stdin when supported.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'integer', description: 'Process id' },
          input: { type: 'string', description: 'Input to send to stdin' },
        },
        required: ['id', 'input'],
        additionalProperties: false,
      },
    },
    handler: async (args: any) => {
      const { id, input } = args;
      if (!id) throw new Error('id is required');
      if (input === undefined) throw new Error('input is required');
      const handle = processes.get(id);
      if (!handle) throw new Error(`Process ${id} not found`);
      if (!handle.process.stdin) throw new Error('Process does not support stdin');
      handle.process.stdin.write(input);
      return { content: [{ type: 'text', text: 'Input sent' }] };
    },
  },
  {
    name: 'stop_process',
    definition: {
      name: 'stop_process',
      description: 'Graceful stop (optional force).',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'integer', description: 'Process id' },
          force: { type: 'boolean', description: 'Force kill', default: false },
        },
        required: ['id'],
        additionalProperties: false,
      },
    },
    handler: async (args: any) => {
      const { id, force = false } = args;
      if (!id) throw new Error('id is required');
      const handle = processes.get(id);
      if (!handle) throw new Error(`Process ${id} not found`);
      if (force) {
        handle.process.kill('SIGKILL');
      } else {
        handle.process.kill('SIGTERM');
      }
      return { content: [{ type: 'text', text: `Process ${id} stopped` }] };
    },
  },
  {
    name: 'list_processes',
    definition: {
      name: 'list_processes',
      description: 'List LLMBridge-managed processes only.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    handler: async () => {
      const list = Array.from(processes.entries()).map(([id]) => `Process ${id}`);
      return { content: [{ type: 'text', text: list.join('\n') || 'No managed processes' }] };
    },
  },
  {
    name: 'read_terminal',
    definition: {
      name: 'read_terminal',
      description: 'Recent output from managed processes.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'integer', description: 'Process id' },
        },
        additionalProperties: false,
      },
    },
    handler: async (args: any) => {
      const { id } = args ?? {};
      if (!id) throw new Error('id is required');
      const handle = processes.get(id);
      if (!handle) throw new Error(`Process ${id} not found`);
      const stdout = Buffer.concat(handle.stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(handle.stderrChunks).toString('utf8');
      return { content: [{ type: 'text', text: `STDOUT:\n${stdout}\nSTDERR:\n${stderr}` }] };
    },
  },
];
