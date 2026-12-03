import * as vscode from 'vscode';
import { McpServer } from './server/mcpServer';
import { TunnelManager } from './tunnel/tunnelManager';
import { SecretStorage } from './storage/secretStorage';
import { AuditLogger } from './security/auditLogger';
import { StatusBar } from './ui/statusBar';
import { ConnectorViewProvider } from './ui/connectorPanel';
import { projectContextStore } from './tools/context';
import { stopAllProcesses } from './tools/processes';
import { checkpointStore } from './security/checkpointStore';

/** Module-scope refs so deactivate() can tear everything down */
let teardown: (() => Promise<void>) | null = null;

/** Which connection mode the sidebar wizard was completed for */
type ConnectionMode = 'local' | 'public';

export function activate(context: vscode.ExtensionContext) {
  console.log('LLMBridge: activating');

  // Initialize core services
  const secretStorage = new SecretStorage(context.secrets);
  const auditLogger = new AuditLogger(context);
  context.subscriptions.push(auditLogger);
  const statusBar = new StatusBar(context);
  projectContextStore.init(context);
  // Pre-mutation backups so every edit can be undone
  checkpointStore.init(context);

  // Create MCP server instance
  const mcpServer = new McpServer(context, secretStorage, auditLogger);

  // Create tunnel manager
  const tunnelManager = new TunnelManager(context, secretStorage, mcpServer, auditLogger);
  tunnelManager.onTunnelDied = () => {
    statusBar.update(mcpServer.isRunning, false, null);
    connectorView.update();
  };
  tunnelManager.onTunnelHealth = (health) => {
    statusBar.update(mcpServer.isRunning, tunnelManager.isConnected(), health);
    connectorView.update();
  };

  // Create UI components
  const connectorView = new ConnectorViewProvider(context, mcpServer, tunnelManager, secretStorage);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(ConnectorViewProvider.viewId, connectorView)
  );

  /** The endpoint remote clients can actually use: public tunnel when up, else localhost */
  async function reachableBaseUrl(): Promise<string> {
    const publicUrl = tunnelManager.getPublicUrl();
    if (publicUrl) return publicUrl.replace(/\/$/, '') + '/mcp';
    return `http://127.0.0.1:${mcpServer.portNumber}/mcp`;
  }

  function refreshUi(): void {
    statusBar.update(mcpServer.isRunning, tunnelManager.isConnected(), tunnelManager.getHealth());
    connectorView.update();
  }

  /**
   * Ask which transport remote clients should use at start time.
   * Returns undefined when the user dismissed the picker or chose local-only/custom.
   */
  async function askTunnelProvider(): Promise<'ngrok' | 'cloudflare' | undefined> {
    const choice = await vscode.window.showQuickPick(
      [
        {
          label: '$(cloud-upload) ngrok',
          description: 'Public HTTPS tunnel, needs an ngrok authtoken (reserve a static domain for a permanent URL)',
          value: 'ngrok',
        },
        {
          label: '$(globe) Cloudflare quick tunnel',
          description: 'Public HTTPS tunnel via cloudflared, needs cloudflared installed on your machine',
          value: 'cloudflare',
        },
        {
          label: '$(device-desktop) Local only',
          description: 'No public tunnel, only clients on this machine can connect',
          value: 'none',
        },
        {
          label: '$(plug) Custom public server',
          description: 'Bring your own public server URL, coming next',
          value: 'custom',
        },
      ],
      { placeHolder: 'Expose LLMBridge to remote AI clients (Claude/ChatGPT/Gemini) via…' }
    );

    if (!choice || choice.value === 'none') return undefined;
    if (choice.value === 'custom') {
      vscode.window.showInformationMessage(
        'LLMBridge: custom public server bridging is planned (ngrok and Cloudflare first). Use one of those for now.'
      );
      return undefined;
    }

    const config = vscode.workspace.getConfiguration('llmbridge');
    await config.update('ngrok.enabled', true, vscode.ConfigurationTarget.Global);
    await config.update('public.provider', choice.value, vscode.ConfigurationTarget.Global);
    return choice.value as 'ngrok' | 'cloudflare';
  }

  /** ngrok preflight report + recovery modal */
  async function handleTunnelFailure(err: unknown): Promise<void> {
    const message = err instanceof Error ? err.message : String(err);
    const isAuthProblem = /authtoken/i.test(message);

    const choice = await vscode.window.showWarningMessage(
      isAuthProblem
        ? `LLMBridge: ngrok needs an authtoken before it can start. (${message})`
        : `LLMBridge: public tunnel failed: ${message}`,
      { modal: true },
      'Configure ngrok',
      'Retry',
      'Stay local only'
    );

    if (choice === 'Configure ngrok') {
      await vscode.commands.executeCommand('llmbridge.configureNgrok');
    } else if (choice === 'Retry') {
      try {
        await tunnelManager.ensureTunnel();
      } catch (retryErr) {
        vscode.window.showErrorMessage(
          `LLMBridge: tunnel failed again: ${retryErr instanceof Error ? retryErr.message : String(retryErr)}`
        );
      }
    }
  }

  /** Shared start sequence: server up, then the tunnel the user already chose */
  async function startServerWithTunnel(): Promise<void> {
    await mcpServer.start();

    const config = vscode.workspace.getConfiguration('llmbridge');
    const mode = context.workspaceState.get<ConnectionMode>('llmbridge.connection.mode');
    const tunnelRequested = config.get<boolean>('ngrok.enabled', false);

    if (!mode && !tunnelRequested) {
      // Never configured: ask now (same choice as the sidebar wizard)
      const provider = await askTunnelProvider();
      if (!provider) {
        refreshUi();
        return; // local only / dismissed / custom
      }
      await context.workspaceState.update('llmbridge.connection.mode', 'public');
    }

    // Re-read after the picker may have changed it
    if (!config.get<boolean>('ngrok.enabled', false)) {
      refreshUi();
      return; // local mode: no tunnel
    }

    try {
      await tunnelManager.ensureTunnel();
    } catch (err) {
      // The server works on localhost regardless: the tunnel is additive.
      await handleTunnelFailure(err);
    }
    refreshUi();
  }

  // ---- sidebar wizard commands ----

  // Step 1 chose Localhost
  const disposableWizardLocal = vscode.commands.registerCommand('llmbridge.wizardLocal', async () => {
    const config = vscode.workspace.getConfiguration('llmbridge');
    await config.update('ngrok.enabled', false, vscode.ConfigurationTarget.Global);
    await context.workspaceState.update('llmbridge.connection.mode', 'local');
    if (!mcpServer.isRunning) await mcpServer.start();
    refreshUi();
  });

  // Step 2 chose Public + a provider (and maybe an authtoken / static domain)
  const disposableWizardPublic = vscode.commands.registerCommand('llmbridge.wizardPublic', async (args) => {
    const config = vscode.workspace.getConfiguration('llmbridge');
    const provider = args?.provider === 'cloudflare' ? 'cloudflare' : 'ngrok';
    // Mark the choice first: the screens derive from it, and the settings writes
    // below trigger state pushes that would otherwise bounce the panel to step 1.
    await context.workspaceState.update('llmbridge.connection.mode', 'public');
    await config.update('public.provider', provider, vscode.ConfigurationTarget.Global);

    if (provider === 'ngrok') {
      const authtoken = (args?.authtoken ?? '').trim();
      if (authtoken) {
        await secretStorage.setNgrokAuthtoken(authtoken);
      }
      await config.update('ngrok.domain', (args?.domain ?? '').trim(), vscode.ConfigurationTarget.Global);
    } else {
      // Cloudflare: optional named-tunnel token and public hostname
      const cfToken = (args?.cfToken ?? '').trim();
      const cfHost = (args?.cfHost ?? '').trim().replace(/^https?:\/\//, '').replace(/\/$/, '');
      if (cfToken) {
        await secretStorage.setCloudflareToken(cfToken);
      }
      await config.update('cloudflare.hostname', cfHost, vscode.ConfigurationTarget.Global);
    }

    await config.update('ngrok.enabled', true, vscode.ConfigurationTarget.Global);

    if (!mcpServer.isRunning) await mcpServer.start();
    try {
      await tunnelManager.ensureTunnel();
    } catch (err) {
      await handleTunnelFailure(err);
    }
    refreshUi();
  });

  // Running screen: Configure Connection: stop everything and go back to step 1
  const disposableWizardReconfigure = vscode.commands.registerCommand('llmbridge.wizardReconfigure', async () => {
    await tunnelManager.stopTunnel();
    await mcpServer.stop();
    await context.workspaceState.update('llmbridge.connection.mode', undefined);
    refreshUi();
  });

  // Running screen: open the packaged connecting guide
  const disposableOpenConnectingDocs = vscode.commands.registerCommand('llmbridge.openConnectingDocs', async () => {
    const uri = vscode.Uri.joinPath(context.extensionUri, 'docs', 'connecting.md');
    try {
      await vscode.commands.executeCommand('markdown.showPreview', uri);
    } catch {
      await vscode.commands.executeCommand('vscode.open', uri);
    }
  });

  // Tunnel install guide (ngrok / cloudflared, all platforms)
  const disposableOpenTunnelGuide = vscode.commands.registerCommand('llmbridge.openTunnelGuide', async () => {
    const uri = vscode.Uri.joinPath(context.extensionUri, 'docs', 'tunnels.md');
    try {
      await vscode.commands.executeCommand('markdown.showPreview', uri);
    } catch {
      await vscode.commands.executeCommand('vscode.open', uri);
    }
  });

  const NGROK_DOWNLOAD = 'https://ngrok.com/download';
  const NGROK_TOKEN_PAGE = 'https://dashboard.ngrok.com/get-started/your-authtoken';
  const CLOUDFLARED_DOWNLOAD = 'https://github.com/cloudflare/cloudflared/releases/latest';

  /** The official install command for this OS, or null when we should point at the download page. */
  function installCommand(provider: 'ngrok' | 'cloudflare'): string | null {
    const isWin = process.platform === 'win32';
    const isMac = process.platform === 'darwin';
    const arch = process.arch;

    if (provider === 'ngrok') {
      if (isWin) return 'winget install ngrok -s msstore --accept-package-agreements --accept-source-agreements';
      if (isMac) return 'brew install ngrok';
      // Linux: official tarball. Only the amd64 URL is stable; other arches use the page.
      if (arch === 'x64') {
        return 'curl -L https://bin.equinox.io/c/bNyj1mQVY4c/ngrok-v3-stable-linux-amd64.tgz -o /tmp/ngrok.tgz && sudo tar xvzf /tmp/ngrok.tgz -C /usr/local/bin && rm /tmp/ngrok.tgz';
      }
      return null;
    }

    // cloudflared
    if (isWin) return 'winget install --id Cloudflare.cloudflared --accept-package-agreements --accept-source-agreements';
    if (isMac) return 'brew install cloudflared';
    const suffix = arch === 'arm64' ? 'arm64' : 'amd64';
    return `curl -L https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${suffix} -o /tmp/cloudflared && sudo install -m 755 /tmp/cloudflared /usr/local/bin/cloudflared`;
  }

  // One install per provider at a time. The flag clears when the terminal closes
  // or when the binary actually shows up on disk.
  const runningInstalls = new Map<'ngrok' | 'cloudflare', vscode.Terminal>();
  const installPolls = new Map<'ngrok' | 'cloudflare', NodeJS.Timeout>();

  function stopInstallWatch(provider: 'ngrok' | 'cloudflare'): void {
    const timer = installPolls.get(provider);
    if (timer) {
      clearInterval(timer);
      installPolls.delete(provider);
    }
  }

  context.subscriptions.push(vscode.window.onDidCloseTerminal((closed) => {
    for (const [provider, terminal] of runningInstalls) {
      if (terminal === closed) {
        runningInstalls.delete(provider);
        stopInstallWatch(provider);
      }
    }
  }));

  /**
   * Install a tunnel provider by running the official package-manager command in
   * a visible terminal, so the user watches it and can answer any sudo/UAC
   * prompt. Nothing runs hidden, and nothing is piped from the internet.
   */
  const disposableInstallTunnel = vscode.commands.registerCommand('llmbridge.installTunnel', async (args) => {
    const provider: 'ngrok' | 'cloudflare' = args?.provider === 'cloudflare' ? 'cloudflare' : 'ngrok';

    // Authoritative check: never download something that is already installed,
    // even if a stale panel still shows the Install button.
    tunnelManager.refreshDetection();
    const installed = provider === 'ngrok'
      ? tunnelManager.getNgrokCliAvailability()
      : tunnelManager.getCloudflareDiagnostics().available;
    if (installed) {
      connectorView.update();
      vscode.window.showInformationMessage(
        provider === 'ngrok'
          ? 'LLMBridge: ngrok is already installed and detected. Nothing to download.'
          : 'LLMBridge: cloudflared is already installed and detected. Nothing to download.'
      );
      return;
    }

    const already = runningInstalls.get(provider);
    if (already) {
      already.show();
      vscode.window.showInformationMessage(
        `LLMBridge: the ${provider} install is already running in the terminal below. Wait for it to finish, then click "I installed it, refresh detection".`
      );
      return;
    }

    const cmd = installCommand(provider);

    if (!cmd) {
      await vscode.env.openExternal(vscode.Uri.parse(provider === 'ngrok' ? NGROK_DOWNLOAD : CLOUDFLARED_DOWNLOAD));
      vscode.window.showInformationMessage(
        `LLMBridge: automatic install is not available for this platform. Download ${provider === 'ngrok' ? 'ngrok' : 'cloudflared'} from the page that just opened, then reload VS Code.`
      );
      return;
    }

    const terminal = vscode.window.createTerminal({ name: `LLMBridge: install ${provider}` });
    runningInstalls.set(provider, terminal);
    terminal.show();
    terminal.sendText(cmd);

    // Watch for the binary so the button's spinner clears by itself when the
    // install actually finishes (a slow download can take minutes).
    stopInstallWatch(provider);
    const startedAt = Date.now();
    const timer = setInterval(() => {
      tunnelManager.refreshDetection();
      const ready = provider === 'ngrok'
        ? tunnelManager.getNgrokCliAvailability()
        : tunnelManager.getCloudflareDiagnostics().available;

      if (ready) {
        stopInstallWatch(provider);
        runningInstalls.delete(provider);
        connectorView.update();
        vscode.window.showInformationMessage(
          provider === 'ngrok'
            ? 'LLMBridge: ngrok is installed. Now add the token with "ngrok config add-authtoken <token>" (or paste it in the panel) and continue.'
            : 'LLMBridge: cloudflared is installed and detected. Continue with the Cloudflare quick tunnel.'
        );
        return;
      }

      if (Date.now() - startedAt > 15 * 60 * 1000) {
        stopInstallWatch(provider); // give up after 15 minutes; the terminal stays open
      }
    }, 3000);
    installPolls.set(provider, timer);

    const after = provider === 'ngrok'
      ? await vscode.window.showInformationMessage(
          'Run the install, then add your authtoken: get it from the dashboard and run "ngrok config add-authtoken <token>".',
          'Open dashboard',
          'I finished, refresh detection'
        )
      : await vscode.window.showInformationMessage(
          'Run the install, then click refresh so LLMBridge can find cloudflared.',
          'I finished, refresh detection'
        );

    if (after === 'Open dashboard') {
      await vscode.env.openExternal(vscode.Uri.parse(NGROK_TOKEN_PAGE));
    } else if (after === 'I finished, refresh detection') {
      await vscode.commands.executeCommand('llmbridge.refreshTunnelDetection');
    }
  });

  const disposableOpenTunnelDownload = vscode.commands.registerCommand('llmbridge.openTunnelDownload', async (args) => {
    const provider = args?.provider === 'cloudflare' ? 'cloudflare' : 'ngrok';
    await vscode.env.openExternal(vscode.Uri.parse(provider === 'ngrok' ? NGROK_DOWNLOAD : CLOUDFLARED_DOWNLOAD));
  });

  const disposableOpenNgrokToken = vscode.commands.registerCommand('llmbridge.openNgrokToken', async () => {
    await vscode.env.openExternal(vscode.Uri.parse(NGROK_TOKEN_PAGE));
  });

  const disposableRefreshTunnelDetection = vscode.commands.registerCommand('llmbridge.refreshTunnelDetection', async () => {
    tunnelManager.refreshDetection();
    connectorView.update();
    vscode.window.showInformationMessage('LLMBridge: tunnel detection refreshed.');
  });

  // Register commands
  const disposableStart = vscode.commands.registerCommand('llmbridge.start', startServerWithTunnel);

  const disposableStop = vscode.commands.registerCommand('llmbridge.stop', async () => {
    await tunnelManager.stopTunnel();
    await mcpServer.stop();
    refreshUi();
    vscode.window.showInformationMessage('LLMBridge: MCP server stopped.');
  });

  const disposableRestart = vscode.commands.registerCommand('llmbridge.restart', async () => {
    await mcpServer.stop();
    await tunnelManager.stopTunnel();
    await startServerWithTunnel();
    vscode.window.showInformationMessage('LLMBridge: MCP server restarted.');
  });

  const disposableOpenConnector = vscode.commands.registerCommand('llmbridge.openConnector', () => {
    connectorView.show();
  });

  const disposableCopyEndpoint = vscode.commands.registerCommand('llmbridge.copyMcpEndpoint', async () => {
    const url = await reachableBaseUrl();
    await vscode.env.clipboard.writeText(url);
    vscode.window.showInformationMessage(`LLMBridge: MCP endpoint copied.\n${url}`);
  });

  const disposableCopyEndpointWithToken = vscode.commands.registerCommand('llmbridge.copyMcpEndpointWithToken', async () => {
    const token = await secretStorage.getMcpToken();
    if (!token) {
      vscode.window.showWarningMessage('LLMBridge: No MCP token yet. Start the server first.');
      return;
    }
    const separator = (await reachableBaseUrl()).includes('?') ? '&' : '?';
    const url = (await reachableBaseUrl()) + separator + `access_token=${encodeURIComponent(token)}`;
    await vscode.env.clipboard.writeText(url);
    vscode.window.showInformationMessage('LLMBridge: full MCP endpoint with token copied. Treat it like a password.');
  });

  const disposableCopyToken = vscode.commands.registerCommand('llmbridge.copyMcpToken', async () => {
    const token = await secretStorage.getMcpToken();
    if (!token) {
      vscode.window.showWarningMessage('LLMBridge: No MCP token yet. Start the server first.');
      return;
    }
    await vscode.env.clipboard.writeText(token);
    vscode.window.showInformationMessage('LLMBridge: MCP token copied. Treat it like a password.');
  });

  const disposableRegenerateToken = vscode.commands.registerCommand('llmbridge.regenerateToken', async () => {
    const confirmed = await vscode.window.showWarningMessage(
      'Regenerate the MCP token? Existing client URLs will stop working.',
      { modal: true },
      'Regenerate'
    );
    if (confirmed !== 'Regenerate') return;
    await secretStorage.regenerateMcpToken();
    connectorView.update();
    vscode.window.showInformationMessage('LLMBridge: MCP token regenerated.');
  });

  const disposableConfigureNgrok = vscode.commands.registerCommand('llmbridge.configureNgrok', async () => {
    const diagBefore = await tunnelManager.getNgrokDiagnostics();
    const cliNote = diagBefore.authtokenSource === 'cli'
      ? `\n\nAn authtoken was found in your ngrok CLI config (${diagBefore.domain ? 'static domain already detected: ' + diagBefore.domain : 'no static domain detected'}). Leave this blank to keep using it.`
      : '';
    const token = await vscode.window.showInputBox({
      prompt: `Enter your ngrok authtoken (blank = keep the current source)${cliNote}`,
      password: true,
      placeHolder: 'sk_...',
      ignoreFocusOut: true,
    });
    if (token) {
      await secretStorage.setNgrokAuthtoken(token);
    }
    const diag = await tunnelManager.getNgrokDiagnostics();
    const sourceNote =
      diag.authtokenSource === 'secret' ? 'saved in VS Code SecretStorage'
      : diag.authtokenSource === 'cli' ? `found in your ngrok CLI config (${process.platform === 'win32' ? '%LOCALAPPDATA%\\ngrok\\ngrok.yml' : '~/.config/ngrok/ngrok.yml'})`
      : diag.authtokenSource === 'env' ? 'from the NGROK_AUTHTOKEN environment variable'
      : diag.authtokenSource === 'setting' ? 'from the llmbridge.ngrok.authtoken setting'
      : 'NOT configured: the tunnel cannot start';
    const domainNote = diag.domain
      ? ` Static domain in use: ${diag.domain}.`
      : ' Tip: reserve a static domain in the ngrok dashboard and set llmbridge.ngrok.domain for a permanent URL.';
    vscode.window.showInformationMessage(`LLMBridge: ngrok authtoken source: ${sourceNote}.${domainNote}`);
  });

  const disposableConfigureCloudflare = vscode.commands.registerCommand('llmbridge.configureCloudflare', async () => {
    const token = await vscode.window.showInputBox({
      prompt: 'Cloudflare tunnel token (leave blank for a quick tunnel with no account)',
      password: true,
      ignoreFocusOut: true,
      placeHolder: 'eyJhIjoi...',
    });
    if (token === undefined) return; // cancelled

    if (!token.trim()) {
      await secretStorage.deleteCloudflareToken();
      vscode.window.showInformationMessage('LLMBridge: Cloudflare token cleared. Quick tunnels will be used.');
      connectorView.update();
      return;
    }

    const host = await vscode.window.showInputBox({
      prompt: 'Public hostname routed to this tunnel (e.g. llmbridge.example.com)',
      ignoreFocusOut: true,
      placeHolder: 'llmbridge.example.com',
    });
    if (host === undefined) return;

    await secretStorage.setCloudflareToken(token.trim());
    await vscode.workspace.getConfiguration('llmbridge').update(
      'cloudflare.hostname',
      host.trim().replace(/^https?:\/\//, '').replace(/\/$/, ''),
      vscode.ConfigurationTarget.Global
    );
    vscode.window.showInformationMessage('LLMBridge: Cloudflare named tunnel configured.');
    connectorView.update();
  });

  const disposableOpenSettings = vscode.commands.registerCommand('llmbridge.openSettings', () => {
    vscode.commands.executeCommand('workbench.action.openSettings', 'llmbridge');
  });

  const disposableViewAuditLog = vscode.commands.registerCommand('llmbridge.viewAuditLog', () => {
    auditLogger.show();
  });

  const disposableClearAuditLog = vscode.commands.registerCommand('llmbridge.clearAuditLog', () => {
    auditLogger.clear();
    vscode.window.showInformationMessage('LLMBridge: Audit log cleared.');
  });

  context.subscriptions.push(
    disposableStart,
    disposableStop,
    disposableRestart,
    disposableOpenConnector,
    disposableCopyEndpoint,
    disposableCopyEndpointWithToken,
    disposableCopyToken,
    disposableRegenerateToken,
    disposableConfigureNgrok,
    disposableConfigureCloudflare,
    disposableOpenSettings,
    disposableViewAuditLog,
    disposableClearAuditLog,
    disposableWizardLocal,
    disposableWizardPublic,
    disposableWizardReconfigure,
    disposableOpenConnectingDocs,
    disposableOpenTunnelGuide,
    disposableInstallTunnel,
    disposableOpenTunnelDownload,
    disposableOpenNgrokToken,
    disposableRefreshTunnelDetection,
    connectorView
    // (statusBar disposes itself via the constructor's context.subscriptions.push)
  );

  statusBar.show();
  statusBar.update(false, false, null);

  // Deactivation: stop tunnel, MCP server, and managed processes
  teardown = async () => {
    try {
      await tunnelManager.stopTunnel();
    } catch {
      // ignore
    }
    try {
      await mcpServer.stop();
    } catch {
      // ignore
    }
    try {
      stopAllProcesses();
    } catch {
      // ignore
    }
  };
}

export async function deactivate(): Promise<void> {
  if (teardown) {
    await teardown();
    teardown = null;
  }
}