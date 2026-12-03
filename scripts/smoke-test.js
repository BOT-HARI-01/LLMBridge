#!/usr/bin/env node
/**
 * End-to-end smoke test for the compiled extension.
 *
 * This exercises the REAL compiled code (the out/ directory) outside VS Code:
 * the actual MCP SDK transport, HTTP server, auth, path confinement, and tool
 * handlers. The `vscode` module is replaced with an in-process mock
 * (test/vscodeMock.js) installed as a temporary shim in node_modules/vscode.
 *
 * Run: npm run smoke   (after npm run compile)
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const { execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const MOCK_DIR = path.join(ROOT, 'node_modules', 'vscode');
const WS = fs.mkdtempSync(path.join(require('os').tmpdir(), 'llmbridge-ws-'));
const GLOBAL_STORAGE = fs.mkdtempSync(path.join(require('os').tmpdir(), 'llmbridge-global-'));
/** Outside the workspace, for the dangling-symlink escape assertions */
const OUTSIDE = fs.mkdtempSync(path.join(require('os').tmpdir(), 'llmbridge-outside-'));

let passed = 0;
let failed = 0;
const failures = [];
let originalHome;
let originalUserProfile;
let originalXdg;
let originalLocalAppData;
let originalAppData;

function check(name, condition, detail) {
  if (condition) {
    passed++;
    console.log(`  PASS  ${name}`);
  } else {
    failed++;
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

/** Install the vscode mock shim so require('vscode') resolves to our mock */
function installMock() {
  fs.mkdirSync(MOCK_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(MOCK_DIR, 'package.json'),
    JSON.stringify({ name: 'vscode', version: '0.0.0-mock', main: 'index.js' }, null, 2)
  );
  fs.writeFileSync(
    path.join(MOCK_DIR, 'index.js'),
    `module.exports = require('../../test/vscodeMock.js');\n`
  );
}

function removeMock() {
  fs.rmSync(MOCK_DIR, { recursive: true, force: true });
}

async function mcpRequest(baseUrl, token, method, params) {
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (token) headers['authorization'] = `Bearer ${token}`;
  // Notifications carry no id — that's what makes them notifications to the server
  const isNotification = method.startsWith('notifications/');
  const body = isNotification
    ? { jsonrpc: '2.0', method, params }
    : { jsonrpc: '2.0', id: mcpRequest._id = (mcpRequest._id || 0) + 1, method, params };
  const res = await fetch(baseUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const raw = await res.text();
  // Notifications get 202 with no body; responses arrive as SSE frames
  if (res.status === 202) return { status: 202 };
  const payloads = [];
  for (const line of raw.split('\n')) {
    if (line.startsWith('data: ')) {
      try { payloads.push(JSON.parse(line.slice(6))); } catch { /* partial frame */ }
    }
  }
  const json = payloads.find((p) => p.id !== undefined || p.error) ?? payloads[0];
  return { status: res.status, json, payloads };
}

async function callTool(baseUrl, token, name, args) {
  return mcpRequest(baseUrl, token, 'tools/call', { name, arguments: args });
}

async function main() {
  console.log('== LLMBridge smoke test ==');
  console.log(`workspace: ${WS}`);
  installMock();

  try {
    await runTests();
  } finally {
    removeMock();
    if (originalHome !== undefined) process.env.HOME = originalHome;
    if (originalUserProfile !== undefined) process.env.USERPROFILE = originalUserProfile;
    if (originalXdg !== undefined) process.env.XDG_CONFIG_HOME = originalXdg;
    if (originalLocalAppData !== undefined) process.env.LOCALAPPDATA = originalLocalAppData;
    if (originalAppData !== undefined) process.env.APPDATA = originalAppData;
    fs.rmSync(WS, { recursive: true, force: true });
    fs.rmSync(GLOBAL_STORAGE, { recursive: true, force: true });
    fs.rmSync(OUTSIDE, { recursive: true, force: true });
  }

  console.log(`\n== ${passed} passed, ${failed} failed ==`);
  if (failed > 0) {
    console.log('Failures:');
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
}

async function runTests() {
  /** Recompute the live endpoint from the last 'MCP server running on' message */
  const currentBaseUrl = () => {
    const msgs = vscode.__state.infoMessages.filter((m) => m.includes('MCP server running on'));
    const last = msgs[msgs.length - 1];
    const m = last ? last.match(/127\.0\.0\.1:(\d+)/) : null;
    return m ? `http://127.0.0.1:${m[1]}/mcp` : baseUrl;
  };

  // Isolate HOME so the ngrok CLI-config discovery (which reads the DEVELOPER's
  // real ~/.config/ngrok/ngrok.yml) can't leak a real authtoken into the test
  // and trigger an actual network call to ngrok during the tunnel tests.
  const EMPTY_HOME = fs.mkdtempSync(path.join(require('os').tmpdir(), 'llmbridge-home-'));
  originalHome = process.env.HOME;
  originalUserProfile = process.env.USERPROFILE;
  originalXdg = process.env.XDG_CONFIG_HOME;
  originalLocalAppData = process.env.LOCALAPPDATA;
  originalAppData = process.env.APPDATA;
  process.env.HOME = EMPTY_HOME;
  process.env.USERPROFILE = EMPTY_HOME;
  delete process.env.XDG_CONFIG_HOME;
  delete process.env.LOCALAPPDATA;
  delete process.env.APPDATA;

  // --- Set up a realistic workspace ---
  fs.writeFileSync(path.join(WS, 'hello.txt'), 'hello llmbridge\nsecond line\n');
  fs.writeFileSync(path.join(WS, '.env'), 'API_KEY=sk-abcdef1234567890\n');
  fs.writeFileSync(path.join(WS, 'package.json'), JSON.stringify({ name: 'smoke-ws', version: '1.0.0' }));
  fs.mkdirSync(path.join(WS, 'src'), { recursive: true });
  fs.writeFileSync(path.join(WS, 'src', 'index.ts'), 'export const x = 1;\n');
  fs.writeFileSync(path.join(WS, 'src', 'lib.ts'), 'export const lib = 1;\nconst x = 1;\n');
  execSync('git init -q && git add -A && git -c user.name=smoke -c user.email=smoke@test commit -q -m "initial smoke commit"', { cwd: WS, shell: '/bin/bash' });

  // --- Activate the real extension with the mock vscode ---
  const vscode = require('vscode');
  vscode.__resetState();
  vscode.__state.settings = {
    'llmbridge.mcp.requireAuth': true,
    'llmbridge.ngrok.enabled': false, // no tunnel for the smoke test
  };
  vscode.__state.folders = [{ uri: vscode.Uri.file(WS), name: 'smoke-ws', index: 0 }];

  const workspaceStateStore = new Map();
  const context = {
    subscriptions: [],
    globalState: { get: () => undefined, update: async () => {} },
    workspaceState: {
      get: (k) => workspaceStateStore.get(k),
      update: async (k, v) => { workspaceStateStore.set(k, v); },
    },
    secrets: {
      get: async (k) => vscode.__state.secrets.get(k),
      store: async (k, v) => { vscode.__state.secrets.set(k, v); },
      delete: async (k) => { vscode.__state.secrets.delete(k); },
    },
    globalStorageUri: vscode.Uri.file(GLOBAL_STORAGE),
  };

  const extension = require('../out/extension.js');
  extension.activate(context);
  check('extension activates', true);

  // --- Start the MCP server via the real command handler ---
  await vscode.commands.executeCommand('llmbridge.start');
  const startMsg = vscode.__state.infoMessages.find((m) => m.includes('MCP server running on'));
  check('start command reports a listening endpoint', !!startMsg, 'no start message');
  const port = startMsg ? parseInt(startMsg.match(/127\.0\.0\.1:(\d+)/)?.[1], 10) : 0;
  const baseUrl = `http://127.0.0.1:${port}/mcp`;
  check('server bound a random port', port > 0, `port=${port}`);

  // Grab the token through the real command
  await vscode.commands.executeCommand('llmbridge.copyMcpToken');
  const token = vscode.__state.clipboard;
  check('token generated by start command', /^local_[0-9a-f]{48}$/.test(token), `token=${token?.slice(0, 12)}...`);

  // --- MCP handshake over real HTTP ---
  const init = await mcpRequest(baseUrl, token, 'initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'smoke-client', version: '1.0.0' },
  });
  check('initialize succeeds', init.status === 200 && init.json?.result?.serverInfo?.name === 'llmbridge', JSON.stringify(init.json?.error ?? ''));

  const notif = await mcpRequest(baseUrl, token, 'notifications/initialized', {});
  console.log(`  (notifications/initialized → HTTP ${notif.status})`);
  check('notifications/initialized accepted (202, no hang)', notif.status === 202, `status=${notif.status}`);

  const list = await mcpRequest(baseUrl, token, 'tools/list', {});
  const tools = list.json?.result?.tools ?? [];
  check('tools/list returns exactly 43 tools', tools.length === 43, `got ${tools.length}`);
  const names = new Set(tools.map((t) => t.name));
  for (const expected of ['read_file', 'write_file', 'git_status', 'run_command', 'http_request', 'list_local_servers', 'get_diagnostics']) {
    check(`tool present: ${expected}`, names.has(expected));
  }
  for (const expected of ['apply_patch', 'replace_in_file', 'move_file', 'copy_file', 'list_checkpoints', 'restore_checkpoint']) {
    check(`tool present: ${expected}`, names.has(expected));
    const tool = tools.find((t) => t.name === expected);
    check(`${expected} annotated read-only=${expected === 'list_checkpoints'}`,
      tool?.annotations?.readOnlyHint === (expected === 'list_checkpoints'));
    check(`${expected} annotated destructive=${expected !== 'list_checkpoints'}`,
      tool?.annotations?.destructiveHint === (expected !== 'list_checkpoints'));
  }
  for (const expected of ['list_directory', 'find_files', 'read_files', 'get_file_outline', 'find_symbol', 'get_definition', 'find_references', 'get_hover']) {
    check(`tool present: ${expected}`, names.has(expected));
    check(`${expected} annotated read-only`, tools.find((t) => t.name === expected)?.annotations?.readOnlyHint === true);
  }

  // --- Auth ---
  const noTok = await fetch(baseUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  check('request without token → 401', noTok.status === 401);
  const badTok = await mcpRequest(baseUrl, 'local_wrongtoken', 'tools/list', {});
  check('request with wrong token → 401', badTok.status === 401);

  // --- File tools (with modal approval through the mock) ---
  const read = await callTool(baseUrl, token, 'read_file', { path: 'hello.txt' });
  check('read_file returns file content', read.json?.result?.content?.[0]?.text?.includes('hello llmbridge'));

  const envRead = await callTool(baseUrl, token, 'read_file', { path: '.env' });
  const envText = envRead.json?.result?.content?.[0]?.text ?? '';
  check('sensitive file read redacts secrets', envText.includes('[REDACTED]') && !envText.includes('sk-abcdef1234567890'), envText);
  check('sensitive file read prompted for approval', vscode.__state.modalPrompts >= 1);

  const traversal = await callTool(baseUrl, token, 'read_file', { path: '../escape.txt' });
  check('path traversal rejected', !!traversal.json?.error, JSON.stringify(traversal.json?.result ?? ''));

  vscode.__state.nextModalChoice = 'Deny';
  const denied = await callTool(baseUrl, token, 'write_file', { path: 'denied.txt', content: 'nope' });
  check('write_file blocked when modal denied', !!denied.json?.error);
  check('denied write did not create the file', !fs.existsSync(path.join(WS, 'denied.txt')));

  vscode.__state.nextModalChoice = 'Allow';
  const write = await callTool(baseUrl, token, 'write_file', { path: 'created-by-ai.txt', content: 'written by smoke test' });
  check('write_file allowed via modal', !write.json?.error);
  check('write_file actually wrote the file', fs.readFileSync(path.join(WS, 'created-by-ai.txt'), 'utf8') === 'written by smoke test');

  const createDup = await callTool(baseUrl, token, 'create_file', { path: 'hello.txt', content: 'x' });
  check('create_file refuses existing file', !!createDup.json?.error);

  // --- Tier 1 read-only tools: list_directory / find_files / read_files ---
  const listDir = await callTool(baseUrl, token, 'list_directory', {});
  const listText = listDir.json?.result?.content?.[0]?.text ?? '';
  check('list_directory lists the temp workspace', !listDir.json?.error && listText.includes('src/') && listText.includes('hello.txt'), listText);
  check('list_directory skips .git and node_modules', !listText.includes('.git') && !listText.includes('node_modules'), listText);

  const listDepth = await callTool(baseUrl, token, 'list_directory', { path: 'src', depth: 2 });
  check('list_directory honours depth', listDepth.json?.result?.content?.[0]?.text?.includes('index.ts'));

  const listHidden = await callTool(baseUrl, token, 'list_directory', { includeHidden: true });
  check('list_directory can include hidden entries', listHidden.json?.result?.content?.[0]?.text?.includes('.env'));

  const listCap = await callTool(baseUrl, token, 'list_directory', { maxEntries: 1 });
  check('list_directory notes truncation', listCap.json?.result?.content?.[0]?.text?.includes('(showing first 1 entries)'));

  const listOutside = await callTool(baseUrl, token, 'list_directory', { path: '../escape.txt' });
  check('list_directory rejects traversal', !!listOutside.json?.error, JSON.stringify(listOutside.json?.result ?? ''));

  // find_files is driven by the mock's findFiles slot
  vscode.__state.findFiles = [
    vscode.Uri.file(path.join(WS, 'hello.txt')),
    vscode.Uri.file(path.join(WS, 'src', 'index.ts')),
    vscode.Uri.file(path.join(WS, 'node_modules', 'dep', 'index.js')),
  ];
  const findFiles = await callTool(baseUrl, token, 'find_files', { pattern: '**/*.ts' });
  const findText = findFiles.json?.result?.content?.[0]?.text ?? '';
  check('find_files returns workspace-relative paths', !findFiles.json?.error && findText.includes('hello.txt') && findText.includes('src/index.ts'), findText);
  check('find_files drops node_modules paths', !findText.includes('node_modules'), findText);

  const findEmpty = await callTool(baseUrl, token, 'find_files', {});
  check('find_files requires a pattern', !!findEmpty.json?.error);

  vscode.__state.findFiles = undefined;

  // --- read_files batch ---
  const batch = await callTool(baseUrl, token, 'read_files', { paths: ['hello.txt', 'src/index.ts', 'missing.txt'] });
  const batchText = batch.json?.result?.content?.[0]?.text ?? '';
  check('read_files reads two files', !batch.json?.error && batchText.includes('hello llmbridge') && batchText.includes('export const x = 1;'), batchText);
  check('read_files reports a missing file without aborting', batchText.includes('File: missing.txt') && batchText.includes('Error:'), batchText);
  check('read_files has no JSON-RPC error for the batch', !batch.json?.error);

  const batchBad = await callTool(baseUrl, token, 'read_files', { paths: [] });
  check('read_files rejects an empty batch', !!batchBad.json?.error);
  const batchEscape = await callTool(baseUrl, token, 'read_files', { paths: ['../escape.txt'] });
  check('read_files reports traversal as a per-file error', batchEscape.json?.result?.content?.[0]?.text?.includes('Error: Path traversal not allowed'), batchEscape.json?.result?.content?.[0]?.text ?? JSON.stringify(batchEscape.json?.error ?? ''));

  // --- Terminal ---
  const cmd = await callTool(baseUrl, token, 'run_command', { command: 'echo smoke-test-output' });
  check('run_command executes and returns stdout', cmd.json?.result?.content?.[0]?.text?.includes('smoke-test-output'));

  // --- Git ---
  const gitLog = await callTool(baseUrl, token, 'git_log', { limit: 5 });
  check('git_log returns the smoke commit', gitLog.json?.result?.content?.[0]?.text?.includes('initial smoke commit'));

  // --- Approval modes (always / trusted-reads / auto) ---
  const modalsBeforeModes = vscode.__state.modalPrompts;

  vscode.__state.settings['llmbridge.approvals.mode'] = 'trusted-reads';
  const envRead2 = await callTool(baseUrl, token, 'read_file', { path: '.env' });
  check(
    'trusted-reads: sensitive file read auto-allowed (no new modal)',
    !envRead2.json?.error && vscode.__state.modalPrompts === modalsBeforeModes
  );
  const write2 = await callTool(baseUrl, token, 'write_file', { path: 'trusted-test.txt', content: 'x' });
  check(
    'trusted-reads: write_file still prompts',
    vscode.__state.modalPrompts === modalsBeforeModes + 1 && !write2.json?.error
  );

  vscode.__state.settings['llmbridge.approvals.mode'] = 'auto';
  const modalsBeforeAuto = vscode.__state.modalPrompts;
  const write3 = await callTool(baseUrl, token, 'write_file', { path: 'auto-test.txt', content: 'y' });
  check(
    'auto: write_file executes without a modal',
    !write3.json?.error && vscode.__state.modalPrompts === modalsBeforeAuto
  );
  const cmd3 = await callTool(baseUrl, token, 'run_command', { command: 'echo auto-mode-ok' });
  check(
    'auto: run_command executes without a modal',
    cmd3.json?.result?.content?.[0]?.text?.includes('auto-mode-ok') && vscode.__state.modalPrompts === modalsBeforeAuto
  );

  // Back to the safe default for the remaining assertions
  vscode.__state.settings['llmbridge.approvals.mode'] = 'always';

  // --- Context roundtrip (workspaceState) ---
  const setCtx = await callTool(baseUrl, token, 'update_project_context', { context: 'smoke context marker' });
  check('update_project_context succeeds', !setCtx.json?.error);
  const getCtx = await callTool(baseUrl, token, 'get_project_context', {});
  check('get_project_context roundtrips', getCtx.json?.result?.content?.[0]?.text?.includes('smoke context marker'));

  // --- http_request against a local server + localhost enforcement ---
  const localServer = http.createServer((_req, res) => res.end('local-server-ok'));
  await new Promise((r) => localServer.listen(0, '127.0.0.1', r));
  const localPort = localServer.address().port;
  const httpCall = await callTool(baseUrl, token, 'http_request', { url: `http://127.0.0.1:${localPort}/` });
  check('http_request reaches localhost server', httpCall.json?.result?.content?.[0]?.text?.includes('local-server-ok'));
  const httpExternal = await callTool(baseUrl, token, 'http_request', { url: 'http://example.com/' });
  check('http_request blocks non-localhost', !!httpExternal.json?.error);
  localServer.close();

  // --- Process management ---
  const started = await callTool(baseUrl, token, 'start_process', { command: 'echo', args: ['process-smoke'] });
  check('start_process starts with approval', !started.json?.error);
  const procList = await callTool(baseUrl, token, 'list_processes', {});
  check('list_processes shows the managed process', procList.json?.result?.content?.[0]?.text?.includes('echo process-smoke'));

  // --- delete_directory root guard ---
  const delRoot = await callTool(baseUrl, token, 'delete_directory', { path: '.' });
  check('delete_directory on workspace root blocked', !!delRoot.json?.error);

  // --- Audit log: persisted, token-free ---
  const auditFile = path.join(GLOBAL_STORAGE, 'audit.log');
  const auditText = fs.existsSync(auditFile) ? fs.readFileSync(auditFile, 'utf8') : '';
  check('audit log persisted to disk', auditText.length > 0);
  check('audit log contains no access tokens', !auditText.includes(token) && !auditText.includes('access_token'));
  check('audit log recorded tool calls', auditText.includes('tool_call'));

  // --- Copy endpoint command includes the real token ---
  await vscode.commands.executeCommand('llmbridge.copyMcpEndpointWithToken');
  check('copy endpoint with token includes real token + port',
    vscode.__state.clipboard.includes(`127.0.0.1:${port}/mcp`) && vscode.__state.clipboard.includes(`access_token=${token}`),
    vscode.__state.clipboard);

  // --- Start-time tunnel flow: provider picker + ngrok health check ---
  check('start shows the tunnel provider picker', vscode.__state.quickPicks >= 1);
  check(
    'picker offers ngrok / cloudflare / local / custom',
    vscode.__state.infoMessages.some((m) => m.includes('Expose LLMBridge to remote AI clients')),
    vscode.__state.infoMessages.join(' | ')
  );

  // Choosing ngrok without an authtoken must surface the recovery modal, not crash
  vscode.__state.nextQuickPickChoice = { label: 'ngrok', value: 'ngrok' };
  const modalsBefore = vscode.__state.modalPrompts;
  await vscode.commands.executeCommand('llmbridge.restart');
  check('choosing ngrok persists the ngrok.enabled setting', vscode.__state.settings['llmbridge.ngrok.enabled'] === true);
  check('choosing ngrok persists the provider setting', vscode.__state.settings['llmbridge.public.provider'] === 'ngrok');
  const authtokenModal = vscode.__state.infoMessages.find((m) => m.includes('ngrok needs an authtoken'));
  check('missing authtoken → recovery modal (no crash)', !!authtokenModal);
  check('recovery modal actually shown', vscode.__state.modalPrompts === modalsBefore + 1);

  // Restart rebinds a new port — re-resolve the endpoint (the LAST start message)
  const startMsgs = vscode.__state.infoMessages.filter((m) => m.includes('MCP server running on'));
  const restartMsg = startMsgs[startMsgs.length - 1];
  const newPort = restartMsg ? parseInt(restartMsg.match(/127\.0\.0\.1:(\d+)/)?.[1], 10) : 0;
  const liveBaseUrl = newPort > 0 ? `http://127.0.0.1:${newPort}/mcp` : baseUrl;

  // The server survives a tunnel failure — verify with a real tool call
  vscode.__state.settings['llmbridge.ngrok.enabled'] = false;
  const afterFail = await callTool(liveBaseUrl, token, 'get_workspace_info', {});
  check('server still serving tools after tunnel failure', !afterFail.json?.error);

  // --- Tier 1 read-only tools: code navigation through mocked providers ---
  const navTarget = path.join(WS, 'src', 'index.ts');
  const libTarget = path.join(WS, 'src', 'lib.ts');

  vscode.__state.symbolsByFile.set(navTarget, [
    {
      name: 'main',
      kind: vscode.SymbolKind.Function,
      detail: '',
      range: new vscode.Range(new vscode.Position(2, 0), new vscode.Position(4, 1)),
      selectionRange: new vscode.Range(new vscode.Position(2, 9), new vscode.Position(2, 13)),
      children: [
        {
          name: 'helper',
          kind: vscode.SymbolKind.Method,
          range: new vscode.Range(new vscode.Position(3, 2), new vscode.Position(3, 20)),
          selectionRange: new vscode.Range(new vscode.Position(3, 2), new vscode.Position(3, 8)),
        },
      ],
    },
  ]);
  vscode.__state.symbolsByFile.set(path.join(WS, 'hello.txt'), [
    // SymbolInformation shape (no children, carries containerName + location)
    {
      name: 'noise',
      kind: vscode.SymbolKind.Variable,
      containerName: 'globals',
      location: new vscode.Location(vscode.Uri.file(path.join(WS, 'hello.txt')), new vscode.Range(new vscode.Position(0, 0), new vscode.Position(0, 5))),
    },
  ]);

  const outline = await callTool(liveBaseUrl, token, 'get_file_outline', { path: 'src/index.ts' });
  const outlineText = outline.json?.result?.content?.[0]?.text ?? '';
  check('get_file_outline flattens DocumentSymbol children', !outline.json?.error && outlineText.includes('Function main :3') && outlineText.includes('  Method helper :4'), outlineText);

  const outlineFlat = await callTool(liveBaseUrl, token, 'get_file_outline', { path: 'hello.txt' });
  check('get_file_outline handles SymbolInformation', outlineFlat.json?.result?.content?.[0]?.text?.includes('Variable noise :1'), outlineFlat.json?.result?.content?.[0]?.text ?? '');

  const outlineNone = await callTool(liveBaseUrl, token, 'get_file_outline', { path: 'package.json' });
  check('get_file_outline reports no symbols', outlineNone.json?.result?.content?.[0]?.text === 'No symbols');

  const outlineEsc = await callTool(liveBaseUrl, token, 'get_file_outline', { path: '../escape.txt' });
  check('get_file_outline rejects traversal', !!outlineEsc.json?.error);

  vscode.__state.workspaceSymbols = [
    {
      name: 'parseConfig',
      kind: vscode.SymbolKind.Function,
      containerName: 'config',
      location: new vscode.Location(vscode.Uri.file(navTarget), new vscode.Range(new vscode.Position(11, 4), new vscode.Position(11, 15))),
    },
    {
      name: 'Other',
      kind: vscode.SymbolKind.Class,
      location: new vscode.Location(vscode.Uri.file(path.join(WS, 'package.json')), new vscode.Range(new vscode.Position(0, 0), new vscode.Position(0, 1))),
    },
  ];
  const findSym = await callTool(liveBaseUrl, token, 'find_symbol', { query: 'parseConfig' });
  check('find_symbol formats Location results', findSym.json?.result?.content?.[0]?.text?.includes('src/index.ts:12:5 Function parseConfig (in config)'), findSym.json?.result?.content?.[0]?.text ?? '');
  const findSymMiss = await callTool(liveBaseUrl, token, 'find_symbol', { query: 'zzz-not-there' });
  check('find_symbol reports no match', findSymMiss.json?.result?.content?.[0]?.text?.startsWith('No symbols matching'), findSymMiss.json?.result?.content?.[0]?.text ?? '');
  const findSymBad = await callTool(liveBaseUrl, token, 'find_symbol', {});
  check('find_symbol requires a query', !!findSymBad.json?.error);

  // --- R3: filtered symbols must not be reported as truncated ---
  vscode.__state.workspaceSymbols = [
    {
      name: 'zzfilterKeep',
      kind: vscode.SymbolKind.Function,
      location: new vscode.Location(vscode.Uri.file(navTarget), new vscode.Range(new vscode.Position(2, 0), new vscode.Position(2, 5))),
    },
    {
      name: 'zzfilterOutside',
      kind: vscode.SymbolKind.Function,
      location: new vscode.Location(vscode.Uri.file('/etc/passwd'), new vscode.Range(new vscode.Position(0, 0), new vscode.Position(0, 5))),
    },
    {
      name: 'zzfilterSensitive',
      kind: vscode.SymbolKind.Variable,
      location: new vscode.Location(vscode.Uri.file(path.join(WS, '.env')), new vscode.Range(new vscode.Position(0, 0), new vscode.Position(0, 5))),
    },
  ];
  const findSymFiltered = await callTool(liveBaseUrl, token, 'find_symbol', { query: 'zzfilter' });
  const findSymFilteredText = findSymFiltered.json?.result?.content?.[0]?.text ?? '';
  check('find_symbol emits only in-workspace, non-sensitive symbols',
    findSymFilteredText.includes('src/index.ts:3:1 Function zzfilterKeep')
      && !findSymFilteredText.includes('passwd') && !findSymFilteredText.includes('.env'),
    findSymFilteredText);
  check('find_symbol omits the truncation note when results were only filtered',
    !findSymFilteredText.includes('(showing first'),
    findSymFilteredText);

  // …but the note still appears when the cap really cuts results off
  vscode.__state.workspaceSymbols = [
    { name: 'zzcutOne', kind: vscode.SymbolKind.Function, location: new vscode.Location(vscode.Uri.file(navTarget), new vscode.Range(new vscode.Position(0, 0), new vscode.Position(0, 1))) },
    { name: 'zzcutTwo', kind: vscode.SymbolKind.Function, location: new vscode.Location(vscode.Uri.file(path.join(WS, 'hello.txt')), new vscode.Range(new vscode.Position(0, 0), new vscode.Position(0, 1))) },
    { name: 'zzcutThree', kind: vscode.SymbolKind.Function, location: new vscode.Location(vscode.Uri.file(path.join(WS, 'package.json')), new vscode.Range(new vscode.Position(0, 0), new vscode.Position(0, 1))) },
  ];
  const findSymCut = await callTool(liveBaseUrl, token, 'find_symbol', { query: 'zzcut', maxResults: 1 });
  check('find_symbol notes truncation when the cap cuts results',
    findSymCut.json?.result?.content?.[0]?.text?.includes('(showing first 1 of 3 matches)'),
    findSymCut.json?.result?.content?.[0]?.text ?? '');

  vscode.__state.definitionsByPosition.set(`${navTarget}:1:6`, [
    new vscode.Location(vscode.Uri.file(libTarget), new vscode.Range(new vscode.Position(1, 13), new vscode.Position(1, 21))),
  ]);
  const def = await callTool(liveBaseUrl, token, 'get_definition', { path: 'src/index.ts', line: 2, character: 7 });
  check('get_definition returns path:line:column + source line', def.json?.result?.content?.[0]?.text?.includes('src/lib.ts:2:14: const x = 1;'), def.json?.result?.content?.[0]?.text ?? '');

  const defMiss = await callTool(liveBaseUrl, token, 'get_definition', { path: 'src/index.ts', line: 200, character: 1 });
  check('get_definition reports no location', !!defMiss.json?.error || defMiss.json?.result?.content?.[0]?.text?.startsWith('No definition found'));

  // A definition pointing into a sensitive file must not echo its source line
  vscode.__state.definitionsByPosition.set(`${navTarget}:9:9`, [
    new vscode.Location(vscode.Uri.file(path.join(WS, '.env')), new vscode.Range(new vscode.Position(0, 0), new vscode.Position(0, 8))),
  ]);
  const defSensitive = await callTool(liveBaseUrl, token, 'get_definition', { path: 'src/index.ts', line: 10, character: 10 });
  const defSensitiveText = defSensitive.json?.result?.content?.[0]?.text ?? '';
  check(
    'get_definition filters definitions into sensitive paths',
    defSensitiveText.includes('filtered') && !defSensitiveText.includes('sk-abcdef1234567890'),
    defSensitiveText
  );

  vscode.__state.referencesByPosition.set(`${navTarget}:1:6`, [
    new vscode.Location(vscode.Uri.file(navTarget), new vscode.Range(new vscode.Position(0, 13), new vscode.Position(0, 14))),
    new vscode.Location(vscode.Uri.file(path.join(WS, 'hello.txt')), new vscode.Range(new vscode.Position(0, 0), new vscode.Position(0, 5))),
  ]);
  const refs = await callTool(liveBaseUrl, token, 'find_references', { path: 'src/index.ts', line: 2, character: 7 });
  const refsText = refs.json?.result?.content?.[0]?.text ?? '';
  check('find_references lists locations with source lines', !refs.json?.error && refsText.includes('src/index.ts:1:14: export const x = 1;') && refsText.includes('hello.txt:1:1: hello llmbridge'), refsText);

  // Flattened MarkdownString + plain string contents
  vscode.__state.hoverByPosition.set(`${navTarget}:1:6`, [
    {
      contents: [
        { value: '```typescript\nfunction main(): void\n```' },
        'Plain string hover content',
      ],
      range: new vscode.Range(new vscode.Position(1, 0), new vscode.Position(1, 6)),
    },
  ]);
  const hover = await callTool(liveBaseUrl, token, 'get_hover', { path: 'src/index.ts', line: 2, character: 7 });
  const hoverText = hover.json?.result?.content?.[0]?.text ?? '';
  check('get_hover flattens MarkdownString + string contents', !hover.json?.error && hoverText.includes('function main(): void') && hoverText.includes('Plain string hover content'), hoverText);

  const hoverNone = await callTool(liveBaseUrl, token, 'get_hover', { path: 'src/index.ts', line: 99, character: 1 });
  check('get_hover reports no hover information', hoverNone.json?.result?.content?.[0]?.text === 'No hover information');

  // --- Multi-root: labels carry the folder name and round-trip back in ---
  const SECOND = fs.mkdtempSync(path.join(require('os').tmpdir(), 'llmbridge-ws2-'));
  fs.writeFileSync(path.join(SECOND, 'other.txt'), 'standalone unique marker\n');
  fs.mkdirSync(path.join(SECOND, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(SECOND, 'nested', 'deep.txt'), 'standalone unique marker\n');
  // Same RELATIVE path as the primary workspace, with different content
  fs.mkdirSync(path.join(SECOND, 'src'), { recursive: true });
  const secondIndex = path.join(SECOND, 'src', 'index.ts');
  fs.writeFileSync(secondIndex, 'export const SECOND_FOLDER = 2;\n');

  const secondFolders = [
    { uri: vscode.Uri.file(WS), name: 'primary', index: 0 },
    { uri: vscode.Uri.file(SECOND), name: 'Secondary', index: 1 },
  ];

  // --- R5.2: two folders holding the same relative path must both be reported ---
  vscode.__state.folders = secondFolders;
  vscode.__state.findFiles = [
    vscode.Uri.file(navTarget),
    vscode.Uri.file(secondIndex),
    vscode.Uri.file(navTarget), // same ABSOLUTE path again — must be de-duplicated
  ];
  const multiFind = await callTool(liveBaseUrl, token, 'find_files', { pattern: '**/*.ts' });
  const multiFindText = multiFind.json?.result?.content?.[0]?.text ?? '';
  check('find_files keeps both colliding paths in multi-root',
    multiFindText.includes('primary/src/index.ts') && multiFindText.includes('Secondary/src/index.ts'),
    multiFindText);
  check('find_files de-duplicates by absolute path, not by label',
    multiFindText.split('\n').filter((l) => l.includes('src/index.ts')).length === 2,
    multiFindText);

  // --- R2: truncation note distinguishes a capped provider from a real total ---
  const cappedSet = [];
  for (let i = 0; i < 6; i++) cappedSet.push(vscode.Uri.file(path.join(SECOND, `gen-${i}.ts`)));
  vscode.__state.findFiles = cappedSet;
  // maxResults 1 → searchLimit 5, so 6 returned URIs means "at least 6"
  const cappedFind = await callTool(liveBaseUrl, token, 'find_files', { pattern: '**/*.ts', maxResults: 1 });
  check('find_files says "at least" when the provider result was capped',
    cappedFind.json?.result?.content?.[0]?.text?.includes('(showing first 1 of at least 6 matches)'),
    cappedFind.json?.result?.content?.[0]?.text ?? '');

  // Fewer URIs than searchLimit → the count is a real total, even after filtering
  vscode.__state.findFiles = [
    vscode.Uri.file(path.join(SECOND, 'keep-a.ts')),
    vscode.Uri.file(path.join(SECOND, 'node_modules', 'skip.ts')),
    vscode.Uri.file(path.join(SECOND, 'keep-b.ts')),
  ];
  const totalFind = await callTool(liveBaseUrl, token, 'find_files', { pattern: '**/*.ts', maxResults: 10 });
  const totalFindText = totalFind.json?.result?.content?.[0]?.text ?? '';
  check('find_files keeps the exact total when the provider was not capped',
    totalFindText.includes('(showing first 2 of 3 matches)') && !totalFindText.includes('at least'),
    totalFindText);

  // --- R5.4: a prefixed label resolves back to the SECOND folder's file ---
  const roundTrip = await callTool(liveBaseUrl, token, 'read_files', { paths: ['Secondary/src/index.ts'] });
  const roundTripText = roundTrip.json?.result?.content?.[0]?.text ?? '';
  check('read_files resolves a prefixed path to the second folder',
    roundTripText.includes('Secondary/src/index.ts') && roundTripText.includes('SECOND_FOLDER = 2') && !roundTripText.includes('export const x = 1'),
    roundTripText);
  const roundTripFirst = await callTool(liveBaseUrl, token, 'read_files', { paths: ['primary/src/index.ts'] });
  check('read_files resolves the other prefix to the first folder',
    roundTripFirst.json?.result?.content?.[0]?.text?.includes('export const x = 1'),
    roundTripFirst.json?.result?.content?.[0]?.text ?? '');

  // The folder-name prefix is a label selector, so it matches case-insensitively
  // (`myproject/...` selects the `MyProject` folder, like Windows containment)
  const casedPrefix = await callTool(liveBaseUrl, token, 'read_files', { paths: ['secondary/src/index.ts'] });
  check('folder prefix matches case-insensitively (lowercased prefix)',
    casedPrefix.json?.result?.content?.[0]?.text?.includes('Secondary/src/index.ts')
      && casedPrefix.json?.result?.content?.[0]?.text?.includes('SECOND_FOLDER = 2'),
    casedPrefix.json?.result?.content?.[0]?.text ?? JSON.stringify(casedPrefix.json?.error ?? ''));
  const casedPrefixBoundary = await callTool(liveBaseUrl, token, 'read_files', { paths: ['PRIMARY/src/index.ts'] });
  check('case-insensitive prefix still respects folder boundaries',
    casedPrefixBoundary.json?.result?.content?.[0]?.text?.includes('export const x = 1'),
    casedPrefixBoundary.json?.result?.content?.[0]?.text ?? JSON.stringify(casedPrefixBoundary.json?.error ?? ''));

  // --- R5.5: navigation labels use the prefix so they can be fed back in ---
  vscode.__state.definitionsByPosition.set(`${secondIndex}:0:13`, [
    new vscode.Location(vscode.Uri.file(secondIndex), new vscode.Range(new vscode.Position(0, 13), new vscode.Position(0, 25))),
  ]);
  const multiDef = await callTool(liveBaseUrl, token, 'get_definition', { path: 'Secondary/src/index.ts', line: 1, character: 14 });
  check('get_definition labels use the folder prefix in multi-root',
    multiDef.json?.result?.content?.[0]?.text?.includes('Secondary/src/index.ts:1:14: export const SECOND_FOLDER = 2;'),
    multiDef.json?.result?.content?.[0]?.text ?? '');

  vscode.__state.referencesByPosition.set(`${secondIndex}:0:13`, [
    new vscode.Location(vscode.Uri.file(secondIndex), new vscode.Range(new vscode.Position(0, 13), new vscode.Position(0, 14))),
    new vscode.Location(vscode.Uri.file(path.join(SECOND, 'other.txt')), new vscode.Range(new vscode.Position(0, 0), new vscode.Position(0, 1))),
  ]);
  const multiRefs = await callTool(liveBaseUrl, token, 'find_references', { path: 'Secondary/src/index.ts', line: 1, character: 14 });
  const multiRefsText = multiRefs.json?.result?.content?.[0]?.text ?? '';
  check('find_references labels use the folder prefix in multi-root',
    multiRefsText.includes('Secondary/src/index.ts:1:14:') && multiRefsText.includes('Secondary/other.txt:1:1:'),
    multiRefsText);

  // --- R5.3: search_file labels every folder with its name ---
  const wholeRepo = await callTool(liveBaseUrl, token, 'search_file', { query: 'standalone unique marker' });
  const wholeText = wholeRepo.json?.result?.content?.[0]?.text ?? '';
  check('search_file searches every workspace folder',
    !wholeRepo.json?.error && wholeText.includes('Secondary/other.txt:1: standalone unique marker'),
    wholeText);
  check('search_file still descends into nested folders',
    wholeText.includes('Secondary/nested/deep.txt:1: standalone unique marker'),
    wholeText);
  // De-duplication: the same file must not be reported twice
  const occurrences = wholeText.split('\n').filter((l) => l.endsWith('standalone unique marker')).length;
  check('search_file does not duplicate matches', occurrences === 2, `got ${occurrences}`);

  // Scoped search must keep working with multiple folders open, prefixed labels
  const scoped = await callTool(liveBaseUrl, token, 'search_file', { query: 'standalone unique marker', path: 'Secondary/nested' });
  check('search_file still honours a scoped prefixed path',
    scoped.json?.result?.content?.[0]?.text?.includes('Secondary/nested/deep.txt:1: standalone unique marker'),
    scoped.json?.result?.content?.[0]?.text ?? JSON.stringify(scoped.json?.error ?? ''));

  // --- R5.6: single-root keeps the old unprefixed labels ---
  const multiList = await callTool(liveBaseUrl, token, 'list_directory', { path: '.', depth: 1 });
  check('list_directory prefixes entries in multi-root',
    multiList.json?.result?.content?.[0]?.text?.includes('primary/src/'),
    multiList.json?.result?.content?.[0]?.text ?? '');

  fs.rmSync(SECOND, { recursive: true, force: true });
  vscode.__state.folders = [{ uri: vscode.Uri.file(WS), name: 'smoke-ws', index: 0 }];
  vscode.__state.findFiles = [vscode.Uri.file(navTarget)];
  const singleFind = await callTool(liveBaseUrl, token, 'find_files', { pattern: '**/*.ts' });
  const singleFindText = singleFind.json?.result?.content?.[0]?.text ?? '';
  check('find_files keeps the unprefixed label in single-root',
    singleFindText.includes('src/index.ts') && !singleFindText.includes('primary/'),
    singleFindText);
  const singleList = await callTool(liveBaseUrl, token, 'list_directory', { path: '.', depth: 2 });
  check('list_directory keeps unprefixed paths in single-root',
    singleList.json?.result?.content?.[0]?.text?.includes('src/') && !singleList.json?.result?.content?.[0]?.text?.includes('primary/'),
    singleList.json?.result?.content?.[0]?.text ?? '');

  // "Custom server" is an explicit placeholder for now.
  // (The restart above persisted mode 'public', which skips the picker — clear it first.)
  workspaceStateStore.delete('llmbridge.connection.mode');
  vscode.__state.nextQuickPickChoice = { label: 'custom', value: 'custom' };
  await vscode.commands.executeCommand('llmbridge.stop');
  await vscode.commands.executeCommand('llmbridge.start');
  const customMsg = vscode.__state.infoMessages.find((m) => m.includes('custom public server'));
  check('custom server option explains it comes next', !!customMsg);

  // =====================================================================
  // Stage B: safe editing + automatic checkpoints
  // =====================================================================
  const cpModalsBeforeEdits = vscode.__state.modalPrompts;
  const editBaseUrl = currentBaseUrl();

  const readWs = (rel) => fs.readFileSync(path.join(WS, rel), 'utf8');
  const existsInWs = (rel) => fs.existsSync(path.join(WS, rel));

  fs.writeFileSync(path.join(WS, 'patch-target.txt'), 'alpha\nbeta\ngamma\n');
  fs.writeFileSync(path.join(WS, 'patch-a.txt'), 'one\n');
  fs.writeFileSync(path.join(WS, 'patch-b.txt'), 'two\n');

  // --- apply_patch: modify ---
  const cpPatchMod = [
    '--- a/patch-target.txt',
    '+++ b/patch-target.txt',
    '@@ -1,3 +1,3 @@',
    ' alpha',
    '-beta',
    '+BETA',
    ' gamma',
  ].join('\n');
  const cpModRes = await callTool(editBaseUrl, token, 'apply_patch', { patch: cpPatchMod });
  const cpModText = cpModRes.json?.result?.content?.[0]?.text ?? '';
  check('apply_patch modifies a file and reports M', !cpModRes.json?.error && cpModText.includes('M patch-target.txt (+1 -1)'), cpModText);
  check('apply_patch wrote the new content', readWs('patch-target.txt') === 'alpha\nBETA\ngamma\n', readWs('patch-target.txt'));
  check('apply_patch prompts for approval', vscode.__state.modalPrompts > cpModalsBeforeEdits);

  // --- apply_patch: dryRun leaves the file untouched ---
  const cpBeforeDry = readWs('patch-target.txt');
  const cpDryRes = await callTool(editBaseUrl, token, 'apply_patch', {
    patch: [
      '--- a/patch-target.txt',
      '+++ b/patch-target.txt',
      '@@ -1,3 +1,3 @@',
      ' alpha',
      '-BETA',
      '+DRY',
      ' gamma',
    ].join('\n'),
    dryRun: true,
  });
  const cpDryText = cpDryRes.json?.result?.content?.[0]?.text ?? '';
  check('apply_patch dryRun previews without writing',
    !cpDryRes.json?.error && cpDryText.includes('(dry run') && cpDryText.includes('M patch-target.txt'),
    cpDryText);
  check('apply_patch dryRun leaves the file unchanged', readWs('patch-target.txt') === cpBeforeDry);

  // --- apply_patch: a conflicting patch writes nothing ---
  const cpConflictRes = await callTool(editBaseUrl, token, 'apply_patch', {
    patch: [
      '--- a/patch-a.txt',
      '+++ b/patch-a.txt',
      '@@ -1,1 +1,1 @@',
      '-WRONG-CONTEXT',
      '+changed',
      '--- a/patch-b.txt',
      '+++ b/patch-b.txt',
      '@@ -1,1 +1,1 @@',
      '-two',
      '+TWO',
    ].join('\n'),
  });
  check('apply_patch rejects a conflicting patch', !!cpConflictRes.json?.error, JSON.stringify(cpConflictRes.json?.result ?? ''));
  check('apply_patch conflict leaves the first file unchanged', readWs('patch-a.txt') === 'one\n');
  check('apply_patch conflict leaves the second file unchanged (all-or-nothing)', readWs('patch-b.txt') === 'two\n');

  // --- apply_patch: multiple files ---
  const cpMultiRes = await callTool(editBaseUrl, token, 'apply_patch', {
    patch: [
      '--- a/patch-a.txt',
      '+++ b/patch-a.txt',
      '@@ -1,1 +1,1 @@',
      '-one',
      '+ONE',
      '--- a/patch-b.txt',
      '+++ b/patch-b.txt',
      '@@ -1,1 +1,1 @@',
      '-two',
      '+TWO',
    ].join('\n'),
  });
  const cpMultiText = cpMultiRes.json?.result?.content?.[0]?.text ?? '';
  check('apply_patch applies both files of a multi-file patch',
    !cpMultiRes.json?.error && cpMultiText.includes('M patch-a.txt (+1 -1)') && cpMultiText.includes('M patch-b.txt (+1 -1)'),
    cpMultiText);
  check('apply_patch wrote both files', readWs('patch-a.txt') === 'ONE\n' && readWs('patch-b.txt') === 'TWO\n');

  // --- apply_patch: create and delete ---
  const cpCreateRes = await callTool(editBaseUrl, token, 'apply_patch', {
    patch: [
      '--- /dev/null',
      '+++ b/created-by-patch.txt',
      '@@ -0,0 +1,2 @@',
      '+first line',
      '+second line',
    ].join('\n'),
  });
  check('apply_patch creates a file and reports A', cpCreateRes.json?.result?.content?.[0]?.text?.includes('A created-by-patch.txt'), cpCreateRes.json?.result?.content?.[0]?.text ?? JSON.stringify(cpCreateRes.json?.error ?? ''));
  check('apply_patch wrote the created file', readWs('created-by-patch.txt') === 'first line\nsecond line\n', readWs('created-by-patch.txt'));

  const cpDeleteRes = await callTool(editBaseUrl, token, 'apply_patch', {
    patch: [
      '--- a/created-by-patch.txt',
      '+++ /dev/null',
      '@@ -1,2 +0,0 @@',
      '-first line',
      '-second line',
    ].join('\n'),
  });
  check('apply_patch deletes a file and reports D', cpDeleteRes.json?.result?.content?.[0]?.text?.includes('D created-by-patch.txt'), cpDeleteRes.json?.result?.content?.[0]?.text ?? JSON.stringify(cpDeleteRes.json?.error ?? ''));
  check('apply_patch removed the file from disk', !existsInWs('created-by-patch.txt'));

  // --- apply_patch: a create patch must not clobber an existing file ---
  // The create branch used to pass `null` as the current content without
  // touching the filesystem, so the applier saw "nothing there" and overwrote.
  fs.writeFileSync(path.join(WS, 'do-not-clobber.txt'), 'PRECIOUS ORIGINAL\n');
  const cpClobber = await callTool(editBaseUrl, token, 'apply_patch', {
    patch: [
      '--- /dev/null',
      '+++ b/do-not-clobber.txt',
      '@@ -0,0 +1,1 @@',
      '+replacement content',
    ].join('\n'),
  });
  check('apply_patch refuses to create over an existing file', !!cpClobber.json?.error, JSON.stringify(cpClobber.json?.result ?? ''));
  check('apply_patch create refusal names the file', (cpClobber.json?.error?.message ?? '').includes('do-not-clobber.txt'), cpClobber.json?.error?.message ?? '');
  check('apply_patch leaves the existing content unchanged', readWs('do-not-clobber.txt') === 'PRECIOUS ORIGINAL\n', readWs('do-not-clobber.txt'));

  // A create patch must also be refused in dry-run, before anything is written
  const cpClobberDry = await callTool(editBaseUrl, token, 'apply_patch', {
    patch: [
      '--- /dev/null',
      '+++ b/do-not-clobber.txt',
      '@@ -0,0 +1,1 @@',
      '+replacement content',
    ].join('\n'),
    dryRun: true,
  });
  check('apply_patch refuses to create over an existing file in dry-run', !!cpClobberDry.json?.error, JSON.stringify(cpClobberDry.json?.result ?? ''));
  check('apply_patch dry-run refusal leaves content unchanged', readWs('do-not-clobber.txt') === 'PRECIOUS ORIGINAL\n');

  // And a create patch that targets an existing DIRECTORY is refused too
  const cpClobberDir = await callTool(editBaseUrl, token, 'apply_patch', {
    patch: [
      '--- /dev/null',
      '+++ b/src',
      '@@ -0,0 +1,1 @@',
      '+not a file',
    ].join('\n'),
  });
  check('apply_patch refuses to create over an existing directory', !!cpClobberDir.json?.error, JSON.stringify(cpClobberDir.json?.result ?? ''));

  // --- apply_patch: traversal via a header is rejected ---
  const cpTravRes = await callTool(editBaseUrl, token, 'apply_patch', {
    patch: [
      '--- a/../escape.txt',
      '+++ b/../escape.txt',
      '@@ -1,1 +1,1 @@',
      '-x',
      '+y',
    ].join('\n'),
  });
  check('apply_patch rejects a traversal in the patch header', !!cpTravRes.json?.error, JSON.stringify(cpTravRes.json?.result ?? ''));
  check('apply_patch did not create the escape target', !fs.existsSync(path.join(path.dirname(WS), 'escape.txt')));

  // --- replace_in_file ---
  fs.writeFileSync(path.join(WS, 'replace-target.txt'), 'line one\nline two\nline three\n');
  const cpRepRes = await callTool(editBaseUrl, token, 'replace_in_file', {
    path: 'replace-target.txt', oldText: 'line two', newText: 'LINE TWO',
  });
  check('replace_in_file applies exactly once', !cpRepRes.json?.error && readWs('replace-target.txt') === 'line one\nLINE TWO\nline three\n', cpRepRes.json?.result?.content?.[0]?.text ?? cpRepRes.json?.error?.message ?? '');

  const cpRepWrong = await callTool(editBaseUrl, token, 'replace_in_file', {
    path: 'replace-target.txt', oldText: 'LINE TWO', newText: 'X', expectedReplacements: 5,
  });
  check('replace_in_file rejects a wrong expected count', !!cpRepWrong.json?.error, JSON.stringify(cpRepWrong.json?.result ?? ''));
  check('replace_in_file wrote nothing when the count was wrong', readWs('replace-target.txt') === 'line one\nLINE TWO\nline three\n');

  // The returned diff must be a REAL unified diff: actual removed/added lines
  // with context, not just @@ headers with an empty body.
  const cpRepText = cpRepRes.json?.result?.content?.[0]?.text ?? '';
  const cpRepLines = cpRepText.split('\n');
  check('replace_in_file output contains a removed line', cpRepLines.includes('-line two'), cpRepText);
  check('replace_in_file output contains an added line', cpRepLines.includes('+LINE TWO'), cpRepText);
  check('replace_in_file output contains context lines', cpRepLines.includes(' line one') && cpRepLines.includes(' line three'), cpRepText);
  check('replace_in_file hunk header declares a nonzero body',
    /@@ -\d+,[1-9]\d* \+\d+,[1-9]\d* @@/.test(cpRepText) && !/@@ -\d+,0 \+\d+,0 @@/.test(cpRepText), cpRepText);

  // --- move_file / copy_file ---
  fs.writeFileSync(path.join(WS, 'move-source.txt'), 'move me\n');
  const cpMoveRes = await callTool(editBaseUrl, token, 'move_file', { from: 'move-source.txt', to: 'move-dest.txt' });
  check('move_file moves the file', !cpMoveRes.json?.error && existsInWs('move-dest.txt') && !existsInWs('move-source.txt'), cpMoveRes.json?.result?.content?.[0]?.text ?? cpMoveRes.json?.error?.message ?? '');
  check('move_file preserves content', readWs('move-dest.txt') === 'move me\n');

  // The destination's parent directory does not exist yet — rename must create it
  fs.writeFileSync(path.join(WS, 'move-into-new.txt'), 'nested move\n');
  const cpMoveNested = await callTool(editBaseUrl, token, 'move_file', { from: 'move-into-new.txt', to: 'brand-new-dir/deep/moved.txt' });
  check('move_file creates a missing destination directory',
    !cpMoveNested.json?.error && existsInWs('brand-new-dir/deep/moved.txt') && !existsInWs('move-into-new.txt'),
    cpMoveNested.json?.result?.content?.[0]?.text ?? cpMoveNested.json?.error?.message ?? '');
  check('move_file into a new directory preserves content', readWs('brand-new-dir/deep/moved.txt') === 'nested move\n');

  // Source and destination naming the same file must be refused
  const cpMoveSame = await callTool(editBaseUrl, token, 'move_file', { from: 'copy-dest.txt', to: 'copy-dest.txt' });
  check('move_file refuses source === destination', !!cpMoveSame.json?.error, JSON.stringify(cpMoveSame.json?.result ?? ''));
  const cpCopySame = await callTool(editBaseUrl, token, 'copy_file', { from: 'copy-dest.txt', to: 'copy-dest.txt' });
  check('copy_file refuses source === destination', !!cpCopySame.json?.error, JSON.stringify(cpCopySame.json?.result ?? ''));

  const cpMoveNoOverwrite = await callTool(editBaseUrl, token, 'move_file', { from: 'patch-a.txt', to: 'move-dest.txt' });
  check('move_file refuses to overwrite by default', !!cpMoveNoOverwrite.json?.error, JSON.stringify(cpMoveNoOverwrite.json?.result ?? ''));
  const cpMoveOverwrite = await callTool(editBaseUrl, token, 'move_file', { from: 'patch-a.txt', to: 'move-dest.txt', overwrite: true });
  check('move_file overwrites when asked', !cpMoveOverwrite.json?.error && readWs('move-dest.txt') === 'ONE\n', cpMoveOverwrite.json?.result?.content?.[0]?.text ?? cpMoveOverwrite.json?.error?.message ?? '');

  fs.writeFileSync(path.join(WS, 'copy-source.txt'), 'copy me\n');
  const cpCopyRes = await callTool(editBaseUrl, token, 'copy_file', { from: 'copy-source.txt', to: 'copy-dest.txt' });
  check('copy_file copies the file', !cpCopyRes.json?.error && existsInWs('copy-dest.txt') && readWs('copy-dest.txt') === 'copy me\n', cpCopyRes.json?.result?.content?.[0]?.text ?? cpCopyRes.json?.error?.message ?? '');
  check('copy_file leaves the source in place', existsInWs('copy-source.txt'));
  const cpCopyNoOverwrite = await callTool(editBaseUrl, token, 'copy_file', { from: 'copy-source.txt', to: 'copy-dest.txt' });
  check('copy_file refuses to overwrite by default', !!cpCopyNoOverwrite.json?.error);

  // --- list_checkpoints shows the edits ---
  const cpListRes = await callTool(editBaseUrl, token, 'list_checkpoints', {});
  const cpListText = cpListRes.json?.result?.content?.[0]?.text ?? '';
  check('list_checkpoints reports the edits', !cpListRes.json?.error && cpListText.includes('apply_patch') && cpListText.includes('move_file'), cpListText);
  check('list_checkpoints shows a file count', /\(\d+ file\(s\)\)/.test(cpListText), cpListText);

  // --- restore_checkpoint: restore content, and delete a file it recorded ---
  // K1 is the checkpoint write_file makes BEFORE overwriting restore-source.txt
  fs.writeFileSync(path.join(WS, 'restore-source.txt'), 'ORIGINAL CONTENT\n');
  const cpOverwrite = await callTool(editBaseUrl, token, 'write_file', { path: 'restore-source.txt', content: 'OVERWRITTEN\n' });
  check('write_file overwrites for the restore test', !cpOverwrite.json?.error);
  const cpK1List = await callTool(editBaseUrl, token, 'list_checkpoints', { limit: 1 });
  const cpK1Id = (cpK1List.json?.result?.content?.[0]?.text ?? '').split(' ')[0];
  check('list_checkpoints exposes a usable id', /^[0-9A-Za-z-]{10,}$/.test(cpK1Id), cpK1Id);

  // K2 is create_file's checkpoint, which records the file as NOT existing
  const cpCreate = await callTool(editBaseUrl, token, 'create_file', { path: 'created-after-checkpoint.txt', content: 'should be deleted\n' });
  check('create_file makes its own checkpoint', !cpCreate.json?.error);
  const cpK2List = await callTool(editBaseUrl, token, 'list_checkpoints', { limit: 1 });
  const cpK2Id = (cpK2List.json?.result?.content?.[0]?.text ?? '').split(' ')[0];
  check('the two checkpoints have distinct ids', cpK1Id !== cpK2Id, cpK1Id + ' vs ' + cpK2Id);

  check('the workspace really changed after the checkpoint', readWs('restore-source.txt') === 'OVERWRITTEN\n' && existsInWs('created-after-checkpoint.txt'));

  const cpRestore = await callTool(editBaseUrl, token, 'restore_checkpoint', { id: cpK1Id });
  const cpRestoreText = cpRestore.json?.result?.content?.[0]?.text ?? '';
  check('restore_checkpoint restores the overwritten content', readWs('restore-source.txt') === 'ORIGINAL CONTENT\n', cpRestoreText);
  check('restore_checkpoint reports the restored count', cpRestoreText.includes('restored: 1 file(s)'), cpRestoreText);
  check('restore_checkpoint prompts for approval', vscode.__state.modalPrompts > cpModalsBeforeEdits);

  // The create checkpoint recorded the file as not existing, so restoring it removes it
  const cpRestore2 = await callTool(editBaseUrl, token, 'restore_checkpoint', { id: cpK2Id });
  const cpRestore2Text = cpRestore2.json?.result?.content?.[0]?.text ?? '';
  check('restore_checkpoint deletes a file recorded as not existing', !existsInWs('created-after-checkpoint.txt'), cpRestore2Text);
  check('restore_checkpoint reports the deleted count', cpRestore2Text.includes('deleted:  1 file(s)'), cpRestore2Text);

  const cpRestoreMissing = await callTool(editBaseUrl, token, 'restore_checkpoint', { id: 'no-such-checkpoint' });
  check('restore_checkpoint reports an unknown id', !!cpRestoreMissing.json?.error, JSON.stringify(cpRestoreMissing.json?.result ?? ''));

  // The retention prune that a restore's own pre-restore capture triggers must
  // never delete the checkpoint being restored — including when it is the
  // oldest and the store is exactly at its 20-operation cap.
  const CP_LIMIT = 20;
  fs.writeFileSync(path.join(WS, 'at-cap.txt'), 'CAP BASELINE\n');
  await callTool(editBaseUrl, token, 'write_file', { path: 'at-cap.txt', content: 'CAP BASELINE\n' });
  const cpCapTarget = (await callTool(editBaseUrl, token, 'list_checkpoints', { limit: 1 })).json?.result?.content?.[0]?.text.split(' ')[0];
  check('captured the checkpoint that will be protected', /^[0-9A-Za-z-]{10,}$/.test(cpCapTarget), cpCapTarget);
  for (let i = 0; i < CP_LIMIT - 1; i++) {
    fs.writeFileSync(path.join(WS, 'at-cap.txt'), `cap filler ${i}\n`);
    await callTool(editBaseUrl, token, 'write_file', { path: 'at-cap.txt', content: `cap filler ${i}\n` });
  }
  const cpCapList = await callTool(editBaseUrl, token, 'list_checkpoints', { limit: 50 });
  const cpCapLines = (cpCapList.json?.result?.content?.[0]?.text ?? '').split('\n');
  check('the store is at its retention cap before the restore', cpCapLines.length === CP_LIMIT, `got ${cpCapLines.length}`);
  check('the protected checkpoint is the oldest', cpCapLines[cpCapLines.length - 1].startsWith(cpCapTarget), cpCapLines[cpCapLines.length - 1]);

  fs.writeFileSync(path.join(WS, 'at-cap.txt'), 'MUTATED AT CAP\n');
  const cpCapRestore = await callTool(editBaseUrl, token, 'restore_checkpoint', { id: cpCapTarget });
  const cpCapRestoreText = cpCapRestore.json?.result?.content?.[0]?.text ?? '';
  check('restore of the oldest checkpoint at the cap succeeds', readWs('at-cap.txt') === 'CAP BASELINE\n', cpCapRestoreText);
  check('nothing is reported unrestorable by the protected restore', cpCapRestoreText.includes('restored: 1 file(s)') && !cpCapRestoreText.includes('unrestorable'), cpCapRestoreText);
  const cpCapAfter = (await callTool(editBaseUrl, token, 'list_checkpoints', { limit: 50 })).json?.result?.content?.[0]?.text ?? '';
  check('the protected checkpoint survives the restore', cpCapAfter.split('\n').some((l) => l.startsWith(cpCapTarget)), cpCapAfter);
  check('retention still holds after the restore', cpCapAfter.split('\n').length === CP_LIMIT, `got ${cpCapAfter.split('\n').length}`);

  // =====================================================================
  // Dangling symlinks must never be written through
  //
  // A link whose target does not exist yet makes fs.realpath fail; falling back
  // to the link's own path makes containment pass, so any write would follow
  // the link out of the workspace. The resolver refuses these centrally.
  // =====================================================================
  const OUTSIDE_FILE = path.join(OUTSIDE, 'escaped-via-link.txt');
  const DANGLING = path.join(WS, 'dangling-link.txt');
  let canSymlink = true;
  try {
    fs.symlinkSync(OUTSIDE_FILE, DANGLING);
  } catch {
    // Windows without Developer Mode / admin: symlink creation is not permitted
    canSymlink = false;
  }

  if (canSymlink) {
    const escCreate = await callTool(editBaseUrl, token, 'create_file', { path: 'dangling-link.txt', content: 'pwned' });
    check('create_file refuses a dangling symlink', !!escCreate.json?.error, JSON.stringify(escCreate.json?.result ?? ''));
    check('create_file dangling-symlink refusal names the link',
      (escCreate.json?.error?.message ?? '').includes('dangling-link.txt'), escCreate.json?.error?.message ?? '');
    check('create_file did not write through the dangling symlink', !fs.existsSync(OUTSIDE_FILE), OUTSIDE_FILE);

    const escWrite = await callTool(editBaseUrl, token, 'write_file', { path: 'dangling-link.txt', content: 'pwned' });
    check('write_file refuses a dangling symlink', !!escWrite.json?.error, JSON.stringify(escWrite.json?.result ?? ''));
    check('write_file did not write through the dangling symlink', !fs.existsSync(OUTSIDE_FILE), OUTSIDE_FILE);

    const escPatch = await callTool(editBaseUrl, token, 'apply_patch', {
      patch: [
        '--- /dev/null',
        '+++ b/dangling-link.txt',
        '@@ -0,0 +1,1 @@',
        '+pwned',
      ].join('\n'),
    });
    check('apply_patch create refuses a dangling symlink', !!escPatch.json?.error, JSON.stringify(escPatch.json?.result ?? ''));
    check('apply_patch did not write through the dangling symlink', !fs.existsSync(OUTSIDE_FILE), OUTSIDE_FILE);

    // A valid symlink to an existing in-workspace file still resolves
    fs.writeFileSync(path.join(WS, 'real-target.txt'), 'REAL TARGET CONTENT\n');
    fs.symlinkSync(path.join(WS, 'real-target.txt'), path.join(WS, 'good-link.txt'));
    const goodLink = await callTool(editBaseUrl, token, 'read_file', { path: 'good-link.txt' });
    check('a valid in-workspace symlink still resolves',
      !goodLink.json?.error && goodLink.json?.result?.content?.[0]?.text?.includes('REAL TARGET CONTENT'),
      goodLink.json?.result?.content?.[0]?.text ?? goodLink.json?.error?.message ?? '');
  } else {
    console.log('  SKIP  dangling-symlink assertions (this platform/user cannot create symlinks)');
  }

  // --- Sidebar wizard: localhost choice runs the server with no tunnel and no picker ---
  workspaceStateStore.clear();
  const picksBeforeWizard = vscode.__state.quickPicks;
  await vscode.commands.executeCommand('llmbridge.stop');
  await vscode.commands.executeCommand('llmbridge.wizardLocal');
  check('wizard: localhost choice persists the mode', workspaceStateStore.get('llmbridge.connection.mode') === 'local');
  check('wizard: localhost choice disables the tunnel', vscode.__state.settings['llmbridge.ngrok.enabled'] === false);
  check('wizard: localhost choice starts without the picker', vscode.__state.quickPicks === picksBeforeWizard);

  // The wizard-completed mode also suppresses the picker on the Start command
  await vscode.commands.executeCommand('llmbridge.stop');
  await vscode.commands.executeCommand('llmbridge.start');
  check('Start after wizard skips the provider picker', vscode.__state.quickPicks === picksBeforeWizard);

  // --- Sidebar wizard: reconfigure returns to the choice screen ---
  await vscode.commands.executeCommand('llmbridge.wizardReconfigure');
  check('wizard: reconfigure clears the stored mode', workspaceStateStore.get('llmbridge.connection.mode') === undefined);
  let portRefused = false;
  try {
    await fetch(currentBaseUrl(), { method: 'POST', body: '{}', signal: AbortSignal.timeout(2000) });
  } catch {
    portRefused = true;
  }
  check('wizard: reconfigure stops the server (port refused)', portRefused);

  // --- Stop via deactivate and confirm the port is closed ---
  await extension.deactivate();
  let refused = false;
  try {
    await fetch(liveBaseUrl, { method: 'POST', body: '{}', signal: AbortSignal.timeout(2000) });
  } catch {
    refused = true;
  }
  check('server stops cleanly on deactivate (port refused)', refused);
}

main().catch((err) => {
  console.error('SMOKE TEST CRASHED:', err);
  process.exit(1);
});