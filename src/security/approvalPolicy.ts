import * as vscode from 'vscode';
import { approvalBroker } from './approvalBroker';

/**
 * Approval policy — controls when approvals gate tool execution.
 *
 *   always        (default) — every sensitive/destructive op prompts
 *   trusted-reads — sensitive-file reads are auto-allowed; destructive ops still prompt
 *   auto          — no prompts at all; every tool call executes immediately
 *
 * Prompts are asked in the LLMBridge sidebar (Connector panel, Activity tab)
 * through the approval broker; the VS Code modal is only the fallback for when
 * the sidebar view cannot be shown.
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
 * In `always` mode the request goes to the LLMBridge sidebar first; the native
 * modal is only used when the sidebar cannot be shown.
 */
export async function requireApproval(req: ApprovalRequest): Promise<boolean> {
  const mode = getApprovalMode();

  if (mode === 'auto') return true;
  if (mode === 'trusted-reads' && req.kind === 'read') return true;

  const confirmLabel = req.confirmLabel ?? 'Allow';

  // Ask inside the sidebar (the request also lands in the activity feed)
  const decision = await approvalBroker.request({
    action: req.action,
    detail: req.detail,
    kind: req.kind,
  });
  if (decision !== null) return decision;

  // No sidebar view available: the native modal remains the safety net
  const choice = await vscode.window.showWarningMessage(
    `LLMBridge wants to ${req.action}: ${req.detail}. Allow?`,
    { modal: true },
    confirmLabel
  );
  const allow = choice === confirmLabel;
  approvalBroker.respondFallback(allow);
  return allow;
}