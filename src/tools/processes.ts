import * as vscode from 'vscode';
import { spawn, ChildProcess } from 'child_process';
import * as path from 'path';
import { ToolDefinition } from './types';
import { resolveWorkspacePath } from '../security/pathResolver';
import { boundAndRedact } from '../security/outputRedactor';
import { requireApproval } from '../security/approvalPolicy';

interface ProcessHandle {
  id: number;
  process: ChildProcess;
  command: string;
  startedAt: Date;
  /** Ring buffer of recent stdout/stderr chunks */
  stdout: string[];
  stderr: string[];
  exited: boolean;
}

const processes = new Map<number, ProcessHandle>();
let nextProcessId = 1;
const MAX_PROCESSES = 10;
const MAX_BUFFER_CHUNKS = 200;
const MAX_CHUNK_CHARS = 64 * 1024;

function appendChunk(buffer: string[], chunk: string): void {
  buffer.push(chunk.slice(0, MAX_CHUNK_CHARS));
  if (buffer.length > MAX_BUFFER_CHUNKS) {
    buffer.splice(0, buffer.length - MAX_BUFFER_CHUNKS);
  }
}

function combinedOutput(handle: ProcessHandle): string {
  return [
    '--- STDOUT ---',
    handle.stdout.join(''),
    '--- STDERR ---',
    handle.stderr.join(''),
  ].join('\n');
}

/** Parse localhost ports mentioned in a process's output so far */
function portsFromOutput(handle: ProcessHandle): number[] {
  const ports = new Set<number>();
  const text = handle.stdout.join('') + handle.stderr.join('');
  const patterns = [
    /(?:listening|listening at|server (?:running|started|listening)(?: at)?|started (?:server )?on|on)\s+(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::\]|::):(\d{2,5})/gi,
    /(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::\]):(\d{2,5})/g,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const port = parseInt(m[1], 10);
      if (port >= 1 && port <= 65535) ports.add(port);
    }
  }
  return [...ports];
}

