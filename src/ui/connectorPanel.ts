import * as vscode from 'vscode';
import * as crypto from 'crypto';
import { findTunnelCandidates, TunnelCandidate } from '../tunnel/tunnelLocator';
import { McpServer } from '../server/mcpServer';
import { TunnelManager } from '../tunnel/tunnelManager';
import { SecretStorage } from '../storage/secretStorage';
import { discoverCliAuthtoken } from '../storage/ngrokCliConfig';
import { getApprovalMode } from '../security/approvalPolicy';
import { activityStore, ActivityStore, ActivityEvent } from '../activity/activityStore';
import { approvalBroker, ApprovalBrokerImpl, ApprovalUI, PendingApproval } from '../security/approvalBroker';

/** Persisted wizard choice: which connection mode the user completed setup for */
type ConnectionMode = 'local' | 'public';

/** Tabs shown once setup is complete */
type ConnectorTab = 'connection' | 'activity';

/** How long ensureVisible waits for the view to resolve before giving up */
const REVEAL_TIMEOUT_MS = 1500;
const REVEAL_POLL_MS = 20;

export class ConnectorViewProvider implements vscode.WebviewViewProvider, vscode.Disposable, ApprovalUI {
  public static readonly viewId = 'llmbridge.connector';

  private view: vscode.WebviewView | null = null;
  /** True only once the webview ran its script and answered {type:'ready'} */
  private webviewReady = false;
  private viewDisposable: vscode.Disposable | null = null;
  private readonly context: vscode.ExtensionContext;
  private readonly mcpServer: McpServer;
  private readonly tunnelManager: TunnelManager;
  private readonly secretStorage: SecretStorage;
  private readonly activityStore: ActivityStore;
  private readonly approvalBroker: ApprovalBrokerImpl;
  private messageDisposable: vscode.Disposable | null = null;
  private brokerDisposable: vscode.Disposable | null = null;
  /** Approvals this view is waiting on, resolved by the webview's answer */
  private readonly approvalResolvers = new Map<string, (allow: boolean) => void>();
  /** Tab the next state push should select (null = leave the webview's choice) */
  private desiredTab: ConnectorTab | null = null;
  /** Reveal wait, shortened in tests */
  private revealTimeoutMs = REVEAL_TIMEOUT_MS;

  constructor(
    context: vscode.ExtensionContext,
    mcpServer: McpServer,
    tunnelManager: TunnelManager,
    secretStorage: SecretStorage,
    activityStore: ActivityStore,
    approvalBroker: ApprovalBrokerImpl
  ) {
    this.context = context;
    this.mcpServer = mcpServer;
    this.tunnelManager = tunnelManager;
    this.secretStorage = secretStorage;
    this.activityStore = activityStore;
    this.approvalBroker = approvalBroker;
    // Registered ONCE here (not per resolveWebviewView) so listeners don't accumulate
    this.messageDisposable = vscode.workspace.onDidChangeConfiguration(() => this.update());
    // A timeout or teardown can settle an approval without the webview answering
    this.brokerDisposable = approvalBroker.onDidChange(() => this.syncApprovalResolvers());
  }

  /**
   * Deny every approval this panel is waiting on and forget them. The broker
   * records `denied` in the feed and resolves each request false, so a tool
   * call is never left hanging until the timeout.
   */
  private denyWaitingApprovals(): void {
    for (const id of [...this.approvalResolvers.keys()]) {
      this.approvalResolvers.delete(id);
      this.approvalBroker.respond(id, false);
    }
  }

  /** Resolve promises the webview never answered (denied, timed out, torn down) */
  private syncApprovalResolvers(): void {
    if (this.approvalResolvers.size === 0) return;
    const waiting = new Set(this.approvalBroker.pending().map((approval) => approval.id));
    for (const [id, resolve] of [...this.approvalResolvers]) {
      if (!waiting.has(id)) {
        this.approvalResolvers.delete(id);
        resolve(false);
      }
    }
  }

  /** Test seam: shorten the wait for the view to appear */
  setRevealTimeoutForTesting(ms: number): void {
    this.revealTimeoutMs = ms;
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    // The view exists, but its script has not run: nothing can be shown yet
    this.webviewReady = false;
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = this.getHtml(webviewView.webview);

    if (typeof webviewView.onDidDispose === 'function') {
      this.viewDisposable = webviewView.onDidDispose(() => {
        if (this.view !== webviewView) return;
        this.view = null;
        this.webviewReady = false;
        // Closed mid-approval: deny now instead of waiting out the 5-minute
        // timeout. The feed keeps a "denied" row, so it stays visible.
        this.denyWaitingApprovals();
      });
    }

    webviewView.webview.onDidReceiveMessage(async (msg) => {
      if (msg?.type === 'ready') {
        this.webviewReady = true;
        this.pushState();
      } else if (msg?.type === 'approvalResponse') {
        // The user answered an approval inside the panel
        this.respondApproval(String(msg.id), msg.allow === true);
      } else if (msg?.type === 'activityClear') {
        activityStore.clear();
      } else if (msg?.type === 'activityTab') {
        // The webview owns the tab from here on; stop forcing it on pushes
        this.desiredTab = null;
      } else if (msg?.type === 'command') {
        vscode.commands.executeCommand(msg.command, msg.args);
      }
    });
  }

  /** Push current state into the webview (called on every state change) */
  async update(): Promise<void> {
    this.pushState();
  }

  /**
   * Ask the user for an approval inside the panel.
   * Resolves with the decision, or with null when no view can be shown (the
   * caller then falls back to the native modal).
   */
  async askApproval(pending: PendingApproval): Promise<boolean | null> {
    const revealed = await this.ensureVisible();
    if (!revealed) return null;

    return new Promise<boolean>((resolve) => {
      this.approvalResolvers.set(pending.id, resolve);
      // Show the card without stealing the editor's focus
      this.desiredTab = 'activity';
      this.pushState();
      this.promptReviewInSidebar();
    });
  }

  /** Forward an Allow/Deny click from the webview to the broker */
  respondApproval(id: string, allow: boolean): void {
    this.approvalResolvers.delete(id);
    this.approvalBroker.respond(id, allow);
    this.pushState();
  }

  /** Reveal the panel on the Activity tab (status bar item, Review action) */
  showActivity(): void {
    this.desiredTab = 'activity';
    if (this.view) {
      this.view.show?.(true);
      this.pushState();
    } else {
      void vscode.commands.executeCommand('llmbridge.connector.focus').then(
        () => this.pushState(),
        () => this.pushState()
      );
    }
  }

  show(): void {
    if (this.view) {
      this.view.show?.(true);
      this.pushState();
    } else {
      void vscode.commands.executeCommand('llmbridge.connector.focus').then(
        () => this.pushState(),
        () => this.pushState()
      );
    }
  }

