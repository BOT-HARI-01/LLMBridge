import * as vscode from 'vscode';
import { TunnelHealth } from '../tunnel/tunnelManager';
import { getApprovalMode, ApprovalMode } from '../security/approvalPolicy';

export class StatusBar implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private lastArgs: [boolean, boolean, TunnelHealth | null | undefined] = [false, false, null];
  private configDisposable: vscode.Disposable | null = null;

  constructor(context: vscode.ExtensionContext) {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this.item.command = 'llmbridge.statusMenu';
    context.subscriptions.push(this);

    // Re-render when the approval mode changes so the indicator is never stale
    this.configDisposable = vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('llmbridge.approvals.mode')) {
        this.update(...this.lastArgs);
      }
    });
    context.subscriptions.push(this.configDisposable);

    const menu = vscode.commands.registerCommand('llmbridge.statusMenu', async () => {
      const choice = await vscode.window.showQuickPick(
        [
          { label: '$(play) LLMBridge: Start', command: 'llmbridge.start' },
          { label: '$(stop) LLMBridge: Stop', command: 'llmbridge.stop' },
          { label: '$(sync) LLMBridge: Restart', command: 'llmbridge.restart' },
          { label: '$(browser) LLMBridge: Open Connector', command: 'llmbridge.openConnector' },
          { label: '$(clippy) Copy MCP Endpoint (with token)', command: 'llmbridge.copyMcpEndpointWithToken' },
          { label: '$(shield) Change approval mode…', command: 'llmbridge.openSettings' },
          { label: '$(gear) LLMBridge: Open Settings', command: 'llmbridge.openSettings' },
        ],
        { placeHolder: 'LLMBridge — choose an action' }
      );
      if (choice) {
        vscode.commands.executeCommand(choice.command);
      }
    });
    context.subscriptions.push(menu);
  }

  show(): void {
    this.item.show();
  }

  update(serverRunning: boolean, tunnelConnected: boolean, health?: TunnelHealth | null): void {
    this.lastArgs = [serverRunning, tunnelConnected, health];
    const mode: ApprovalMode = getApprovalMode();
    // Non-default approval modes are always visible in the bar
    const modeSuffix = mode === 'always' ? '' : ` · $(shield) ${mode === 'auto' ? 'auto-approve' : 'auto-reads'}`;

    if (!serverRunning) {
      this.item.text = `$(stop) LLMBridge: Stopped${modeSuffix}`;
      this.item.tooltip = 'LLMBridge: MCP server stopped — click for actions';
      this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
    } else if (tunnelConnected && health === 'verified') {
      this.item.text = `$(cloud-upload) LLMBridge: Connected ✓${modeSuffix}`;
      this.item.tooltip = 'LLMBridge: MCP server running; public tunnel verified with a real MCP request';
      this.item.backgroundColor = mode === 'always'
        ? new vscode.ThemeColor('statusBarItem.prominentBackground')
        : new vscode.ThemeColor('statusBarItem.warningBackground');
    } else if (tunnelConnected && health === 'unverified') {
      this.item.text = `$(warning) LLMBridge: Tunnel unverified${modeSuffix}`;
      this.item.tooltip = 'LLMBridge: public tunnel is up but the self-check failed — remote clients cannot connect yet';
      this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    } else if (tunnelConnected) {
      this.item.text = `$(cloud-upload) LLMBridge: Connected${modeSuffix}`;
      this.item.tooltip = 'LLMBridge: MCP server running with public tunnel';
      this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.prominentBackground');
    } else {
      this.item.text = `$(device-desktop) LLMBridge: Local${modeSuffix}`;
      this.item.tooltip = 'LLMBridge: MCP server running on localhost — click for actions';
      this.item.backgroundColor = mode === 'always' ? undefined : new vscode.ThemeColor('statusBarItem.warningBackground');
    }
  }

  dispose(): void {
    this.configDisposable?.dispose();
    this.item.dispose();
  }
}