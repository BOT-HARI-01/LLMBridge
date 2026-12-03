/**
 * Pure formatting helpers for the debugger tools (debug.ts).
 *
 * Kept free of the `vscode` import so they're unit-testable on any OS
 * (CI runs Linux; the Windows behavior is driven by an explicit platform arg):
 * DAP payloads are plain JSON objects, so every shape below can be exercised
 * without a debug adapter attached.
 *
 * Nothing here ever returns raw DAP JSON — the tools print compact lines that
 * carry the ids (`ref`, `frame`, `thread`) the agent needs to chain a call to
 * the next one.
 */

/** Non-empty string, or the fallback for null/undefined/non-strings */
function labelOr(value: unknown, fallback: string): string {
  return typeof value === 'string' && value !== '' ? value : fallback;
}

/** VS Code positions are 0-based; every line we print is 1-based */
export function oneBasedLine(line0: unknown): number {
  const n = typeof line0 === 'number' ? line0 : NaN;
  return Number.isFinite(n) ? Math.trunc(n) + 1 : 1;
}

/** `path:line` with the 1-based line, e.g. `src/index.ts:12` */
export function lineLabel(label: string, line0: unknown): string {
  return `${label}:${oneBasedLine(line0)}`;
}

/** DAP thread: `thread 1: main` */
export function formatThread(thread: any): string {
  return `thread ${thread?.id}: ${labelOr(thread?.name, '(unnamed thread)')}`;
}

/** DAP stack frame: `frame 7: main at src/index.ts:12` (`where` is already 1-based) */
export function formatFrame(frame: any, where: string): string {
  return `frame ${frame?.id}: ${labelOr(frame?.name, '(unnamed frame)')} at ${where}`;
}

/** DAP scope: `scope Locals (ref 3)` — `ref` is what variables/variablesReference chains on */
export function formatScope(scope: any): string {
  const ref = typeof scope?.variablesReference === 'number' ? scope.variablesReference : '?';
  const expensive = scope?.expensive === true ? ' [expensive]' : '';
  return `scope ${labelOr(scope?.name, '(unnamed scope)')} (ref ${ref})${expensive}`;
}

/** DAP variable: `count = 3 (number) [ref 12]` — `ref` is only shown when it has children */
export function formatVariable(variable: any): string {
  const value = typeof variable?.value === 'string'
    ? variable.value
    : (variable?.value === undefined || variable?.value === null ? '(no value)' : String(variable.value));
  const type = typeof variable?.type === 'string' && variable.type !== '' ? ` (${variable.type})` : '';
  const ref = typeof variable?.variablesReference === 'number' && variable.variablesReference > 0
    ? ` [ref ${variable.variablesReference}]`
    : '';
  return `${labelOr(variable?.name, '(unnamed)')} = ${value}${type}${ref}`;
}

/**
 * `src/index.ts:12` plus the breakpoint extras when they are set:
 * `src/index.ts:12 (condition: n > 2; hitCondition: 5; logMessage: hit {x})`.
 */
export function formatBreakpoint(label: string, line0: unknown, bp: any): string {
  const extras: string[] = [];
  const condition = labelOr(bp?.condition, '');
  const hitCondition = labelOr(bp?.hitCondition, '');
  const logMessage = labelOr(bp?.logMessage, '');
  if (condition !== '') extras.push(`condition: ${condition}`);
  if (hitCondition !== '') extras.push(`hitCondition: ${hitCondition}`);
  if (logMessage !== '') extras.push(`logMessage: ${logMessage}`);
  const suffix = extras.length > 0 ? ` (${extras.join('; ')})` : '';
  return `${lineLabel(label, line0)}${suffix}`;
}

/** Shorten a long expression for an approval modal without losing its meaning */
export function truncateForModal(text: string, max = 120): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}… (${text.length} chars)`;
}