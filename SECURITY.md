# Security Policy

LLMBridge is a deliberately powerful tool: it exposes your workspace files and
shell command execution to AI clients over HTTP. That power is exactly why this
policy exists. Please read this document before running LLMBridge, and
especially before enabling a public tunnel.

## Threat model

LLMBridge runs an MCP server inside VS Code. When a tunnel (ngrok or
Cloudflare) is enabled, anyone who can reach the public URL **and** knows your
authentication token can invoke tools that:

- read, search, create, modify, and delete files inside your workspace,
- run arbitrary shell commands on your machine (with your user's privileges),
- read VS Code diagnostics, git history, and local servers.

Treat your LLMBridge MCP token like a password. Treat the full URL
(tunnel + token) like a password.

## Supported versions

Only the latest released version of LLMBridge receives security fixes. As the
project is pre-1.0, fixes land on the `main` branch and ship in the next
release; there are no long-term support branches.

| Version | Supported |
| ------- | --------- |
| 0.1.x   | ✅ Yes    |

## Reporting a vulnerability

**Please do not report security vulnerabilities through public GitHub issues.**

Report privately via either channel:

- **Email:** [harivinayak01@gmail.com](mailto:harivinayak01@gmail.com) — include
  "LLMBridge" in the subject, a description of the issue, reproduction steps,
  and the affected version.
- **GitHub private vulnerability reporting:** use the
  [Security Advisory draft form](https://github.com/BOT-HARI-01/LLMBridge/security/advisories/new)
  on the repository.

You can expect an acknowledgement within a reasonable time frame (target: 72
hours), an assessment, and either a fix timeline or a reason the report is not
considered a vulnerability. Please give us a reasonable window to ship a fix
before public disclosure.

## Security design

### Authentication token model

- The MCP token is generated locally (`local_` + 24 random bytes, hex) and
  stored in the **VS Code SecretStorage** of your machine — not in settings,
  not in the repository, not on disk in plain text.
- When `llmbridge.mcp.requireAuth` is `true` (default), **every** request to
  `/mcp` must carry the token, or the server responds `401 Unauthorized`.
- The token is accepted in three forms, in this order:
  1. Query parameter: `?access_token=<token>`
  2. `Authorization: Bearer <token>` header
  3. `X-LLMBridge-Token: <token>` header
- Comparison is length-checked and constant-time to limit timing oracles.
- Rotate the token any time with **LLMBridge: Regenerate Authentication
  Token**. This immediately invalidates every previously copied client URL —
  use it if a URL leaks, if you shared one, or on a schedule.
- Turning off `llmbridge.mcp.requireAuth` exposes your workspace and shell to
  **anyone** who can reach the port. Do not do this, except briefly on a
  trusted loopback-only setup for debugging.

### Exposure boundary

- The server binds to `127.0.0.1` only. It is never directly reachable from
  your LAN unless a tunnel is explicitly enabled.
- Only the `/mcp` path is served (other paths get `404`), and only `POST`.
- Request bodies are capped at 10 MB.
- Enabling `llmbridge.ngrok.enabled` publishes a public HTTPS URL. Only enable
  it while you are actively using a remote AI client, and stop it afterwards.

### Workspace confinement

- Clients may only use **workspace-relative** paths. Absolute paths and `..`
  traversal segments are rejected outright.
- Every resolved path is lexically confined to a workspace root, then verified
  against `fs.realpath` so symlinks cannot escape the workspace.
- Git tools operate on the first workspace folder only, read-only, with a
  30 s timeout and a 2 MB output cap.

### Sensitive-file protections

- Files matching sensitive patterns (`.env*`, `*.key`, `*.pem`, `*.p12`,
  `*.pfx`, `*.jks`, `id_rsa` / `id_dsa` / `id_ecdsa` / `id_ed25519`,
  `secrets.(json|yaml|yml|toml|ini|cfg)`, `.git-credentials`, `netrc`,
  `*.secret`, `*.password`, `*.token`, `*.aws.config`, `*.aws.yaml`, …) are
  **never silently accessible**:
  - Reads and writes of sensitive files raise a VS Code **modal** asking you to
    allow the access; anything other than "Allow" throws and blocks the call.
  - Sensitive paths are excluded from whole-repo search results.
  - Git diff/show commands touching a sensitive file also require modal
    approval.
- Deleting `.git` is always blocked.

### Modal approval for destructive operations

LLMBridge never executes anything destructive on your behalf without asking you
first. The following show a native VS Code modal dialog that must be answered
with **Allow** before the tool call proceeds:

- `write_file`, `create_file`, `delete_file`
- `create_directory`, `delete_directory`
- `run_command` (arbitrary shell command)
- `run_tests` (executes arbitrary shell commands)
- `start_process` (long-running command)
- reading or writing sensitive files (`.env`, keys, secrets)
- scoping `search_file` at a sensitive path
- `http_request` (outbound HTTP — can exfiltrate workspace data via local services)
- git diff/show of sensitive paths

If a modal is dismissed or denied, the tool call fails and the AI client sees
an error. Because modals are answered by **you**, a remote AI client can never
approve its own destructive request.

### Output hygiene

- Command and file output is size-limited (`llmbridge.maxReadFileSize`,
  `llmbridge.maxWriteFileSize`, `llmbridge.execution.defaultCommandTimeoutMs`,
  and internal 10 MB caps) and truncated.
- Common secret shapes in output are redacted before return: `api_key=…` /
  `apikey:` / `secret =` / `token:` style assignments, `sk-…` (OpenAI-style),
  `xoxb-…` (Slack), and `ghp_…` (GitHub PAT) values are replaced with
  `[REDACTED]`.
- Redaction is best-effort pattern matching, not a guarantee. Assume anything
  you expose through LLMBridge could be revealed.

### Audit log

- Every server start/stop, request, token failure, tunnel event, and tool call
  is logged to the **LLMBridge** output channel and appended to
  `audit.log` in the extension's **globalStorage** directory
  (`context.globalStorageUri`, typically
  `~/.config/Code/User/globalStorage/bot-hari-01.llmbridge/audit.log` on Linux,
  `~/Library/Application Support/Code/User/globalStorage/…` on macOS,
  `%APPDATA%\Code\User\globalStorage\…` on Windows).
- The log records **metadata only**: timestamps, operation names, tool names,
  ports, tunnel provider, success/failure. It **never** records file contents,
  tokens, full URLs with query strings, or command output.
- The log persists across restarts in `globalStorage/audit.log`; when the file exceeds 2 MiB it is trimmed to the most recent 2,000 lines. It can be inspected at any time
  with **LLMBridge: View Audit Log** and wiped with **LLMBridge: Clear Audit
  Log**. If you suspect misuse, check it first.

### Hardening recommendations

1. Keep `llmbridge.mcp.requireAuth` enabled.
2. Regenerate the token every time you finish a remote session.
3. Prefer local clients on `127.0.0.1` over tunnels when possible.
4. When using a tunnel, prefer a static reserved ngrok domain over a random URL.
5. Don't leave the tunnel running unattended.
6. Remember the approval modal is the last line of defense — read what the AI
   asks to run before clicking **Allow**.
7. Don't commit workspace secrets just because redaction exists; keep them out
   of the files the AI touches.

### Known limitations

- Approval modals are only as trustworthy as your machine: malware already
  running as your user can read the workspace regardless of LLMBridge.
- Output redaction is regex-based and will miss unusual secret formats.
- Multibyte/Unicode filenames and path casing behave per host OS rules.
- The tunnel providers themselves see traffic metadata (and, for Cloudflare
  quick tunnels, potentially content) — review their policies before use.