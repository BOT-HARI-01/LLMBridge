import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { spawn, execFile, execFileSync, ChildProcess } from 'child_process';
import { promisify } from 'util';
import { SecretStorage } from '../storage/secretStorage';
import { discoverCliAuthtoken, CliAuthtokenResult } from '../storage/ngrokCliConfig';
import { AuditLogger } from '../security/auditLogger';
import { McpServer } from '../server/mcpServer';

const execFileAsync = promisify(execFile);

export type TunnelProvider = 'ngrok' | 'cloudflare';
export type TunnelHealth = 'verified' | 'unverified';

export class TunnelManager {
  private readonly context: vscode.ExtensionContext;
  private readonly secretStorage: SecretStorage;
  private readonly mcpServer: McpServer;
  private readonly auditLogger: AuditLogger;
  private ngrokListener: any = null;
  private ngrokCliProcess: ChildProcess | null = null;
  private cloudflaredProcess: ChildProcess | null = null;
  private publicUrl: string | null = null;
  private health: TunnelHealth | null = null;
  private healthDetail: string | null = null;
  /** Called when a live tunnel dies unexpectedly, so the UI can refresh */
  public onTunnelDied: (() => void) | null = null;
  /** Called when tunnel health is known (verified/unverified), so the UI can refresh */
  public onTunnelHealth: ((health: TunnelHealth | null, detail: string | null) => void) | null = null;

  constructor(context: vscode.ExtensionContext, secretStorage: SecretStorage, mcpServer: McpServer, auditLogger: AuditLogger) {
    this.context = context;
    this.secretStorage = secretStorage;
    this.mcpServer = mcpServer;
    this.auditLogger = auditLogger;
  }

  /** Preflight: where the ngrok authtoken comes from, if anywhere */
  async getNgrokDiagnostics(): Promise<{
    authtokenSource: 'secret' | 'setting' | 'env' | 'cli' | 'none';
    domain: string;
    cliAvailable: boolean;
  }> {
    const config = vscode.workspace.getConfiguration('llmbridge');
    let authtokenSource: 'secret' | 'setting' | 'env' | 'cli' | 'none' = 'none';
    if (await this.secretStorage.getNgrokAuthtoken()) authtokenSource = 'secret';
    else if (config.get<string>('ngrok.authtoken', '')) authtokenSource = 'setting';
    else if (process.env.NGROK_AUTHTOKEN) authtokenSource = 'env';
    else if (this.cliToken.token) authtokenSource = 'cli';
    const domain = config.get<string>('ngrok.domain', '') || process.env.NGROK_DOMAIN || '';
    return { authtokenSource, domain, cliAvailable: this.getNgrokCliAvailability() };
  }

  /**
   * Resolve a CLI binary. VS Code's extension host keeps the PATH it was
   * launched with, so a tool installed after VS Code started (or installed by a
   * different launcher) is missing from PATH even though it exists. Probe PATH
   * first, then the usual install directories.
   */
  private resolveBinary(name: string): string | null {
    const isWin = process.platform === 'win32';
    const exe = isWin ? `${name}.exe` : name;
    const candidates: string[] = [];

    if (isWin) {
      const local = process.env.LOCALAPPDATA;
      const programFiles = process.env.ProgramFiles;
      const programFilesX86 = process.env['ProgramFiles(x86)'];
      if (local) candidates.push(path.join(local, 'Microsoft', 'WinGet', 'Links', exe));
      if (programFiles) candidates.push(path.join(programFiles, name, exe));
      if (programFilesX86) candidates.push(path.join(programFilesX86, name, exe));
      if (process.env.USERPROFILE) candidates.push(path.join(process.env.USERPROFILE, name, exe));
      candidates.push(path.join('C:\\', name, exe));
      if (process.env.PATH) {
        for (const dir of process.env.PATH.split(';')) {
          if (dir) candidates.push(path.join(dir, exe));
        }
      }
    } else {
      candidates.push(`/usr/local/bin/${name}`);
      candidates.push(`/opt/homebrew/bin/${name}`);
      candidates.push(`/home/linuxbrew/.linuxbrew/bin/${name}`);
      candidates.push(`/usr/bin/${name}`);
      candidates.push(`/snap/bin/${name}`);
      if (process.env.PATH) {
        for (const dir of process.env.PATH.split(':')) {
          if (dir) candidates.push(path.join(dir, name));
        }
      }
    }

    for (const candidate of candidates) {
      try {
        if (fs.existsSync(candidate)) return candidate;
      } catch {
        // ignore unreadable paths
      }
    }
    return null;
  }

