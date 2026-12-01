# Support

LLMBridge is maintained on a best-effort basis. Here's how to get help, in
order of how likely you are to get a fast answer:

## 1. Check the docs first

- **[README.md](./README.md)** — features, commands, settings, security model
- **[docs/connecting.md](./docs/connecting.md)** — connecting Claude, ChatGPT,
  Gemini, and local clients; tunnel setup (ngrok / Cloudflare); token delivery;
  troubleshooting table
- **[SECURITY.md](./SECURITY.md)** — threat model, approval modes, reporting
  vulnerabilities
- **LLMBridge: View Audit Log** in VS Code — the ground truth for what your
  server received (operation metadata only, never file contents or tokens)

## 2. Search existing issues

Someone may have hit it already:
https://github.com/BOT-HARI-01/LLMBridge/issues

## 3. Open an issue

Please include:

- LLMBridge version (`Extensions` view → LLMBridge → version)
- VS Code version (**Help → About**)
- OS and version
- What you did, what you expected, what happened
- The relevant audit log lines (check them for tokens first — **redact your MCP
  token before pasting anything**)

**Never paste your MCP token, ngrok authtoken, or a full endpoint URL with the
token into an issue.** Regenerate it instead:
**LLMBridge: Regenerate Authentication Token**.

## 4. Security issues

Do **not** open a public issue for vulnerabilities. See
[SECURITY.md](./SECURITY.md) for private reporting (email or GitHub private
vulnerability reporting).

## Scope

This is a free, open-source extension. There is no paid support, no SLA, and
no hosted backend. Features are discussed in public issues — contributions are
welcome (see [CONTRIBUTING.md](./CONTRIBUTING.md)).