  /**
   * Bring the sidebar view up when we only have the view type: focus command
   * first, then wait briefly for resolveWebviewView AND the webview's ready
   * message (a view whose script has not run yet would drop the state push and
   * the approval card with it). show(true) keeps the editor focused where the
   * API allows it.
   */
  private async ensureVisible(): Promise<boolean> {
    const shown = this.currentView();
    if (shown && this.webviewReady) {
      shown.show?.(true);
      return true;
    }
    try {
      await vscode.commands.executeCommand('llmbridge.connector.focus');
    } catch {
      // focus command may not exist (older builds): the poll below still applies
    }
    const deadline = Date.now() + this.revealTimeoutMs;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, REVEAL_POLL_MS));
      const appeared = this.currentView();
      if (appeared && this.webviewReady) {
        appeared.show?.(true);
        return true;
      }
    }
    return false;
  }

  /**
   * The view, or null. Read through a method so the compiler never narrows the
   * field to null across the awaits in ensureVisible.
   */
  private currentView(): vscode.WebviewView | null {
    return this.view;
  }

  /**
   * Timeline rows for the Activity tab: the newest 100 events, minus the
   * approvals still waiting (those are the cards on top, and a pending row
   * would duplicate them). Resolved approvals stay, so the decision shows in
   * the history.
   */
  private timelineEvents(): ActivityEvent[] {
    return this.activityStore
      .list()
      .slice(-100)
      .filter((event) => !(event.kind === 'approval' && event.status === 'pending'));
  }

  /** Non-modal nudge: an approval is waiting, review it in the sidebar */
  private promptReviewInSidebar(): void {
    const message = vscode.window.showInformationMessage(
      'LLMBridge needs approval. Review it in the sidebar.',
      'Review'
    );
    if (message && typeof message.then === 'function') {
      void message.then((choice) => {
        if (choice === 'Review') this.showActivity();
      });
    }
  }

  private async pushState(): Promise<void> {
    // The view can go away while this is awaiting (sidebar closed, disposed):
    // re-check it before touching the webview.
    const target = this.currentView();
    if (!target) return;

    const running = this.mcpServer.isRunning;
    const port = this.mcpServer.portNumber;
    const token = (await this.secretStorage.getMcpToken()) ?? '';
    const localUrl = running ? `http://127.0.0.1:${port}/mcp` : '';
    const publicUrl = this.tunnelManager.getPublicUrl();
    const health = this.tunnelManager.getHealth();
    const healthDetail = this.tunnelManager.getHealthDetail();
    const approvalMode = getApprovalMode();

    // Which screen the wizard shows: 'choice' until setup is completed, then 'running'
    const mode = this.context.workspaceState.get<ConnectionMode>('llmbridge.connection.mode');
    const screen = mode ? 'running' : 'choice';

    // Pre-detection so the choice screen can say what the machine already has
    const config = vscode.workspace.getConfiguration('llmbridge');
    const provider = config.get<string>('public.provider', 'ngrok');
    const ngrokDiag = await this.tunnelManager.getNgrokDiagnostics();
    const cloudflareDiag = this.tunnelManager.getCloudflareDiagnostics();

    // Bounded, cached scan for installers the user downloaded but never ran.
    // Only shown while the provider is NOT detected, as a recovery path.
    const [ngrokCandidates, cloudflareCandidates] = await Promise.all([
      findTunnelCandidates('ngrok'),
      findTunnelCandidates('cloudflare'),
    ]);
    const candidates = (list: TunnelCandidate[]) => list.map((c) => ({ path: c.path, kind: c.kind }));

    // Only prefill the authtoken field when we found one on the machine
    // (the user's own value, shown masked with a reveal control).
    const cliToken = ngrokDiag.authtokenSource === 'cli'
      ? (discoverCliAuthtoken().token ?? '')
      : '';
    const cloudflareTokenSet = !!(await this.secretStorage.getCloudflareToken());
    const cloudflareHostname = config.get<string>('cloudflare.hostname', '');

    target.webview.postMessage({
      type: 'state',
      screen,
      running,
      port,
      token,
      localUrl,
      publicUrl,
      tunnelHealth: health,
      tunnelHealthDetail: healthDetail,
      approvalMode,
      connectionMode: mode ?? null,
      provider,
      tunnelDomain: ngrokDiag.domain,
      cliToken,
      cloudflareTokenSet,
      cloudflareHostname,
      // Local action timeline (never sent to the AI client) and waiting approvals
      activity: this.timelineEvents(),
      approvals: this.approvalBroker.pending(),
      focusTab: this.desiredTab ?? undefined,
      workspaceName: vscode.workspace.workspaceFolders?.[0]?.name ?? 'current folder',
      detection: {
        ngrok: {
          authtokenSource: ngrokDiag.authtokenSource,
          domain: ngrokDiag.domain,
          cliAvailable: ngrokDiag.cliAvailable,
          candidates: candidates(ngrokCandidates),
        },
        cloudflare: {
          available: cloudflareDiag.available,
          path: cloudflareDiag.path,
          candidates: candidates(cloudflareCandidates),
        },
      },
    });
  }

  private getHtml(webview: vscode.Webview): string {
    const nonce = crypto.randomBytes(16).toString('base64');
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<style nonce="${nonce}">
  :root {
    --font: var(--vscode-font-family);
    --mono: var(--vscode-editor-font-family, monospace);
    --fg: var(--vscode-foreground);
    --muted: var(--vscode-descriptionForeground);
    --line: var(--vscode-panel-border, var(--vscode-widget-border));
    --btn: var(--vscode-button-background);
    --btn-fg: var(--vscode-button-foreground);
    --btn-hover: var(--vscode-button-hoverBackground);
    --btn-2: var(--vscode-button-secondaryBackground, var(--vscode-button-background));
    --btn-2-fg: var(--vscode-button-secondaryForeground, var(--vscode-button-foreground));
    --input-bg: var(--vscode-input-background);
    --input-fg: var(--vscode-input-foreground);
    --input-border: var(--vscode-input-border, var(--vscode-panel-border));
    --focus: var(--vscode-focusBorder);
    --link: var(--vscode-textLink-foreground);
    --ok: var(--vscode-testing-iconPassed, #73c991);
    --bad: var(--vscode-testing-iconFailed, #f14c4c);
    --wait: var(--vscode-testing-iconQueued, #cca700);
    --badge-bg: var(--vscode-badge-background, var(--vscode-button-background));
    --badge-fg: var(--vscode-badge-foreground, var(--vscode-button-foreground));
  }

  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 14px 12px 20px;
    color: var(--fg);
    font-family: var(--font);
    font-size: var(--vscode-font-size, 13px);
    line-height: 1.5;
  }

  .screen { display: none; }
  .screen.active { display: block; }

  h1 { font-size: 17px; font-weight: 650; margin: 0 0 4px; letter-spacing: -0.01em; }
  h2 { font-size: 14px; font-weight: 650; margin: 20px 0 8px; letter-spacing: 0.02em; text-transform: uppercase; color: var(--muted); }
  p.sub { margin: 0 0 16px; color: var(--muted); font-size: 12.5px; }

  /* wordmark row */
  .brand { display: flex; align-items: center; gap: 9px; margin-bottom: 14px; }
  .brand-mark { width: 22px; height: 22px; flex: none; }
  .brand-name { font-weight: 680; font-size: 14px; letter-spacing: -0.01em; }

  /* status pill */
  .pill {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 2px 9px; border-radius: 11px;
    font-size: 11.5px; font-weight: 620;
    border: 1px solid var(--line);
    color: var(--muted);
  }
  .pill .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--bad); flex: none; }
  .pill.running .dot { background: var(--ok); }
  .pill.running { color: var(--fg); }
  .pill.unverified .dot { background: var(--bad); }
  .pill.unverified { color: var(--fg); }
  .pill.verified .dot { background: var(--ok); }
  .pill.verified { color: var(--fg); }

  /* radio cards */
  .radio-card {
    display: block;
    border: 1px solid var(--line);
    border-radius: 5px;
    padding: 11px 13px 11px 38px;
    margin-bottom: 9px;
    cursor: pointer;
    position: relative;
  }
  .radio-card:hover { border-color: var(--focus); }
  .radio-card.selected { border-color: var(--focus); background: color-mix(in srgb, var(--focus) 12%, transparent); }
  .radio-card .radio {
    position: absolute; left: 13px; top: 12px;
    width: 13px; height: 13px; border-radius: 50%;
    border: 1.5px solid var(--muted);
  }
  .radio-card.selected .radio { border-color: var(--focus); }
  .radio-card.selected .radio::after {
    content: ""; position: absolute; inset: 2.5px;
    border-radius: 50%; background: var(--focus);
  }
  .radio-title { display: flex; align-items: center; gap: 8px; font-weight: 600; font-size: 13px; }
  .radio-desc { margin-top: 3px; color: var(--muted); font-size: 12px; }
  .badge {
    font-size: 9.5px; font-weight: 700; letter-spacing: 0.06em;
    text-transform: uppercase;
    background: var(--badge-bg); color: var(--badge-fg);
    border-radius: 3px; padding: 1.5px 5px;
  }
  .detect { margin-top: 6px; font-size: 11.5px; color: var(--muted); display: flex; align-items: center; gap: 6px; }
  .detect .dot { width: 6px; height: 6px; border-radius: 50%; background: var(--ok); flex: none; }
  .detect .dot.miss { background: var(--wait); }

  /* input with a reveal button */
  .input-row { display: flex; gap: 8px; align-items: center; }
  .input-row input { flex: 1; min-width: 0; }
  .reveal-btn {
    flex: none;
    background: var(--btn-2);
    color: var(--btn-2-fg);
    border: none;
    border-radius: 4px;
    padding: 5px 10px;
    font-family: var(--font);
    font-size: 12px;
    font-weight: 550;
    cursor: pointer;
  }
  .reveal-btn:hover { background: var(--btn-hover); }

  /* one spinner on the clicked button; every other control is blocked */
  body.busy .btn,
  body.busy .btn-tertiary,
  body.busy .link-btn,
  body.busy .reveal-btn {
    opacity: 0.45;
    pointer-events: none;
  }
  body.busy .btn.is-loading {
    opacity: 1;
    pointer-events: none;
  }
  body.busy .btn.is-loading::after {
    content: "";
    display: inline-block;
    width: 11px;
    height: 11px;
    margin-left: 8px;
    border: 1.6px solid currentColor;
    border-right-color: transparent;
    border-radius: 50%;
    animation: spin 0.7s linear infinite;
    vertical-align: -1px;
  }
  @keyframes spin { to { transform: rotate(360deg); } }

  /* settings-like row */
  .row-link {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 12px;
    width: 100%;
    background: transparent;
    border: none;
    border-bottom: 1px solid var(--line);
    color: var(--fg);
    font-family: var(--font);
    padding: 7px 0;
    font-size: 12.5px;
    cursor: pointer;
    text-align: left;
  }
  .row-link:hover .v { text-decoration: underline; }

  /* form fields */
  .field { margin: 12px 0; }
  .field label { display: block; font-size: 12px; font-weight: 600; margin-bottom: 5px; }
  .field input {
    width: 100%;
    background: var(--input-bg); color: var(--input-fg);
    border: 1px solid var(--input-border); border-radius: 4px;
    padding: 5px 8px;
    font-family: var(--mono); font-size: 12px;
  }
  .field input:focus { outline: 1px solid var(--focus); border-color: var(--focus); }
  .field .note { margin-top: 5px; font-size: 11.5px; color: var(--muted); }
  .field .note code { font-family: var(--mono); }

  /* install help block */
  .install-help {
    margin: 12px 0 4px;
    border: 1px solid var(--line);
    border-radius: 5px;
    background: var(--input-bg);
    padding: 10px 12px;
  }
  .install-help-head { font-size: 12px; font-weight: 650; margin-bottom: 6px; }
  .install-help-steps {
    margin: 0 0 8px;
    padding-left: 18px;
    font-size: 11.5px;
    color: var(--muted);
    line-height: 1.55;
  }
  .install-help-steps li { margin-bottom: 3px; }
  .install-help-steps code {
    font-family: var(--mono);
    font-size: 11px;
    background: color-mix(in srgb, var(--fg) 8%, transparent);
    border-radius: 3px;
    padding: 0 4px;
    user-select: all;
  }
  .install-help a { color: var(--link); }

  .mode-line {
    margin: 0 0 8px;
    font-size: 11.5px;
    color: var(--muted);
    border-left: 2px solid var(--line);
    padding-left: 8px;
  }
  .mode-line strong { color: var(--fg); font-weight: 600; }
  .mode-line.stable { border-left-color: var(--ok); }
  .mode-line.random { border-left-color: var(--wait); }

  .install-row { display: flex; gap: 10px; align-items: center; margin-top: 8px; }
  .install-btn {
    width: auto;
    padding: 5px 12px;
    font-size: 12px;
  }
  /* "found on this computer" recovery block */
  .found-row {
    display: block;
    margin-top: 8px;
    padding: 9px 10px;
    border: 1px dashed var(--line);
    border-radius: 5px;
    background: color-mix(in srgb, var(--focus) 6%, transparent);
    font-size: 12px;
  }
  .found-head { font-weight: 650; margin-bottom: 2px; }
  .found-note { font-size: 11.5px; color: var(--muted); margin-bottom: 7px; }
  .found-item { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 5px; }
  .found-path {
    flex: 1 1 100%;
    font-family: var(--mono);
    font-size: 11px;
    word-break: break-all;
    user-select: all;
  }
  .found-kind {
    font-size: 9.5px; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase;
    color: var(--muted);
  }
  .found-item .install-btn { flex: none; }
  .found-actions { display: flex; gap: 12px; align-items: center; margin-top: 4px; }
  .install-help-links { margin-top: 8px; display: flex; flex-direction: column; gap: 6px; align-items: flex-start; }
  .link-btn {
    background: none;
    border: none;
    color: var(--link);
    font-family: var(--font);
    font-size: 11.5px;
    cursor: pointer;
    padding: 0;
    text-decoration: underline;
  }
  .link-btn:hover { opacity: 0.8; }

  /* buttons */
  .btn {
    display: inline-flex; align-items: center; justify-content: center; gap: 7px;
    border: none; border-radius: 4px;
    padding: 7px 13px;
    font-family: var(--font); font-size: 12.5px; font-weight: 600;
    cursor: pointer;
    background: var(--btn); color: var(--btn-fg);
    width: 100%;
  }
  .btn:hover { background: var(--btn-hover); }
  .btn.block { width: 100%; }
  .btn.secondary { background: var(--btn-2); color: var(--btn-2-fg); }
  .btn.tertiary {
    background: transparent; color: var(--fg);
    border: 1px solid var(--line);
    font-weight: 550;
  }
  .btn.tertiary:hover { border-color: var(--focus); background: color-mix(in srgb, var(--focus) 10%, transparent); }
  .btn-row { display: flex; gap: 8px; margin-top: 14px; }
  .btn-row .btn { width: auto; flex: 1; }
  .btn-icon {
    width: 13px; height: 13px; flex: none;
    stroke: currentColor; fill: none; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round;
  }

  /* running screen rows */
  .row {
    display: flex; justify-content: space-between; align-items: baseline;
    gap: 12px; padding: 7px 0;
    border-bottom: 1px solid var(--line);
    font-size: 12.5px;
  }
  .row:last-of-type { border-bottom: none; }
  .row .k { color: var(--muted); flex: none; }
  .row .v { text-align: right; font-weight: 560; word-break: break-all; }
  .row .v.mono { font-family: var(--mono); font-weight: 400; }

  .endpoint-box {
    margin-top: 12px;
    border: 1px solid var(--line); border-radius: 5px;
    background: var(--input-bg);
    padding: 8px 10px;
  }
  .endpoint-label {
    font-size: 10px; font-weight: 700; letter-spacing: 0.08em;
    text-transform: uppercase; color: var(--muted); margin-bottom: 6px;
  }
  .endpoint-url {
    font-family: var(--mono); font-size: 11.5px;
    word-break: break-all; color: var(--fg);
    user-select: all;
  }
  .endpoint-url.dim { opacity: 0.55; }

  .actions { display: grid; gap: 8px; margin-top: 12px; }
  .actions-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }

  .hint { margin-top: 12px; font-size: 11.5px; color: var(--muted); }
  .hint a { color: var(--link); }

  /* tab bar: Connection / Activity, shown once setup is complete */
  .tabs {
    display: none;
    gap: 2px;
    margin: -2px 0 12px;
    border-bottom: 1px solid var(--line);
  }
  .tabs.active { display: flex; }
  .tab {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    background: none;
    border: none;
    border-bottom: 2px solid transparent;
    color: var(--muted);
    font-family: var(--font);
    font-size: 12.5px;
    font-weight: 600;
    padding: 7px 9px 6px;
    cursor: pointer;
    min-width: 0;
  }
  .tab:hover { color: var(--fg); }
  .tab.active { color: var(--fg); border-bottom-color: var(--focus); }
  .tab-badge {
    font-size: 9.5px;
    font-weight: 700;
    background: var(--badge-bg);
    color: var(--badge-fg);
    border-radius: 9px;
    padding: 1px 6px;
    min-width: 16px;
    text-align: center;
  }

  /* approval banner on the Connection tab */
  .approval-banner {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    margin-top: 10px;
    padding: 8px 10px;
    border: 1px solid var(--wait);
    border-radius: 5px;
    background: color-mix(in srgb, var(--wait) 12%, transparent);
    font-size: 12px;
  }
  .approval-banner .link-btn { font-weight: 600; }

  /* pending approval cards */
  .approval-card {
    border: 1px solid var(--wait);
    border-radius: 6px;
    background: color-mix(in srgb, var(--wait) 10%, transparent);
    padding: 10px 11px;
    margin-bottom: 10px;
  }
  .approval-card .ac-title { font-weight: 650; font-size: 12.5px; }
  .approval-card .ac-detail {
    font-family: var(--mono);
    font-size: 11.5px;
    word-break: break-all;
    margin-top: 4px;
    color: var(--fg);
  }
  .approval-card .ac-note { margin-top: 6px; font-size: 11.5px; color: var(--muted); }
  .approval-card .ac-actions { display: flex; gap: 8px; margin-top: 9px; }
  .approval-card .ac-actions .btn { width: auto; flex: 1; }
  .approval-card .ac-actions .btn[disabled] { opacity: 0.55; cursor: default; }

  /* activity feed */
  .activity-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    margin: 0 0 8px;
  }
  .activity-title { font-size: 14px; font-weight: 650; }
  .activity-clear {
    background: none;
    border: none;
    color: var(--link);
    font-family: var(--font);
    font-size: 11.5px;
    cursor: pointer;
    padding: 0;
    text-decoration: underline;
  }
  .activity-empty { color: var(--muted); font-size: 12px; line-height: 1.6; }
  .activity-note { color: var(--wait); font-size: 11.5px; margin: 0 0 8px; }
  .activity-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    max-height: 62vh;
    overflow-y: auto;
    padding-right: 2px;
  }
  .activity-list details { border-bottom: 1px solid var(--line); }
  .activity-list details:last-child { border-bottom: none; }
  .activity-row {
    display: flex;
    align-items: flex-start;
    gap: 7px;
    list-style: none;
    cursor: pointer;
    padding: 5px 0;
  }
  .activity-row::-webkit-details-marker { display: none; }
  .activity-row:focus-visible { outline: 1px solid var(--focus); }
  .ev-dot {
    width: 8px; height: 8px;
    border-radius: 50%;
    flex: none;
    margin-top: 5px;
    background: var(--wait);
  }
  .ev-dot.ok { background: var(--ok); }
  .ev-dot.error, .ev-dot.denied, .ev-dot.timeout { background: var(--bad); }
  .ev-dot.allowed, .ev-dot.pending { background: var(--wait); }
  .ev-body {
    font-family: var(--mono);
    font-size: 11px;
    line-height: 1.5;
    white-space: pre-wrap;
    word-break: break-word;
    background: var(--input-bg);
    border: 1px solid var(--line);
    border-radius: 4px;
    padding: 7px 8px;
    margin: 2px 0 8px;
    max-height: 220px;
    overflow-y: auto;
    user-select: text;
  }
  .ev-main { flex: 1 1 auto; min-width: 0; }
  .ev-title {
    font-size: 12.5px;
    line-height: 1.45;
    word-break: break-word;
  }
  .ev-meta {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
    font-size: 10.5px;
    color: var(--muted);
    margin-top: 1px;
  }
  .ev-meta .ev-status { font-weight: 650; text-transform: uppercase; letter-spacing: 0.05em; }
  .ev-status.ok, .ev-status.allowed { color: var(--ok); }
  .ev-status.error, .ev-status.denied, .ev-status.timeout { color: var(--bad); }
  .ev-status.running, .ev-status.pending { color: var(--wait); }

  @media (max-width: 360px) {
    body { padding: 10px 8px 16px; }
    .tab { padding: 7px 6px 6px; }
    .ev-meta { gap: 6px; }
  }