  /** Absolute path of the ngrok CLI, if any (probed once per activation) */
  private ngrokCliPath: string | null | undefined = undefined;

  /** Clear cached probes so the wizard can re-detect after an install */
  refreshDetection(): void {
    this.ngrokCliPath = undefined;
    this.cloudflaredCheck = null;
  }

  getNgrokCliPath(): string | null {
    if (this.ngrokCliPath === undefined) {
      this.ngrokCliPath = this.resolveBinary('ngrok');
    }
    return this.ngrokCliPath;
  }

  getNgrokCliAvailability(): boolean {
    return this.getNgrokCliPath() !== null;
  }

  /** ngrok CLI config discovery result, cached at construction time */
  private readonly cliToken: CliAuthtokenResult = discoverCliAuthtoken();

  getHealth(): TunnelHealth | null {
    return this.health;
  }

  /** Preflight: is cloudflared usable on this machine? (probes --version once per activation) */
  private cloudflaredCheck: { available: boolean; path: string } | null = null;

  getCloudflareDiagnostics(): { available: boolean; path: string } {
    if (this.cloudflaredCheck) return this.cloudflaredCheck;
    const configuredPath = vscode.workspace.getConfiguration('llmbridge').get<string>('cloudflared.path', 'cloudflared');
    let resolved: string | null = null;
    if (path.isAbsolute(configuredPath)) {
      resolved = fs.existsSync(configuredPath) ? configuredPath : null;
    } else {
      resolved = this.resolveBinary(configuredPath);
    }
    this.cloudflaredCheck = { available: resolved !== null, path: resolved ?? configuredPath };
    return this.cloudflaredCheck;
  }

  getHealthDetail(): string | null {
    return this.healthDetail;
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
      await this.preflightCloudflare();
      await this.startCloudflare();
    }

    // End-to-end check: the tunnel URL must actually answer an MCP request
    await this.verifyTunnel();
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
    if (this.ngrokCliProcess) {
      try {
        this.ngrokCliProcess.kill('SIGTERM');
      } catch {
        // already dead
      }
      this.ngrokCliProcess = null;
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
    this.health = null;
    this.healthDetail = null;
    this.auditLogger.log('tunnel_stop', {});
  }

  isConnected(): boolean {
    return this.publicUrl !== null;
  }

  getPublicUrl(): string | null {
    return this.publicUrl;
  }

