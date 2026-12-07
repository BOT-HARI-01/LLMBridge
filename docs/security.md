# LLMBridge security notes

This file collects the security-relevant behaviour that goes beyond what the
README covers. Full reporting instructions and known limitations:
[SECURITY.md](../SECURITY.md).

## Where approvals happen

Every sensitive or destructive operation triggered by an AI client (file
writes, deletes, `run_command`, process control, outbound `http_request`,
debugger session start, expression evaluation in the debuggee, clearing every
breakpoint) is gated by `src/security/approvalPolicy.ts`.

The approval mode (`llmbridge.approvals.mode`) decides **when** an operation
asks:

| Mode | Behaviour |
|---|---|
| `always` (default) | every sensitive or destructive operation asks |
| `trusted-reads` | sensitive-file reads are auto-allowed; destructive operations still ask |
| `auto` | no prompts at all; every tool call executes immediately |

The mode semantics are unchanged by the sidebar: only **where** the question is
asked is new.

The broker waits for a view that can actually show a card: a resolved view whose
webview script has not answered `{type:'ready'}` yet would drop the state push,
so the request is handed back to the native modal rather than left waiting for
the timeout.

### The sidebar asks first, the native modal is the fallback

`requireApproval` first routes the request through the approval broker
(`src/security/approvalBroker.ts`), which puts a card in the Connector panel's
**Activity** tab: the action, the target, "The agent is waiting", and
**Allow** / **Deny**. Each approval has its own id, is accepted exactly once,
and is denied automatically if nobody answers it within 5 minutes.

If the sidebar view cannot be revealed (the view was closed and the focus
command does not bring it back), `requireApproval` falls back to the VS Code
modal that LLMBridge has always used, so the safety net never disappears: a
remote AI client can never approve its own request in either path.

## The activity feed is local only

`src/activity/activityStore.ts` keeps the last 200 actions in memory and mirrors
them to `globalStorage/activity.json` (atomically, bounded to about 1 MB) so the
timeline survives a reload. It is the sidebar's record of what happened in the
workspace; it is never sent to the AI client, and it never stores:

- file contents (reads are summarized as a path and a byte count),
- patch bodies (only the `---`/`+++` header paths),
- tokens (URL query strings and credentials are stripped, and
  `redactSecrets` runs over every title and detail before it is stored, whether
  it came from a tool call, an approval, or a previously written file),
- full command output (only the first few and last few lines, with a marker).

Details are capped at 2 KB and the file is trimmed to about 1 MB, on load and
when it grows. Timed-out or unanswered approvals are recorded as `timeout` and
deny the operation.

## Practical tips

- Leave `llmbridge.approvals.mode` at `always` for public tunnels. Use `auto`
  only with a private tunnel and a workspace you fully trust.
- When you are done with a remote session: **LLMBridge: Stop**, or regenerate
  the token.
- The approval count also shows in the status bar (`$(bell) LLMBridge: N
  approvals`); click it to jump straight to the Activity tab.