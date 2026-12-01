# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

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