</style>
</head>
<body>

<!-- tabs: only shown once setup is complete -->
<div class="tabs" id="tab-bar">
  <button type="button" class="tab active" id="tab-connection" data-tab="connection">Connection</button>
  <button type="button" class="tab" id="tab-activity" data-tab="activity">Activity <span class="tab-badge" id="activity-badge" style="display:none">0</span></button>
</div>

<!-- ================= SCREEN 1: how do you want to connect ================= -->
<section class="screen" id="screen-choice">
  <div class="brand">
    <svg class="brand-mark" viewBox="0 0 128 128" aria-hidden="true">
      <rect x="0" y="0" width="128" height="128" rx="26" fill="currentColor"/>
      <path d="M26 92 Q64 40 102 92" fill="none" stroke="#FAFAF9" stroke-width="9" stroke-linecap="round"/>
      <line x1="20" y1="98" x2="108" y2="98" stroke="#FAFAF9" stroke-width="9" stroke-linecap="round"/>
    </svg>
    <span class="brand-name">LLMBridge</span>
  </div>
  <h1>How do you want LLMBridge to connect?</h1>
  <p class="sub">You can change this later with <b>Configure Connection</b>.</p>

  <div class="radio-card selected" role="radio" tabindex="0" aria-checked="true" data-choice="local">
    <span class="radio"></span>
    <span class="radio-title">Localhost <span class="badge">Recommended</span></span>
    <span class="radio-desc">Only accessible from this computer. Use with local MCP clients and IDE plugins.</span>
  </div>

  <div class="radio-card" role="radio" tabindex="0" aria-checked="false" data-choice="public">
    <span class="radio"></span>
    <span class="radio-title">Public connection</span>
    <span class="radio-desc">Expose through an HTTPS tunnel so Claude, ChatGPT, and Gemini in a browser can call your workspace.</span>
    <span class="detect" id="detect-public"></span>
  </div>

  <div class="btn-row">
    <button class="btn" id="btn-choice-continue">Continue</button>
  </div>
