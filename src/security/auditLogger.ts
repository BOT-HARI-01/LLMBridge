import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';

const MAX_FILE_BYTES = 2 * 1024 * 1024; // trim trigger
const TRIM_KEEP_LINES = 2000; // lines to keep when trimming
const TRIM_CHECK_EVERY = 500; // check the file size every N log lines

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

    if (this.logFile) {
      try {
        fs.appendFileSync(this.logFile, entry + '\n');
        this.lineCount++;
        // Cross-session trim: lineCount resets each start, so check file size periodically
        if (this.lineCount % TRIM_CHECK_EVERY === 0) {
          this.trimFileIfNeeded();
        }
      } catch {
        // non-fatal — persistence is best-effort
      }
    }
  }

  /** Keep the persistent log bounded across VS Code restarts */
  private trimFileIfNeeded(): void {
    if (!this.logFile) return;
    try {
      const size = fs.statSync(this.logFile).size;
      if (size <= MAX_FILE_BYTES) return;
      const lines = fs.readFileSync(this.logFile, 'utf8').split('\n');
      const kept = lines.slice(-TRIM_KEEP_LINES).join('\n');
      fs.writeFileSync(this.logFile, kept);
    } catch {
      // non-fatal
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