  /**
   * Probe our own public URL with a real MCP initialize call.
   * Proves the whole chain (tunnel → auth → server) from outside the machine —
   * exactly the check ChatGPT/Claude perform when they connect.
   */
  private async verifyTunnel(): Promise<void> {
    this.health = null;
    this.healthDetail = null;
    if (!this.publicUrl) return;

    const token = await this.secretStorage.getMcpToken();
    const url = this.publicUrl.replace(/\/$/, '') + '/mcp';

    const fail = (detail: string) => {
      this.health = 'unverified';
      this.healthDetail = detail;
      this.auditLogger.log('tunnel_verify_failed', { detail });
      this.onTunnelHealth?.('unverified', detail);
      vscode.window.showWarningMessage(
        `LLMBridge: tunnel at ${this.publicUrl} is up, but the self-check failed: ${detail}. Remote AI clients will not be able to connect.`
      );
    };

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'llmbridge-selftest', version: '0.1.0' },
          },
        }),
        signal: AbortSignal.timeout(15000),
      });

      if (res.status === 200) {
        this.health = 'verified';
        this.healthDetail = 'public URL answered an MCP initialize request';
        this.auditLogger.log('tunnel_verified', {});
        this.onTunnelHealth?.('verified', this.healthDetail);
      } else if (res.status === 401 || res.status === 403) {
        fail(`the tunnel rejected the MCP token (HTTP ${res.status})`);
      } else {
        fail(`unexpected HTTP ${res.status} from the public URL`);
      }
    } catch (err) {
      fail(`public URL not reachable from this machine: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async startNgrok(): Promise<void> {
    // Auth priority: SecretStorage → settings → NGROK_AUTHTOKEN env →
    // authtoken the user already configured for the ngrok CLI (discovered).
    const config = vscode.workspace.getConfiguration('llmbridge');
    const authtoken =
      (await this.secretStorage.getNgrokAuthtoken()) ||
      config.get<string>('ngrok.authtoken', '') ||
      process.env.NGROK_AUTHTOKEN ||
      this.cliToken.token ||
      '';

    const usedCliToken = !(await this.secretStorage.getNgrokAuthtoken()) &&
      !config.get<string>('ngrok.authtoken', '') &&
      !process.env.NGROK_AUTHTOKEN &&
      !!this.cliToken.token;

    if (!authtoken) {
      throw new Error(
        'No ngrok authtoken configured. Run "LLMBridge: Configure ngrok" (recommended: saved to SecretStorage), set llmbridge.ngrok.authtoken, or export NGROK_AUTHTOKEN.'
      );
    }
    if (usedCliToken) {
      this.auditLogger.log('tunnel_authtoken_cli', { source: this.cliToken.source });
    }

    // Static domain: settings → NGROK_DOMAIN env
    const domain =
      config.get<string>('ngrok.domain', '') ||
      process.env.NGROK_DOMAIN ||
      '';

    const connectConfig: Record<string, unknown> = { addr: this.mcpServer.portNumber, authtoken };
    if (domain) connectConfig.domain = domain;

    // The bundled SDK resolves a per-platform native binary at run time. A VSIX
    // built on one platform does not contain another platform's binary (for
    // example, a Linux-built VSIX has no @ngrok/ngrok-win32-x64-msvc), so the
    // import fails on those machines. Fall back to the ngrok CLI when the user
    // has it installed, and only then fail with install guidance.
    let ngrok: any;
    try {
      ngrok = await import('@ngrok/ngrok');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/Cannot find module|MODULE_NOT_FOUND/i.test(message)) {
        await this.startNgrokCli(authtoken, domain);
        return;
      }
      throw err;
    }

    try {
      this.ngrokListener = await ngrok.connect(connectConfig as any);
    } catch (err) {
      // Static-domain bind failure → fall back to a random ngrok URL with a warning
      if (domain) {
        this.auditLogger.log('tunnel_domain_fallback', { domain });
        vscode.window.showWarningMessage(
          `LLMBridge: could not bind static domain '${domain}' (${err instanceof Error ? err.message : err}). Falling back to a random ngrok URL.`
        );
        this.ngrokListener = await ngrok.connect({ addr: this.mcpServer.portNumber, authtoken } as any);
      } else {
        throw err;
      }
    }

    const url = typeof this.ngrokListener.url === 'function' ? this.ngrokListener.url() : this.ngrokListener.url;
    this.publicUrl = String(url).replace(/\/$/, '');
    this.auditLogger.log('tunnel_start', { provider: 'ngrok' });
    vscode.window.showInformationMessage(`LLMBridge: ngrok tunnel up at ${this.publicUrl}: verifying…`);
  }

  /**
   * Fallback for machines where the SDK's native binary is missing (a VSIX
   * built for another platform): drive the user's ngrok CLI instead.
   * The authtoken goes through the environment, never argv.
   */
  private async startNgrokCli(authtoken: string, domain: string): Promise<void> {

    const bin = this.getNgrokCliPath();
    if (!bin) {
      throw new Error(
        'ngrok CLI could not be found. Install ngrok, then click "I installed it, refresh detection" in the wizard. Full steps: LLMBridge: Tunnel install guide.'
      );
    }
    const args = ['http', String(this.mcpServer.portNumber), '--log=stdout'];
    if (domain) args.push(`--domain=${domain}`);

    const child = spawn(bin, args, {
      windowsHide: true,
      env: authtoken ? { ...process.env, NGROK_AUTHTOKEN: authtoken } : process.env,
    });
    this.ngrokCliProcess = child;

    const url = await new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => {
        try { child.kill('SIGTERM'); } catch { /* already dead */ }
        reject(new Error('ngrok CLI did not report a tunnel URL within 25s. Run "ngrok config check" in a terminal to verify the authtoken, then retry.'));
      }, 25000);

      const onData = (data: Buffer) => {
        const text = data.toString('utf8');
        const match = text.match(/url=(https:\/\/\S+)/);
        if (match) {
          clearTimeout(timeout);
          child.stdout?.off('data', onData);
          child.stderr?.off('data', onData);
          resolve(match[1]);
        }
      };
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      child.on('error', (err) => {
        clearTimeout(timeout);
        reject(new Error(`ngrok CLI failed to start: ${err.message}`));
      });
      child.on('close', (code) => {
        if (this.publicUrl) return;
        clearTimeout(timeout);
        reject(new Error(`ngrok CLI exited with code ${code}. Check the authtoken with "ngrok config check".`));
      });
    });

    this.publicUrl = url.replace(/\/$/, '');
    this.auditLogger.log('tunnel_start', { provider: 'ngrok', via: 'cli' });
    vscode.window.showInformationMessage(`LLMBridge: ngrok tunnel up at ${this.publicUrl} (via CLI): verifying…`);
  }

  /**
   * Check cloudflared is actually runnable BEFORE spawning the tunnel.
   * An absolute path is checked on disk; a bare command name is probed on PATH
   * via `--version`. Failure messages are platform-specific so the user gets
   * an install command that works on their OS.
   */
  private async preflightCloudflare(): Promise<void> {
    const configuredPath = vscode.workspace.getConfiguration('llmbridge').get<string>('cloudflared.path', 'cloudflared');

    if (path.isAbsolute(configuredPath)) {
      if (!fs.existsSync(configuredPath)) {
        throw new Error(`cloudflared not found at ${configuredPath} (llmbridge.cloudflared.path). ${this.cloudflaredInstallHint()}`);
      }
      return;
    }

    try {
      await execFileAsync(configuredPath, ['--version'], { timeout: 5000, windowsHide: true });
    } catch {
      throw new Error(`cloudflared is not installed or not on PATH. ${this.cloudflaredInstallHint()}`);
    }
  }

  private cloudflaredInstallHint(): string {
    if (process.platform === 'win32') {
      return 'Install it with: winget install Cloudflare.cloudflared: then RESTART VS Code so the updated PATH is picked up. Or set llmbridge.cloudflared.path to the full executable path.';
    }
    if (process.platform === 'darwin') {
      return 'Install it with: brew install cloudflared: then restart VS Code. Or set llmbridge.cloudflared.path to the full executable path.';
    }
    return 'Download it from https://github.com/cloudflare/cloudflared/releases/latest (or your package manager): then restart VS Code. Or set llmbridge.cloudflared.path to the full executable path.';
  }

  private async startCloudflare(): Promise<void> {
    const cloudflaredPath = this.getCloudflareDiagnostics().path;
    const port = this.mcpServer.portNumber;
    const config = vscode.workspace.getConfiguration('llmbridge');

    // Named tunnel: a token from Cloudflare Zero Trust plus the public hostname
    // routed to it. Gives a stable URL; otherwise fall through to a quick tunnel.
    const tunnelToken = await this.secretStorage.getCloudflareToken();
    const hostname = (config.get<string>('cloudflare.hostname', '') || process.env.CLOUDFLARED_HOSTNAME || '')
      .replace(/^https?:\/\//, '')
      .replace(/\/$/, '');

    if (tunnelToken) {
      if (!hostname) {
        throw new Error(
          'A Cloudflare tunnel token is set, but no public hostname is configured. ' +
          'Set llmbridge.cloudflare.hostname to the hostname routed to this tunnel (Cloudflare Zero Trust → Networks → Tunnels → Public hostnames), or clear the token to use a quick tunnel.'
        );
      }

      const child = spawn(cloudflaredPath, ['tunnel', 'run', '--token', tunnelToken], { windowsHide: true });
      this.cloudflaredProcess = child;

      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          try { child.kill('SIGTERM'); } catch { /* dead */ }
          reject(new Error('cloudflared named tunnel did not connect within 30s. Check the tunnel token and that the tunnel is running in the dashboard.'));
        }, 30000);

        const onData = (data: Buffer) => {
          const text = data.toString('utf8');
          if (/Registered tunnel connection|Connection .* registered|INF Registered tunnel connection/i.test(text)) {
            clearTimeout(timeout);
            child.stderr?.off('data', onData);
            child.stdout?.off('data', onData);
            resolve();
          }
        };
        child.stderr?.on('data', onData);
        child.stdout?.on('data', onData);
        child.on('error', (err) => {
          clearTimeout(timeout);
          reject(new Error(`cloudflared failed to start: ${err.message}`));
        });
      });

      this.publicUrl = `https://${hostname}`;
      this.auditLogger.log('tunnel_start', { provider: 'cloudflare', mode: 'named' });
      vscode.window.showInformationMessage(`LLMBridge: Cloudflare named tunnel up at ${this.publicUrl}: verifying…`);
      return;
    }

    // cloudflared runs forever: spawn it and scrape stderr for the URL.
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
          // Tunnel died AFTER a successful start: clear stale state, notify UI
          this.publicUrl = null;
          this.auditLogger.log('tunnel_died', { provider: 'cloudflare', code });
          vscode.window.showWarningMessage('LLMBridge: public tunnel stopped unexpectedly.');
          this.onTunnelDied?.();
        }
      });
    });

    this.publicUrl = url;
    this.auditLogger.log('tunnel_start', { provider: 'cloudflare' });
    vscode.window.showInformationMessage(`LLMBridge: cloudflare tunnel up at ${this.publicUrl}, verifying...`);
  }
}