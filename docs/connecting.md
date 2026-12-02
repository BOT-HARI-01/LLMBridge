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
2. Go to **Plugins** ([chatgpt.com/plugins](https://chatgpt.com/plugins)) →
   **+** → **Add custom MCP server**.
3. Paste **the full URL with the token** — from **LLMBridge: Copy MCP Endpoint
   (with token, for Claude)**:
   `https://<tunnel-domain>/mcp?access_token=<token>`
4. Set **Authentication to "No authentication"** — NOT OAuth. LLMBridge has no
   OAuth server, so the OAuth branch (and its "advanced settings" screen) can
   never succeed; ChatGPT will fail to discover OAuth endpoints on it. The
   token in the URL *is* the authentication, and ChatGPT's connector form has
   no field for headers.
5. Confirm the **trust** prompt for the untrusted developer-mode connector.
6. After creating the connector, check its saved URL still ends with
   `?access_token=local_…` — if ChatGPT trimmed the query string, edit and
   re-paste the full URL.
7. Start a **New Chat**, mention `@` + the plugin, and pick your LLMBridge
   tools to use them.
8. Approve destructive actions in the VS Code modal on your machine (unless
   `llmbridge.approvals.mode` is relaxed).

> After changing tools or settings in the extension, open the plugin's details
> and hit **Refresh tools** — ChatGPT snapshots the tool list at creation time.
> Re-approval may be required after the tunnel URL changes (a random ngrok URL).

## Gemini

Custom connectors on Gemini require a paid tier. The flow is the **same URL
pasting as ChatGPT** — browser clients just get a public URL:

1. Make sure your account is on **Gemini PRO** (or higher) — connectors are not
   available on the free tier.
2. Open **Settings** → **Customize** (or *Settings → Apps / Connectors*) →
   **Connectors** → **Add Custom**.
3. Paste **the full URL with the token** — from **LLMBridge: Copy MCP Endpoint
   (with token, for Claude)**:
   `https://<tunnel-domain>/mcp?access_token=<token>`
   (include the `/mcp` path — some forms won't add it for you)
4. **Authentication: no OAuth.** If the dialog offers an auth choice, pick the
   no-auth/none option; the token rides in the URL itself. LLMBridge has no
   OAuth server, so OAuth-type choices will never connect.
5. Save. Use the connector in a chat via the tools/Gems menu.

Then confirm the connection the same way as ChatGPT: the status bar should show
`LLMBridge: Connected ✓`, and the audit log should show `mcp_request` entries.
If Gemini reports a connection or permission error instead, see
[Troubleshooting](#troubleshooting).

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
dependencies) — nothing to install. If your platform's binary is missing, the
extension falls back to the ngrok CLI. Full install steps for every OS:
[tunnels.md](./tunnels.md). LLMBridge talks to the SDK directly, not the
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

No ngrok account needed; requires the `cloudflared` binary. Full install steps
for every OS: [tunnels.md](./tunnels.md).

1. Install cloudflared:
   - Windows: `winget install Cloudflare.cloudflared` — then **restart VS
     Code** so the updated PATH is visible to the extension host
   - macOS: `brew install cloudflared` — then restart VS Code
   - Linux: download from
     [github.com/cloudflare/cloudflared/releases](https://github.com/cloudflare/cloudflared/releases/latest)
     or use your package manager
2. Verify it runs: `cloudflared --version` (if it is not on PATH, set
   `llmbridge.cloudflared.path` to its full path).
3. Set `llmbridge.public.provider` to `cloudflare` and
   `llmbridge.ngrok.enabled` to `true`.
4. Restart VS Code (or run **LLMBridge: Restart**) — LLMBridge first runs a
   preflight (`cloudflared --version`, or an existence check when
   `llmbridge.cloudflared.path` is absolute) and only then spawns
   `cloudflared tunnel --url http://127.0.0.1:<port>`, scraping the
   `https://<random>.trycloudflare.com` URL from its output.

If the preflight fails you get the install command **for your OS** instead of a
generic error. Quick-tunnel URLs are random and change every restart; expect to
re-add the connector in your AI client each time.

## Troubleshooting

| Symptom | Likely cause / fix |
| --- | --- |
| ChatGPT: *"MCP server denied access"* / `mcp_unauthorized` in the audit log | The connector URL was saved **without** `?access_token=local_…` (query string trimmed), or a non-with-token URL was pasted. Re-paste the full URL from **LLMBridge: Copy MCP Endpoint (with token, for Claude)** and verify the saved connector URL keeps the token. |
| ChatGPT shows an *OAuth advanced settings* screen / *"Couldn't discover OAuth settings"* | The **Authentication** selector is on OAuth. LLMBridge has no OAuth server — switch it to **No authentication** and put the token in the URL. |
| `401 Unauthorized` in the audit log | Wrong/expired token. Regenerate and re-copy the endpoint. |
| `404 Not found` | Client hit a wrong path — it must be exactly `/mcp`. |
| `405 Method Not Allowed` | The client sent `GET`; LLMBridge only serves `POST`. |
| Status bar shows *Tunnel unverified* | The public URL couldn't answer an MCP `initialize` — check the tooltip for the reason (token rejected / URL unreachable / unexpected status). |
| Tunnel never reports a URL (cloudflared) | `cloudflared` not installed or not on PATH; check `llmbridge.cloudflared.path`. |
| ngrok falls back to a random URL | Static domain not reserved to your account, or already in use. |
| Connector connects but shows stale tools | ChatGPT snapshots tools at creation time — hit **Refresh tools** on the connector after extension changes. |
| Modal popups never appear in VS Code | The window lost focus behind a fullscreen browser — check the VS Code window. Or `llmbridge.approvals.mode` isn't `always`. |
| Tools missing in the client | The connector wasn't approved/enabled for that chat; re-check the client's tools menu. |

Check the **LLMBridge** output channel and the audit log (run
**LLMBridge: View Audit Log**) for the exact failure — they record operation
metadata but never file contents or tokens.