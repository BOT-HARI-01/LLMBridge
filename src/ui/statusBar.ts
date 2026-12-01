import * as vscode from 'vscode';

export class StatusBar implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;

  constructor(context: vscode.ExtensionContext) {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this.item.command = 'llmbridge.openConnector';
    context.subscriptions.push(this);
  }

  show(): void {
    this.item.show();
  }

  update(serverRunning: boolean, tunnelConnected: boolean): void {
    if (!serverRunning) {
      this.item.text = '$(stop) LLMBridge: Stopped';
      this.item.tooltip = 'LLMBridge: MCP server is stopped';
      this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
    } else if (tunnelConnected) {
      this.item.text = '$(cloud-upload) LLMBridge: Connected';
      this.item.tooltip = 'LLMBridge: MCP server running with public tunnel';
      this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.prominentBackground');
    } else {
      this.item.text = '$(device-desktop) LLMBridge: Local';
      this.item.tooltip = 'LLMBridge: MCP server running on localhost';
      this.item.backgroundColor = undefined;
    }
  }

  dispose(): void {
    this.item.dispose();
  }
}
