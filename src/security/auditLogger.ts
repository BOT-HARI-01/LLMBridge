import * as vscode from 'vscode';

export class AuditLogger implements vscode.Disposable {
  private readonly outputChannel: vscode.OutputChannel;

  constructor(context: vscode.ExtensionContext) {
    this.outputChannel = vscode.window.createOutputChannel('LLMBridge');
    context.subscriptions.push(this);
  }

  log(operation: string, metadata: Record<string, unknown>): void {
    const timestamp = new Date().toISOString();
    // Never log file contents or tokens — metadata only
    const entry = JSON.stringify({
      timestamp,
      operation,
      ...metadata,
    });
    this.outputChannel.appendLine(`[LLMBridge] ${entry}`);
  }

  show(): void {
    this.outputChannel.show();
  }

  clear(): void {
    this.outputChannel.clear();
  }

  dispose(): void {
    this.outputChannel.dispose();
  }
}
