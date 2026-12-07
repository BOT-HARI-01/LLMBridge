# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.5.0] - 2026-12-07

### Added

- **Approvals inside the sidebar.** Sensitive and destructive operations no
  longer interrupt with a native modal. The Activity tab shows the action, the
  target, "The agent is waiting", and Allow / Deny. A banner and a status bar
  item point at waiting approvals. The native modal remains the fallback when
  the sidebar cannot be shown, so a remote client still cannot approve its own
  request.
- **Activity feed.** A new Activity tab in the sidebar records what the agent
  did, in order: commands run, files edited, approvals, results, errors, and
  durations. It persists across reloads (last 200 events, newest 100 shown),
  and can be cleared from the tab or the Command Palette.
- **Commands:** `LLMBridge: Open Activity` and `LLMBridge: Clear Activity`.

### Security

- Approval details and tool error previews are redacted before they reach the
  local activity file. File contents, patch bodies, tokens, and full command
  output are never stored.
- Closing the sidebar during an approval denies the waiting request instead of
  leaving the tool blocked until the timeout.

## [0.4.0] - 2026-12-05

### Added

- **Tunnel install recovery.** If ngrok or cloudflared is not detected, the
  panel now looks on this computer before offering another download. It scans
  Downloads, Desktop, the OS temp directory, `~/bin`, `~/.local/bin` and the
  standard install folders (bounded, cached, symlink-free), and shows a
  "Found on this computer" block with the full path. Actions:
  - **Run installer** for `.msi`, `.exe`, `.pkg`, `.dmg`, `.deb`, `.rpm`,
    after a confirmation, in a visible terminal.
  - **Use this file** for a portable `ngrok` / `cloudflared` binary, which
    writes the new `llmbridge.ngrok.path` or the existing
    `llmbridge.cloudflared.path` setting.
  - **Check again**, and **Locate the file...** with a file dialog.
- `llmbridge.ngrok.path`, mirroring `llmbridge.cloudflared.path`.
- Commands: `LLMBridge: Run tunnel installer`, `LLMBridge: Use tunnel binary`,
  `LLMBridge: Locate tunnel binary`.
- Detection now probes winget package folders, per-user Program Files,
  `~/bin`, `~/.local/bin`, and requires the executable bit on POSIX, so a
  per-user install or a stale extension-host PATH no longer looks missing.

### Fixed

- A downloaded installer that was never run no longer sends the user into an
  endless download loop. Before downloading, the panel offers the copy already
  on disk, or a re-download if they prefer.
- Installer matching is version-agnostic. It matches the product token and a
  known extension, ignores numeric versions and architectures, handles browser
  duplicates such as `ngrok (1).zip` and `Cloudflared - Copy.msi`, and rejects
  documentation/metadata names such as `ngrok-docs.zip` or
  `cloudflared-checksums.zip`.
- A Windows `ngrok.exe` / `cloudflared.exe` discovered by the scan can now be
  used directly; previously the `.exe` extension was mistaken for an installer.

## [0.3.0] - 2026-12-03

### Added

- **Code navigation tools (read-only):** `get_file_outline`, `find_symbol`,
  `get_definition`, `find_references`, `get_hover`. These use VS Code's
  language providers, so they work for any language with a server attached,
  instead of falling back to text search.
- **Filesystem navigation and batch reads:** `list_directory`, `find_files`,
  `read_files`.
- **Safe editing:** `apply_patch` (unified diff, all-or-nothing validation,
  dry run), `replace_in_file` (literal replacement with an expected match
  count), `move_file`, `copy_file`.
- **Undo:** every file mutation captures a checkpoint first. `list_checkpoints`
  shows recent operations, and `restore_checkpoint` restores files and deletes
  files that did not exist when the checkpoint was taken. Restores are
  themselves checkpointed.
- **Debugger tools:** `debug_session`, `debug_breakpoints`, `debug_inspect`,
  `debug_control`, `debug_evaluate`. Start and stop a session, set breakpoints
  with conditions, inspect threads/stack/scopes/variables, step through code,
  and evaluate expressions in the debuggee. Launch and evaluate prompt; normal
  stepping does not.
- **Multi-root workspaces:** searches cover every folder, and paths are
  prefixed with the folder name only when more than one folder is open, so a
  path printed by a tool can be passed straight back into any other tool.

### Fixed

- Whole-repo `search_file` no longer stops at the first workspace folder.
- A dangling symlink inside the workspace can no longer be used to write
  through to a path outside it. The check runs for every path component and
  applies to every tool.
