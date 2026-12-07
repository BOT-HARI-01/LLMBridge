import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { McpServer } from './server/mcpServer';
import { TunnelManager } from './tunnel/tunnelManager';
import { SecretStorage } from './storage/secretStorage';
import { AuditLogger } from './security/auditLogger';
import { StatusBar } from './ui/statusBar';
import { ConnectorViewProvider } from './ui/connectorPanel';
import { activityStore } from './activity/activityStore';
import { approvalBroker } from './security/approvalBroker';
import { projectContextStore } from './tools/context';
import { stopAllProcesses } from './tools/processes';
import { checkpointStore } from './security/checkpointStore';
import {
  buildInstallerCommand,
  cachedCandidateCount,
  classifyTunnelArtifact,
  extensionOf,
  findTunnelCandidates,
  invalidateTunnelCandidates,
  isExecutableFileSync,
  isInstallerFileName,
  looksLikeSetupName,
} from './tunnel/tunnelLocator';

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
  // Local action timeline shown in the sidebar; loaded before the server so the
  // first tool call already has a store to record into.
  activityStore.init(context);

  // Create MCP server instance
  const mcpServer = new McpServer(context, secretStorage, auditLogger, activityStore);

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
  const connectorView = new ConnectorViewProvider(
    context,
    mcpServer,
    tunnelManager,
    secretStorage,
    activityStore,
    approvalBroker
  );
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(ConnectorViewProvider.viewId, connectorView)
  );
  // Approvals are asked inside the sidebar through this broker
  approvalBroker.registerUI(connectorView);
  context.subscriptions.push({ dispose: () => approvalBroker.registerUI(null) });

  /**
   * Feed the sidebar from the activity store and the approval broker, debounced
   * so a burst of tool calls cannot flood the webview.
   */
  const UI_PUSH_DEBOUNCE_MS = 100;
  let uiPushTimer: ReturnType<typeof setTimeout> | null = null;
  function scheduleConnectorUpdate(): void {
    if (uiPushTimer) clearTimeout(uiPushTimer);
    uiPushTimer = setTimeout(() => {
      uiPushTimer = null;
      connectorView.update();
    }, UI_PUSH_DEBOUNCE_MS);
  }
  context.subscriptions.push(activityStore.onDidChange(scheduleConnectorUpdate));
  context.subscriptions.push(approvalBroker.onDidChange(scheduleConnectorUpdate));
  // The approval count in the status bar is small: update it right away
  const syncApprovalCount = () => statusBar.setApprovalCount(approvalBroker.pending().length);
  context.subscriptions.push(approvalBroker.onDidChange(syncApprovalCount));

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
   * Watch for the binary so the button's spinner clears by itself when the
   * install actually finishes (a slow download can take minutes). Shared by the
   * package-manager install and the "run the installer you downloaded" recovery.
   */
  function startInstallWatch(provider: 'ngrok' | 'cloudflare', terminal: vscode.Terminal): void {
    stopInstallWatch(provider);
    runningInstalls.set(provider, terminal);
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
  }

  /** Display name of each provider's binary */
  const BINARY_LABEL: Record<'ngrok' | 'cloudflare', string> = {
    ngrok: 'ngrok',
    cloudflare: 'cloudflared',
  };
  /** Setting that pins the binary path for a provider */
  const PATH_SETTING: Record<'ngrok' | 'cloudflare', string> = {
    ngrok: 'ngrok.path',
    cloudflare: 'cloudflared.path',
  };

  /** Provider from a command argument, or asked once when run from the palette */
  async function resolveProvider(args: any): Promise<'ngrok' | 'cloudflare' | null> {
    if (args?.provider === 'ngrok' || args?.provider === 'cloudflare') return args.provider;
    const choice = await vscode.window.showQuickPick(
      [
        { label: 'ngrok', description: 'the ngrok CLI binary', value: 'ngrok' },
        { label: 'cloudflared', description: 'the Cloudflare tunnel binary', value: 'cloudflare' },
      ],
      { placeHolder: 'Which tunnel binary is this for?' }
    );
    return (choice?.value as 'ngrok' | 'cloudflare' | undefined) ?? null;
  }

  /** lstat of a path, or null when it cannot be read (never follows symlinks) */
  function targetStat(filePath: string): fs.Stats | null {
    try {
      return fs.lstatSync(filePath);
    } catch {
      return null;
    }
  }

  /**
   * Why this file cannot be used as the binary, or null when it can.
   * `strict` is true for files the auto-scan offered (product token + allowed
   * extension required) and false for a file the user picked by hand, which may
   * carry any name at all.
   *
   * The artifact kind is decided FIRST: `ngrok.exe` / `cloudflared.exe` is the
   * normal Windows binary, so it must never be refused just because `.exe` also
   * happens to be an installer extension.
   */
  function binaryProblem(
    filePath: string,
    provider: 'ngrok' | 'cloudflare',
    strict = true
  ): string | null {
    const label = BINARY_LABEL[provider];
    const stat = targetStat(filePath);
    if (!stat) return `That file no longer exists: ${filePath}`;
    if (stat.isSymbolicLink()) return `That path is a shortcut. Pick the real file instead: ${filePath}`;
    if (!stat.isFile()) return `That is a folder, not the ${label} binary: ${filePath}`;

    const base = path.basename(filePath);
    const kind = classifyTunnelArtifact(provider, base);

    // Archives always have to be extracted before anything can run.
    if (kind === 'archive') {
      return `That is an archive. Extract it first, then choose the ${label} binary inside: ${filePath}`;
    }

    if (kind !== 'binary') {
      const ext = extensionOf(base);
      const isExe = ext === '.exe';
      // Everything except .exe that installs something is a real installer.
      const nonExeInstaller = !isExe && isInstallerFileName(base);
      // A setup program that happens to be an .exe. A hand-picked .exe is an
      // explicit user action (the full path is shown in every message), so the
      // extension alone never refuses it — only a name that reads like a setup.
      const setupLikeExe = isExe && kind === 'installer' && (strict || looksLikeSetupName(base));
      if (nonExeInstaller || setupLikeExe) {
        return `That is an installer, not the ${label} binary. Run "LLMBridge: Run tunnel installer" on it instead: ${filePath}`;
      }
      if (strict) {
        // A scan result with an unrecognised name: refuse rather than guess.
        return `That file does not look like the ${label} binary: ${filePath}`;
      }
    }

    if (process.platform !== 'win32' && !isExecutableFileSync(filePath, process.platform)) {
      return `The ${label} binary at ${filePath} is not executable. Run "chmod +x" on it first (extract the archive, then point at the binary).`;
    }
    return null;
  }

  /**
   * Why this file cannot be run as an installer, or null when it can.
   * `strict` is true for scan results (product token + allowed extension) and
   * false for a hand-picked file, which the user may have renamed.
   */
  function installerProblem(
    filePath: string,
    provider: 'ngrok' | 'cloudflare',
    strict = true
  ): string | null {
    const label = BINARY_LABEL[provider];
    const stat = targetStat(filePath);
    if (!stat) return `That file no longer exists: ${filePath}`;
    if (stat.isSymbolicLink()) return `That path is a shortcut. Pick the real file instead: ${filePath}`;
    if (!stat.isFile()) return `That is a folder, not an installer: ${filePath}`;
    const base = path.basename(filePath);
    // The binary itself is not an installer: route the user to the right action.
    if (classifyTunnelArtifact(provider, base) === 'binary') {
      return `That is the ${label} binary, not an installer. Use "LLMBridge: Use tunnel binary" on it instead: ${filePath}`;
    }
    if (strict) {
      const kind = classifyTunnelArtifact(provider, base);
      if (kind !== 'installer' && kind !== 'archive') {
        return `That does not look like the ${label} installer you downloaded: ${filePath}`;
      }
    }
    return null;
  }

  /**
   * Point LLMBridge at a binary the user already has. This is an explicit user
   * action (a button or the file picker), so no further approval is needed.
   */
  async function useTunnelBinaryPath(
    provider: 'ngrok' | 'cloudflare',
    filePath: string,
    /** false for a hand-picked file, which may carry any name */
    strict = true
  ): Promise<void> {
    const problem = binaryProblem(filePath, provider, strict);
    if (problem) {
      vscode.window.showErrorMessage(`LLMBridge: ${problem}`);
      connectorView.update();
      return;
    }
    await vscode.workspace.getConfiguration('llmbridge').update(
      PATH_SETTING[provider],
      filePath,
      vscode.ConfigurationTarget.Global
    );
    tunnelManager.refreshDetection();
    // The binary moved, so the cached scan is stale: drop it explicitly.
    invalidateTunnelCandidates();
    connectorView.update();
    vscode.window.showInformationMessage(
      `LLMBridge: using ${filePath} for ${BINARY_LABEL[provider]}.`
    );
  }

  /**
   * Run a downloaded installer in a visible terminal, or open the folder for an
   * archive. Never executes anything on its own: the user pressed the button
   * and then confirmed the modal, and the terminal shows exactly what runs.
   * Always pushes state at the end, so the webview spinner clears even when the
   * user cancels the picker or the confirmation.
   */
  const disposableRunTunnelInstaller = vscode.commands.registerCommand('llmbridge.runTunnelInstaller', async (args) => {
    try {
      const provider = await resolveProvider(args);
      if (!provider) return;

      let filePath = typeof args?.path === 'string' ? args.path : '';
      /** false when the file came from the picker: the user may have renamed it */
      const fromScan = !!filePath;
      if (!filePath) {
        const picked = await vscode.window.showOpenDialog({
          canSelectFiles: true,
          canSelectFolders: false,
          canSelectMany: false,
          title: `Select the ${BINARY_LABEL[provider]} installer you downloaded`,
          filters: {
            'Installer / archive': ['msi', 'exe', 'pkg', 'dmg', 'deb', 'rpm', 'zip', 'tgz', 'gz'],
            'All files': ['*'],
          },
        });
        filePath = picked?.[0]?.fsPath ?? '';
        if (!filePath) return;
      }

      const problem = installerProblem(filePath, provider, fromScan);
      if (problem) {
        vscode.window.showErrorMessage(`LLMBridge: ${problem}`);
        return;
      }

      const command = buildInstallerCommand(filePath, process.platform);

      if (command) {
        const confirm = await vscode.window.showWarningMessage(
          `Run this ${BINARY_LABEL[provider]} installer?\n\n${filePath}\n\nIt runs in a terminal, so you can answer any prompt. Nothing runs in the background.`,
          { modal: true },
          'Run installer',
          'Cancel'
        );
        if (confirm !== 'Run installer') return;

        const terminal = vscode.window.createTerminal({ name: `LLMBridge: install ${provider}` });
        terminal.show();
        terminal.sendText(command);
        startInstallWatch(provider, terminal);
        // The installer is about to write to disk: the cached scan is stale.
        invalidateTunnelCandidates();
        vscode.window.showInformationMessage(
          'LLMBridge: started the installer in the terminal. The panel flips on its own when the binary appears.'
        );
        return;
      }

      // No install command for this file on this platform. What the user has to
      // do differs: extract an archive, or run an installer we cannot drive
      // (an .exe while LLMBridge runs on Linux/macOS).
      const isArchive =
        classifyTunnelArtifact(provider, path.basename(filePath)) === 'archive';
      const message = isArchive
        ? `That file is an archive, not an installer.\n\n${filePath}\n\nExtract it, then either move the ${BINARY_LABEL[provider]} binary onto your PATH or use "Use this file" on it.`
        : `LLMBridge cannot run this installer on this platform.\n\n${filePath}\n\nOpen the folder and run it yourself, then click "I installed it, refresh detection" — or use "Use this file" if it is the ${BINARY_LABEL[provider]} binary itself.`;
      const confirm = await vscode.window.showWarningMessage(
        message,
        { modal: true },
        'Open folder',
        'Cancel'
      );
      if (confirm !== 'Open folder') return;
      const folder = path.dirname(filePath);
      try {
        await vscode.env.openExternal(vscode.Uri.file(folder));
      } catch {
        vscode.window.showInformationMessage(`LLMBridge: open this folder: ${folder}`);
      }
    } finally {
      connectorView.update();
    }
  });

  /** Use a binary the user picked with the file dialog */
  const disposableLocateTunnelBinary = vscode.commands.registerCommand('llmbridge.locateTunnelBinary', async (args) => {
    try {
      const provider = await resolveProvider(args);
      if (!provider) return;
      const picked = await vscode.window.showOpenDialog({
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: false,
        title: `Locate the ${BINARY_LABEL[provider]} binary`,
        filters: {
          [`${BINARY_LABEL[provider]} binary`]: process.platform === 'win32' ? ['exe'] : ['*'],
          'All files': ['*'],
        },
      });
      const chosen = picked?.[0]?.fsPath;
      if (!chosen) return;
      // Hand-picked: any name is fine, the full path is echoed in the messages.
      await useTunnelBinaryPath(provider, chosen, false);
    } finally {
      connectorView.update();
    }
  });

  /** Use a specific binary the panel found (or one named on the command line) */
  const disposableUseTunnelBinary = vscode.commands.registerCommand('llmbridge.useTunnelBinary', async (args) => {
    try {
      const provider = await resolveProvider(args);
      if (!provider) return;
      const filePath = typeof args?.path === 'string' ? args.path : '';
      if (!filePath) {
        await vscode.commands.executeCommand('llmbridge.locateTunnelBinary', { provider });
        return;
      }
      await useTunnelBinaryPath(provider, filePath);
    } finally {
      connectorView.update();
    }
  });

  /**
   * Install a tunnel provider by running the official package-manager command in
   * a visible terminal, so the user watches it and can answer any sudo/UAC
   * prompt. Nothing runs hidden, and nothing is piped from the internet.
   */
  const disposableInstallTunnel = vscode.commands.registerCommand('llmbridge.installTunnel', async (args) => {
    try {
      const provider: 'ngrok' | 'cloudflare' = args?.provider === 'cloudflare' ? 'cloudflare' : 'ngrok';

      // Authoritative check: never download something that is already installed,
      // even if a stale panel still shows the Install button. The scan cache is
      // dropped here too: this is an explicit click, not the 3-second poll.
      tunnelManager.refreshDetection();
      invalidateTunnelCandidates();
      const installed = provider === 'ngrok'
        ? tunnelManager.getNgrokCliAvailability()
        : tunnelManager.getCloudflareDiagnostics().available;
      if (installed) {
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

      // Stage D: the installer may already be on disk. A user who downloaded the
      // MSI and closed the window (or closed the winget terminal early) would
      // otherwise be offered the same download forever.
      const candidates = await findTunnelCandidates(provider);
      const runnable = candidates.find((c) => c.kind !== 'binary'); // newest installer / archive
      const binary = candidates.find((c) => c.kind === 'binary');   // newest usable binary
      if (candidates.length > 0) {
        const actions: string[] = [];
        if (runnable) actions.push('Run installer');
        if (binary) actions.push('Use this file');
        actions.push('Download again');
        const total = cachedCandidateCount(provider);
        const copies = total > 1 ? `  (${total} copies found)` : '';
        const listing = candidates
          .slice(0, 3)
          .map((c) => `• ${c.path}${c.kind === 'binary' ? '  (ready to use)' : ''}`)
          .join('\n');

        const choice = await vscode.window.showWarningMessage(
          `LLMBridge found ${BINARY_LABEL[provider]} already on this computer:${copies}\n${listing}\n\nRun the copy you downloaded instead of downloading it again?`,
          { modal: true },
          ...actions
        );

        if (choice === 'Run installer' && runnable) {
          await vscode.commands.executeCommand('llmbridge.runTunnelInstaller', { provider, path: runnable.path });
          return;
        }
        if (choice === 'Use this file' && binary) {
          await useTunnelBinaryPath(provider, binary.path);
          return;
        }
        if (choice !== 'Download again') return; // dismissed the modal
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
      terminal.show();
      terminal.sendText(cmd);
      startInstallWatch(provider, terminal);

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
    } finally {
      connectorView.update();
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
    // "Check again" means it: drop the 30-second candidate cache as well.
    invalidateTunnelCandidates();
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

  // Focus the sidebar on the activity feed (status bar item, Review action)
  const disposableOpenActivity = vscode.commands.registerCommand('llmbridge.openActivity', () => {
    connectorView.showActivity();
  });

  // Clear the local activity feed after a confirmation
  const disposableClearActivity = vscode.commands.registerCommand('llmbridge.clearActivity', async () => {
    const confirmed = await vscode.window.showWarningMessage(
      'Clear the LLMBridge activity feed?',
      { modal: true },
      'Clear'
    );
    if (confirmed !== 'Clear') return;
    activityStore.clear();
    vscode.window.showInformationMessage('LLMBridge: activity feed cleared.');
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
    disposableOpenActivity,
    disposableClearActivity,
    disposableViewAuditLog,
    disposableClearAuditLog,
    disposableWizardLocal,
    disposableWizardPublic,
    disposableWizardReconfigure,
    disposableOpenConnectingDocs,
    disposableOpenTunnelGuide,
    disposableInstallTunnel,
    disposableRunTunnelInstaller,
    disposableUseTunnelBinary,
    disposableLocateTunnelBinary,
    disposableOpenTunnelDownload,
    disposableOpenNgrokToken,
    disposableRefreshTunnelDetection,
    connectorView
    // (statusBar disposes itself via the constructor's context.subscriptions.push)
  );

  statusBar.show();
  statusBar.update(false, false, null);
  statusBar.setApprovalCount(0);

  // Deactivation: stop tunnel, MCP server, and managed processes
  teardown = async () => {
    // Stop every detection poll so a pending timer never outlives the window
    for (const provider of [...runningInstalls.keys()]) {
      stopInstallWatch(provider);
      runningInstalls.delete(provider);
    }
    // Deny approvals still waiting, so no tool call is left hanging
    approvalBroker.cancelAll();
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