</section>

<!-- ================= SCREEN 2: tunnel provider ================= -->
<section class="screen" id="screen-provider">
  <h1>Tunnel provider</h1>
  <p class="sub">How do you want to connect?</p>

  <h2>Tunnel provider</h2>
  <div class="radio-card selected" role="radio" tabindex="0" aria-checked="true" data-provider="ngrok">
    <span class="radio"></span>
    <span class="radio-title">Ngrok</span>
    <span class="radio-desc">Reserved domains and production-friendly tunnels. Requires an ngrok account.</span>
    <span class="detect" id="detect-ngrok"></span>
    <span class="install-row" id="ngrok-install" style="display:none">
      <button type="button" class="btn install-btn" id="btn-install-ngrok">Install ngrok</button>
      <button type="button" class="link-btn" id="btn-dl-ngrok">download page</button>
    </span>
    <div class="found-row" id="ngrok-found" style="display:none"></div>
  </div>

  <div class="radio-card" role="radio" tabindex="0" aria-checked="false" data-provider="cloudflare">
    <span class="radio"></span>
    <span class="radio-title">Cloudflare quick tunnel</span>
    <span class="radio-desc">Instant trycloudflare.com URL via cloudflared. No Cloudflare account.</span>
    <span class="detect" id="detect-cloudflare"></span>
    <span class="install-row" id="cloudflare-install" style="display:none">
      <button type="button" class="btn install-btn" id="btn-install-cloudflare">Install cloudflared</button>
      <button type="button" class="link-btn" id="btn-dl-cloudflare">download page</button>
    </span>
    <div class="found-row" id="cloudflare-found" style="display:none"></div>
  </div>

  <div id="ngrok-fields">
    <div class="field">
      <label for="input-authtoken">ngrok Authtoken</label>
      <div class="input-row">
        <input type="password" id="input-authtoken" placeholder="Enter your ngrok authtoken" autocomplete="off" spellcheck="false">
        <button type="button" class="reveal-btn" id="btn-reveal" aria-label="Show or hide the authtoken">Show</button>
      </div>
      <div class="note" id="authtoken-note"></div>
    </div>
    <div class="field">
      <div class="mode-line" id="ngrok-mode"></div>
      <label for="input-domain">Static Domain (optional)</label>
      <input type="text" id="input-domain" placeholder="e.g. your-name.ngrok-free.app" autocomplete="off" spellcheck="false">
      <div class="note">Stored in settings, not secrets. Without it, a random URL is used per restart.</div>
    </div>
  </div>

  <div id="cloudflare-note" style="display:none">
    <div class="field">
      <div class="note" id="cloudflare-status"></div>
    </div>
    <div class="field">
      <div class="mode-line" id="cf-mode"></div>
      <label for="input-cf-token">Cloudflare tunnel token (optional)</label>
      <div class="input-row">
        <input type="password" id="input-cf-token" placeholder="Leave blank for a quick tunnel" autocomplete="off" spellcheck="false">
        <button type="button" class="reveal-btn" id="btn-reveal-cf" aria-label="Show or hide the tunnel token">Show</button>
      </div>
      <div class="note">Named tunnels (Cloudflare Zero Trust → Networks → Tunnels) give a stable hostname. Route it to http://localhost:PORT and set llmbridge.mcp.port to that same PORT. Leave the token blank for a random trycloudflare.com URL with no account.</div>
    </div>
    <div class="field">
      <label for="input-cf-host">Public hostname (optional)</label>
      <input type="text" id="input-cf-host" placeholder="e.g. llmbridge.example.com" autocomplete="off" spellcheck="false">
      <div class="note">The hostname routed to this tunnel in Cloudflare. Required when a token is set.</div>
    </div>
  </div>

  <!-- install help: shown when the selected provider is not set up yet -->
  <div class="install-help" id="install-help" style="display:none">
    <div class="install-help-head" id="install-help-title"></div>
    <ol class="install-help-steps" id="install-help-steps"></ol>
    <button type="button" class="btn tertiary" id="btn-tunnel-guide">Open the full install guide</button>
    <div class="install-help-links">
      <button type="button" class="link-btn" id="btn-locate-binary">Locate the file…</button>
      <button type="button" class="link-btn" id="btn-refresh-detect">I installed it, refresh detection</button>
    </div>
  </div>

  <div class="btn-row">
    <button class="btn secondary" id="btn-back">Back</button>
    <button class="btn" id="btn-provider-continue">Continue</button>
  </div>
