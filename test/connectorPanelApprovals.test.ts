import { describe, expect, it, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * The sidebar must actually be able to SHOW an approval before the broker hands
 * it one. A resolved view whose webview script has not answered {type:'ready'}
 * yet would drop the state push (and the card) while the tool call waits for
 * the 5-minute timeout, so the broker has to fall back to the native modal
 * instead.
 *
 * These tests drive the real ConnectorViewProvider against the vscode mock:
 * no view, a view that never becomes ready, and a view that is ready.
 */
const vscodeMock = require('./installVscodeMock.js');
vscodeMock.install();

let vscode: any;
let ConnectorViewProvider: any;
let activityStore: any;
let approvalBroker: any;
let tempRoot: string;

beforeAll(async () => {
  vscode = await import('vscode');
  const panel = await import('../src/ui/connectorPanel');
  ConnectorViewProvider = panel.ConnectorViewProvider;
  const activity = await import('../src/activity/activityStore');
  activityStore = activity.activityStore;
  const broker = await import('../src/security/approvalBroker');
  approvalBroker = broker.approvalBroker;
});

afterAll(() => {
  vscodeMock.remove();
});

/** Every provider built in a test, disposed afterwards */
const created: any[] = [];

function makeProvider(): any {
  const provider = new ConnectorViewProvider(
    {
      subscriptions: [],
      workspaceState: { get: () => undefined, update: async () => {} },
      secrets: {},
      globalStorageUri: { fsPath: tempRoot },
    },
    { isRunning: true, portNumber: 4242 },
    {
      getPublicUrl: () => null,
      getHealth: () => null,
      getHealthDetail: () => null,
      getNgrokDiagnostics: async () => ({}),
      getCloudflareDiagnostics: async () => ({}),
    },
    { getMcpToken: async () => '', getCloudflareToken: async () => undefined },
    activityStore,
    approvalBroker
  );
  created.push(provider);
  return provider;
}

/** Resolve the sidebar view through the provider, like VS Code does */
function openView(provider: any): any {
  const view = vscode.__createWebviewView();
  provider.resolveWebviewView(view);
  return view;
}

/**
 * Wait until the panel has taken the approval over: the broker queues it at
 * request() time, but the provider registers its resolver a microtask later
 * (ensureVisible is async), and a test must not race ahead of that.
 */
async function waitForPanelToHold(provider: any): Promise<void> {
  for (let i = 0; i < 200 && (provider as any).approvalResolvers.size === 0; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  if ((provider as any).approvalResolvers.size === 0) throw new Error('panel never took the approval');
}

const pendingApproval = {
  action: 'delete file',
  detail: '`a.txt`',
  kind: 'destructive' as const,
};

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-approval-'));
  vscode.__resetState();
  vscode.__state.settings = {};
  approvalBroker.cancelAll();
  approvalBroker.registerUI(null);
  activityStore.init({ globalStorageUri: { fsPath: tempRoot } });
});

