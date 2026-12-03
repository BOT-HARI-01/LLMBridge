/**
 * Unit tests for the debugger tools' pure formatting helpers.
 *
 * debugFormat.ts is deliberately `vscode`-free (DAP payloads are plain JSON), so
 * the wire-to-text conversion — including the 0-based → 1-based line switch and
 * the ref chaining the debug loop depends on — is testable on any OS.
 */
import { describe, expect, it } from 'vitest';
import {
  formatBreakpoint,
  formatFrame,
  formatScope,
  formatThread,
  formatVariable,
  lineLabel,
  oneBasedLine,
  truncateForModal,
} from '../src/tools/debugFormat';

describe('oneBasedLine', () => {
  it('converts VS Code 0-based lines to the 1-based lines tools take', () => {
    expect(oneBasedLine(0)).toBe(1);
    expect(oneBasedLine(2)).toBe(3);
    expect(oneBasedLine(10)).toBe(11);
  });

  it('degrades to the first line instead of throwing on adapter junk', () => {
    expect(oneBasedLine(undefined)).toBe(1);
    expect(oneBasedLine(null)).toBe(1);
    expect(oneBasedLine('nope')).toBe(1);
    expect(oneBasedLine(NaN)).toBe(1);
  });
});

describe('lineLabel', () => {
  it('joins a workspace-relative path with a 1-based line', () => {
    expect(lineLabel('src/index.ts', 11)).toBe('src/index.ts:12');
    expect(lineLabel('/tmp/outside/a.ts', 0)).toBe('/tmp/outside/a.ts:1');
  });
});

describe('formatThread', () => {
  it('prints the id the next call chains on', () => {
    expect(formatThread({ id: 1, name: 'main' })).toBe('thread 1: main');
  });

  it('names an unnamed thread', () => {
    expect(formatThread({ id: 7 })).toBe('thread 7: (unnamed thread)');
  });
});

describe('formatFrame', () => {
  it('prints the frame id, name and the already-1-based location', () => {
    expect(formatFrame({ id: 10, name: 'handleRequest' }, 'src/index.ts:42')).toBe('frame 10: handleRequest at src/index.ts:42');
  });

  it('falls back when the adapter omits the name', () => {
    expect(formatFrame({ id: 3 }, '(no source)')).toBe('frame 3: (unnamed frame) at (no source)');
  });
});

describe('formatScope', () => {
  it('prints the reference that variables chains on', () => {
    expect(formatScope({ name: 'Locals', variablesReference: 3 })).toBe('scope Locals (ref 3)');
  });

  it('marks expensive scopes', () => {
    expect(formatScope({ name: 'Globals', variablesReference: 4, expensive: true })).toBe('scope Globals (ref 4) [expensive]');
  });

  it('marks a scope with no reference as unusable', () => {
    expect(formatScope({ name: 'Registers' })).toBe('scope Registers (ref ?)');
  });
});

describe('formatVariable', () => {
  it('prints name, value, type and a child reference', () => {
    expect(formatVariable({ name: 'items', value: 'Array[2]', type: 'Array', variablesReference: 12 }))
      .toBe('items = Array[2] (Array) [ref 12]');
  });

  it('omits the reference when the variable has no children', () => {
    expect(formatVariable({ name: 'count', value: '3', type: 'number', variablesReference: 0 }))
      .toBe('count = 3 (number)');
  });

  it('omits an empty type and stringifies non-string values', () => {
    expect(formatVariable({ name: 'n', value: 3, type: '', variablesReference: 0 })).toBe('n = 3');
  });

  it('reports a missing value instead of printing undefined', () => {
    expect(formatVariable({ name: 'ghost' })).toBe('ghost = (no value)');
  });
});

describe('formatBreakpoint', () => {
  it('is a plain path:line with no extras set', () => {
    expect(formatBreakpoint('src/index.ts', 2, { enabled: true })).toBe('src/index.ts:3');
  });

  it('appends condition, hitCondition and logMessage in a stable order', () => {
    expect(formatBreakpoint('src/lib.ts', 1, {
      enabled: true,
      condition: 'n > 2',
      hitCondition: '5',
      logMessage: 'hit {n}',
    })).toBe('src/lib.ts:2 (condition: n > 2; hitCondition: 5; logMessage: hit {n})');
  });

  it('only appends the extras that are actually set', () => {
    expect(formatBreakpoint('src/a.ts', 0, { condition: 'x' })).toBe('src/a.ts:1 (condition: x)');
    expect(formatBreakpoint('src/a.ts', 0, { logMessage: 'marker' })).toBe('src/a.ts:1 (logMessage: marker)');
  });
});

describe('truncateForModal', () => {
  it('passes a short expression through untouched', () => {
    expect(truncateForModal('count + 1')).toBe('count + 1');
  });

  it('shortens a long one and says how long it really was', () => {
    const long = 'x'.repeat(300);
    const out = truncateForModal(long, 120);
    expect(out.startsWith('x'.repeat(120))).toBe(true);
    expect(out.endsWith('(300 chars)')).toBe(true);
  });
});