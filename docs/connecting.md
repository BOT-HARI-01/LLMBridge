# Connecting AI clients to LLMBridge

This guide walks through connecting each supported AI client to your LLMBridge
MCP endpoint. Browser-based client UIs change often — treat the paths below as
the current shape, and adapt if a settings label has been renamed.

## Before you start

1. Open the workspace folder you want the AI to see in VS Code.
2. Run **LLMBridge: Start** (Command Palette: `Ctrl+Shift+P` / `Cmd+Shift+P`).
   VS Code shows a notification: `MCP server running on http://127.0.0.1:<port>/mcp`.
3. Pick a connection method:

| Method | Endpoint | Use when |
| --- | --- | --- |
| Local (loopback) | `http://127.0.0.1:<port>/mcp` | The client runs on this machine (desktop apps, local tools). |
| Public tunnel | `https://<tunnel-domain>/mcp` | The client runs in the browser (claude.ai, ChatGPT, Gemini). See [Public tunnels](#public-tunnels). |

4. Get your credentials. Either:
   - Run **LLMBridge: Copy MCP Endpoint (with token, for Claude)** — copies the
     full URL with the token embedded as a query parameter, or
   - Run **LLMBridge: Copy MCP Endpoint** and
     **LLMBridge: Copy MCP Authentication Token** separately.

> Treat the full URL (domain + token) like a password. Regenerate with
> **LLMBridge: Regenerate Authentication Token** whenever it may have leaked.

## Token delivery methods

LLMBridge accepts your token three ways. Pick whichever your client supports:

1. **Query parameter** — simplest, best for clients that only take a URL:
   ```
   https://<tunnel-domain>/mcp?access_token=<token>
   ```
2. **Bearer header** — standard OAuth-style header:
   ```
   Authorization: Bearer <token>
   ```
3. **Custom header** — for clients with fixed auth fields:
   ```
   X-LLMBridge-Token: <token>
   ```

## Approval prompts

When an AI client triggers a sensitive or destructive operation (writing or
deleting files, running commands, starting processes, reading a `.env`/keys
file, outbound HTTP), VS Code shows a modal — *you* answer it, so a remote AI
client can never approve its own destructive request. That's the default
(`llmbridge.approvals.mode = always`) and it applies no matter which client is
connected.

If the prompts get noisy during a ChatGPT session, tune them:

| Mode | Behavior |
|---|---|
| `always` (default) | Modal for every sensitive/destructive operation |
| `trusted-reads` | Sensitive-file reads are auto-allowed; writes/commands still prompt |
| `auto` | No prompts at all — every tool call executes immediately |

`auto` is for a private tunnel and a workspace you trust fully; the status bar
shows a `auto-approve` marker whenever the mode isn't `always`, so it's never
silent. Separately, every tool carries MCP annotations
(`readOnlyHint`/`destructiveHint`), which lets ChatGPT and Claude treat the 16
read-only tools as low-risk and skip their own confirmations.

If `llmbridge.mcp.requireAuth` is `true` (the default) every request without a
valid token gets `401 Unauthorized`.

## Claude (claude.ai)

1. In Claude, open **Settings** (gear / account menu).
2. Go to **Connectors** → **Add custom connector** (sometimes labelled
   *Add custom* / *Custom MCP server*).
3. Enter:
   - **Name:** `LLMBridge` (anything you like)
   - **Remote MCP server URL:** your tunnel URL, e.g.
     `https://<tunnel-domain>/mcp?access_token=<token>` — or paste the URL
     without the token and provide the token separately in the next step.
4. Choose the **"No sign-in" / custom authentication** option rather than
   OAuth, then supply the token as the API key / custom header:
   - as a **Bearer token** (`Authorization: Bearer <token>`), or
   - as the custom header `X-LLMBridge-Token: <token>`.
5. Save. Claude sends a test request; look for the connector to show as
   connected and the LLMBridge tools (start with `read_file`, `run_command`)
   to appear in the tools list.
6. In a chat, enable the connector (the "+" / tools / attachments menu) and
   ask Claude to use it. The first destructive action will pop a **modal
   approval dialog in VS Code** on your machine — approve or deny it there.

## ChatGPT (developer mode)

ChatGPT plugins/connectors require Developer Mode:

1. Open ChatGPT **Settings** → **Security & Login** and enable **Developer
   Mode**.
2. Go to **Settings** → **Connectors / Plugins** → **Add / manually add**
   (labelled *manually paste URL*, *Custom MCP*, or *Developer mode → New*).
3. Paste your MCP URL:
   `https://<tunnel-domain>/mcp?access_token=<token>`
   or the bare URL plus the `X-LLMBridge-Token` / Bearer token in the auth
   field if the dialog offers one.
4. Confirm the **trust** prompt for the untrusted developer-mode connector.
5. Start a **New Chat**, hover the tools/plus menu, and pick your LLMBridge
   connector to use it.
6. Approve destructive actions in the VS Code modal on your machine.

> Developer Mode connectors are untrusted by default; re-approval may be
> required after the tunnel URL changes (e.g. a random ngrok URL expires).

## Gemini

Custom connectors on Gemini require a paid tier:

1. Make sure your account is on **Gemini PRO** (or higher) — connectors are not
   available on the free tier.
2. Open **Settings** → **Customize** (or *Settings → Apps / Connectors*) →
   **Connectors** → **Add Custom**.
3. Paste your MCP server URL:
   `https://<tunnel-domain>/mcp?access_token=<token>`
4. Save. Use the connector in a chat via the tools/Gems menu.

## Local clients (desktop apps, CLIs)

When the client runs on the same machine, skip the tunnel entirely:

1. The server already listens on `127.0.0.1:<port>`.
2. Point the client at:
   ```
   http://127.0.0.1:<port>/mcp
   ```
3. Provide the token via one of the three methods above (query parameter is
   usually easiest).

Only `POST /mcp` is served; a `GET` returns `405`, other paths return `404`.

## Public tunnels

The MCP server binds to loopback only, so browser clients need a tunnel.
Tunnels are **off by default**.

**Start-time flow:** run **LLMBridge: Start** (or loopback-based
`LLMBridge: Restart`). If no tunnel is configured yet, a quick pick asks how
remote clients should connect — **ngrok**, **Cloudflare quick tunnel**,
**Local only**, or **Custom public server** (planned). Your choice persists
into `llmbridge.ngrok.enabled` + `llmbridge.public.provider`.

**Health check:** after the tunnel comes up, LLMBridge fires a real MCP
`initialize` request at its own public URL. The status bar then shows
*Connected ✓* (tunnel + token + server all reachable from outside) or
*Tunnel unverified* with the reason — e.g. the token was rejected, or the
public URL is unreachable from this machine. If ngrok has no authtoken, Start
offers **Configure ngrok / Retry / Stay local only** instead of failing.

### ngrok

ngrok binaries ship with the extension (via the official SDK's optional
dependencies) — nothing to install. LLMBridge talks to the SDK directly, not the
ngrok CLI — but it **auto-discovers an authtoken you already configured for the
CLI**, so if `ngrok config add-authtoken` was ever run on this machine, the
tunnel just works.

Authtoken sources, in priority order (first one wins):

1. **VS Code SecretStorage** — Run **LLMBridge: Configure ngrok** and paste it
   (recommended — encrypted at rest, never in settings.json)
2. `NGROK_AUTHTOKEN` environment variable (set before launching VS Code)
3. `llmbridge.ngrok.authtoken` setting (less safe — plain text in settings.json)
4. **ngrok CLI config** — auto-discovered, read-only, from
   `$XDG_CONFIG_HOME/ngrok/ngrok.yml`, `~/.config/ngrok/ngrok.yml`
   (CLI v3 default), or `~/.ngrok2/ngrok.yml` (legacy v2)

Optional static domain (so the URL stays stable across restarts):

- reserve one at dashboard.ngrok.com → Domains (free — one per account), then
- set `NGROK_DOMAIN` in your environment, **or**
- set `llmbridge.ngrok.domain` to your reserved domain
  (e.g. `your-name.ngrok-free.app`).

If binding the static domain fails, LLMBridge warns and falls back to a random
URL. Start the server and pick **ngrok** in the tunnel quick pick; the
self-check runs and the status bar flips to *Connected ✓* once verified.

### Cloudflare quick tunnel

No ngrok account needed; requires the `cloudflared` binary:

1. Install cloudflared:
   - Windows: `winget install Cloudflare.cloudflared`
   - macOS: `brew install cloudflared`
   - Linux: see Cloudflare's docs (`cloudflared` package or download)
2. Verify it runs: `cloudflared --version` (if it is not on PATH, set
   `llmbridge.cloudflared.path` to its full path).
3. Set `llmbridge.public.provider` to `cloudflare` and
   `llmbridge.ngrok.enabled` to `true`.
4. Restart VS Code (or run **LLMBridge: Restart**) — LLMBridge spawns
   `cloudflared tunnel --url http://127.0.0.1:<port>` and scrapes the
   `https://<random>.trycloudflare.com` URL from its output.

Quick-tunnel URLs are random and change every restart; expect to re-add the
connector in your AI client each time.

## Troubleshooting

| Symptom | Likely cause / fix |
| --- | --- |
| `401 Unauthorized` in the audit log | Wrong/expired token. Regenerate and re-copy the endpoint. |
| `404 Not found` | Client hit a wrong path — it must be exactly `/mcp`. |
| `405 Method Not Allowed` | The client sent `GET`; LLMBridge only serves `POST`. |
| Tunnel never reports a URL (cloudflared) | `cloudflared` not installed or not on PATH; check `llmbridge.cloudflared.path`. |
| ngrok falls back to a random URL | Static domain not reserved to your account, or already in use. |
| Modal popups never appear in VS Code | The Extension Development Host lost focus behind a fullscreen browser — check the VS Code window. |
| Tools missing in the client | The connector wasn't approved/enabled for that chat; re-check the client's tools menu. |

Check the **LLMBridge** output channel and the audit log (run
**LLMBridge: View Audit Log**) for the exact failure — they record operation
metadata but never file contents or tokens.