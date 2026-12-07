import { describe, expect, it, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

/**
 * Approvals are asked inside the LLMBridge sidebar through the broker; the
 * native modal is only the fallback when no view can be shown. These tests pin
 * that contract: policy modes, allow/deny, timeout, concurrent requests, id
 * validation, the native fallback, and the activity events each path records.
 *
 * The broker itself has no `vscode` dependency, but requireApproval (the policy
 * entry point) does, so the same mock shim scripts/smoke-test.js uses is
 * installed here too (through the shared installer, and removed again below).
 */
const vscodeMock = require('./installVscodeMock.js');
vscodeMock.install();

let vscode: any;
let approvalBroker: any;
let setApprovalTimeoutForTesting: (ms: number) => void;
let activityStore: any;
let requireApproval: any;

beforeAll(async () => {
  vscode = await import('vscode');
  const broker = await import('../src/security/approvalBroker');
  approvalBroker = broker.approvalBroker;
  setApprovalTimeoutForTesting = broker.setApprovalTimeoutForTesting;
  const activity = await import('../src/activity/activityStore');
  activityStore = activity.activityStore;
  const policy = await import('../src/security/approvalPolicy');
  requireApproval = policy.requireApproval;
});

afterAll(() => {
  vscodeMock.remove();
});

/** One approval the fake panel is holding */
interface Held {
  id: string;
  action: string;
  tool?: string;
  /** null models a panel that could not be shown */
  answer: (decision: boolean | null) => void;
}

let held: Held[] = [];

/** A fake in-panel UI: holds every request until the test answers it */
const panelUI = {
  async askApproval(pending: any): Promise<boolean | null> {
    return new Promise<boolean | null>((resolve) => {
      held.push({
        id: pending.id,
        action: pending.action,
        tool: pending.tool,
        answer: (decision) => resolve(decision),
      });
    });
  },
};

/** A panel that can never be shown: askApproval resolves null */
const noViewUI = {
  async askApproval(): Promise<boolean | null> {
    return null;
  },
};

beforeEach(() => {
  vscode.__resetState();
  vscode.__state.settings = { 'llmbridge.approvals.mode': 'always' };
  approvalBroker.cancelAll();
  approvalBroker.registerUI(null);
  held = [];
  setApprovalTimeoutForTesting(30000);
  activityStore.init({});
});

afterEach(() => {
  approvalBroker.cancelAll();
  approvalBroker.registerUI(null);
});

const destructive = { action: 'delete file', detail: '`a.txt`', kind: 'destructive' as const };
const sensitiveRead = { action: 'read a sensitive file', detail: '`.env`', kind: 'read' as const };

/** Approval events currently in the feed, newest last */
function approvalEvents(): any[] {
  return activityStore.list().filter((event: any) => event.kind === 'approval');
}

/** The broker walks a few microtasks before the request reaches the panel */
async function waitForHeld(count: number): Promise<void> {
  for (let i = 0; i < 100 && held.length < count; i++) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  if (held.length < count) throw new Error(`panel only holds ${held.length} of ${count} approvals`);
}

describe('policy modes', () => {
  it('auto approves without asking the panel', async () => {
    vscode.__state.settings['llmbridge.approvals.mode'] = 'auto';
    approvalBroker.registerUI(panelUI as any);

    await expect(requireApproval(destructive)).resolves.toBe(true);
    expect(held).toHaveLength(0);
    expect(approvalEvents()).toEqual([]);
    expect(vscode.__state.modalPrompts).toBe(0);
  });

  it('trusted-reads auto-allows reads but still asks for destructive ops', async () => {
    vscode.__state.settings['llmbridge.approvals.mode'] = 'trusted-reads';
    approvalBroker.registerUI(panelUI as any);

    await expect(requireApproval(sensitiveRead)).resolves.toBe(true);
    expect(held).toHaveLength(0);

    const pending = requireApproval(destructive);
    await waitForHeld(1);
    expect(held).toHaveLength(1);
    held[0].answer(true);
    await expect(pending).resolves.toBe(true);
  });
});

describe('broker decisions', () => {
  beforeEach(() => {
    approvalBroker.registerUI(panelUI as any);
  });

  it('resolves true when the panel allows, and records an allowed event', async () => {
    const pending = requireApproval(destructive);
    await waitForHeld(1);
    expect(held).toHaveLength(1);
    expect(approvalBroker.pending()).toEqual([
      expect.objectContaining({ id: held[0].id, action: 'delete file', kind: 'destructive' }),
    ]);
    expect(approvalEvents()[0]).toMatchObject({ id: held[0].id, status: 'pending' });

    expect(approvalBroker.respond(held[0].id, true)).toBe(true);
    await expect(pending).resolves.toBe(true);
    expect(approvalBroker.pending()).toEqual([]);
    expect(approvalEvents()[0].status).toBe('allowed');
  });

  it('resolves false when the panel denies', async () => {
    const pending = requireApproval(destructive);
    await waitForHeld(1);
    approvalBroker.respond(held[0].id, false);
    await expect(pending).resolves.toBe(false);
    expect(approvalEvents()[0].status).toBe('denied');
  });

  it('carries the tool name of the call that asked', async () => {
    approvalBroker.registerUI(panelUI as any);
    const pending = approvalBroker.withTool('delete_file', () =>
      requireApproval(destructive)
    );
    await waitForHeld(1);
    expect(approvalBroker.pending()[0].tool).toBe('delete_file');
    approvalBroker.respond(held[0].id, true);
    await pending;
  });

  it('keeps each tool its own context when calls overlap', async () => {
    approvalBroker.registerUI(panelUI as any);
    const firstGate: { open?: () => void } = {};
    const firstStarted = new Promise<void>((resolve) => { firstGate.open = resolve; });

    // The outer call opens a nested one, then asks for an approval of its own:
    // the nested call finishing must not strip the outer call's attribution.
    const outer = approvalBroker.withTool('run_command', async () => {
      const nested = approvalBroker.withTool('write_file', () =>
        approvalBroker.request({ action: 'overwrite file', detail: '`nested.txt`', kind: 'destructive' })
      );
      firstGate.open?.();
      await waitForHeld(1);
      const nestedId = held[0].id;
      expect(held[0].tool).toBe('write_file');

      const own = approvalBroker.request({ action: 'run a command', detail: '`ls`', kind: 'destructive' });
      await waitForHeld(2);
      expect(held[1].tool).toBe('run_command');

      approvalBroker.respond(held[1].id, true);
      await expect(own).resolves.toBe(true);
      approvalBroker.respond(nestedId, true);
      await expect(nested).resolves.toBe(true);
    });
    await firstStarted;
    await outer;

    const events = approvalEvents();
    expect(events.map((e: any) => e.tool)).toEqual(['write_file', 'run_command']);
    expect(events.every((e: any) => e.status === 'allowed')).toBe(true);
  });

  it('denies after the timeout and records a timeout event', async () => {
    setApprovalTimeoutForTesting(25);
    await expect(requireApproval(destructive)).resolves.toBe(false);
    expect(approvalEvents()[0].status).toBe('timeout');
    expect(approvalBroker.pending()).toEqual([]);
    // The held request must not resolve a second time later
    held[0].answer(true);
    expect(approvalEvents()[0].status).toBe('timeout');
  });

  it('accepts an approval exactly once, by id', async () => {
    const pending = requireApproval(destructive);
    await waitForHeld(1);
    const id = held[0].id;

    expect(approvalBroker.respond('not-a-real-id', true)).toBe(false);
    expect(approvalBroker.respond(id, true)).toBe(true);
    expect(approvalBroker.respond(id, false)).toBe(false);
    await expect(pending).resolves.toBe(true);
    expect(approvalEvents()[0].status).toBe('allowed');
  });

  it('handles concurrent requests independently', async () => {
    const first = requireApproval(destructive);
    const second = requireApproval({ action: 'run a command', detail: '`rm -rf build`', kind: 'destructive' });
    await waitForHeld(2);
    expect(held).toHaveLength(2);
    expect(approvalBroker.pending()).toHaveLength(2);

    // Answer the second one first: each id settles on its own
    approvalBroker.respond(held[1].id, false);
    await expect(second).resolves.toBe(false);
    approvalBroker.respond(held[0].id, true);
    await expect(first).resolves.toBe(true);

    const statuses = approvalEvents().map((event: any) => event.status);
    expect(statuses).toEqual(['allowed', 'denied']);
  });

  it('cancels every waiting approval when torn down', async () => {
    const first = requireApproval(destructive);
    const second = requireApproval(destructive);
    await waitForHeld(2);
    approvalBroker.cancelAll();

    await expect(first).resolves.toBe(false);
    await expect(second).resolves.toBe(false);
    expect(approvalBroker.pending()).toEqual([]);
    expect(approvalEvents().every((event: any) => event.status === 'denied')).toBe(true);
  });
});

describe('native fallback', () => {
  it('resolves null when there is no in-panel UI', async () => {
    approvalBroker.registerUI(null);
    await expect(approvalBroker.request(destructive)).resolves.toBeNull();
    // The pending approval is still tracked, waiting for the native decision
    expect(approvalBroker.pending()).toHaveLength(1);
    expect(approvalEvents()[0].status).toBe('pending');
  });

  it('resolves null when the panel cannot be shown', async () => {
    approvalBroker.registerUI(noViewUI as any);
    await expect(approvalBroker.request(destructive)).resolves.toBeNull();
    expect(approvalEvents()[0].status).toBe('pending');
  });

  it('falls back to the native modal and records its outcome', async () => {
    approvalBroker.registerUI(null);
    vscode.__state.nextModalChoice = 'Allow';

    const allowed = requireApproval({ ...destructive, confirmLabel: 'Run' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(vscode.__state.modalPrompts).toBe(1);
    expect(vscode.__state.warningModals[0].modal).toBe(true);
    expect(vscode.__state.warningModals[0].message).toContain('LLMBridge wants to delete file: `a.txt`. Allow?');
    expect(vscode.__state.warningModals[0].items).toContain('Run');

    await expect(allowed).resolves.toBe(true);
    expect(approvalEvents()[0].status).toBe('allowed');
    expect(approvalBroker.pending()).toEqual([]);
  });

  it('falls back to the native modal and records a denial', async () => {
    approvalBroker.registerUI(null);
    vscode.__state.nextModalChoice = 'Deny';

    await expect(requireApproval(destructive)).resolves.toBe(false);
    expect(approvalEvents()[0].status).toBe('denied');
  });

  it('keeps the modal count for every fallback approval', async () => {
    approvalBroker.registerUI(null);
    vscode.__state.nextModalChoice = 'Allow';
    await requireApproval(destructive);
    await requireApproval({ action: 'run a command', detail: '`ls`', kind: 'destructive' });
    expect(vscode.__state.modalPrompts).toBe(2);
    expect(approvalEvents().map((event: any) => event.status)).toEqual(['allowed', 'allowed']);
    expect(approvalBroker.pending()).toEqual([]);
  });
});

describe('change notifications', () => {
  it('notifies listeners when an approval arrives and when it is answered', async () => {
    approvalBroker.registerUI(panelUI as any);
    let changes = 0;
    const stop = approvalBroker.onDidChange(() => changes++);

    const pending = requireApproval(destructive);
    await waitForHeld(1);
    expect(changes).toBe(1);
    approvalBroker.respond(held[0].id, true);
    await pending;
    expect(changes).toBe(2);
    stop.dispose();

    const second = requireApproval(destructive);
    await waitForHeld(2);
    expect(changes).toBe(2);
    approvalBroker.respond(held[1].id, true);
    await expect(second).resolves.toBe(true);
  });
});