- `find_files` de-duplicates by absolute path, so two folders holding the same
  relative path are both reported.

### Changed

- Tool surface grows from 29 to 48 across 11 domains. Existing tools and their
  approval behavior are unchanged.

## [0.2.2] - 2026-12-02

### Fixed

- **Panel layout on 0.2.1 was broken**: a stray `</label>` left over from the
  label-to-div conversion nested the Public connection card inside the
  Localhost card, which hid the Cloudflare setup on the provider step. The
  markup is now validated structurally (no unclosed or mismatched tags).
- Windows winget installs pass `--accept-package-agreements` and
  `--accept-source-agreements`, so they no longer stall on an interactive
  prompt.
- `Configure Cloudflare tunnel` and `Tunnel install guide` are declared in the
  manifest, so they appear in the Command Palette.
- **Step 2 no longer bounces back to step 1.** While the provider step was open,
  settings writes and detection polls pushed a state where the connection mode
  was not set yet, so the panel re-rendered as the first screen. The webview now
  keeps the step you chose until setup completes, and the extension records the
  choice before writing settings.

### Added

- The panel now states whether the tunnel URL is stable or random: ngrok shows
  either "stable URL at https://<domain>" or "random URL, changes on every
  restart"; Cloudflare shows "quick tunnel, random trycloudflare.com URL" or
  "named tunnel at https://<hostname>", with a warning when a token is saved
  but no hostname is set.

## [0.2.1] - 2026-12-02

### Fixed

- **Windows: "Cannot find module '@ngrok/ngrok-win32-x64-msvc'".** The ngrok SDK
  resolves a per-platform native binary at run time, and a VSIX built on one
  platform does not contain another platform's binary. LLMBridge now falls back
  to the user's installed ngrok CLI (spawning `ngrok http <port> --log=stdout`
  with the token passed through the environment, never argv), so the tunnel
  works even when the SDK binary is missing.
- Publishing now also builds platform-specific VSIX packages (win32-x64,
  win32-arm64, darwin-x64, darwin-arm64, linux-arm64) in a non-blocking matrix
  job, so each OS gets a package with its own bundled binary.

### Added

- **Install guidance in the wizard.** When a tunnel provider is not installed,
  its card shows a primary Install button that runs the official package-manager
  command in a visible VS Code terminal (winget / Homebrew / the official
  tarball), plus a download-page link, a refresh-detection button, and the exact
  per-OS commands with links to the official downloads and authtoken page.
  Nothing installs silently, and nothing is piped from the internet.
- **Cloudflare named tunnels**: the Cloudflare card now accepts an optional
  tunnel token (from Zero Trust → Networks → Tunnels) and the public hostname
  routed to it, giving a stable URL like ngrok's static domain. Left blank, it
  keeps the account-free quick tunnel. New command
  `LLMBridge: Configure Cloudflare tunnel` and setting
  `llmbridge.cloudflare.hostname`; the token lives in SecretStorage.
- **`docs/tunnels.md`**: verified installation guides for ngrok and
  cloudflared on Windows, macOS, and Linux, token setup, static domains, PATH
  troubleshooting, and a `ngrok config check` verification step.

## [0.2.0] - 2026-12-02

### Changed

- **Connector sidebar rebuilt as a guided wizard** (three screens, native VS Code
  theming throughout via `--vscode-*` variables, so the panel matches dark, light,
  and high-contrast themes):
  1. **How do you want to connect?** — Localhost (recommended) or Public
     connection, with the machine's existing setup detected up front (ngrok
     authtoken source + static domain, cloudflared on PATH)
  2. **Tunnel provider** — Ngrok or Cloudflare quick tunnel, with authtoken and
     static-domain fields (prefilled with your reserved domain; blank authtoken
     keeps an existing one)
  3. **Running** — status pill, workspace/connection/approvals rows, the MCP
     endpoint with copy actions (with token / without / token), and
     Settings / Configure Connection / Restart / Stop
- The connection choice is remembered per workspace: `LLMBridge: Start` no
  longer asks for a provider once the wizard has been completed, and
  **Configure Connection** on the running screen returns to step 1.

### Added

- Commands: `LLMBridge: (wizard) Localhost`, `(wizard) Public connection`,
  `(wizard) Reconfigure`, and `Open connecting docs` (opens the packaged
  `docs/connecting.md`).
- cloudflared preflight diagnostic for the wizard (`getCloudflareDiagnostics`).

