# Contributing to LLMBridge

Thanks for your interest in improving LLMBridge! This document covers how to set
up a development environment, how the repository is laid out, and what we look
for in a pull request.

By participating you agree to follow the [Code of Conduct](./CODE_OF_CONDUCT.md).

## Development setup

**Requirements:** Node.js 20+, npm 10+, VS Code 1.85+.

```bash
git clone https://github.com/BOT-HARI-01/LLMBridge.git
cd LLMBridge

npm install           # install dependencies
npm run compile       # type-check + build to out/
```

Then debug the extension:

1. Open the repo folder in VS Code.
2. Press **F5** (or run the **Run and Debug → Extension** launch config).
3. An *Extension Development Host* window opens with LLMBridge loaded.
4. In the host window, open a folder you want to expose and run
   **LLMBridge: Start** from the Command Palette.
5. Set breakpoints in `src/` — the F5 session attaches automatically.

During development you can use `npm run watch` (the default F5 pre-launch task)
to recompile `src/` on every save.

## Common commands

| Command | What it does |
| --- | --- |
| `npm run compile` | TypeScript build (`tsc -p ./`) to `out/` |
| `npm run watch` | Incremental compile on save |
| `npm run lint` | ESLint over `src/` (`.eslintrc.json`) |
| `npm test` | Vitest unit tests (pure logic) |
| `npm run smoke` | End-to-end smoke test — activates the compiled extension against a mock `vscode` and drives a real MCP client session over HTTP (39 assertions: handshake, auth, tools, modals, audit) |
| `npm run package` | Produce `LLMBridge-<version>.vsix` via `vsce package` |
| `vsce publish` | Publish to the VS Code Marketplace (requires `VSCE_PAT`) |

## Repository structure

```
LLMBridge/
├── src/
│   ├── extension.ts            # activate/deactivate, command registration
│   ├── server/
│   │   └── mcpServer.ts        # streamable-HTTP MCP server, auth, routing
│   ├── tools/                  # the 29 MCP tools, grouped by domain
│   │   ├── files.ts            # read/search/write/create/delete files+dirs
│   │   ├── git.ts              # read-only git (status/branch/diff/log/show)
│   │   ├── terminal.ts         # run_command
│   │   ├── processes.ts        # start/read/input/list/stop processes
│   │   ├── diagnostics.ts      # VS Code diagnostics, run tests
│   │   ├── http.ts             # http_request to localhost/external hosts
│   │   ├── context.ts          # project context store
│   │   ├── workspace.ts        # workspace/editor/env/local servers info
│   │   └── allTools.ts         # aggregated tool registry
│   ├── security/
│   │   ├── pathResolver.ts     # workspace confinement, traversal + symlink guards
│   │   ├── sensitivePathDetector.ts  # sensitive-path patterns + secret redaction
│   │   ├── outputRedactor.ts   # size bounding + redaction helpers
│   │   └── auditLogger.ts      # metadata-only audit log
│   ├── storage/
│   │   └── secretStorage.ts    # SecretStorage-backed token + authtoken
│   ├── tunnel/
│   │   └── tunnelManager.ts    # ngrok / Cloudflare tunnels
│   └── ui/
│       ├── statusBar.ts        # status bar item
│       └── connectorPanel.ts   # Connector sidebar webview
├── test/                       # vitest unit tests (pure logic) + vscodeMock
├── scripts/                    # smoke test harness (npm run smoke)
├── docs/
│   └── connecting.md           # per-client connection guides
├── out/                        # build output (gitignored)
├── .github/workflows/ci.yml    # CI: compile, lint, test, package
└── package.json                # extension manifest + npm scripts
```

## Ways to contribute

- **Bug reports** — open an issue with the LLMBridge version, VS Code version,
  OS, and steps to reproduce. Include relevant output from the **LLMBridge**
  output channel (check it never contains secrets, and redact tokens from the
  audit log before pasting).
- **Security issues** — please read [SECURITY.md](./SECURITY.md) and report
  privately; do not file public issues for vulnerabilities.
- **Features / tools** — new MCP tools are welcome. They must go through the
  same guards as the rest: workspace confinement, sensitive-path checks, modal
  approval for anything destructive, bounded+redacted output, audit logging.
- **Docs** — improvements to `docs/connecting.md` and the README are always
  welcome, especially after client-side UI changes on Claude/ChatGPT/Gemini.

## Commit messages

We use [Conventional Commits](https://www.conventionalcommits.org/). The
repository history is squashed or rebase-friendly, but please still write
conventional messages:

```
<type>(<optional scope>): <imperative summary>
```

Types in use:

| Type | Use for |
| --- | --- |
| `feat` | new user-visible capability |
| `fix` | bug fixes |
| `docs` | documentation only |
| `chore` | tooling, deps, packaging, CI |
| `refactor` | behavior-preserving restructuring |
| `test` | tests only |

Examples:

```
feat(tools): add move_file tool with workspace confinement
fix(server): reject tokens containing whitespace before comparison
docs(connecting): update Gemini connector steps
chore(ci): continue lint job while eslint config lands
```

## Pull request process

1. Fork the repo and create a topic branch off `main`.
2. Make your change in `src/` (plus tests in `test/` when you can).
3. Verify locally:
   ```bash
   npm run compile
   npm run lint      # warnings are fine, fix errors
   npm test
   npm run package   # sanity-check that a .vsix builds
   ```
4. Ensure `npm run compile` passes with **zero** TypeScript errors — the
   extension ships compiled JavaScript.
5. Update `README.md` / `CHANGELOG.md` / `docs/connecting.md` when behavior,
   commands, settings, or client steps change.
6. Open the PR against `main` with:
   - what changed and why,
   - how you tested it (screenshots of the connector panel are great),
   - any follow-ups you deliberately left out.
7. A maintainer will review. Expect review feedback on security-sensitive
   changes in particular: path handling, auth, and approval flows get the
   closest look.
8. Releases are cut from `main` by tagging `vMAJOR.MINOR.PATCH`; the CI
   workflow publishes the VSIX on tag pushes using the `VSCE_PAT` secret.

## Code style notes

- TypeScript `strict` is on. Avoid `any` in new code where a real type exists
  (the codebase currently leans on `any` in tool handlers — `no-explicit-any`
  is intentionally disabled, but improve on it when you touch a file).
- One tool per file inside `src/tools/`, registered in `src/tools/allTools.ts`.
- Security helpers live in `src/security/`. Never duplicate their logic in a
  tool — import and reuse.
- No new runtime dependencies without discussion in an issue first.
- Keep changes minimal and focused: one concern per PR.

## Testing notes

- Tests run under **vitest** (`npm test` → `vitest run`).
- Only import modules with **no `vscode` dependency** in tests. Most tool files
  import VS Code and can't be unit tested directly; pure security logic like
  `src/security/sensitivePathDetector.ts` is covered in
  `test/sensitivePathDetector.test.ts`.
- Prefer testing pure functions and re-implementing tiny helpers over mocking
  the VS Code API.

## License

By contributing you agree that your contributions are licensed under the
[MIT License](./LICENSE).