import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';

const MAX_LOG_LINES = 5000;

export class AuditLogger implements vscode.Disposable {
  private readonly outputChannel: vscode.OutputChannel;
  private readonly logFile: string | null;
  private lineCount = 0;

  constructor(context: vscode.ExtensionContext) {
    this.outputChannel = vscode.window.createOutputChannel('LLMBridge');

    // Persist to globalStorage so history survives restarts (metadata only — never file contents or tokens)
    let logFile: string | null = null;
    try {
      if (context.globalStorageUri) {
        const dir = context.globalStorageUri.fsPath;
        fs.mkdirSync(dir, { recursive: true });
        logFile = path.join(dir, 'audit.log');
      }
    } catch {
      logFile = null;
    }
    this.logFile = logFile;
  }

  /**
   * Log an operation. Metadata only — never file contents or tokens.
   * Callers must pass sanitized values (e.g. URLs with access_token stripped).
   */
  log(operation: string, metadata: Record<string, unknown>): void {
    const entry = JSON.stringify({
      timestamp: new Date().toISOString(),
      operation,
      ...metadata,
    });
    this.outputChannel.appendLine(`[LLMBridge] ${entry}`);
    this.lineCount++;

    if (this.logFile && this.lineCount <= MAX_LOG_LINES) {
      try {
        fs.appendFileSync(this.logFile, entry + '\n');
      } catch {
        // non-fatal — persistence is best-effort
      }
    }
  }

  show(): void {
    this.outputChannel.show();
  }

  /** Path of the persistent audit log file, if available */
  getLogFilePath(): string | null {
    return this.logFile;
  }

  clear(): void {
    this.outputChannel.clear();
    this.lineCount = 0;
    if (this.logFile) {
      try {
        fs.writeFileSync(this.logFile, '');
      } catch {
        // ignore
      }
    }
  }

  dispose(): void {
    this.outputChannel.dispose();
  }
}