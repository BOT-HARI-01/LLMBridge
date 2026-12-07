import * as crypto from 'crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { activityStore } from '../activity/activityStore';

/** An approval waiting for the user, shown as a card in the sidebar */
export interface PendingApproval {
  /** Correlation id: the feed event and the Allow/Deny message both use it */
  id: string;
  /** Verb phrase, e.g. 'delete file' */
  action: string;
  /** Object of the action, e.g. '`src/index.ts`' */
  detail: string;
  kind: 'destructive' | 'read';
  createdAt: number;
  /** Tool that triggered it, when it came from an MCP tool call */
  tool?: string;
}

/**
 * What the sidebar offers the broker. `askApproval` resolves with the user's
 * decision, or with null when no view can be shown (the caller then falls back
 * to the native modal).
 */
export interface ApprovalUI {
  askApproval(pending: PendingApproval): Promise<boolean | null>;
}

/** Request shape the broker accepts (the id and timestamp are its own) */
export interface ApprovalBrokerRequest {
  action: string;
  detail: string;
  kind: 'destructive' | 'read';
  tool?: string;
}

/** Default: 5 minutes, then deny (an unanswered prompt must never hang a tool) */
export const APPROVAL_TIMEOUT_MS = 5 * 60 * 1000;

let approvalTimeoutMs = APPROVAL_TIMEOUT_MS;

/** Test seam: shorten the approval timeout */
export function setApprovalTimeoutForTesting(ms: number): void {
  approvalTimeoutMs = ms;
}

/**
 * Tool call in progress, carried by async context rather than one shared field,
 * so overlapping MCP calls never steal each other's attribution. A nested call
 * (or an approval raised after a sibling finished) still reads its own tool.
 */
const toolStorage = new AsyncLocalStorage<string>();

interface Subscription {
  dispose(): void;
}

function newId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `approval-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }
}

/**
 * Routes approvals to the LLMBridge sidebar.
 *
 * `request` creates a pending approval, records it in the activity feed, asks
 * the sidebar, and resolves with the user's decision. It resolves null when no
 * in-panel UI is available, so the caller can fall back to the native modal.
 * A request nobody answers is denied after the timeout. Several requests can
 * wait at the same time, and each is accepted exactly once (by id).
 */
export class ApprovalBrokerImpl {
  private readonly approvals = new Map<string, PendingApproval>();
  /** Settles the promise request() returned: true/false from the panel, null for the native modal */
  private readonly resolvers = new Map<string, (decision: boolean | null) => void>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Requests that found no sidebar and fell back to the native modal */
  private readonly nativeFallbacks: string[] = [];
  private readonly listeners = new Set<() => void>();
  private ui: ApprovalUI | null = null;

  /** Register (or clear) the in-panel UI the broker asks for decisions */
  registerUI(ui: ApprovalUI | null): void {
    this.ui = ui;
    if (ui) this.emitChange();
  }

  /**
   * Run a tool handler inside its own async context, so an approval it raises
   * (directly, or after other calls have started and finished) is attributed to
   * this tool and no other.
   */
  withTool<T>(tool: string, fn: () => Promise<T>): Promise<T> {
    return toolStorage.run(tool, fn);
  }

  /**
   * Ask the user. Resolves true/false from the sidebar, or null when there is
   * no in-panel UI to ask (the caller must then use the native modal).
   */
  request(req: ApprovalBrokerRequest): Promise<boolean | null> {
    const pending: PendingApproval = {
      id: newId(),
      action: req.action,
      detail: req.detail,
      kind: req.kind,
      createdAt: Date.now(),
      // No tool in the request: the one whose async context we are running in
      tool: req.tool ?? toolStorage.getStore() ?? undefined,
    };
    this.approvals.set(pending.id, pending);
    this.timers.set(
      pending.id,
      setTimeout(() => { void this.timeout(pending.id); }, approvalTimeoutMs)
    );
    activityStore.approvalPending(pending);
    this.emitChange();

    // The panel answers through respond(), so the promise is settled by id
    return new Promise<boolean | null>((resolve) => {
      this.resolvers.set(pending.id, resolve);
      void this.askPanel(pending);
    });
  }

  /** Ask the registered panel; hand back to the native modal when it cannot ask */
  private async askPanel(pending: PendingApproval): Promise<void> {
    const ui = this.ui;
    if (!ui) {
      this.handOffToNative(pending);
      return;
    }
    let answer: boolean | null = null;
    try {
      answer = await ui.askApproval(pending);
    } catch {
      answer = null; // a broken view behaves like no view at all
    }
    if (answer === true || answer === false) {
      this.respond(pending.id, answer);
      return;
    }
    this.handOffToNative(pending);
  }

  /** Answer a pending approval. Returns false for an unknown or already answered id */
  respond(id: string, allow: boolean): boolean {
    if (!this.approvals.has(id)) return false;
    const resolve = this.resolvers.get(id);
    this.settle(id, allow ? 'allowed' : 'denied');
    resolve?.(allow);
    return true;
  }

  /**
   * Record the outcome of the native-modal fallback for the oldest request that
   * could not reach the sidebar. Approval calls are awaited one at a time, so
   * this matches the request that is being answered right now.
   */
  respondFallback(allow: boolean): boolean {
    while (this.nativeFallbacks.length > 0) {
      const id = this.nativeFallbacks.shift() as string;
      if (this.approvals.has(id)) return this.respond(id, allow);
    }
    return false;
  }

  /** Approvals still waiting for the user, oldest first */
  pending(): PendingApproval[] {
    return [...this.approvals.values()];
  }

  onDidChange(listener: () => void): Subscription {
    this.listeners.add(listener);
    return { dispose: () => { this.listeners.delete(listener); } };
  }

  /** Teardown: deny everything still waiting so no tool call hangs */
  cancelAll(): void {
    for (const id of [...this.approvals.keys()]) {
      const resolve = this.resolvers.get(id);
      this.settle(id, 'denied');
      resolve?.(false);
    }
    this.nativeFallbacks.length = 0;
  }

  /* ---- internals ---- */

  /** No sidebar to ask: the caller takes over with the native modal */
  private handOffToNative(pending: PendingApproval): void {
    const resolve = this.resolvers.get(pending.id);
    if (!resolve) return; // already answered: timeout, deny, or a panel decision
    this.resolvers.delete(pending.id);
    this.nativeFallbacks.push(pending.id);
    resolve(null);
  }

  private async timeout(id: string): Promise<void> {
    if (!this.approvals.has(id)) return;
    const resolve = this.resolvers.get(id);
    this.settle(id, 'timeout');
    resolve?.(false);
  }

  /** Drop the pending entry, stop its timer, and record the outcome in the feed */
  private settle(id: string, decision: 'allowed' | 'denied' | 'timeout'): void {
    const timer = this.timers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(id);
    }
    this.resolvers.delete(id);
    this.approvals.delete(id);
    activityStore.approvalResolved(id, decision);
    this.emitChange();
  }

  private emitChange(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

/** Process-wide broker shared by the approval policy, the sidebar, and the feed */
export const approvalBroker = new ApprovalBrokerImpl();