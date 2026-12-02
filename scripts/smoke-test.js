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
  check('tools/list returns exactly 29 tools', tools.length === 29, `got ${tools.length}`);
  const names = new Set(tools.map((t) => t.name));
  for (const expected of ['read_file', 'write_file', 'git_status', 'run_command', 'http_request', 'list_local_servers', 'get_diagnostics']) {
    check(`tool present: ${expected}`, names.has(expected));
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

  // "Custom server" is an explicit placeholder for now.
  // (The restart above persisted mode 'public', which skips the picker — clear it first.)
  workspaceStateStore.delete('llmbridge.connection.mode');
  vscode.__state.nextQuickPickChoice = { label: 'custom', value: 'custom' };
  await vscode.commands.executeCommand('llmbridge.stop');
  await vscode.commands.executeCommand('llmbridge.start');
  const customMsg = vscode.__state.infoMessages.find((m) => m.includes('custom public server'));
  check('custom server option explains it comes next', !!customMsg);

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