## [0.1.1] - 2026-12-01

### Changed

- Connector sidebar: the primary action is now unmistakably state-aware — a
  green **▶ Start server** button while the server is stopped, and a red
  **■ Stop server (port N)** button plus a **Restart server** button while it
  runs. The label, colour, and restart visibility update on every state change.

### Added

- Marketplace publishing: 128×128 icon (`images/icon.png`, generated
  deterministically by `scripts/generate-icon.js`), `galleryBanner`, and
  `pricing: Free` in the manifest.
- `publish.yml` GitHub Actions workflow publishing to the VS Code Marketplace
  with Trusted Publishing (OIDC, no stored PATs — aligned with the Azure
  DevOps PAT retirement on 2026-12-01); CI's PAT publish job removed.
- `SUPPORT.md` (support + reporting paths; private reporting via GitHub, no
  personal contact details in the public repo).

- Start-time tunnel provider picker: **ngrok** / **Cloudflare quick tunnel** /
  **Local only** / **Custom public server** (planned). The choice persists to
  `llmbridge.ngrok.enabled` + `llmbridge.public.provider`.
- ngrok preflight check with a recovery modal when no authtoken is configured
  (Configure ngrok / Retry / Stay local only).
- Authtoken auto-discovery from an existing ngrok CLI configuration
  (`~/.config/ngrok/ngrok.yml` v3, `~/.ngrok2/ngrok.yml` legacy v2, and
  `$XDG_CONFIG_HOME`) as a last-resort source after SecretStorage, the
  `NGROK_AUTHTOKEN` env var, and the `llmbridge.ngrok.authtoken` setting.
- End-to-end tunnel verification: after the tunnel is up, LLMBridge sends a
  real MCP `initialize` request to its own public URL. Status bar and connector
  panel report *Connected ✓* or *Tunnel unverified* with the reason
  (token rejected, unreachable, unexpected status).
- Approval modes via `llmbridge.approvals.mode`: `always` (default — modal for
  every sensitive/destructive operation), `trusted-reads` (auto-allow
  sensitive-file reads; destructive operations still prompt), and `auto`
  (no prompts at all). Non-default modes are always visible in the status bar.
- MCP tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`,
  `openWorldHint`) on all 29 tools, so ChatGPT/Claude can distinguish read-only
  tools from writes/executes and prompt less on their side too.
- Connection guides reworked from real-world testing: ChatGPT (Plugins →
  Add custom MCP server, **No authentication** + with-token URL, Refresh
  tools), Gemini (same URL-pasting flow, PRO tier), and a troubleshooting
  table covering the OAuth-trap, trimmed query strings, and tunnel-unverified
  cases.
- Cross-platform hardening for Linux / macOS / Windows:
  - Windows ngrok CLI authtoken discovery (`%LOCALAPPDATA%\ngrok\ngrok.yml`,
    `%APPDATA%\ngrok\ngrok.yml`, `%LOCALAPPDATA%\ngrok2\ngrok.yml`) alongside
    the existing XDG/`~/.config`/`~/.ngrok2` locations.
  - Case-insensitive, separator-agnostic workspace containment on Windows —
    VS Code and `fs.realpath` disagree on drive-letter and component casing,
    which would otherwise reject every file operation on Windows.
  - Diagnostic containment unified on the same helper.
  - `run_command` shell resolution: `$SHELL` → `/bin/bash` → `/bin/sh` instead
    of hard-failing on systems without `/bin/bash`.
  - cloudflared preflight (`--version` probe, or existence check for absolute
    paths) with per-OS install instructions (winget / brew / GitHub release).

## [0.1.0] - 2026-12-01

First release of the VS Code + MCP approach on the `main` branch.

### Added

- MCP server with 29 tools spanning files, git, terminal, processes,
  diagnostics, tests, http, context, and workspace domains.
- Token authentication generated locally, stored in VS Code SecretStorage, and
  accepted via `access_token` query parameter, `Authorization: Bearer`, or
  `X-LLMBridge-Token` header.
- Sensitive-path rules covering environment files, keys, certificates, SSH
  identities, credential stores, and cloud config files.
- VS Code modal approval prompts for destructive operations (write, create,
  delete, run_command, process control, outbound HTTP).
- Metadata-only audit log persisted to extension globalStorage.
- ngrok (native binaries bundled via the official SDK) and Cloudflare (`cloudflared`) public tunnels.
- Connector sidebar webview, status bar item, and 12 Command Palette commands.