</section>

<!-- ================= SCREEN 3: running ================= -->
<section class="screen" id="screen-running">
  <div class="brand">
    <svg class="brand-mark" viewBox="0 0 128 128" aria-hidden="true">
      <rect x="0" y="0" width="128" height="128" rx="26" fill="currentColor"/>
      <path d="M26 92 Q64 40 102 92" fill="none" stroke="#FAFAF9" stroke-width="9" stroke-linecap="round"/>
      <line x1="20" y1="98" x2="108" y2="98" stroke="#FAFAF9" stroke-width="9" stroke-linecap="round"/>
    </svg>
    <span class="brand-name">LLMBridge</span>
    <span style="flex:1"></span>
    <span class="pill" id="status-pill"><span class="dot"></span><span id="status-text">Stopped</span></span>
  </div>

  <div class="row"><span class="k">Workspace</span><span class="v" id="v-workspace">not set</span></div>
  <div class="row"><span class="k">Connection</span><span class="v" id="v-connection">not set</span></div>
  <button class="row row-link" id="btn-approvals" type="button">
    <span class="k">Approvals</span>
    <span class="v" id="v-approvals">not set</span>
  </button>

  <div class="endpoint-box">
    <div class="endpoint-label">MCP endpoint</div>
    <div class="endpoint-url dim" id="v-endpoint">Start the server to see the endpoint.</div>
  </div>

  <div class="approval-banner" id="approval-banner" style="display:none">
    <span id="approval-banner-text">An approval is waiting</span>
    <button type="button" class="link-btn" id="btn-review-approval">Review</button>
  </div>

  <div class="actions">
    <button class="btn" id="btn-toggle">Start server</button>
    <div class="actions-grid">
      <button class="btn tertiary" id="btn-copy-full">Copy with token</button>
      <button class="btn tertiary" id="btn-copy-plain">Copy without token</button>
    </div>
    <div class="actions-grid">
      <button class="btn tertiary" id="btn-copy-token">Copy token</button>
      <button class="btn tertiary" id="btn-regenerate">Regenerate token</button>
    </div>
    <div class="actions-grid">
      <button class="btn tertiary" id="btn-restart">Restart</button>
      <button class="btn tertiary" id="btn-docs">Connect guide</button>
    </div>
    <div class="actions-grid">
      <button class="btn tertiary" id="btn-configure">Configure Connection</button>
      <button class="btn tertiary" id="btn-settings">Open Settings</button>
    </div>
  </div>

  <div class="hint" id="tunnel-detail"></div>
  <div class="hint">Paste the endpoint into Claude, ChatGPT, or Gemini. For ChatGPT and Gemini choose <b>No authentication</b>: the token in the URL is the auth.</div>
</section>

<!-- ================= SCREEN: activity feed (what the AI did) ================= -->
<section class="screen" id="screen-activity">
  <div class="activity-head">
    <span class="activity-title">Activity</span>
    <button type="button" class="activity-clear" id="btn-clear-activity">Clear</button>
  </div>
  <div class="activity-note" id="activity-note" style="display:none">
    Clear the feed? Press Clear again to confirm.
  </div>

  <div id="approvals-list"></div>

  <div id="activity-empty" class="activity-empty" style="display:none">
    No agent activity yet. Ask your AI client to do something.
  </div>

  <div class="activity-list" id="activity-list"></div>

  <div class="hint">Commands run, files edited, and approvals, in order. The conversation itself stays in your AI client. This feed is local only.</div>
</section>

