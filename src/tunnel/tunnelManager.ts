import * as vscode from 'vscode';
import { SecretStorage } from '../storage/secretStorage';
import { AuditLogger } from '../security/auditLogger';
import { McpServer } from '../server/mcpServer';

export class TunnelManager {
  private readonly context: vscode.ExtensionContext;
  private readonly secretStorage: SecretStorage;
  private readonly mcpServer: McpServer;
  private readonly auditLogger: AuditLogger;
  private tunnelProcess: any = null;
  private publicUrl: string | null = null;

  constructor(context: vscode.ExtensionContext, secretStorage: SecretStorage, mcpServer: McpServer, auditLogger: AuditLogger) {
    this.context = context;
    this.secretStorage = secretStorage;
    this.mcpServer = mcpServer;
    this.auditLogger = auditLogger;
  }

  async ensureTunnel(): Promise<void> {
    const config = vscode.workspace.getConfiguration('llmbridge');
    const enabled = config.get<boolean>('ngrok.enabled', false);
    if (!enabled) return;

    const provider = config.get<string>('public.provider', 'ngrok');
    if (provider === 'ngrok') {
      await this.startNgrok();
    } else {
      await this.startCloudflare();
    }
  }

  async stopTunnel(): Promise<void> {
    if (this.tunnelProcess) {
      try {
        this.tunnelProcess.kill();
      } catch {
        // ignore
      }
      this.tunnelProcess = null;
    }
    this.publicUrl = null;
    this.auditLogger.log('tunnel_stop', {});
  }

  isConnected(): boolean {
    return this.publicUrl !== null;
  }

  getPublicUrl(): string | null {
    return this.publicUrl;
  }

  private async startNgrok(): Promise<void> {
    const ngrok = await import('@ngrok/ngrok');
    const authtoken = await this.secretStorage.getNgrokAuthtoken();
    const domain = vscode.workspace.getConfiguration('llmbridge').get<string>('ngrok.domain', '');

    const listener = await ngrok.connect({
      authtoken,
      domain: domain || undefined,
      addr: this.mcpServer.portNumber,
    });

    this.publicUrl = (typeof listener.url === 'function' ? listener.url() : listener.url) as string;
    this.tunnelProcess = listener;
    vscode.window.showInformationMessage(`LLMBridge: Public tunnel at ${this.publicUrl}`);
    this.auditLogger.log('tunnel_start', { provider: 'ngrok', url: this.publicUrl });
  }

  private async startCloudflare(): Promise<void> {
    const { exec } = await import('child_process');
    const { promisify } = await import('util');
    const execAsync = promisify(exec);

    const cloudflaredPath = vscode.workspace.getConfiguration('llmbridge').get<string>('cloudflared.path', 'cloudflared');
    const port = this.mcpServer.portNumber;

    try {
      const { stdout } = await execAsync(`${cloudflaredPath} tunnel --url http://localhost:${port}`, {
        maxBuffer: 10 * 1024 * 1024,
        timeout: 15000,
      });
      // cloudflared prints the public URL to stderr; parse it
      const match = stdout.match(/https:\/\/[^\s]+\.trycloudflare\.com/);
      if (match) {
        this.publicUrl = match[0];
        vscode.window.showInformationMessage(`LLMBridge: Public tunnel at ${this.publicUrl}`);
      }
      this.auditLogger.log('tunnel_start', { provider: 'cloudflare', url: this.publicUrl });
    } catch (err) {
      throw new Error(`cloudflared tunnel failed: ${err}`);
    }
  }
}
