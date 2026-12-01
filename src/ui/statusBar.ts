import * as vscode from 'vscode';

export class StatusBar implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;

  constructor(context: vscode.ExtensionContext) {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this.item.command = 'llmbridge.statusMenu';
    context.subscriptions.push(this);

    const menu = vscode.commands.registerCommand('llmbridge.statusMenu', async () => {
      const choice = await vscode.window.showQuickPick(
        [
          { label: '$(play) LLMBridge: Start', command: 'llmbridge.start' },
          { label: '$(stop) LLMBridge: Stop', command: 'llmbridge.stop' },
          { label: '$(sync) LLMBridge: Restart', command: 'llmbridge.restart' },
          { label: '$(browser) LLMBridge: Open Connector', command: 'llmbridge.openConnector' },
          { label: '$(clippy) Copy MCP Endpoint (with token)', command: 'llmbridge.copyMcpEndpointWithToken' },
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

  update(serverRunning: boolean, tunnelConnected: boolean): void {
    if (!serverRunning) {
      this.item.text = '$(stop) LLMBridge: Stopped';
      this.item.tooltip = 'LLMBridge: MCP server stopped — click for actions';
      this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
    } else if (tunnelConnected) {
      this.item.text = '$(cloud-upload) LLMBridge: Connected';
      this.item.tooltip = 'LLMBridge: MCP server running with public tunnel — click for actions';
      this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.prominentBackground');
    } else {
      this.item.text = '$(device-desktop) LLMBridge: Local';
      this.item.tooltip = 'LLMBridge: MCP server running on localhost — click for actions';
      this.item.backgroundColor = undefined;
    }
  }

  dispose(): void {
    this.item.dispose();
  }
}