<script nonce="${nonce}">
  var vscode = acquireVsCodeApi();
  vscode.postMessage({ type: 'ready' });

  var state = {
    screen: 'choice', running: false, port: 0, token: '',
    localUrl: '', publicUrl: null, tunnelHealth: null, tunnelHealthDetail: null,
    approvalMode: 'always', connectionMode: null, provider: 'ngrok',
    tunnelDomain: '', cliToken: '', workspaceName: 'current folder',
    cloudflareTokenSet: false, cloudflareHostname: '',
    activity: [], approvals: [], focusTab: undefined,
    detection: {
      ngrok: { authtokenSource: 'none', domain: '', cliAvailable: false, candidates: [] },
      cloudflare: { available: false, path: 'cloudflared', candidates: [] }
    }
  };

  var choice = 'local';         // wizard screen 1 selection
  var provider = 'ngrok';       // wizard screen 2 selection
  var localStep = null;         // 'provider' while the user is on step 2
  var activeTab = 'connection'; // tab inside the panel once setup is complete
  var submitting = null;        // approval card whose Allow/Deny was just clicked
  var clearArmed = false;       // Clear needs a second click to confirm

  function $(id) { return document.getElementById(id); }
  function post(msg) { vscode.postMessage(msg); }

  // One visible spinner on the clicked button; every other control is blocked.
  var busy = false;
  var busyTimer = null;
  function setBusy(on, btnId) {
    busy = on;
    var loading = document.querySelectorAll('.btn.is-loading');
    for (var i = 0; i < loading.length; i++) { loading[i].classList.remove('is-loading'); }
    document.body.classList.toggle('busy', on);
    if (on && btnId) {
      var el = $(btnId);
      if (el) { el.classList.add('is-loading'); }
    }
    if (on) {
      if (busyTimer) { clearTimeout(busyTimer); }
      // Generous ceiling: this is only a safety net for a missed state push
      busyTimer = setTimeout(function () { setBusy(false); }, 900000);
    } else if (busyTimer) {
      clearTimeout(busyTimer);
      busyTimer = null;
    }
  }

  function showScreen(name) {
    var screens = document.querySelectorAll('.screen');
    for (var i = 0; i < screens.length; i++) { screens[i].classList.remove('active'); }
    $('screen-' + name).classList.add('active');
  }

  function currentScreen() {
    var screens = document.querySelectorAll('.screen');
    for (var i = 0; i < screens.length; i++) {
      if (screens[i].classList.contains('active')) return screens[i].id.replace('screen-', '');
    }
    return null;
  }

  function sourceLabel(src) {
    if (src === 'secret') return 'found in VS Code SecretStorage';
    if (src === 'setting') return 'found in settings';
    if (src === 'env') return 'found in NGROK_AUTHTOKEN';
    if (src === 'cli') return 'found in your ngrok CLI config';
    return 'not configured';
  }

  function renderDetection() {
    var d = state.detection;
    // choice screen: what this machine already has
    var parts = [];
    if (d.ngrok.authtokenSource !== 'none') parts.push('ngrok: ' + sourceLabel(d.ngrok.authtokenSource) + (d.ngrok.domain ? ' (' + d.ngrok.domain + ')' : ''));
    else parts.push('ngrok: no authtoken yet');
    parts.push(d.cloudflare.available ? 'cloudflared: installed' : 'cloudflared: not found on PATH');
    $('detect-public').innerHTML = '';
    var n = 0;
    for (var i = 0; i < parts.length; i++) {
      var s = document.createElement('span');
      s.textContent = (n++ > 0 ? ' · ' : '') + parts[i];
      $('detect-public').appendChild(s);
    }

    // provider screen: ngrok detection
    var det = d.ngrok.authtokenSource !== 'none'
      ? 'Authtoken ' + sourceLabel(d.ngrok.authtokenSource) + '. Leave the field blank to keep using it, or paste a different one.'
      : 'No authtoken found yet. Get one at dashboard.ngrok.com/get-started/your-authtoken.';
    $('detect-ngrok').innerHTML = '';
    var dot = document.createElement('span');
    dot.className = 'dot' + (d.ngrok.authtokenSource === 'none' ? ' miss' : '');
    var txt = document.createElement('span');
    txt.textContent = det;
    $('detect-ngrok').appendChild(dot); $('detect-ngrok').appendChild(txt);
    if (d.ngrok.authtokenSource === 'none') { $('authtoken-note').textContent = ''; }
    else { $('authtoken-note').textContent = 'Blank = keep the ' + sourceLabel(d.ngrok.authtokenSource) + ' token.'; }

    // provider screen: cloudflared detection
    var cloudflareNote = d.cloudflare.available
      ? 'cloudflared found' + (d.cloudflare.path !== 'cloudflared' ? ' at ' + d.cloudflare.path : '') + '. We check it before every tunnel start.'
      : 'cloudflared was not found on PATH. Install it with the steps below, then reload VS Code.';
    if (!d.cloudflare.available && d.cloudflare.candidates.length) {
      cloudflareNote += ' A downloaded copy is on this computer — run it below, then click Check again.';
    }
    $('cloudflare-status').textContent = cloudflareNote;

    // URL stability summary: stable vs random per restart
    var ngrokMode = $('ngrok-mode');
    if (d.ngrok.domain) {
      ngrokMode.className = 'mode-line stable';
      ngrokMode.innerHTML = 'Current mode: <strong>stable URL</strong> at https://' + d.ngrok.domain + '. The URL survives restarts.';
    } else {
      ngrokMode.className = 'mode-line random';
      ngrokMode.innerHTML = 'Current mode: <strong>random URL</strong>, changes on every restart. Set a static domain below to make it permanent.';
    }

    var cfMode = $('cf-mode');
    if (state.cloudflareTokenSet && state.cloudflareHostname) {
      cfMode.className = 'mode-line stable';
      cfMode.innerHTML = 'Current mode: <strong>named tunnel</strong> at https://' + state.cloudflareHostname + '. The URL survives restarts.';
    } else if (state.cloudflareTokenSet) {
      cfMode.className = 'mode-line random';
      cfMode.innerHTML = 'A tunnel token is saved but no public hostname is set. Add the hostname below, or the tunnel cannot be reached.';
    } else {
      cfMode.className = 'mode-line random';
      cfMode.innerHTML = 'Current mode: <strong>quick tunnel</strong>, random trycloudflare.com URL on every restart and no account. Add a token and hostname below for a stable URL.';
    }

    // install buttons inside the provider cards
    $('ngrok-install').style.display = d.ngrok.cliAvailable ? 'none' : 'flex';
    $('cloudflare-install').style.display = d.cloudflare.available ? 'none' : 'flex';

    renderFoundRow('ngrok');
    renderFoundRow('cloudflare');
    renderInstallHelp();
  }

  /**
   * "Found on this computer": the installer or portable binary the scan located
   * for a provider that is still not detected. Every action needs a click; the
   * extension then confirms before anything runs.
   */
  function renderFoundRow(which) {
    var row = $(which + '-found');
    if (!row) return;
    row.innerHTML = '';
    var det = state.detection[which];
    var list = (det && det.candidates) || [];
    var detected = which === 'ngrok' ? det.cliAvailable : det.available;
    if (detected || list.length === 0) {
      row.style.display = 'none';
      return;
    }

    row.style.display = 'block';

    var head = document.createElement('div');
    head.className = 'found-head';
    head.textContent = 'Found on this computer';
    row.appendChild(head);

    var note = document.createElement('div');
    note.className = 'found-note';
    note.textContent = 'If you closed the installer window, run the downloaded file below, then click Check again.';
    row.appendChild(note);

    for (var i = 0; i < list.length; i++) {
      (function (candidate) {
        var item = document.createElement('div');
        item.className = 'found-item';

        var p = document.createElement('span');
        p.className = 'found-path';
        p.textContent = candidate.path;
        item.appendChild(p);

        var tag = document.createElement('span');
        tag.className = 'found-kind';
        tag.textContent = candidate.kind === 'binary' ? 'ready to use' : candidate.kind;
        item.appendChild(tag);

        var run = document.createElement('button');
        run.type = 'button';
        run.className = 'btn install-btn';
        run.textContent = candidate.kind === 'binary' ? 'Use this file' : 'Run installer';
        run.addEventListener('click', function (e) {
          e.stopPropagation();
          if (busy) return;
          setBusy(true);
          post({
            type: 'command',
            command: candidate.kind === 'binary' ? 'llmbridge.useTunnelBinary' : 'llmbridge.runTunnelInstaller',
            args: { provider: which, path: candidate.path }
          });
        });
        item.appendChild(run);
        row.appendChild(item);
      })(list[i]);
    }

    var actions = document.createElement('div');
    actions.className = 'found-actions';

    var check = document.createElement('button');
    check.type = 'button';
    check.className = 'link-btn';
    check.textContent = 'Check again';
    check.addEventListener('click', function (e) {
      e.stopPropagation();
      if (busy) return;
      setBusy(true, 'btn-install-' + which);
      post({ type: 'command', command: 'llmbridge.refreshTunnelDetection', args: { provider: which } });
    });
    actions.appendChild(check);

    var locate = document.createElement('button');
    locate.type = 'button';
    locate.className = 'link-btn';
    locate.textContent = 'Locate the file…';
    locate.addEventListener('click', function (e) {
      e.stopPropagation();
      if (busy) return;
      setBusy(true);
      post({ type: 'command', command: 'llmbridge.locateTunnelBinary', args: { provider: which } });
    });
    actions.appendChild(locate);

    row.appendChild(actions);
  }

  /** Show step-by-step install help when the selected provider is not ready */
  function renderInstallHelp() {
    var help = $('install-help');
    var needsInstall = (provider === 'ngrok' && !state.detection.ngrok.cliAvailable)
      || (provider === 'cloudflare' && !state.detection.cloudflare.available);

    if (!needsInstall) {
      help.style.display = 'none';
      return;
    }

    help.style.display = 'block';
    var title = $('install-help-title');
    var steps = $('install-help-steps');
    steps.innerHTML = '';

    function add(html) {
      var li = document.createElement('li');
      li.innerHTML = html;
      steps.appendChild(li);
    }

    if (provider === 'ngrok') {
      title.textContent = 'ngrok is not installed yet';
      add('Install the ngrok CLI. Windows: <code>winget install ngrok -s msstore</code> or download from <a href="https://ngrok.com/download">ngrok.com/download</a>.');
      add('macOS: <code>brew install ngrok</code>. Linux: download the archive from <a href="https://download.ngrok.com/linux">download.ngrok.com/linux</a>.');
      add('Sign up at <a href="https://dashboard.ngrok.com/signup">dashboard.ngrok.com</a>, then copy your token from <a href="https://dashboard.ngrok.com/get-started/your-authtoken">Your Authtoken</a>.');
      add('Run <code>ngrok config add-authtoken YOUR_TOKEN</code> in a terminal.');
      add('Reload VS Code (Command Palette: Developer: Reload Window), then reopen this panel.');
    } else {
      title.textContent = 'cloudflared is not installed yet';
      add('Windows: download the MSI from <a href="https://github.com/cloudflare/cloudflared/releases/latest">github.com/cloudflare/cloudflared/releases</a> (cloudflared-windows-amd64.msi).');
      add('macOS: <code>brew install cloudflared</code>.');
      add('Linux: download the binary from the same releases page, then <code>sudo mv cloudflared /usr/local/bin/</code> and <code>chmod +x /usr/local/bin/cloudflared</code>.');
      add('Verify with <code>cloudflared --version</code>, then reload VS Code.');
    }

    $('btn-tunnel-guide').style.display = 'block';
  }

  function renderRunning() {
    var pill = $('status-pill');
    pill.classList.remove('running', 'verified', 'unverified');
    if (!state.running) { $('status-text').textContent = 'Stopped'; }
    else if (state.publicUrl && state.tunnelHealth === 'verified') {
      pill.classList.add('verified'); $('status-text').textContent = 'Connected';
    } else if (state.publicUrl && state.tunnelHealth === 'unverified') {
      pill.classList.add('unverified'); $('status-text').textContent = 'Tunnel unverified';
    } else if (state.publicUrl) { pill.classList.add('running'); $('status-text').textContent = 'Connected'; }
    else { pill.classList.add('running'); $('status-text').textContent = 'Running'; }

    $('v-workspace').textContent = state.workspaceName || 'current folder';
    $('v-connection').textContent = state.publicUrl
      ? ('Public (' + state.provider + (state.tunnelDomain ? ' · ' + state.tunnelDomain : '') + ')')
      : (state.running ? 'Localhost' : 'not set');
    $('v-approvals').textContent = state.approvalMode === 'always'
      ? 'ask before every risky action'
      : (state.approvalMode === 'auto' ? 'auto-approve, no prompts' : 'auto-approve reads only');
    $('btn-toggle').textContent = state.running ? 'Stop server' : 'Start server';

    var ep = state.publicUrl ? state.publicUrl.replace(/\\/$/, '') + '/mcp' : state.localUrl;
    var epEl = $('v-endpoint');
    if (ep && state.token) {
      epEl.textContent = ep + '?access_token=' + state.token;
      epEl.classList.remove('dim');
    } else if (ep) {
      epEl.textContent = ep;
      epEl.classList.remove('dim');
    } else {
      epEl.textContent = 'Start the server to see the endpoint.';
      epEl.classList.add('dim');
    }

    var detail = '';
    // One line pointing at the Activity tab while an approval waits
    var approvals = state.approvals || [];
    var banner = $('approval-banner');
    if (approvals.length > 0) {
      banner.style.display = 'flex';
      $('approval-banner-text').textContent = approvals.length === 1
        ? '1 approval waiting. Review'
        : approvals.length + ' approvals waiting. Review';
    } else {
      banner.style.display = 'none';
    }
    if (state.publicUrl && state.tunnelHealth === 'unverified') {
      detail = 'Tunnel check failed: ' + (state.tunnelHealthDetail || 'the public URL did not answer') + '. Remote clients cannot connect yet.';
    } else if (state.publicUrl && state.tunnelHealth === 'verified') {
      detail = 'Tunnel verified with a real MCP request.';
    }
    $('tunnel-detail').textContent = detail;
  }

  function render() {
    renderTabs();
    if (state.screen === 'running' && activeTab === 'activity') {
      showScreen('activity');
      renderActivity();
      return;
    }
    showScreen(state.screen);
    renderDetection();
    if (state.screen === 'running') { renderRunning(); }
  }

  /** Tab bar: Connection / Activity, visible once setup is complete */
  function renderTabs() {
    var bar = $('tab-bar');
    var setupComplete = state.screen === 'running';
    bar.classList.toggle('active', setupComplete);
    if (!setupComplete) { activeTab = 'connection'; }
    $('tab-connection').classList.toggle('active', activeTab === 'connection');
    $('tab-activity').classList.toggle('active', activeTab === 'activity');
    var badge = $('activity-badge');
    var count = (state.approvals || []).length;
    badge.style.display = count > 0 ? 'inline-block' : 'none';
    badge.textContent = String(count);
  }

  /** Activity tab: waiting approvals first, then the timeline */
  function renderActivity() {
    renderApprovals();
    renderTimeline();
  }

  /**
   * The empty state only applies to a genuinely empty feed. With a waiting
   * approval the cards above already show what is happening.
   */
  function feedIsEmpty() {
    var waiting = (state.approvals || []).length > 0;
    return !waiting && (state.activity || []).length === 0;
  }

  function renderApprovals() {
    var host = $('approvals-list');
    host.innerHTML = '';
    var approvals = state.approvals || [];
    for (var i = 0; i < approvals.length; i++) {
      (function (approval) {
        var card = document.createElement('div');
        card.className = 'approval-card';

        var title = document.createElement('div');
        title.className = 'ac-title';
        title.textContent = 'Approval needed: ' + approval.action;
        card.appendChild(title);

        if (approval.detail) {
          var detail = document.createElement('div');
          detail.className = 'ac-detail';
          detail.textContent = approval.detail;
          card.appendChild(detail);
        }

        var note = document.createElement('div');
        note.className = 'ac-note';
        note.textContent = 'The agent is waiting.';
        card.appendChild(note);

        var actions = document.createElement('div');
        actions.className = 'ac-actions';

        function button(label, className, allow) {
          var el = document.createElement('button');
          el.type = 'button';
          el.className = className;
          var sending = submitting && submitting.id === approval.id && submitting.allow === allow;
          el.textContent = sending ? 'Sending…' : label;
          el.disabled = !!submitting;
          el.addEventListener('click', function () { answerApproval(approval.id, allow); });
          return el;
        }
        actions.appendChild(button('Allow', 'btn', true));
        actions.appendChild(button('Deny', 'btn secondary', false));
        card.appendChild(actions);
        host.appendChild(card);
      })(approvals[i]);
    }
  }

  function answerApproval(id, allow) {
    if (submitting) return;
    submitting = { id: id, allow: allow };
    renderApprovals();
    post({ type: 'approvalResponse', id: id, allow: allow });
  }

  /** Ordered timeline, oldest first. Only auto-scrolls when already at the end */
  function renderTimeline() {
    var feed = $('activity-list');
    var nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 60;
    var events = state.activity || [];
    feed.innerHTML = '';
    var empty = $('activity-empty');
    empty.style.display = feedIsEmpty() ? 'block' : 'none';
    for (var i = 0; i < events.length; i++) { feed.appendChild(activityRow(events[i])); }
    if (nearBottom) { feed.scrollTop = feed.scrollHeight; }
  }

  function activityRow(event) {
    var details = document.createElement('details');

    var summary = document.createElement('summary');
    summary.className = 'activity-row';

    var dot = document.createElement('span');
    dot.className = 'ev-dot ' + event.status;
    summary.appendChild(dot);

    var main = document.createElement('span');
    main.className = 'ev-main';

    var title = document.createElement('span');
    title.className = 'ev-title';
    title.textContent = event.title;
    main.appendChild(title);

    var meta = document.createElement('span');
    meta.className = 'ev-meta';
    var time = document.createElement('span');
    time.textContent = formatTime(event.ts);
    meta.appendChild(time);
    if (event.tool) {
      var tool = document.createElement('span');
      tool.textContent = event.tool;
      meta.appendChild(tool);
    }
    var status = document.createElement('span');
    status.className = 'ev-status ' + event.status;
    status.textContent = statusLabel(event);
    meta.appendChild(status);
    if (typeof event.durationMs === 'number') {
      var duration = document.createElement('span');
      duration.textContent = formatDuration(event.durationMs);
      meta.appendChild(duration);
    }
    main.appendChild(meta);
    summary.appendChild(main);
    details.appendChild(summary);

    if (event.detail) {
      var body = document.createElement('div');
      body.className = 'ev-body';
      body.textContent = event.detail;
      details.appendChild(body);
    }
    return details;
  }

  function statusLabel(event) {
    if (event.status === 'running') return 'running';
    if (event.status === 'ok') return 'done';
    if (event.status === 'error') return 'failed';
    if (event.status === 'pending') return 'waiting';
    if (event.status === 'allowed') return 'allowed';
    if (event.status === 'denied') return 'denied';
    if (event.status === 'timeout') return 'timed out';
    return String(event.status);
  }

  function formatTime(ts) {
    var d = new Date(ts);
    function pad(n) { return (n < 10 ? '0' : '') + n; }
    return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }

  function formatDuration(ms) {
    if (ms < 1000) return ms + ' ms';
    return (ms / 1000).toFixed(1) + ' s';
  }

  function selectTab(name) {
    if (name !== 'connection' && name !== 'activity') return;
    activeTab = name;
    post({ type: 'activityTab', tab: name });
    render();
  }

  // ---- wizard interactions ----
  var cards = document.querySelectorAll('.radio-card');
  for (var i = 0; i < cards.length; i++) {
    (function (card) {
      card.addEventListener('click', function () {
        var group = card.parentElement;
        var siblings = group.querySelectorAll('.radio-card');
        for (var j = 0; j < siblings.length; j++) {
          siblings[j].classList.remove('selected');
          siblings[j].setAttribute('aria-checked', 'false');
        }
        card.classList.add('selected');
        card.setAttribute('aria-checked', 'true');
        if (card.hasAttribute('data-choice')) {
          choice = card.getAttribute('data-choice');
        }
        if (card.hasAttribute('data-provider')) {
          provider = card.getAttribute('data-provider');
          $('ngrok-fields').style.display = provider === 'ngrok' ? 'block' : 'none';
          $('cloudflare-note').style.display = provider === 'cloudflare' ? 'block' : 'none';
          renderInstallHelp();
        }
      });
    })(cards[i]);
  }

  // keyboard activation for the radio cards
  var radios = document.querySelectorAll('.radio-card');
  for (var r = 0; r < radios.length; r++) {
    radios[r].addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        this.click();
      }
    });
  }

  $('btn-choice-continue').addEventListener('click', function () {
    if (busy) return;
    if (choice === 'local') {
      setBusy(true, 'btn-choice-continue');
      post({ type: 'command', command: 'llmbridge.wizardLocal' });
    } else {
      // Prefill from what this machine already has before showing step 2
      $('input-authtoken').value = state.cliToken || '';
      $('input-domain').value = state.tunnelDomain || '';
      $('input-domain').placeholder = state.tunnelDomain || 'e.g. your-name.ngrok-free.app';
      localStep = 'provider';
      showScreen('provider');
    }
  });

  $('btn-back').addEventListener('click', function () {
    if (busy) return;                       // no going back while a step is running
    localStep = null;
    showScreen('choice');
  });

  $('btn-provider-continue').addEventListener('click', function () {
    if (busy) return;
    setBusy(true, 'btn-provider-continue');   // also disables Back until the state push lands
    var args = { provider: provider };
    if (provider === 'ngrok') {
      args.authtoken = $('input-authtoken').value || '';
      args.domain = $('input-domain').value || '';
    } else {
      args.cfToken = $('input-cf-token').value || '';
      args.cfHost = $('input-cf-host').value || '';
    }
    post({ type: 'command', command: 'llmbridge.wizardPublic', args: args });
  });

  // show/hide the cloudflare token
  $('btn-reveal-cf').addEventListener('click', function () {
    var input = $('input-cf-token');
    var showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    this.textContent = showing ? 'Show' : 'Hide';
  });

  // show/hide the authtoken
  $('btn-reveal').addEventListener('click', function () {
    var input = $('input-authtoken');
    var showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    this.textContent = showing ? 'Show' : 'Hide';
  });

  // ---- running screen interactions ----
  $('btn-copy-full').addEventListener('click', function () {
    post({ type: 'command', command: 'llmbridge.copyMcpEndpointWithToken' });
  });
  $('btn-copy-plain').addEventListener('click', function () {
    post({ type: 'command', command: 'llmbridge.copyMcpEndpoint' });
  });
  $('btn-copy-token').addEventListener('click', function () {
    post({ type: 'command', command: 'llmbridge.copyMcpToken' });
  });
  $('btn-settings').addEventListener('click', function () {
    post({ type: 'command', command: 'llmbridge.openSettings' });
  });
  $('btn-configure').addEventListener('click', function () {
    if (busy) return;
    setBusy(true, 'btn-configure');
    post({ type: 'command', command: 'llmbridge.wizardReconfigure' });
  });
  $('btn-restart').addEventListener('click', function () {
    if (busy) return;
    setBusy(true, 'btn-restart');
    post({ type: 'command', command: 'llmbridge.restart' });
  });
  $('btn-regenerate').addEventListener('click', function () {
    if (busy) return;
    setBusy(true, 'btn-regenerate');
    post({ type: 'command', command: 'llmbridge.regenerateToken' });
  });
  // One primary button: Start when stopped, Stop when running
  $('btn-toggle').addEventListener('click', function () {
    if (busy) return;
    setBusy(true, 'btn-toggle');
    post({ type: 'command', command: state.running ? 'llmbridge.stop' : 'llmbridge.start' });
  });
  $('btn-approvals').addEventListener('click', function () {
    post({ type: 'command', command: 'llmbridge.openSettings' });
  });
  $('btn-tunnel-guide').addEventListener('click', function () {
    post({ type: 'command', command: 'llmbridge.openTunnelGuide' });
  });
  $('btn-refresh-detect').addEventListener('click', function () {
    post({ type: 'command', command: 'llmbridge.refreshTunnelDetection' });
  });
  // Always available while the selected provider is not detected: pick the
  // binary by hand when neither the scan nor the package manager finds it.
  $('btn-locate-binary').addEventListener('click', function () {
    if (busy) return;
    setBusy(true, 'btn-provider-continue');
    post({ type: 'command', command: 'llmbridge.locateTunnelBinary', args: { provider: provider } });
  });
  $('btn-install-ngrok').addEventListener('click', function (e) {
    e.stopPropagation();
    if (busy) return;
    setBusy(true, 'btn-install-ngrok');
    post({ type: 'command', command: 'llmbridge.installTunnel', args: { provider: 'ngrok' } });
  });
  $('btn-dl-ngrok').addEventListener('click', function (e) {
    e.stopPropagation();
    post({ type: 'command', command: 'llmbridge.openTunnelDownload', args: { provider: 'ngrok' } });
  });
  $('btn-install-cloudflare').addEventListener('click', function (e) {
    e.stopPropagation();
    if (busy) return;
    setBusy(true, 'btn-install-cloudflare');
    post({ type: 'command', command: 'llmbridge.installTunnel', args: { provider: 'cloudflare' } });
  });
  $('btn-dl-cloudflare').addEventListener('click', function (e) {
    e.stopPropagation();
    post({ type: 'command', command: 'llmbridge.openTunnelDownload', args: { provider: 'cloudflare' } });
  });
  $('btn-docs').addEventListener('click', function () {
    post({ type: 'command', command: 'llmbridge.openConnectingDocs' });
  });

  // ---- tabs (Connection / Activity) ----
  var tabButtons = document.querySelectorAll('.tab');
  for (var t = 0; t < tabButtons.length; t++) {
    (function (tab) {
      tab.addEventListener('click', function () {
        selectTab(tab.getAttribute('data-tab'));
      });
    })(tabButtons[t]);
  }

  // Banner on the Connection tab: jump straight to the waiting approval
  $('btn-review-approval').addEventListener('click', function () {
    selectTab('activity');
  });

  // Clear the feed: one click arms it, the second confirms
  $('btn-clear-activity').addEventListener('click', function () {
    if (!clearArmed) {
      clearArmed = true;
      this.textContent = 'Confirm clear';
      $('activity-note').style.display = 'block';
      return;
    }
    clearArmed = false;
    this.textContent = 'Clear';
    $('activity-note').style.display = 'none';
    post({ type: 'activityClear' });
  });

  window.addEventListener('message', function (event) {
    var msg = event.data;
    if (msg && msg.type === 'state') {
      state = msg;
      setBusy(false);
      submitting = null;   // a fresh push means the answer already landed
      // The extension asks for a tab only when it must switch one (a new
      // approval, or the Open Activity command). Otherwise the local choice stays.
      if (msg.focusTab === 'activity' || msg.focusTab === 'connection') {
        activeTab = msg.focusTab;
      }
      // Settings writes and detection polls push state while the user is still
      // on step 2, when the connection mode is not set yet. Keep them on the
      // step they chose; only a completed setup ('running') moves them on.
      if (localStep === 'provider' && msg.screen === 'choice') {
        renderDetection();
        return;
      }
      if (msg.screen === 'running') { localStep = null; }
      render();
    }
  });

  render();
</script>
</body>
</html>`;
  }

  dispose(): void {
    this.messageDisposable?.dispose();
    this.brokerDisposable?.dispose();
    this.viewDisposable?.dispose();
    // Same rule as closing the sidebar: nothing waits for a timeout after us
    this.denyWaitingApprovals();
    this.view = null;
    this.webviewReady = false;
  }
}