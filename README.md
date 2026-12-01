# LLMBridge

Turn your VS Code workspace into a remote **MCP (Model Context Protocol) server** so browser-based AI tools — Claude, ChatGPT, Gemini — can safely read and edit your local code.

**Local-first.** The MCP server runs inside VS Code on your machine (`127.0.0.1`). Your code never leaves disk. An optional ngrok/Cloudflare tunnel exposes it to the internet so remote AI clients can connect.

---

## What changed on `main`

This `main` branch is a fresh start: a VS Code extension (MCP server approach).

The original approach — a Chrome browser extension using Native Messaging to let local scripts talk to ChatGPT/Gemini — is preserved on the **`master`** branch as prior art.

---

## Features

- **MCP server** running inside VS Code on `http://127.0.0.1:<port>/mcp`
- **29 MCP tools**: files, git (read-only), terminal, processes, diagnostics, tests, localhost HTTP, project context, workspace awareness
- **Authentication**: MCP token stored in VS Code SecretStorage; sent via `access_token` query param, `Authorization: Bearer`, or `X-LLMBridge-Token` header
- **Security**: workspace-root confinement, sensitive-file rules (`.env`, keys), VS Code modal approvals for destructive ops, size-limited and redacted output, local audit log
- **Public tunnels**: optional ngrok (bundled binaries) or Cloudflare quick tunnel (`cloudflared`)
- **UI**: activity bar sidebar (Connector panel), status bar item (Local / Connected), Command Palette commands

---

## Install

### From VSIX (recommended)

1. Build the extension:
   ```bash
   npm install
   npm run compile
   npm run package   # produces LLMBridge-0.1.0.vsix
   ```
2. In VS Code: **Extensions → … → Install from VSIX** → select the `.vsix`

### From source (development)

```bash
npm install
npm run watch   # compiles on changes
```
Then press **F5** in VS Code to launch the Extension Development Host.

---

## Connect an AI client

1. Open a folder in VS Code
2. Run **LLMBridge: Start** (Command Palette: `Ctrl+Shift+P` / `Cmd+Shift+P`)
3. Run **LLMBridge: Copy MCP Endpoint (with token, for Claude)**
4. In your MCP client (Claude, ChatGPT, Gemini), add a **remote HTTP** connector and paste the full URL
5. Optional: run **LLMBridge: Configure ngrok** to get a public URL reachable from the browser

---

## Commands

| Command | Purpose |
|---|---|
| `LLMBridge: Start` | Start the MCP server |
| `LLMBridge: Stop` | Stop the MCP server and tunnel |
| `LLMBridge: Restart` | Restart everything |
| `LLMBridge: Open Connector` | Open the Connector sidebar panel |
| `LLMBridge: Copy MCP Endpoint` | Copy `http://127.0.0.1:<port>/mcp` |
| `LLMBridge: Copy MCP Endpoint (with token, for Claude)` | Copy full authenticated URL |
| `LLMBridge: Copy MCP Authentication Token` | Copy token only |
| `LLMBridge: Regenerate Authentication Token` | Invalidate old client URLs |
| `LLMBridge: Configure ngrok` | Save ngrok authtoken to SecretStorage |
| `LLMBridge: Open Settings` | Open extension settings |
| `LLMBridge: View Audit Log` | Show local operation log |
| `LLMBridge: Clear Audit Log` | Clear the log |

---

## Settings

| Setting | Default | Description |
|---|---|---|
| `llmbridge.mcp.requireAuth` | `true` | Require MCP token on every request |
| `llmbridge.mcp.port` | `0` | Local port (0 = automatic) |
| `llmbridge.maxReadFileSize` | `5242880` | Max bytes for read results |
| `llmbridge.maxWriteFileSize` | `5242880` | Max bytes for write contents |
| `llmbridge.execution.defaultCommandTimeoutMs` | `120000` | Default command timeout |
| `llmbridge.ngrok.enabled` | `false` | Expose via public HTTPS tunnel |
| `llmbridge.public.provider` | `ngrok` | `ngrok` or `cloudflare` |
| `llmbridge.ngrok.domain` | `""` | Optional static ngrok domain |
| `llmbridge.cloudflared.path` | `cloudflared` | Path to cloudflared executable |

---

## Security

- All file paths are resolved under workspace roots only; `..` traversal and symlink escapes are blocked
- `.git` deletion is blocked
- Sensitive files (`.env`, `*.key`, `id_rsa`, `secrets.*`, etc.) prompt before read/write/search and are excluded from whole-repo search
- Destructive operations (write, create, delete, run_command) require explicit VS Code modal approval
- Command output is size-limited and common secret patterns are redacted
- Audit log records operation metadata only — never file contents or tokens

---

## License

MIT

---

## Prior Art

The `master` branch contains the original LLMBridge (Chrome extension + Native Messaging) created ~9 months ago. This `main` branch is the new VS Code + MCP approach.
