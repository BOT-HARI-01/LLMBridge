# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
- ngrok (official SDK, agent auto-downloaded on first run) and Cloudflare (`cloudflared`) public tunnels.
- Connector sidebar webview, status bar item, and 12 Command Palette commands.