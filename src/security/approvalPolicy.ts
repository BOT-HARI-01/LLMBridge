import * as vscode from 'vscode';

/**
 * Approval policy — controls when VS Code modals gate tool execution.
 *
 *   always        (default) — every sensitive/destructive op prompts
 *   trusted-reads — sensitive-file reads are auto-allowed; destructive ops still prompt
 *   auto          — no prompts at all; every tool call executes immediately
 *
 * `auto` is intended for a private tunnel + fully trusted workspace (or local
 * use). The status bar always surfaces a non-'always' mode so it's never silent.
 */
export type ApprovalMode = 'always' | 'trusted-reads' | 'auto';

export function getApprovalMode(): ApprovalMode {
  return vscode.workspace.getConfiguration('llmbridge').get<ApprovalMode>('approvals.mode', 'always');
}

export type ApprovalKind = 'destructive' | 'read';

export interface ApprovalRequest {
  /** Verb phrase, e.g. 'delete file' */
  action: string;
  /** Object of the action, e.g. '`src/index.ts`' */
  detail: string;
  kind: ApprovalKind;
  /** Confirm button label (defaults to 'Allow') */
  confirmLabel?: string;
}

/**
 * Returns true when the operation may proceed.
 * In `always` mode a modal must be answered with the confirm label.
 */
export async function requireApproval(req: ApprovalRequest): Promise<boolean> {
  const mode = getApprovalMode();

  if (mode === 'auto') return true;
  if (mode === 'trusted-reads' && req.kind === 'read') return true;

  const confirmLabel = req.confirmLabel ?? 'Allow';
  const choice = await vscode.window.showWarningMessage(
    `LLMBridge wants to ${req.action}: ${req.detail}. Allow?`,
    { modal: true },
    confirmLabel
  );
  return choice === confirmLabel;
}