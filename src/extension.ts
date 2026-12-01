import * as vscode from 'vscode';
import { McpServer } from './server/mcpServer';
import { TunnelManager } from './tunnel/tunnelManager';
import { SecretStorage } from './storage/secretStorage';
import { AuditLogger } from './security/auditLogger';
import { StatusBar } from './ui/statusBar';
import { ConnectorPanel } from './ui/connectorPanel';

export function activate(context: vscode.ExtensionContext) {
  console.log('LLMBridge: activating');

  // Initialize core services
  const secretStorage = new SecretStorage(context.secrets);
  const auditLogger = new AuditLogger(context);
  const statusBar = new StatusBar(context);

  // Create MCP server instance
  const mcpServer = new McpServer(context, secretStorage, auditLogger);

  // Create tunnel manager
  const tunnelManager = new TunnelManager(context, secretStorage, mcpServer, auditLogger);

  // Create UI components
  const connectorPanel = new ConnectorPanel(context, mcpServer, tunnelManager, secretStorage);

  // Register commands
  const disposableStart = vscode.commands.registerCommand('llmbridge.start', async () => {
    await mcpServer.start();
    await tunnelManager.ensureTunnel();
    statusBar.update(mcpServer.isRunning, tunnelManager.isConnected());
    connectorPanel.update();
    vscode.window.showInformationMessage('LLMBridge: MCP server started.');
    auditLogger.log('server_start', { port: mcpServer.portNumber });
  });

  const disposableStop = vscode.commands.registerCommand('llmbridge.stop', async () => {
    await tunnelManager.stopTunnel();
    await mcpServer.stop();
    statusBar.update(false, false);
    connectorPanel.update();
    vscode.window.showInformationMessage('LLMBridge: MCP server stopped.');
    auditLogger.log('server_stop', {});
  });

  const disposableRestart = vscode.commands.registerCommand('llmbridge.restart', async () => {
    await mcpServer.stop();
    await tunnelManager.stopTunnel();
    await mcpServer.start();
    await tunnelManager.ensureTunnel();
    statusBar.update(mcpServer.isRunning, tunnelManager.isConnected());
    connectorPanel.update();
    vscode.window.showInformationMessage('LLMBridge: MCP server restarted.');
    auditLogger.log('server_restart', { port: mcpServer.portNumber });
  });

  const disposableOpenConnector = vscode.commands.registerCommand('llmbridge.openConnector', () => {
    connectorPanel.show();
  });

  const disposableCopyEndpoint = vscode.commands.registerCommand('llmbridge.copyMcpEndpoint', async () => {
    const url = mcpServer.getEndpointUrl(false);
    await vscode.env.clipboard.writeText(url);
    vscode.window.showInformationMessage('LLMBridge: MCP endpoint copied.');
    auditLogger.log('copy_endpoint', { withToken: false });
  });

  const disposableCopyEndpointWithToken = vscode.commands.registerCommand('llmbridge.copyMcpEndpointWithToken', async () => {
    const url = mcpServer.getEndpointUrl(true);
    await vscode.env.clipboard.writeText(url);
    vscode.window.showInformationMessage('LLMBridge: MCP endpoint (with token) copied.');
    auditLogger.log('copy_endpoint', { withToken: true });
  });

  const disposableCopyToken = vscode.commands.registerCommand('llmbridge.copyMcpToken', async () => {
    const token = await secretStorage.getMcpToken();
    if (!token) {
      vscode.window.showWarningMessage('LLMBridge: No MCP token found. Start the server first.');
      return;
    }
    await vscode.env.clipboard.writeText(token);
    vscode.window.showInformationMessage('LLMBridge: MCP token copied.');
    auditLogger.log('copy_token', {});
  });

  const disposableRegenerateToken = vscode.commands.registerCommand('llmbridge.regenerateToken', async () => {
    await secretStorage.regenerateMcpToken();
    vscode.window.showInformationMessage('LLMBridge: MCP token regenerated. Old client URLs are invalid.');
    connectorPanel.update();
    auditLogger.log('regenerate_token', {});
  });

  const disposableConfigureNgrok = vscode.commands.registerCommand('llmbridge.configureNgrok', async () => {
    const token = await vscode.window.showInputBox({
      prompt: 'Enter your ngrok authtoken',
      password: true,
      placeHolder: 'sk_...'
    });
    if (token) {
      await secretStorage.setNgrokAuthtoken(token);
      vscode.window.showInformationMessage('LLMBridge: ngrok authtoken saved.');
      auditLogger.log('configure_ngrok', {});
    }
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

  // Register all disposables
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
    disposableOpenSettings,
    disposableViewAuditLog,
    disposableClearAuditLog,
    statusBar,
    connectorPanel
  );

  // Show status bar item
  statusBar.show();
}

export function deactivate() {
  console.log('LLMBridge: deactivating');
}
