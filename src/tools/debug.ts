/**
 * Debugger tools — VS Code's stable Debug API plus the Debug Adapter Protocol.
 *
 * Session lifecycle (`debug_session`) and breakpoints (`debug_breakpoints`) use
 * `vscode.debug` directly, which is stable in every supported VS Code. Anything
 * that reads or drives the debuggee (`debug_inspect`, `debug_control`,
 * `debug_evaluate`) goes through `session.customRequest(command, args)` — the
 * same DAP channel the editor's Debug Console, Call Stack and Variables views
 * use, so the tools work for every debug type (`node`, `python`, `cppdbg`, …)
 * without knowing anything about the adapter.
 *
 * Approval model (deliberately narrow, so the agent keeps a fluid loop):
 *   - start      — launching a program runs code                       → prompts
 *   - evaluate   — evaluating an expression runs code in the debuggee   → prompts
 *   - clear all  — also destroys breakpoints the user set by hand       → prompts
 *   - everything else (status/stop/add/remove/list/inspect/step/continue) never prompts
 */
import * as vscode from 'vscode';
import * as path from 'path';
import { ToolDefinition } from './types';
import { resolveWorkspacePath, workspaceRelativePath, PathSecurityError } from '../security/pathResolver';
import { equalsIgnoreCase } from '../security/pathCompare';
import { boundAndRedact } from '../security/outputRedactor';
import { requireApproval } from '../security/approvalPolicy';
import { clampInt } from './format';
import {
  formatBreakpoint,
  formatFrame,
  formatScope,
  formatThread,
  formatVariable,
  oneBasedLine,
  truncateForModal,
} from './debugFormat';

/**
 * Shown by every tool that needs a live session. `debug_breakpoints` is the
 * deliberate exception: VS Code's breakpoint store is session-independent, so
 * setting a breakpoint before launching is normal flow and must stay free.
 */
const NO_SESSION = 'No active debug session — start one with debug_session (action: "start")';

/** How long to wait for a freshly started session to become active */
const SESSION_WAIT_MS = 5000;
/** Poll interval while waiting for vscode.debug.activeDebugSession */
const SESSION_POLL_MS = 50;

/**
 * Id of the session `debug_session` started, vs. one the user launched from the
 * editor. Stop only ever frees the former — killing a session the user owns
 * would take their debugging session with it.
 */
let startedSessionId: string | undefined;