export const processTools: ToolDefinition[] = [
  {
    name: 'start_process',
    definition: {
      name: 'start_process',
      description: 'Start a long-running managed process (prompted, bounded output, max 10 concurrent).',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Executable to run' },
          args: { type: 'array', items: { type: 'string' }, description: 'Command arguments' },
          cwd: { type: 'string', description: 'Workspace-relative working directory' },
        },
        required: ['command'],
      },
    },
    handler: async (args: any) => {
      const { command } = args;
      if (!command || typeof command !== 'string') throw new Error('command is required');
      const cmdArgs: string[] = Array.isArray(args.args) ? args.args.map(String) : [];

      const folders = vscode.workspace.workspaceFolders ?? [];
      if (folders.length === 0) throw new Error('No workspace folder open');

      let workDir: string;
      if (args.cwd) {
        const scoped = await resolveWorkspacePath(args.cwd, { mustExist: true });
        workDir = scoped.absolute;
      } else {
        workDir = folders[0].uri.fsPath;
      }

      if (processes.size >= MAX_PROCESSES) {
        throw new Error(`Too many managed processes (max ${MAX_PROCESSES}). Stop one first.`);
      }

      const allowed = await requireApproval({
        action: 'start a long-running process',
        detail: `\`${command}${cmdArgs.length ? ' ' + cmdArgs.join(' ') : ''}\` in ${path.basename(workDir)}`,
        kind: 'destructive',
        confirmLabel: 'Start',
      });
      if (!allowed) {
        throw new Error('Process start blocked by user');
      }

      const child = spawn(command, cmdArgs, {
        cwd: workDir,
        windowsHide: true,
        // npm/npx/pytest resolve to .cmd shims on Windows; plain spawn can't execute them
        shell: process.platform === 'win32',
      });
      const id = nextProcessId++;

      const handle: ProcessHandle = {
        id,
        process: child,
        command: [command, ...cmdArgs].join(' '),
        startedAt: new Date(),
        stdout: [],
        stderr: [],
        exited: false,
      };

      child.stdout?.on('data', (chunk: Buffer) => appendChunk(handle.stdout, chunk.toString('utf8')));
      child.stderr?.on('data', (chunk: Buffer) => appendChunk(handle.stderr, chunk.toString('utf8')));
      // stdin errors (EPIPE after the process exits) arrive as ASYNC 'error' events —
      // without this listener they become unhandled exceptions in the extension host.
      child.stdin?.on('error', (err: Error) => {
        appendChunk(handle.stderr, `\n[stdin error] ${err.message}`);
      });
      child.on('error', (err) => {
        // Spawn failures (ENOENT, EACCES) would otherwise be unhandled
        appendChunk(handle.stderr, `\n[spawn error] ${err.message}`);
      });
      child.on('close', (code) => {
        handle.exited = true;
        appendChunk(handle.stderr, `\n[process exited with code ${code ?? 'null'}]`);
        // Keep the handle around so output can still be read; removed on stop
      });

      processes.set(id, handle);

      return { content: [{ type: 'text', text: `Process started with id ${id} (command: ${handle.command})` }] };
    },
  },
  {
    name: 'read_process_output',
    definition: {
      name: 'read_process_output',
      description: 'Read bounded stdout/stderr from a managed process (available even after exit).',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'integer', description: 'Process id' },
        },
        required: ['id'],
      },
    },
    handler: async (args: any) => {
      if (!args.id) throw new Error('id is required');
      const handle = processes.get(args.id);
      if (!handle) throw new Error(`Process ${args.id} not found (or stopped)`);
      const bounded = boundAndRedact(combinedOutput(handle), 1024 * 1024);
      const status = handle.exited ? 'exited' : 'running';
      return { content: [{ type: 'text', text: `Process ${handle.id} (${status}): ${handle.command}\n${bounded.text}` }] };
    },
  },
  {
    name: 'read_terminal',
    definition: {
      name: 'read_terminal',
      description: 'Recent output from managed processes (not arbitrary VS Code terminals).',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'integer', description: 'Process id (omit to see all)' },
        },
      },
    },
    handler: async (args: any) => {
      if (!args.id) {
        // All processes overview
        if (processes.size === 0) {
          return { content: [{ type: 'text', text: 'No managed processes' }] };
        }
        const overview = [...processes.values()].map(
          (h) => `Process ${h.id} (${h.exited ? 'exited' : 'running'}): ${h.command} — ${portsFromOutput(h).join(', ') || 'no ports detected'}`
        );
        return { content: [{ type: 'text', text: overview.join('\n') }] };
      }
      const handle = processes.get(args.id);
      if (!handle) throw new Error(`Process ${args.id} not found (or stopped)`);
      const bounded = boundAndRedact(combinedOutput(handle), 1024 * 1024);
      return { content: [{ type: 'text', text: bounded.text }] };
    },
  },
  {
    name: 'list_processes',
    definition: {
      name: 'list_processes',
      description: 'List LLMBridge-managed processes with command, PID, status, and start time.',
      inputSchema: { type: 'object', properties: {} },
    },
    handler: async () => {
      if (processes.size === 0) {
        return { content: [{ type: 'text', text: 'No managed processes' }] };
      }
      const lines = [...processes.values()].map((h) => {
        const pid = h.process.pid ?? 'n/a';
        return `Process ${h.id}: PID ${pid}, ${h.exited ? 'exited' : 'running'}, started ${h.startedAt.toISOString()} — ${h.command}`;
      });
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    },
  },
  {
    name: 'send_process_input',
    definition: {
      name: 'send_process_input',
      description: 'Write to a managed process stdin (when supported).',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'integer', description: 'Process id' },
          input: { type: 'string', description: 'Input to write to stdin' },
        },
        required: ['id', 'input'],
      },
    },
    handler: async (args: any) => {
      if (!args.id) throw new Error('id is required');
      if (args.input === undefined) throw new Error('input is required');
      const handle = processes.get(args.id);
      if (!handle) throw new Error(`Process ${args.id} not found (or stopped)`);
      if (handle.exited) throw new Error(`Process ${args.id} has exited`);
      if (!handle.process.stdin || handle.process.stdin.destroyed) {
        throw new Error('Process stdin is not available');
      }
      try {
        handle.process.stdin.write(args.input);
        return { content: [{ type: 'text', text: 'Input sent' }] };
      } catch (err) {
        throw new Error(`Failed to write to stdin: ${err}`);
      }
    },
  },
  {
    name: 'stop_process',
    definition: {
      name: 'stop_process',
      description: 'Stop a managed process (graceful SIGTERM, or force SIGKILL).',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'integer', description: 'Process id' },
          force: { type: 'boolean', description: 'Force kill with SIGKILL', default: false },
        },
        required: ['id'],
      },
    },
    handler: async (args: any) => {
      if (!args.id) throw new Error('id is required');
      const handle = processes.get(args.id);
      if (!handle) throw new Error(`Process ${args.id} not found (or stopped)`);
      const signal = args.force ? 'SIGKILL' : 'SIGTERM';
      try {
        handle.process.kill(signal);
      } catch (err) {
        throw new Error(`Failed to stop process: ${err}`);
      }
      // Keep output readable for a moment after stop, then remove
      setTimeout(() => processes.delete(args.id), 60_000).unref?.();
      return { content: [{ type: 'text', text: `Process ${args.id} sent ${signal}` }] };
    },
  },
];

/** Exported for list_local_servers */
export function detectedPorts(): Array<{ id: number; command: string; ports: number[] }> {
  return [...processes.values()].map((h) => ({
    id: h.id,
    command: h.command,
    ports: portsFromOutput(h),
  }));
}

/** Kill every managed process — called from deactivate */
export function stopAllProcesses(): void {
  for (const handle of processes.values()) {
    try {
      handle.process.kill('SIGTERM');
    } catch {
      // already dead
    }
  }
  processes.clear();
}