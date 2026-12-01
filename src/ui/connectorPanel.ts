import * as vscode from 'vscode';
import { McpServer } from '../server/mcpServer';
import { TunnelManager } from '../tunnel/tunnelManager';
import { SecretStorage } from '../storage/secretStorage';

export class ConnectorPanel implements vscode.Disposable {
  private readonly context: vscode.ExtensionContext;
  private readonly mcpServer: McpServer;
  private readonly tunnelManager: TunnelManager;
  private readonly secretStorage: SecretStorage;
  private panel: vscode.WebviewPanel | undefined;

  constructor(context: vscode.ExtensionContext, mcpServer: McpServer, tunnelManager: TunnelManager, secretStorage: SecretStorage) {
    this.context = context;
    this.mcpServer = mcpServer;
    this.tunnelManager = tunnelManager;
    this.secretStorage = secretStorage;
  }

  show(): void {
    if (this.panel) {
      this.panel.reveal();
      this.update();
      return;
    }

    this.panel = vscode.window.createWebviewPanel(
      'llmbridge.connector',
      'LLMBridge Connector',
      vscode.ViewColumn.One,
      { enableScripts: true, retainContextWhenHidden: true }
    );

    this.panel.webview.html = this.getHtml();
    this.panel.onDidDispose(() => {
      this.panel = undefined;
    });
    this.update();
  }

  async update(): Promise<void> {
    if (!this.panel) return;

    const token = await this.secretStorage.getMcpToken();
    const localUrl = `http://127.0.0.1:${this.mcpServer.portNumber}/mcp`;
    const publicUrl = this.tunnelManager.getPublicUrl();
    const isRunning = this.mcpServer.isRunning;

    this.panel.webview.html = this.getHtml(token, localUrl, publicUrl, isRunning);
  }

  private getHtml(token?: string, localUrl?: string, publicUrl?: string | null, isRunning = false): string {
    const tokenDisplay = token || '—';
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>LLMBridge Connector</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; padding: 20px; background: #1e1e1e; color: #ccc; }
    h1 { font-size: 18px; margin-bottom: 20px; color: #569cd6; }
    .card { background: #252526; border: 1px solid #333; border-radius: 6px; padding: 16px; margin-bottom: 16px; }
    .label { font-size: 12px; text-transform: uppercase; letter-spacing: 1px; color: #858585; margin-bottom: 8px; }
    .value { font-family: 'Consolas', 'Monaco', monospace; font-size: 13px; word-break: break-all; color: #ce9178; }
    .btn { background: #0e639c; border: none; color: white; padding: 8px 14px; border-radius: 4px; cursor: pointer; font-size: 13px; margin-right: 8px; }
    .btn:hover { background: #1177d1; }
    .btn.secondary { background: #333; color: #ccc; }
    .btn.secondary:hover { background: #444; }
    .status { display: inline-block; padding: 2px 8px; border-radius: 4px; font-size: 11px; font-weight: bold; }
    .status.running { background: #378637; color: white; }
    .status.stopped { background: #8c2f2f; color: white; }
    .hint { font-size: 12px; color: #858585; margin-top: 8px; }
    code { background: #2d2d2d; padding: 2px 4px; border-radius: 3px; }
  </style>
</head>
<body>
  <h1>LLMBridge Connector</h1>

  <div class="card">
    <div class="label">Status</div>
    <span class="status ${isRunning ? 'running' : 'stopped'}">${isRunning ? 'RUNNING' : 'STOPPED'}</span>
    <div class="hint">Run "LLMBridge: Start" from the Command Palette to start the MCP server.</div>
  </div>

  <div class="card">
    <div class="label">Local MCP Endpoint</div>
    <div class="value">${localUrl || '—'}</div>
    <div class="hint">Use this for local MCP clients.</div>
  </div>

  <div class="card">
    <div class="label">MCP Authentication Token</div>
    <div class="value">${tokenDisplay}</div>
    <div class="hint">Send via access_token query param, Authorization: Bearer, or X-LLMBridge-Token header.</div>
  </div>

  ${publicUrl ? `
  <div class="card">
    <div class="label">Public Tunnel URL</div>
    <div class="value">${publicUrl}/mcp</div>
    <div class="hint">Share this with Claude / ChatGPT / Gemini connectors.</div>
  </div>
  ` : ''}

  <div class="card">
    <div class="label">Actions</div>
    <button class="btn" onclick="copyEndpoint()">Copy Endpoint</button>
    <button class="btn" onclick="copyToken()">Copy Token</button>
    <button class="btn secondary" onclick="copyFull()">Copy Full URL (with token)</button>
  </div>

  <script>
    async function copyEndpoint() {
      const text = \`${localUrl || ''}\`;
      await navigator.clipboard.writeText(text);
      alert('Endpoint copied');
    }
    async function copyToken() {
      const text = \`${tokenDisplay}\`;
      await navigator.clipboard.writeText(text);
      alert('Token copied');
    }
    async function copyFull() {
      const text = \`${localUrl || ''}?access_token=${tokenDisplay}\`;
      await navigator.clipboard.writeText(text);
      alert('Full URL with token copied');
    }
  </script>
</body>
</html>`;
  }

  dispose(): void {
    this.panel?.dispose();
  }
}