afterEach(() => {
  for (const provider of created.splice(0)) provider.dispose();
  approvalBroker.cancelAll();
  approvalBroker.registerUI(null);
  activityStore.init({});
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe('ConnectorViewProvider — asking for an approval', () => {
  it('hands back null when no view can be shown, so the native modal is used', async () => {
    const provider = makeProvider();
    provider.setRevealTimeoutForTesting(30);

    await expect(provider.askApproval({ ...pendingApproval, id: 'p1', createdAt: Date.now() }))
      .resolves.toBeNull();

    // Registering the provider as the broker UI: the same decision, end to end
    approvalBroker.registerUI(provider);
    await expect(approvalBroker.request(pendingApproval)).resolves.toBeNull();
    // The approval is still recorded, waiting for the native modal's outcome
    expect(activityStore.list().some((e: any) => e.kind === 'approval' && e.status === 'pending')).toBe(true);
    expect(approvalBroker.respondFallback(true)).toBe(true);
    expect(approvalBroker.pending()).toEqual([]);
  });

  it('hands back null when the view exists but its script never ran', async () => {
    const provider = makeProvider();
    provider.setRevealTimeoutForTesting(60);
    const view = openView(provider);
    expect(view.shown).toBe(false);

    await expect(provider.askApproval({ ...pendingApproval, id: 'p2', createdAt: Date.now() }))
      .resolves.toBeNull();
    // Nothing was posted: the webview could not have rendered it anyway
    expect(vscode.__state.webviewMessages).toEqual([]);
  });

  it('shows the card and settles the answer once the view is ready', async () => {
    const provider = makeProvider();
    const view = openView(provider);
    // The webview script answered: from here the view can be shown
    await view.webview.__onMessage({ type: 'ready' });

    approvalBroker.registerUI(provider);
    const before = vscode.__state.webviewMessages.length;
    const request = approvalBroker.request(pendingApproval);

    // The card reaches the webview, with the feed and the Activity tab selected
    let pushed: any = null;
    for (let i = 0; i < 100 && !pushed; i++) {
      const states = vscode.__state.webviewMessages.slice(before).filter((m: any) => m.type === 'state');
      const candidate = states[states.length - 1];
      if (candidate?.approvals?.length === 1) pushed = candidate;
      if (!pushed) await new Promise((r) => setTimeout(r, 5));
    }
    expect(pushed).not.toBeNull();
    // The card is this request, and it carries the flow and the feed
    expect(pushed.approvals[0].id).toBe(approvalBroker.pending()[0].id);
    expect(pushed.approvals[0]).toMatchObject({ action: 'delete file', detail: '`a.txt`' });
    expect(pushed.focusTab).toBe('activity');
    expect(Array.isArray(pushed.activity)).toBe(true);
    expect(view.shown).toBe(true);

    // The user answers in the panel: the tool call proceeds
    await view.webview.__onMessage({ type: 'approvalResponse', id: pushed.approvals[0].id, allow: true });
    await expect(request).resolves.toBe(true);
    expect(approvalBroker.pending()).toEqual([]);
    expect(activityStore.list().some((e: any) => e.kind === 'approval' && e.status === 'allowed')).toBe(true);
  });

  it('denies the waiting approval the moment the view is disposed', async () => {
    const provider = makeProvider();
    const view = openView(provider);
    await view.webview.__onMessage({ type: 'ready' });
    approvalBroker.registerUI(provider);

    const request = approvalBroker.request(pendingApproval);
    await waitForPanelToHold(provider);
    expect(approvalBroker.pending()).toHaveLength(1);
    expect((provider as any).approvalResolvers.size).toBe(1);

    // Closing the sidebar: the tool call must not wait for the 5-minute timeout
    view.__fireDispose();
    await expect(request).resolves.toBe(false);
    expect((provider as any).approvalResolvers.size).toBe(0);
    expect(approvalBroker.pending()).toEqual([]);

    // The denial is in the feed, so reopening the sidebar shows the decision
    const denied = activityStore.list().filter((e: any) => e.kind === 'approval');
    expect(denied).toHaveLength(1);
    expect(denied[0].status).toBe('denied');
  });

  it('denies the waiting approval when the provider itself is disposed', async () => {
    const provider = makeProvider();
    const view = openView(provider);
    await view.webview.__onMessage({ type: 'ready' });
    approvalBroker.registerUI(provider);

    const request = approvalBroker.request(pendingApproval);
    await waitForPanelToHold(provider);
    expect(approvalBroker.pending()).toHaveLength(1);

    provider.dispose();
    await expect(request).resolves.toBe(false);
    expect(approvalBroker.pending()).toEqual([]);
  });

  it('leaves the panel usable after a disposal denied an approval', async () => {
    const provider = makeProvider();
    const view = openView(provider);
    await view.webview.__onMessage({ type: 'ready' });
    approvalBroker.registerUI(provider);

    const first = approvalBroker.request(pendingApproval);
    await waitForPanelToHold(provider);
    view.__fireDispose();
    await expect(first).resolves.toBe(false);

    // A fresh view still gets its approvals answered normally
    const secondView = openView(provider);
    await secondView.webview.__onMessage({ type: 'ready' });
    // Only consider pushes from here on: the denied approval is still in the log
    const before = vscode.__state.webviewMessages.length;
    const second = approvalBroker.request(pendingApproval);
    await waitForPanelToHold(provider);

    const states = vscode.__state.webviewMessages.slice(before).filter((m: any) => m.type === 'state');
    const pushed = states[states.length - 1];
    expect(pushed?.approvals).toHaveLength(1);
    // The card must be this request, not the one that was just denied
    expect(pushed.approvals[0].id).toBe(approvalBroker.pending()[0].id);

    await secondView.webview.__onMessage({ type: 'approvalResponse', id: pushed.approvals[0].id, allow: true });
    await expect(second).resolves.toBe(true);
    expect(approvalBroker.pending()).toEqual([]);
  });
});

describe('ConnectorViewProvider — the activity timeline it pushes', () => {
  /** Push state through a ready view and return the last payload */
  async function pushedActivity(provider: any): Promise<any[]> {
    const view = openView(provider);
    await view.webview.__onMessage({ type: 'ready' });
    vscode.__state.webviewMessages.length = 0;
    await provider.update();
    await new Promise((r) => setTimeout(r, 20));
    const pushed = vscode.__state.webviewMessages.filter((m: any) => m.type === 'state').pop();
    return pushed?.activity ?? [];
  }

  it('omits waiting approvals (the cards cover them) and keeps resolved ones', async () => {
    const provider = makeProvider();
    activityStore.toolStarted('call-1', 'write_file', { path: 'a.txt' });
    activityStore.approvalPending({
      id: 'approval-waiting', action: 'delete file', detail: '`a.txt`',
      kind: 'destructive', createdAt: Date.now(),
    });

    const waiting = await pushedActivity(provider);
    expect(waiting.some((e: any) => e.id === 'approval-waiting')).toBe(false);
    expect(waiting.some((e: any) => e.id === 'call-1')).toBe(true);

    // Once answered, the decision belongs in the timeline
    activityStore.approvalResolved('approval-waiting', 'denied');
    const resolved = await pushedActivity(provider);
    expect(resolved.find((e: any) => e.id === 'approval-waiting')).toMatchObject({ status: 'denied' });
    // ... but a new waiting approval is filtered again
    activityStore.approvalPending({
      id: 'approval-second', action: 'run a command', detail: '`ls`',
      kind: 'destructive', createdAt: Date.now(),
    });
    const mixed = await pushedActivity(provider);
    expect(mixed.some((e: any) => e.id === 'approval-second')).toBe(false);
    expect(mixed.some((e: any) => e.id === 'approval-waiting')).toBe(true);
  });

  it('caps the timeline at the newest 100 events', async () => {
    const provider = makeProvider();
    for (let i = 0; i < 120; i++) activityStore.toolStarted(`call-${i}`, 'git_status', {});
    const pushed = await pushedActivity(provider);
    expect(pushed).toHaveLength(100);
    expect(pushed[pushed.length - 1].id).toBe('call-119');
  });
});

describe('ConnectorViewProvider — asking for an approval', () => {
  it('keeps waiting (rather than falling back) while the panel is in use', async () => {
    const provider = makeProvider();
    const view = openView(provider);
    await view.webview.__onMessage({ type: 'ready' });
    approvalBroker.registerUI(provider);

    const request = approvalBroker.request(pendingApproval);
    await new Promise((r) => setTimeout(r, 50));
    // Still pending: a ready view must not be abandoned mid-request
    expect(approvalBroker.pending()).toHaveLength(1);

    // Torn down while waiting: the request is denied, not lost
    approvalBroker.cancelAll();
    await expect(request).resolves.toBe(false);
  });
});