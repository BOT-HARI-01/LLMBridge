import * as vscode from 'vscode';
import * as crypto from 'crypto';
import { McpServer } from '../server/mcpServer';
import { TunnelManager } from '../tunnel/tunnelManager';
import { SecretStorage } from '../storage/secretStorage';

export class ConnectorViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  public static readonly viewId = 'llmbridge.connector';

  private view: vscode.WebviewView | null = null;
  private readonly context: vscode.ExtensionContext;
  private readonly mcpServer: McpServer;
  private readonly tunnelManager: TunnelManager;
  private readonly secretStorage: SecretStorage;
  private messageDisposable: vscode.Disposable | null = null;

  constructor(context: vscode.ExtensionContext, mcpServer: McpServer, tunnelManager: TunnelManager, secretStorage: SecretStorage) {
    this.context = context;
    this.mcpServer = mcpServer;
    this.tunnelManager = tunnelManager;
    this.secretStorage = secretStorage;
    // Registered ONCE here (not per resolveWebviewView) so listeners don't accumulate
    this.messageDisposable = vscode.workspace.onDidChangeConfiguration(() => this.pushState());
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = { enableScripts: true };

    webviewView.webview.html = this.getHtml(webviewView.webview);

    webviewView.webview.onDidReceiveMessage(async (msg) => {
      if (msg?.type === 'ready') {
        this.pushState();
      } else if (msg?.type === 'copy' && typeof msg.text === 'string') {
        await vscode.env.clipboard.writeText(msg.text);
        vscode.window.showInformationMessage('Copied to clipboard.');
      } else if (msg?.type === 'command') {
        vscode.commands.executeCommand(msg.command);
      }
    });

    // (config listener is registered once in the constructor)
  }

  /** Push current state into the webview (called on server/tunnel/token changes) */
  async update(): Promise<void> {
    this.pushState();
  }

  private async pushState(): Promise<void> {
    if (!this.view) return;
    const token = (await this.secretStorage.getMcpToken()) ?? '';
    const localUrl = this.mcpServer.isRunning
      ? `http://127.0.0.1:${this.mcpServer.portNumber}/mcp`
      : '';
    const publicUrl = this.tunnelManager.getPublicUrl();
    const health = this.tunnelManager.getHealth();
    const healthDetail = this.tunnelManager.getHealthDetail();
    this.view.webview.postMessage({
      type: 'state',
      running: this.mcpServer.isRunning,
      port: this.mcpServer.portNumber,
      token,
      localUrl,
      publicUrl,
      tunnelHealth: health,
      tunnelHealthDetail: healthDetail,
    });
  }

  show(): void {
    if (this.view) {
      this.view.show?.(true);
      this.pushState();
    } else {
      // Sidebar not resolved yet — focus the container so it resolves
      vscode.commands.executeCommand('llmbridge.connector.focus');
    }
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
  body { font-family: var(--vscode-font-family); padding: 14px; color: var(--vscode-foreground); }
  h1 { font-size: 15px; margin: 0 0 12px; }
  .card { background: var(--vscode-editor-background); border: 1px solid var(--vscode-panel-border, #333); border-radius: 6px; padding: 12px; margin-bottom: 10px; }
  .label { font-size: 10px; text-transform: uppercase; letter-spacing: 1px; opacity: 0.7; margin-bottom: 4px; }
  .value { font-family: var(--vscode-editor-font-family, monospace); font-size: 12px; word-break: break-all; }
  .btn { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 6px 10px; border-radius: 3px; cursor: pointer; font-size: 12px; margin: 2px 4px 2px 0; width: 100%; text-align: left; }
  .btn:hover { background: var(--vscode-button-hoverBackground); }
  .hint { font-size: 11px; opacity: 0.75; margin-top: 4px; line-height: 1.4; }
  .status { display: inline-block; padding: 2px 8px; border-radius: 3px; font-size: 10px; font-weight: bold; }
  .status.running { background: #378637; color: #fff; }
  .status.stopped { background: #8c2f2f; color: #fff; }
  .btn.action { font-weight: 600; }
  .btn.action.start { background: #1f6f28; color: #fff; }
  .btn.action.start:hover { background: #268233; }
  .btn.action.stop { background: #9d2b2b; color: #fff; }
  .btn.action.stop:hover { background: #b33333; }
</style>
</head>
<body>
<h1>LLMBridge Connector</h1>

<div class="card">
  <div class="label">Status</div>
  <span id="status" class="status stopped">STOPPED</span>
  <div class="hint" id="status-hint">Start the MCP server via "LLMBridge: Start".</div>
</div>

<div class="card">
  <div class="label">Endpoint for remote clients</div>
  <div class="value" id="endpoint">—</div>
</div>

<div class="card">
  <div class="label">Public tunnel (ngrok / Cloudflare)</div>
  <span id="tunnel-status" class="status stopped">NOT CONFIGURED</span>
  <div class="hint" id="tunnel-detail">Run "LLMBridge: Start" and choose a tunnel provider to expose the server to Claude / ChatGPT / Gemini.</div>
</div>

<div class="card">
  <div class="label">MCP token</div>
  <div class="value" id="token">—</div>
  <div class="hint">Sent as <b>access_token</b> query param, <b>Authorization: Bearer</b>, or <b>X-LLMBridge-Token</b> header.</div>
</div>

<button class="btn action start" id="toggle">▶ Start server</button>
<button class="btn" id="restart" style="display:none">Restart server</button>
<button class="btn" id="copy-full">Copy full endpoint + token (Claude/ChatGPT)</button>
<button class="btn" id="copy-endpoint">Copy endpoint (no token)</button>
<button class="btn" id="copy-token">Copy token only</button>

<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  vscode.postMessage({ type: 'ready' });

  let state = { running: false, token: '', localUrl: '', publicUrl: null, tunnelHealth: null, tunnelHealthDetail: null, port: 0 };

  function render() {
    document.getElementById('status').textContent = state.running ? 'RUNNING' : 'STOPPED';
    document.getElementById('status').className = 'status ' + (state.running ? 'running' : 'stopped');
    document.getElementById('status-hint').textContent = state.running
      ? 'MCP clients can now connect.'
      : 'Start the MCP server via "LLMBridge: Start".';
    const endpoint = state.publicUrl ? state.publicUrl.replace(/\\/$/, '') + '/mcp' : state.localUrl;
    document.getElementById('endpoint').textContent = endpoint || '—';
    document.getElementById('token').textContent = state.token || '—';

    // State-aware primary action: green Start when stopped, red Stop (with port)
    // when running; Restart only appears while running.
    const toggleBtn = document.getElementById('toggle');
    const restartBtn = document.getElementById('restart');
    if (state.running) {
      toggleBtn.textContent = state.port ? '■ Stop server (port ' + state.port + ')' : '■ Stop server';
      toggleBtn.className = 'btn action stop';
    } else {
      toggleBtn.textContent = '▶ Start server';
      toggleBtn.className = 'btn action start';
    }
    restartBtn.style.display = state.running ? 'block' : 'none';

    // Tunnel health card
    const tunnelEl = document.getElementById('tunnel-status');
    const detailEl = document.getElementById('tunnel-detail');
    if (!state.publicUrl) {
      tunnelEl.textContent = 'NOT CONFIGURED';
      tunnelEl.className = 'status stopped';
      detailEl.textContent = 'Run "LLMBridge: Start" and choose a tunnel provider to expose the server to Claude / ChatGPT / Gemini.';
    } else if (state.tunnelHealth === 'verified') {
      tunnelEl.textContent = 'VERIFIED ✓';
      tunnelEl.className = 'status running';
      detailEl.textContent = state.tunnelHealthDetail || 'Public URL answered an MCP initialize request.';
    } else if (state.tunnelHealth === 'unverified') {
      tunnelEl.textContent = 'UNVERIFIED';
      tunnelEl.className = 'status stopped';
      detailEl.textContent = state.tunnelHealthDetail || 'Public URL self-check failed. See the LLMBridge output channel.';
    } else {
      tunnelEl.textContent = 'CONNECTED (checking…)';
      tunnelEl.className = 'status stopped';
      detailEl.textContent = state.publicUrl;
    }
  }

  function copy(text, label) {
    if (!text) return;
    vscode.postMessage({ type: 'copy', text });
  }

  document.getElementById('copy-full').addEventListener('click', () => {
    const base = state.publicUrl ? state.publicUrl.replace(/\\/$/, '') + '/mcp' : state.localUrl;
    if (!base || !state.token) { vscode.postMessage({ type: 'command', command: 'llmbridge.start' }); return; }
    copy(base + '?access_token=' + encodeURIComponent(state.token));
  });
  document.getElementById('copy-endpoint').addEventListener('click', () => {
    const base = state.publicUrl ? state.publicUrl.replace(/\\/$/, '') + '/mcp' : state.localUrl;
    copy(base);
  });
  document.getElementById('copy-token').addEventListener('click', () => copy(state.token));
  document.getElementById('toggle').addEventListener('click', () => {
    vscode.postMessage({ type: 'command', command: state.running ? 'llmbridge.stop' : 'llmbridge.start' });
  });
  document.getElementById('restart').addEventListener('click', () => {
    vscode.postMessage({ type: 'command', command: 'llmbridge.restart' });
  });

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (msg && msg.type === 'state') {
      state = msg;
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
    this.view = null;
  }
}