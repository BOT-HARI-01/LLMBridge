import * as vscode from 'vscode';
import { spawn, ChildProcess } from 'child_process';
import { SecretStorage } from '../storage/secretStorage';
import { AuditLogger } from '../security/auditLogger';
import { McpServer } from '../server/mcpServer';

export class TunnelManager {
  private readonly context: vscode.ExtensionContext;
  private readonly secretStorage: SecretStorage;
  private readonly mcpServer: McpServer;
  private readonly auditLogger: AuditLogger;
  private ngrokListener: any = null;
  private cloudflaredProcess: ChildProcess | null = null;
  private publicUrl: string | null = null;
  /** Called when a live tunnel dies unexpectedly, so the UI can refresh */
  public onTunnelDied: (() => void) | null = null;

  constructor(context: vscode.ExtensionContext, secretStorage: SecretStorage, mcpServer: McpServer, auditLogger: AuditLogger) {
    this.context = context;
    this.secretStorage = secretStorage;
    this.mcpServer = mcpServer;
    this.auditLogger = auditLogger;
  }

  async ensureTunnel(): Promise<void> {
    if (this.publicUrl) return;
    const config = vscode.workspace.getConfiguration('llmbridge');
    if (!config.get<boolean>('ngrok.enabled', false)) return;
    if (!this.mcpServer.isRunning) {
      throw new Error('MCP server is not running');
    }

    const provider = config.get<string>('public.provider', 'ngrok');
    if (provider === 'ngrok') {
      await this.startNgrok();
    } else {
      await this.startCloudflare();
    }
  }

  async stopTunnel(): Promise<void> {
    if (this.ngrokListener) {
      // ngrok Listener closes with .close(), not .kill()
      try {
        await this.ngrokListener.close();
      } catch {
        // already closed
      }
      this.ngrokListener = null;
    }
    if (this.cloudflaredProcess) {
      try {
        this.cloudflaredProcess.kill('SIGTERM');
      } catch {
        // already dead
      }
      this.cloudflaredProcess = null;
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

    // Auth: SecretStorage → settings → NGROK_AUTHTOKEN env
    const config = vscode.workspace.getConfiguration('llmbridge');
    const authtoken =
      (await this.secretStorage.getNgrokAuthtoken()) ||
      config.get<string>('ngrok.authtoken', '') ||
      process.env.NGROK_AUTHTOKEN ||
      '';

    // Static domain: settings → NGROK_DOMAIN env
    const domain =
      config.get<string>('ngrok.domain', '') ||
      process.env.NGROK_DOMAIN ||
      '';

    const connectConfig: Record<string, unknown> = { addr: this.mcpServer.portNumber };
    if (authtoken) connectConfig.authtoken = authtoken;
    if (domain) connectConfig.domain = domain;

    try {
      this.ngrokListener = await ngrok.connect(connectConfig as any);
    } catch (err) {
      // Static-domain bind failure → fall back to a random ngrok URL with a warning
      if (domain) {
        this.auditLogger.log('tunnel_domain_fallback', { domain });
        vscode.window.showWarningMessage(
          `LLMBridge: could not bind static domain '${domain}' (is it reserved to your account?). Falling back to a random URL.`
        );
        this.ngrokListener = await ngrok.connect({ addr: this.mcpServer.portNumber } as any);
      } else {
        throw err;
      }
    }

    const url = typeof this.ngrokListener.url === 'function' ? this.ngrokListener.url() : this.ngrokListener.url;
    this.publicUrl = String(url).replace(/\/$/, '');
    this.auditLogger.log('tunnel_start', { provider: 'ngrok' });
    vscode.window.showInformationMessage(`LLMBridge: public tunnel at ${this.publicUrl}`);
  }

  private async startCloudflare(): Promise<void> {
    const config = vscode.workspace.getConfiguration('llmbridge');
    const cloudflaredPath = config.get<string>('cloudflared.path', 'cloudflared');
    const port = this.mcpServer.portNumber;

    // cloudflared runs forever — spawn it and scrape stderr for the URL.
    // It must NOT be awaited (an exec timeout would kill the tunnel).
    const child = spawn(cloudflaredPath, ['tunnel', '--url', `http://127.0.0.1:${port}`], { windowsHide: true });
    this.cloudflaredProcess = child;

    const killChild = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // already dead
      }
    };

    const url = await new Promise<string>((resolve, reject) => {
      // Any failure path must kill the spawned cloudflared so orphans don't accumulate
      const timeout = setTimeout(() => {
        killChild();
        reject(new Error('cloudflared did not report a URL within 30s'));
      }, 30000);
      const onData = (data: Buffer) => {
        const text = data.toString('utf8');
        const match = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
        if (match) {
          clearTimeout(timeout);
          child.stderr?.off('data', onData);
          child.stdout?.off('data', onData);
          resolve(match[0]);
        }
      };
      child.stderr?.on('data', onData);
      child.stdout?.on('data', onData);
      child.on('error', (err) => {
        clearTimeout(timeout);
        reject(new Error(`cloudflared failed to start: ${err.message}. Install it (winget install Cloudflare.cloudflared / brew install cloudflared) or set llmbridge.cloudflared.path.`));
      });
      child.on('close', (code) => {
        clearTimeout(timeout);
        this.cloudflaredProcess = null;
        if (!this.publicUrl) {
          reject(new Error(`cloudflared exited with code ${code}`));
        } else {
          // Tunnel died AFTER a successful start — clear stale state, notify UI
          this.publicUrl = null;
          this.auditLogger.log('tunnel_died', { provider: 'cloudflare', code });
          vscode.window.showWarningMessage('LLMBridge: public tunnel stopped unexpectedly.');
          this.onTunnelDied?.();
        }
      });
    });

    this.publicUrl = url;
    this.auditLogger.log('tunnel_start', { provider: 'cloudflare' });
    vscode.window.showInformationMessage(`LLMBridge: public tunnel at ${this.publicUrl}`);
  }
}