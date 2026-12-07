import { describe, expect, it, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * The activity feed must be safe to persist: it records what the agent did, in
 * order, with no file contents, no patch bodies, no tokens and no full command
 * output. These tests pin both the summaries and the store behaviour.
 *
 * The pure helpers need no `vscode` module, so this file imports the source
 * directly (the store's `init` takes the small storage shape it needs).
 */
import {
  ActivityStore,
  activityStore,
  describeToolCall,
  patchHeaderPaths,
  summarizeToolResult,
  MAX_ACTIVITY_EVENTS,
  MAX_ACTIVITY_FILE_BYTES,
} from '../src/activity/activityStore';

const PATCH = [
  '--- a/src/one.ts',
  '+++ b/src/one.ts',
  '@@ -1,3 +1,3 @@',
  ' alpha',
  '-secret line with API_KEY=sk-abcdef1234567890abcdef',
  '+BETA',
  ' gamma',
  '--- a/src/two.ts',
  '+++ /dev/null',
  '@@ -1,1 +0,0 @@',
  '-two',
].join('\n');

/** A tool result in the MCP content shape */
function result(text: string) {
  return { content: [{ type: 'text', text }] };
}

describe('describeToolCall — safe summaries', () => {
  it('records the command for run_command', () => {
    expect(describeToolCall('run_command', { command: 'npm test' })).toBe('Ran command: npm test');
  });

  it('records the command for run_tests, or that it was detected', () => {
    expect(describeToolCall('run_tests', { command: 'pytest -q' })).toBe('Ran tests: pytest -q');
    expect(describeToolCall('run_tests', {})).toBe('Ran tests (auto-detected command)');
  });

  it('records only the patch paths, never the hunk bodies', () => {
    const title = describeToolCall('apply_patch', { patch: PATCH });
    expect(title).toBe('Applied patch: src/one.ts, src/two.ts');
    expect(title).not.toContain('secret line');
    expect(title).not.toContain('API_KEY');
    expect(title).not.toContain('@@');
    expect(title).not.toContain('alpha');
  });

  it('does not treat a removed line that starts with --- as a header', () => {
    const patch = [
      '--- a/f.ts',
      '+++ b/f.ts',
      '@@ -1,2 +1,2 @@',
      ' keep',
      '---- weird removed line',
      '+++ not a header either',
    ].join('\n');
    expect(patchHeaderPaths(patch)).toEqual(['f.ts']);
    expect(describeToolCall('apply_patch', { patch })).toBe('Applied patch: f.ts');
  });

  it('records the path and the expected count for replace_in_file', () => {
    expect(describeToolCall('replace_in_file', { path: 'a.ts', expectedReplacements: 3 })).toBe(
      'Edited a.ts (3 replacement(s))'
    );
    expect(describeToolCall('replace_in_file', { path: 'a.ts' })).toBe('Edited a.ts (1 replacement(s))');
  });

  it('records a verb and a path for file writes and deletes', () => {
    expect(describeToolCall('write_file', { path: 'x.txt' })).toBe('Wrote x.txt');
    expect(describeToolCall('create_file', { path: 'x.txt' })).toBe('Created x.txt');
    expect(describeToolCall('delete_file', { path: 'x.txt' })).toBe('Deleted x.txt');
  });

  it('records the path, or the count, for reads', () => {
    expect(describeToolCall('read_file', { path: 'src/a.ts' })).toBe('Read src/a.ts');
    const title = describeToolCall('read_files', { paths: ['a.ts', 'b.ts', 'c.ts', 'd.ts'] });
    expect(title).toBe('Read 4 file(s): a.ts, b.ts, c.ts, +1 more');
  });

  it('records the query or the pattern for searches', () => {
    expect(describeToolCall('search_file', { query: 'needle' })).toBe('Searched file contents: needle');
    expect(describeToolCall('find_files', { pattern: '**/*.ts' })).toBe('Searched file names: **/*.ts');
  });

  it('records the subcommand for git tools', () => {
    expect(describeToolCall('git_status', {})).toBe('Git status');
    expect(describeToolCall('git_log', {})).toBe('Git log');
    expect(describeToolCall('git_staged_diff', {})).toBe('Git staged diff');
    expect(describeToolCall('git_show', { revision: 'HEAD' })).toBe('Git show HEAD');
    expect(describeToolCall('git_diff', { path: 'src/a.ts' })).toBe('Git diff src/a.ts');
  });

  it('records the debug action, and a truncated redacted expression for evaluate', () => {
    expect(describeToolCall('debug_session', { action: 'start' })).toBe('Debug session: start');
    expect(describeToolCall('debug_breakpoints', { action: 'add' })).toBe('Debug breakpoints: add');
    expect(describeToolCall('debug_inspect', {})).toBe('Debug inspect');
    const title = describeToolCall('debug_evaluate', { expression: 'x'.repeat(400) });
    expect(title.startsWith('Debug evaluate: ')).toBe(true);
    expect(title.length).toBeLessThanOrEqual(180);
  });

  it('records the command or process id for process and terminal tools', () => {
    expect(describeToolCall('start_process', { command: 'npm run dev' })).toBe('Started process: npm run dev');
    expect(describeToolCall('stop_process', { id: 4 })).toBe('Managed process 4');
    expect(describeToolCall('read_terminal', {})).toBe('Read terminal output (all processes)');
    expect(describeToolCall('read_terminal', { id: 2 })).toBe('Read terminal output for process 2');
  });

  it('records the method and a token-free URL for http_request', () => {
    const title = describeToolCall('http_request', {
      method: 'POST',
      url: 'https://example.com/path?access_token=local_deadbeef&keep=1',
    });
    expect(title).toBe('HTTP POST https://example.com/path');
    expect(title).not.toContain('access_token');
    expect(title).not.toContain('local_deadbeef');
    // An unparseable URL still loses its query string
    expect(describeToolCall('http_request', { url: 'not-a-url?token=abc' })).toBe('HTTP GET not-a-url');
  });

  it('records the checkpoint id for restore_checkpoint', () => {
    expect(describeToolCall('restore_checkpoint', { id: 'K-123' })).toBe('Restored checkpoint K-123');
  });

  it('falls back to the tool name for an unknown tool', () => {
    expect(describeToolCall('some_future_tool', { anything: 'x' })).toBe('some_future_tool');
  });

  it('redacts secrets that appear inside an argument', () => {
    const title = describeToolCall('search_file', { query: 'password=hunter2' });
    expect(title).toContain('[REDACTED]');
    expect(title).not.toContain('hunter2');
  });
});

describe('summarizeToolResult — bounded previews', () => {
  it('keeps the head and the tail of command output with a marker', () => {
    const lines = Array.from({ length: 40 }, (_unused, i) => `line ${i}`);
    const preview = summarizeToolResult('run_command', result(lines.join('\n')));
    expect(preview).toContain('line 0');
    expect(preview).toContain('line 1');
    expect(preview).toContain('line 39');
    expect(preview).toContain('...');
    expect(preview).toContain('not shown');
    expect(preview).not.toContain('line 20');
    expect(preview.length).toBeLessThanOrEqual(900);
  });

  it('keeps a short command output in full', () => {
    expect(summarizeToolResult('run_command', result('smoke-test-output'))).toBe('smoke-test-output');
  });

  it('never includes file contents for a read', () => {
    const preview = summarizeToolResult('read_file', result('File: hello.txt\nhello llmbridge\nsecond line\n'));
    expect(preview).toBe('Read hello.txt (28 bytes, content not shown)');
    expect(preview).not.toContain('hello llmbridge');
  });

  it('counts the files of a batch read without their contents', () => {
    const text = [
      'File: a.txt',
      'SECRET A',
      'File: b.txt',
      'SECRET B',
      'File: missing.txt',
      'Error: not found',
    ].join('\n');
    const preview = summarizeToolResult('read_files', result(text));
    expect(preview).toBe('Read 3 file(s), content not shown');
    expect(preview).not.toContain('SECRET');
  });

  it('counts matches without their content for search_file', () => {
    const preview = summarizeToolResult('search_file', result('a.txt:1: needle here\nb.txt:9: needle too\n'));
    expect(preview).toBe('2 line(s), content not shown');
    expect(preview).not.toContain('needle here');
  });

  it('summarizes a patch as per-file status lines only', () => {
    const preview = summarizeToolResult('apply_patch', result('M a.ts (+1 -1)\nA b.txt (+2 -0)\n'));
    expect(preview).toBe('Patched M a.ts (+1 -1); A b.txt (+2 -0)');
    const diff = summarizeToolResult('replace_in_file', result('--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old secret\n+new\n'));
    expect(diff).toBe('5 line(s), content not shown');
  });

  it('redacts secrets in a preview of other output', () => {
    const preview = summarizeToolResult('get_diagnostics', result('error: token=sk-abcdef1234567890abcdef'));
    expect(preview).toContain('[REDACTED]');
    expect(preview).not.toContain('sk-abcdef1234567890abcdef');
  });

  it('bounds a long preview', () => {
    const preview = summarizeToolResult('get_workspace_info', result('x'.repeat(50000)));
    expect(Buffer.byteLength(preview, 'utf8')).toBeLessThanOrEqual(900);
  });

  it('returns an empty preview for an empty result', () => {
    expect(summarizeToolResult('git_status', result(''))).toBe('');
    expect(summarizeToolResult('git_status', undefined)).toBe('');
  });
});

describe('ActivityStore — redaction at every write path', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'activity-redact-'));
    activityStore.init({ globalStorageUri: { fsPath: root } });
  });

  afterEach(() => {
    activityStore.init({});
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** Whatever is on disk right now */
  function onDisk(): string {
    return fs.readFileSync(path.join(root, 'activity.json'), 'utf8');
  }

  it('redacts an approval action and detail carrying secrets', () => {
    activityStore.approvalPending({
      id: 'approval-1',
      action: 'run a command with password=hunter2',
      detail: '`curl -H "Authorization: Bearer sk-abcdef1234567890abcdef" https://x`',
      kind: 'destructive',
      createdAt: Date.now(),
      tool: 'run_command',
    });
    const event = activityStore.list()[0];
    expect(event.title).toContain('[REDACTED]');
    expect(event.title).not.toContain('hunter2');
    expect(event.detail).toContain('[REDACTED]');
    expect(event.detail).not.toContain('sk-abcdef1234567890abcdef');
    // ... and the same after a round trip through the file
    expect(onDisk()).not.toContain('sk-abcdef1234567890abcdef');
    expect(onDisk()).not.toContain('hunter2');
  });

  it('redacts other token shapes in an approval detail', () => {
    for (const secret of ['ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'xoxb-1234567890-abcdef']) {
      activityStore.approvalPending({
        id: `approval-${secret.slice(0, 6)}`,
        action: 'make a request',
        detail: `\`${secret}\``,
        kind: 'destructive',
        createdAt: Date.now(),
      });
    }
    const disk = onDisk();
    expect(disk).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    expect(disk).not.toContain('xoxb-1234567890-abcdef');
    expect(disk).toContain('[REDACTED]');
  });

  it('redacts a tool error message that carries a token', () => {
    activityStore.toolStarted('call-1', 'http_request', { url: 'http://127.0.0.1:9/x' });
    activityStore.toolFinished('call-1', false, 'fetch failed: POST http://127.0.0.1:9/x?access_token=local_deadbeef');
    const event = activityStore.list()[0];
    expect(event.detail).toContain('[REDACTED]');
    expect(event.detail).not.toContain('local_deadbeef');
    expect(event.detail).not.toContain('access_token=local');
  });

  it('redacts a loaded event whose stored detail carries a token', () => {
    fs.writeFileSync(
      path.join(root, 'activity.json'),
      JSON.stringify({
        version: 1,
        events: [
          {
            id: 'old-1',
            ts: Date.now(),
            kind: 'tool',
            status: 'error',
            title: 'Ran command: curl sk-abcdef1234567890abcdef',
            detail: 'error: Authorization: Bearer sk-abcdef1234567890abcdef',
          },
        ],
      })
    );
    activityStore.init({ globalStorageUri: { fsPath: root } });
    const event = activityStore.list()[0];
    expect(event.title).not.toContain('sk-abcdef1234567890abcdef');
    expect(event.detail).not.toContain('sk-abcdef1234567890abcdef');
    expect(event.detail).toContain('[REDACTED]');
    // And the next write persists the redacted copy
    activityStore.toolStarted('call-x', 'git_status', {});
    expect(onDisk()).not.toContain('sk-abcdef1234567890abcdef');
    expect(activityStore.list().some((e) => e.id === 'old-1')).toBe(true);
  });

  it('caps a very long approval detail instead of persisting it whole', () => {
    activityStore.approvalPending({
      id: 'approval-long',
      action: 'run a command',
      detail: '`' + 'a'.repeat(50000) + '`',
      kind: 'destructive',
      createdAt: Date.now(),
    });
    const detail = activityStore.list()[0].detail ?? '';
    expect(Buffer.byteLength(detail, 'utf8')).toBeLessThanOrEqual(4096);
    expect(detail.length).toBeLessThan(50000);
  });
});

describe('ActivityStore', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'activity-'));
    activityStore.init({ globalStorageUri: { fsPath: root } });
  });

  afterEach(() => {
    activityStore.init({});
    fs.rmSync(root, { recursive: true, force: true });
  });

  function context() {
    return { globalStorageUri: { fsPath: root } };
  }

  it('records a tool call as running, then updates the same event', () => {
    const events: string[][] = [];
    const stop = activityStore.onDidChange(() => events.push(activityStore.list().map((e) => e.status)));

    activityStore.toolStarted('call-1', 'write_file', { path: 'a.txt' });
    let list = activityStore.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: 'call-1',
      kind: 'tool',
      status: 'running',
      tool: 'write_file',
      title: 'Wrote a.txt',
    });

    activityStore.toolFinished('call-1', true, 'Wrote a.txt (12 bytes)', 7);
    list = activityStore.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: 'call-1', status: 'ok', detail: 'Wrote a.txt (12 bytes)', durationMs: 7 });

    // Finishing an unknown id is a no-op, never a second row
    activityStore.toolFinished('nope', false, 'boom');
    expect(activityStore.list()).toHaveLength(1);
    stop.dispose();
    expect(events.length).toBeGreaterThan(0);
  });

  it('records an approval as pending, then resolved', () => {
    activityStore.approvalPending({
      id: 'approval-1',
      action: 'delete file',
      detail: '`a.txt`',
      kind: 'destructive',
      createdAt: Date.now(),
      tool: 'delete_file',
    });
    let event = activityStore.list()[0];
    expect(event).toMatchObject({ kind: 'approval', status: 'pending', tool: 'delete_file', title: 'delete file' });

    activityStore.approvalResolved('approval-1', 'denied');
    event = activityStore.list()[0];
    expect(event.status).toBe('denied');
  });

  it('persists to globalStorage and survives a re-init', () => {
    activityStore.toolStarted('call-1', 'run_command', { command: 'echo hi' });
    activityStore.toolFinished('call-1', true, 'hi', 3);
    expect(fs.existsSync(path.join(root, 'activity.json'))).toBe(true);

    activityStore.init(context());
    const list = activityStore.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: 'call-1', tool: 'run_command', status: 'ok', detail: 'hi' });
  });

  it('writes atomically, leaving no temp file behind', () => {
    activityStore.toolStarted('call-1', 'git_status', {});
    expect(fs.existsSync(path.join(root, 'activity.json'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'activity.json.tmp'))).toBe(false);
  });

  it('keeps the last 200 events only', () => {
    for (let i = 0; i < 250; i++) {
      activityStore.toolStarted(`call-${i}`, 'read_file', { path: `f${i}.txt` });
    }
    const list = activityStore.list();
    expect(list).toHaveLength(MAX_ACTIVITY_EVENTS);
    expect(list[0].id).toBe('call-50');
    expect(list[list.length - 1].id).toBe('call-249');

    activityStore.init(context());
    expect(activityStore.list()).toHaveLength(MAX_ACTIVITY_EVENTS);
  });

  it('bounds the persisted file to about 1 MB', () => {
    // Details are capped at 2 KB and the feed at 200 events, so ordinary use
    // can never grow the file past the bound.
    for (let i = 0; i < 60; i++) {
      activityStore.toolStarted(`call-${i}`, 'get_workspace_info', {});
      activityStore.toolFinished(`call-${i}`, true, 'y'.repeat(20000), 1);
    }
    expect(fs.statSync(path.join(root, 'activity.json')).size).toBeLessThanOrEqual(MAX_ACTIVITY_FILE_BYTES);

    // A file left oversized by an older (or tampered) build is trimmed on load
    const oversized = {
      version: 1,
      events: Array.from({ length: 600 }, (_unused, i) => ({
        id: `old-${i}`,
        ts: Date.now(),
        kind: 'tool',
        status: 'ok',
        title: `old event ${i}`,
        detail: 'z'.repeat(3000),
      })),
    };
    fs.writeFileSync(path.join(root, 'activity.json'), JSON.stringify(oversized));
    expect(fs.statSync(path.join(root, 'activity.json')).size).toBeGreaterThan(MAX_ACTIVITY_FILE_BYTES);

    activityStore.init(context());
    const loaded = activityStore.list();
    expect(loaded.length).toBeLessThanOrEqual(MAX_ACTIVITY_EVENTS);
    expect(loaded[loaded.length - 1].id).toBe('old-599');
    // The next write brings the file itself back under the bound
    activityStore.toolStarted('call-x', 'git_status', {});
    expect(fs.statSync(path.join(root, 'activity.json')).size).toBeLessThanOrEqual(MAX_ACTIVITY_FILE_BYTES);
  });

  it('tolerates a malformed file', () => {
    fs.writeFileSync(path.join(root, 'activity.json'), '{ not json at all');
    activityStore.init(context());
    expect(activityStore.list()).toEqual([]);

    fs.writeFileSync(path.join(root, 'activity.json'), JSON.stringify({ version: 1, events: 'nope' }));
    activityStore.init(context());
    expect(activityStore.list()).toEqual([]);

    fs.writeFileSync(
      path.join(root, 'activity.json'),
      JSON.stringify([
        { id: 'ok-1', ts: Date.now(), kind: 'tool', status: 'ok', title: 'Read a.txt' },
        { nope: true },
        { id: 'bad-status', ts: Date.now(), kind: 'tool', status: 'whatever', title: 'x' },
        null,
        'garbage',
      ])
    );
    activityStore.init(context());
    const list = activityStore.list();
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe('ok-1');
  });

  it('clear empties the memory copy and the file', () => {
    activityStore.toolStarted('call-1', 'git_status', {});
    activityStore.clear();
    expect(activityStore.list()).toEqual([]);
    expect(JSON.parse(fs.readFileSync(path.join(root, 'activity.json'), 'utf8')).events).toEqual([]);
  });

  it('works with no storage at all', () => {
    const store = new ActivityStore();
    store.init({});
    store.toolStarted('call-1', 'git_status', {});
    expect(store.list()).toHaveLength(1);
    store.toolFinished('call-1', true, 'Clean working tree', 1);
    expect(store.list()[0].status).toBe('ok');
  });
});