function text(value: string): { content: Array<{ type: string; text: string }> } {
  return { content: [{ type: 'text', text: value }] };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The live session, or a clear error — every DAP tool starts here */
function requireDebugSession(): vscode.DebugSession {
  const session = vscode.debug.activeDebugSession;
  if (!session) throw new Error(NO_SESSION);
  return session;
}

/** One destructive approval, matching the rest of the extension's UX */
async function confirmDestructive(action: string, detail: string): Promise<void> {
  const allowed = await requireApproval({ action, detail, kind: 'destructive' });
  if (!allowed) {
    throw new PathSecurityError('Operation blocked by user');
  }
}

/**
 * Run a DAP request and translate a rejection into a clear message.
 * A paused/terminated adapter rejects with its own text ("Unable to eval",
 * "Thread not found", …) which is exactly what the agent needs to see.
 */
async function dap<T>(
  session: vscode.DebugSession,
  command: string,
  args: Record<string, unknown>,
  what: string
): Promise<T> {
  try {
    return (await session.customRequest(command, args)) as T;
  } catch (err) {
    throw new Error(`${what} failed: ${(err as Error).message}`);
  }
}

/** Non-empty string argument, or undefined (VS Code treats empty as "no value") */
function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** A positive/non-negative integer argument, or a clear error */
function requireInteger(value: unknown, what: string, min: number): number {
  const n = typeof value === 'number'
    ? value
    : (typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN);
  if (!Number.isFinite(n) || Math.trunc(n) < min) {
    throw new Error(`${what} must be an integer of at least ${min}`);
  }
  return Math.trunc(n);
}

/** 1-based line numbers: deduped, sorted, validated in one place */
function normalizeLines(value: unknown, what: string): number[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${what} is required (array of 1-based line numbers)`);
  }
  const lines = new Set<number>();
  for (const entry of value) {
    const n = typeof entry === 'number' ? entry : NaN;
    if (!Number.isFinite(n) || Math.trunc(n) < 1) {
      throw new Error(`${what} must be 1-based line numbers (got ${JSON.stringify(entry)})`);
    }
    lines.add(Math.trunc(n));
  }
  return [...lines].sort((a, b) => a - b);
}

/** The live session, forgetting a stale id once a different session is active */
function observeActiveSession(): vscode.DebugSession | undefined {
  const session = vscode.debug.activeDebugSession;
  if (session === undefined) {
    startedSessionId = undefined;
  } else if (startedSessionId !== undefined && startedSessionId !== session.id) {
    // Ours ended (or the user started their own): the tracked id is stale
    startedSessionId = undefined;
  }
  return session;
}

/** Workspace-relative label when the file is inside one, absolute otherwise */
function absoluteLabel(fsPath: string): string {
  return workspaceRelativePath(fsPath) ?? fsPath;
}

/** Location of any breakpoint shape (function breakpoints carry no location) */
function breakpointLocation(bp: any): { fsPath: string; line: number } | null {
  const location = bp?.location;
  const fsPath = location?.uri?.fsPath;
  if (typeof fsPath !== 'string') return null;
  const line = location?.range?.start?.line;
  return { fsPath, line: typeof line === 'number' ? line : 0 };
}

/** `path:line` for a DAP source, using the workspace-relative path when possible */
function sourceWhere(frame: any): string {
  const source = frame?.source;
  const fsPath = source?.path;
  if (typeof fsPath === 'string' && fsPath !== '') {
    return `${absoluteLabel(fsPath)}:${oneBasedLine(frame?.line)}`;
  }
  // Adapters without a path (Node internals, remote sources) still have a name
  const name = optionalString(source?.name);
  return name ?? '(no source)';
}

/**
 * Wait (max 5s) for the NEW session to become active.
 *
 * `previousId` is the session that was already active when `startDebugging`
 * resolved; a session carrying that id is the old one, not what was just
 * launched, so the loop must keep waiting for a different id or time out.
 */
async function waitForSession(previousId: string | undefined): Promise<vscode.DebugSession | undefined> {
  const deadline = Date.now() + SESSION_WAIT_MS;
  for (;;) {
    const session = vscode.debug.activeDebugSession;
    if (session && session.id !== previousId) return session;
    if (Date.now() >= deadline) return undefined;
    await delay(SESSION_POLL_MS);
  }
}

export const debugTools: ToolDefinition[] = [
  // ---------------------------------------------------------------------
  // 1. debug_session — lifecycle
  // ---------------------------------------------------------------------
  {
    name: 'debug_session',
    definition: {
      name: 'debug_session',
      description: 'Start, stop, or report the VS Code debug session (launch or attach). Starting a session launches a program and prompts for approval; stopping is free. Typical types: node, python, cppdbg, java, go.',
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['start', 'stop', 'status'],
            description: 'start a session, stop the active one, or report it',
          },
          force: {
            type: 'boolean',
            description: 'For stop: also stop a session started outside LLMBridge (default false; a session started by the editor or a terminal is otherwise refused)',
          },
          type: { type: 'string', description: 'Debug type for launch.json (node, python, cppdbg, …). Required for start.' },
          name: { type: 'string', description: 'Session name shown in the UI (defaults to "<type>: <program>")' },
          program: { type: 'string', description: 'Program to run, resolved against the workspace when relative' },
          args: { type: 'array', items: { type: 'string' }, description: 'Program arguments' },
          cwd: { type: 'string', description: 'Working directory, resolved against the workspace when relative' },
          env: { type: 'object', description: 'Extra environment variables merged into the debuggee environment' },
          noDebug: { type: 'boolean', description: 'Run without debugging (a plain run)' },
          stopOnEntry: { type: 'boolean', description: 'Break on the entry point' },
          request: { type: 'string', enum: ['launch', 'attach'], description: 'Launch a new process or attach (default launch)', default: 'launch' },
          configuration: {
            type: 'object',
            description: 'Extra debug configuration fields, merged last so they can override anything above (e.g. miDebuggerPath, stopAtEntry, vitenabled)',
          },
        },
        required: ['action'],
      },
    },
    handler: async (args: any) => {
      const action = args?.action;
      if (action !== 'start' && action !== 'stop' && action !== 'status') {
        throw new Error('action must be one of start, stop, status');
      }

      if (action === 'status') {
        const session = observeActiveSession();
        if (!session) return text('No active debug session');
        return text(`Debug session: ${session.name}\n  type: ${session.type}\n  id: ${session.id}`);
      }

      if (action === 'stop') {
        const session = observeActiveSession();
        if (!session) return text('No active debug session');
        if (startedSessionId !== session.id) {
          // A session the user launched from the editor — theirs, not ours
          if (args?.force !== true) {
            throw new Error(
              `"${session.name}" (id ${session.id}) was not started by debug_session — pass force: true to stop it anyway`
            );
          }
          await confirmDestructive('stop a debug session started outside LLMBridge', `\`${session.name}\``);
        }
        const name = session.name;
        const id = session.id;
        await vscode.debug.stopDebugging(session);
        if (startedSessionId === id) startedSessionId = undefined;
        return text(`Stopped debug session: ${name} (id ${id})`);
      }

      // ---- action: start ----
      const type = typeof args?.type === 'string' ? args.type.trim() : '';
      if (type === '') {
        throw new Error('type is required when action is "start" (e.g. node, python, cppdbg)');
      }
      const folders = vscode.workspace.workspaceFolders ?? [];
      if (folders.length === 0) throw new Error('No workspace folder open');
      const folder = folders[0];

      // Both are confined to the workspace: a debug session must never be
      // pointed outside it. `${...}` variables are left untouched so VS Code
      // substitutes them against the folder itself.
      const rawCwd = optionalString(args?.cwd);
      const cwd = rawCwd === undefined || rawCwd.includes('${')
        ? rawCwd
        : (await resolveWorkspacePath(rawCwd, { mustExist: true })).absolute;
      const rawProgram = optionalString(args?.program);
      const program = rawProgram === undefined || rawProgram.includes('${')
        ? rawProgram
        : (await resolveWorkspacePath(rawProgram, { mustExist: false })).absolute;

      const request = args?.request === 'attach' ? 'attach' : 'launch';
      const config: vscode.DebugConfiguration = {
        type,
        request,
        name: typeof args?.name === 'string' && args.name.trim() !== ''
          ? args.name.trim()
          : `${type}: ${rawProgram ?? rawCwd ?? 'launch'}`,
      };
      if (program !== undefined) config.program = program;
      if (Array.isArray(args?.args)) config.args = args.args.map(String);
      if (cwd !== undefined) config.cwd = cwd;
      if (args?.env && typeof args.env === 'object') config.env = { ...args.env };
      if (typeof args?.noDebug === 'boolean') config.noDebug = args.noDebug;
      if (typeof args?.stopOnEntry === 'boolean') config.stopOnEntry = args.stopOnEntry;
      if (args?.configuration && typeof args.configuration === 'object') {
        Object.assign(config, args.configuration);
      }

      await confirmDestructive('start a debug session', `\`${config.name}\` (${request})`);

      // Remember what was already running so the wait below can't hand us a
      // stale session while the new one is still coming up
      const previousId = vscode.debug.activeDebugSession?.id;
      const started = await vscode.debug.startDebugging(folder, config);
      if (started !== true) {
        throw new Error('VS Code did not start the debug session (no provider answered for that type)');
      }
      const session = await waitForSession(previousId);
      if (!session) {
        throw new Error(`Debug session did not become active within ${SESSION_WAIT_MS / 1000}s`);
      }
      // The session from now on is ours to stop
      startedSessionId = session.id;

      return text(`Debug session started\n  name: ${session.name}\n  type: ${session.type}\n  id: ${session.id}`);
    },
  },

  // ---------------------------------------------------------------------
  // 2. debug_breakpoints — VS Code's breakpoint store
  // ---------------------------------------------------------------------
  {
    name: 'debug_breakpoints',
    definition: {
      name: 'debug_breakpoints',
      description: 'List, add, remove, or clear source breakpoints. Works with or without a running debug session (VS Code stores breakpoints independently). Adding/removing is unapproved; clearing every breakpoint also discards the ones you set by hand, so it prompts.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'add', 'remove', 'clear'], description: 'What to do with breakpoints' },
          path: { type: 'string', description: 'Workspace-relative file path (required for add/remove)' },
          lines: { type: 'array', items: { type: 'integer' }, description: '1-based line numbers (required for add; optional for remove, which then takes every breakpoint on that path)' },
          condition: { type: 'string', description: 'Break only when this expression is true' },
          hitCondition: { type: 'string', description: 'Break only after this many hits (e.g. "5" or ">10")' },
          logMessage: { type: 'string', description: 'Log this message instead of breaking ({expr} is interpolated by the adapter)' },
        },
        required: ['action'],
      },
    },
    handler: async (args: any) => {
      const action = args?.action;
      if (action !== 'list' && action !== 'add' && action !== 'remove' && action !== 'clear') {
        throw new Error('action must be one of list, add, remove, clear');
      }
      // No session required: VS Code's breakpoint store is session-independent,
      // so setting breakpoints before launching works exactly like the editor.

      if (action === 'list') {
        const breakpoints = vscode.debug.breakpoints ?? [];
        if (breakpoints.length === 0) return text('No breakpoints');
        const lines = breakpoints
          .map((bp: any) => {
            const location = breakpointLocation(bp);
            if (!location) {
              // Function/exception breakpoints carry no location; show the name
              const name = optionalString(bp?.name);
              return name ? `(function breakpoint) ${name}` : '(not a source breakpoint)';
            }
            return formatBreakpoint(absoluteLabel(location.fsPath), location.line, bp);
          });
        lines.push(`(${breakpoints.length} breakpoint(s))`);
        return text(boundAndRedact(lines.join('\n'), 1024 * 1024).text);
      }

      if (action === 'clear') {
        const existing = [...(vscode.debug.breakpoints ?? [])];
        if (existing.length === 0) return text('No breakpoints to clear');
        await confirmDestructive('clear every breakpoint', `(${existing.length}, including any you set by hand)`);
        vscode.debug.removeBreakpoints(existing);
        return text(`Cleared ${existing.length} breakpoint(s)`);
      }

      // add and remove share the workspace-confined path
      if (typeof args?.path !== 'string' || args.path.trim() === '') {
        throw new Error('path is required (workspace-relative file path)');
      }
      const resolved = await resolveWorkspacePath(args.path, { mustExist: false });

      if (action === 'add') {
        const lines = normalizeLines(args?.lines, 'lines');
        const condition = optionalString(args?.condition);
        const hitCondition = optionalString(args?.hitCondition);
        const logMessage = optionalString(args?.logMessage);
        const created = lines.map((line) => {
          const line0 = line - 1;
          const location = new vscode.Location(
            vscode.Uri.file(resolved.absolute),
            new vscode.Range(new vscode.Position(line0, 0), new vscode.Position(line0, 0))
          );
          return new vscode.SourceBreakpoint(location, true, condition, hitCondition, logMessage);
        });
        vscode.debug.addBreakpoints(created);
        const listed = created
          .map((bp: any) => formatBreakpoint(resolved.relative, bp.location.range.start.line, bp))
          .join(', ');
        return text(`Added ${created.length} breakpoint(s) on ${resolved.relative}: ${listed}`);
      }

      // action: remove
      const lines = args?.lines === undefined ? null : normalizeLines(args?.lines, 'lines');
      const target = path.normalize(resolved.absolute);
      const matches = (vscode.debug.breakpoints ?? []).filter((bp: any) => {
        const location = breakpointLocation(bp);
        if (!location) return false;
        if (!equalsIgnoreCase(path.normalize(location.fsPath), target)) return false;
        // Both sides are 1-based here: the requested lines and ours
        return lines === null || lines.includes(oneBasedLine(location.line));
      });
      if (matches.length === 0) {
        return text(`No breakpoints to remove on ${resolved.relative}${lines ? ` (lines ${lines.join(', ')})` : ''}`);
      }
      vscode.debug.removeBreakpoints(matches);
      const removed = matches
        .map((bp: any) => oneBasedLine(breakpointLocation(bp)!.line))
        .join(', ');
      return text(`Removed ${matches.length} breakpoint(s) on ${resolved.relative} (lines ${removed})`);
    },
  },

  // ---------------------------------------------------------------------
  // 3. debug_inspect — DAP reads (threads / stack / scopes / variables)
  // ---------------------------------------------------------------------
  {
    name: 'debug_inspect',
    definition: {
      name: 'debug_inspect',
      description: 'Read the debuggee through the Debug Adapter Protocol: threads, stack frames, scopes, and variables. Chain the calls with the ids printed (thread id → frame id → scope ref → variable ref).',
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['threads', 'stack', 'scopes', 'variables'],
            description: 'threads | stack | scopes | variables',
          },
          threadId: { type: 'integer', description: 'Thread id from threads (required for stack)' },
          frameId: { type: 'integer', description: 'Frame id from stack (required for scopes)' },
          variablesReference: { type: 'integer', description: 'Reference from scopes or a variable (required for variables)' },
          levels: { type: 'integer', description: 'Max stack frames to return (default 20, hard cap 50)', default: 20 },
          maxResults: { type: 'integer', description: 'Max threads/scopes/variables to return (default 200, hard cap 500)', default: 200 },
        },
        required: ['action'],
      },
    },
    handler: async (args: any) => {
      const action = args?.action;
      if (action !== 'threads' && action !== 'stack' && action !== 'scopes' && action !== 'variables') {
        throw new Error('action must be one of threads, stack, scopes, variables');
      }
      const session = requireDebugSession();
      const maxResults = clampInt(args?.maxResults, 1, 500, 200);
      const levels = clampInt(args?.levels, 1, 50, 20);
      // Stack frames and variable values can be very large strings; threads and
      // scopes are just ids+names and are already count-capped above.
      const bounded = (lines: string[]): ReturnType<typeof text> =>
        text(boundAndRedact(lines.join('\n'), 1024 * 1024).text);

      if (action === 'threads') {
        const response = await dap<any>(session, 'threads', {}, 'threads request');
        const threads: any[] = Array.isArray(response?.threads) ? response.threads : [];
        if (threads.length === 0) return text('No threads reported by the debug adapter');
        const shown = threads.slice(0, maxResults);
        const lines = shown.map(formatThread);
        if (threads.length > shown.length) {
          lines.push(`(showing first ${shown.length} of ${threads.length} threads)`);
        }
        return text(lines.join('\n'));
      }

      if (action === 'stack') {
        const threadId = requireInteger(args?.threadId, 'threadId', 0);
        const response = await dap<any>(
          session,
          'stackTrace',
          { threadId, startFrame: 0, levels },
          'stackTrace request'
        );
        const frames: any[] = Array.isArray(response?.stackFrames) ? response.stackFrames : [];
        if (frames.length === 0) return text(`No stack frames reported for thread ${threadId}`);
        const shown = frames.slice(0, levels);
        const lines = shown.map((frame: any) => formatFrame(frame, sourceWhere(frame)));
        const total = typeof response?.totalFrames === 'number' ? response.totalFrames : frames.length;
        if (shown.length < total) {
          lines.push(`(showing first ${shown.length} of ${total} frames)`);
        }
        return bounded(lines);
      }

      if (action === 'scopes') {
        const frameId = requireInteger(args?.frameId, 'frameId', 0);
        const response = await dap<any>(session, 'scopes', { frameId }, 'scopes request');
        const scopes: any[] = Array.isArray(response?.scopes) ? response.scopes : [];
        if (scopes.length === 0) return text(`No scopes reported for frame ${frameId}`);
        const shown = scopes.slice(0, maxResults);
        const lines = shown.map(formatScope);
        if (scopes.length > shown.length) {
          lines.push(`(showing first ${shown.length} of ${scopes.length} scopes)`);
        }
        return text(lines.join('\n'));
      }

      // action: variables
      const variablesReference = requireInteger(args?.variablesReference, 'variablesReference', 1);
      const response = await dap<any>(session, 'variables', { variablesReference }, 'variables request');
      const variables: any[] = Array.isArray(response?.variables) ? response.variables : [];
      if (variables.length === 0) {
        return text(`No variables under variablesReference ${variablesReference}`);
      }
      const shown = variables.slice(0, maxResults);
      const lines = shown.map(formatVariable);
      if (variables.length > shown.length) {
        lines.push(`(showing first ${shown.length} of ${variables.length} variables)`);
      }
      return bounded(lines);
    },
  },

  // ---------------------------------------------------------------------
  // 4. debug_control — execution flow
  // ---------------------------------------------------------------------
  {
    name: 'debug_control',
    definition: {
      name: 'debug_control',
      description: 'Continue, pause, step over/into/out of, or restart the running debug session. threadId is required for continue and the three step actions; pause works with or without one. Never prompts — this is the normal debugging loop.',
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['continue', 'pause', 'stepOver', 'stepInto', 'stepOut', 'restart'],
            description: 'continue | pause | stepOver | stepInto | stepOut | restart',
          },
          threadId: { type: 'integer', description: 'Thread id from debug_inspect threads' },
        },
        required: ['action'],
      },
    },
    handler: async (args: any) => {
      const action = args?.action;
      const valid = ['continue', 'pause', 'stepOver', 'stepInto', 'stepOut', 'restart'];
      if (!valid.includes(action)) {
        throw new Error(`action must be one of ${valid.join(', ')}`);
      }
      const session = requireDebugSession();

      if (action === 'restart') {
        await dap<void>(session, 'restart', {}, 'restart request');
        return text('Restarted the debug session');
      }

      if (action === 'continue') {
        const threadId = requireInteger(args?.threadId, 'threadId (required for continue)', 0);
        await dap<void>(session, 'continue', { threadId }, 'continue request');
        return text(`Continued thread ${threadId}`);
      }

      if (action === 'pause') {
        // A threadId narrows the pause; without one DAP pauses every thread
        const threadId = args?.threadId === undefined ? undefined : requireInteger(args.threadId, 'threadId', 0);
        await dap<void>(session, 'pause', threadId === undefined ? {} : { threadId }, 'pause request');
        return text(threadId === undefined ? 'Paused the debug session' : `Paused thread ${threadId}`);
      }

      const command = action === 'stepOver' ? 'next' : action === 'stepInto' ? 'stepIn' : 'stepOut';
      const threadId = requireInteger(args.threadId, `threadId (required for ${action})`, 0);
      await dap<void>(session, command, { threadId }, `${command} request`);
      const done = action === 'stepOver' ? 'Stepped over' : action === 'stepInto' ? 'Stepped into' : 'Stepped out of';
      return text(`${done} (thread ${threadId})`);
    },
  },

  // ---------------------------------------------------------------------
  // 5. debug_evaluate — run an expression in the debuggee
  // ---------------------------------------------------------------------
  {
    name: 'debug_evaluate',
    definition: {
      name: 'debug_evaluate',
      description: 'Evaluate an expression in the stopped debuggee (DAP evaluate) and print its value, type and child reference. This runs code inside the debuggee, so it prompts for approval.',
      inputSchema: {
        type: 'object',
        properties: {
          expression: { type: 'string', description: 'Expression to evaluate, e.g. "count + 1" or "JSON.stringify(config)"' },
          frameId: { type: 'integer', description: 'Frame id from debug_inspect stack (defaults to the top frame)' },
          context: { type: 'string', enum: ['repl', 'watch', 'hover'], description: 'How the adapter should treat the expression (default repl)', default: 'repl' },
          maxLength: { type: 'integer', description: 'Max bytes of output (default 10000, hard cap 100000)', default: 10000 },
        },
        required: ['expression'],
      },
    },
    handler: async (args: any) => {
      const session = requireDebugSession();

      const expression = typeof args?.expression === 'string' ? args.expression : '';
      if (expression.trim() === '') throw new Error('expression is required');
      const context = args?.context === 'watch' || args?.context === 'hover' ? args.context : 'repl';
      const maxLength = clampInt(args?.maxLength, 100, 100000, 10000);
      const frameId = args?.frameId === undefined
        ? undefined
        : requireInteger(args.frameId, 'frameId', 0);

      await confirmDestructive('evaluate an expression in the debuggee', `\`${truncateForModal(expression)}\``);

      const response = await dap<any>(session, 'evaluate', {
        expression,
        frameId,
        context,
      }, 'evaluate request');

      if (typeof response?.result !== 'string') {
        return text(`${expression}\n=> (no value — the adapter answered without a result)`);
      }
      const type = typeof response.type === 'string' && response.type !== '' ? ` (${response.type})` : '';
      const ref = typeof response.variablesReference === 'number' && response.variablesReference > 0
        ? ` [ref ${response.variablesReference}]`
        : '';
      const line = `${expression}\n=> ${response.result}${type}${ref}`;
      return text(boundAndRedact(line, maxLength).text);
    },
  },
];