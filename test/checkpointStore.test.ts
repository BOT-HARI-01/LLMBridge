import { describe, expect, it, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * The checkpoint store needs the `vscode` module, which only resolves inside VS
 * Code. These tests install the same mock shim scripts/smoke-test.js uses, so
 * the real compiled store runs against an in-memory workspace.
 */
const REPO = path.resolve(__dirname, '..');
const MOCK_DIR = path.join(REPO, 'node_modules', 'vscode');

beforeAll(() => {
  fs.mkdirSync(MOCK_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(MOCK_DIR, 'package.json'),
    JSON.stringify({ name: 'vscode', version: '0.0.0-mock', main: 'index.js' }, null, 2)
  );
  fs.writeFileSync(
    path.join(MOCK_DIR, 'index.js'),
    `module.exports = require('../../test/vscodeMock.js');\n`
  );
});

afterAll(() => {
  fs.rmSync(MOCK_DIR, { recursive: true, force: true });
});

let vscode: any;
let checkpointStore: any;
let resolveWorkspacePath: any;
let MAX_CHECKPOINTS: number;
let workspaceRoot: string;
let storageRoot: string;

beforeAll(async () => {
  // Lazily imported: the shim above must exist before `vscode` can resolve.
  // `await import()` (unlike a raw require) also resolves the extensionless
  // TypeScript specifier under vitest's transform.
  vscode = await import('vscode');
  const store = await import('../src/security/checkpointStore');
  checkpointStore = store.checkpointStore;
  MAX_CHECKPOINTS = store.MAX_CHECKPOINTS;
  const resolver = await import('../src/security/pathResolver');
  resolveWorkspacePath = resolver.resolveWorkspacePath;
});

beforeEach(() => {
  workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-ws-'));
  storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-store-'));
  vscode.__resetState();
});

afterEach(() => {
  checkpointStore.setStorageRootForTesting(null);
  vscode.__state.folders = undefined;
  fs.rmSync(workspaceRoot, { recursive: true, force: true });
  fs.rmSync(storageRoot, { recursive: true, force: true });
});

/** Point the mock's workspace folders at the temp workspace */
function setFolders(entries: Array<{ root: string; name: string }>): void {
  vscode.__state.folders = entries.map((e, i) => ({ uri: vscode.Uri.file(e.root), name: e.name, index: i }));
}

function writeFile(rel: string, content: string): string {
  const abs = path.join(workspaceRoot, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  return abs;
}

function readFile(rel: string): string {
  return fs.readFileSync(path.join(workspaceRoot, rel), 'utf8');
}

function exists(rel: string): boolean {
  return fs.existsSync(path.join(workspaceRoot, rel));
}

describe('checkpointStore — capture', () => {
  it('records workspace-relative paths only, never absolute ones', async () => {
    setFolders([{ root: workspaceRoot, name: 'primary' }]);
    checkpointStore.init({ globalStorageUri: vscode.Uri.file(storageRoot) });
    writeFile('src/a.ts', 'original\n');

    const id = await checkpointStore.capture(['src/a.ts'], 'test');
    const meta = JSON.parse(
      fs.readFileSync(path.join(storageRoot, 'checkpoints', id, 'meta.json'), 'utf8')
    );
    expect(meta.files[0].relative).toBe('src/a.ts');
    expect(JSON.stringify(meta)).not.toContain(workspaceRoot);
  });

  it('copies the file content into the operation directory', async () => {
    setFolders([{ root: workspaceRoot, name: 'primary' }]);
    checkpointStore.init({ globalStorageUri: vscode.Uri.file(storageRoot) });
    const abs = writeFile('keep.txt', 'back me up\n');

    const id = await checkpointStore.capture(['keep.txt'], 'test');
    const meta = JSON.parse(
      fs.readFileSync(path.join(storageRoot, 'checkpoints', id, 'meta.json'), 'utf8')
    );
    const backup = path.join(storageRoot, 'checkpoints', id, 'files', meta.files[0].backupFile);
    expect(fs.existsSync(backup)).toBe(true);
    expect(fs.readFileSync(backup, 'utf8')).toBe('back me up\n');
    expect(abs).toContain('keep.txt');
  });

  it('records a missing file as existed: false', async () => {
    setFolders([{ root: workspaceRoot, name: 'primary' }]);
    checkpointStore.init({ globalStorageUri: vscode.Uri.file(storageRoot) });

    const id = await checkpointStore.capture(['not-there.txt'], 'test');
    const meta = JSON.parse(
      fs.readFileSync(path.join(storageRoot, 'checkpoints', id, 'meta.json'), 'utf8')
    );
    expect(meta.files[0]).toMatchObject({ relative: 'not-there.txt', existed: false });
    expect(meta.files[0].backupFile).toBeUndefined();
  });

  it('refuses to capture anything outside the workspace', async () => {
    setFolders([{ root: workspaceRoot, name: 'primary' }]);
    checkpointStore.init({ globalStorageUri: vscode.Uri.file(storageRoot) });

    for (const bad of ['../escape.txt', '/etc/passwd', 'nested/../../x']) {
      const id = await checkpointStore.capture([bad], 'bad');
      const meta = JSON.parse(
        fs.readFileSync(path.join(storageRoot, 'checkpoints', id, 'meta.json'), 'utf8')
      );
      expect(meta.files, `capture must not record ${bad}`).toHaveLength(0);
    }
  });

  it('returns an id even when storage is unavailable', async () => {
    setFolders([{ root: workspaceRoot, name: 'primary' }]);
    checkpointStore.setStorageRootForTesting(null);
    const id = await checkpointStore.capture(['anything.txt'], 'none');
    expect(typeof id).toBe('string');
    expect(id.length).toBeGreaterThan(0);
  });
});

describe('checkpointStore — list', () => {
  it('reports newest first with a file count', async () => {
    setFolders([{ root: workspaceRoot, name: 'primary' }]);
    checkpointStore.init({ globalStorageUri: vscode.Uri.file(storageRoot) });
    writeFile('a.txt', 'a\n');
    const first = await checkpointStore.capture(['a.txt'], 'first');
    const second = await checkpointStore.capture(['b.txt'], 'second');

    const list = await checkpointStore.list(20);
    expect(list[0].id).toBe(second);
    expect(list[1].id).toBe(first);
    expect(list[0].fileCount).toBe(1);
    expect(typeof list[0].timestamp).toBe('string');
  });

  it('reports unavailability clearly when storage is missing', async () => {
    checkpointStore.setStorageRootForTesting(null);
    await expect(checkpointStore.list()).rejects.toThrow(/unavailable/i);
  });
});

describe('checkpointStore — restore', () => {
  it('restores overwritten content', async () => {
    setFolders([{ root: workspaceRoot, name: 'primary' }]);
    checkpointStore.init({ globalStorageUri: vscode.Uri.file(storageRoot) });
    writeFile('f.txt', 'ORIGINAL\n');
    const id = await checkpointStore.capture(['f.txt'], 'baseline');

    writeFile('f.txt', 'MUTATED\n');
    const result = await checkpointStore.restore(id);
    expect(result.restored).toBe(1);
    expect(result.deleted).toBe(0);
    expect(readFile('f.txt')).toBe('ORIGINAL\n');
  });

  it('deletes a file recorded as not existing', async () => {
    setFolders([{ root: workspaceRoot, name: 'primary' }]);
    checkpointStore.init({ globalStorageUri: vscode.Uri.file(storageRoot) });
    const id = await checkpointStore.capture(['later.txt'], 'baseline');

    writeFile('later.txt', 'created after the checkpoint\n');
    const result = await checkpointStore.restore(id);
    expect(result.deleted).toBe(1);
    expect(exists('later.txt')).toBe(false);
  });

  it('captures the pre-restore state so the restore itself is undoable', async () => {
    setFolders([{ root: workspaceRoot, name: 'primary' }]);
    checkpointStore.init({ globalStorageUri: vscode.Uri.file(storageRoot) });
    writeFile('f.txt', 'ORIGINAL\n');
    const baseline = await checkpointStore.capture(['f.txt'], 'baseline');
    writeFile('f.txt', 'MUTATED\n');

    const before = (await checkpointStore.list(50)).length;
    await checkpointStore.restore(baseline);
    const after = await checkpointStore.list(50);
    expect(after.length).toBe(before + 1);
    expect(after.some((s: any) => s.label.startsWith('before restoring'))).toBe(true);
  });

  it('re-resolves prefixed paths into the right multi-root folder', async () => {
    const second = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-ws2-'));
    try {
      setFolders([
        { root: workspaceRoot, name: 'primary' },
        { root: second, name: 'secondary' },
      ]);
      checkpointStore.init({ globalStorageUri: vscode.Uri.file(storageRoot) });
      fs.writeFileSync(path.join(second, 'f.txt'), 'SECOND ROOT\n');

      const id = await checkpointStore.capture(['secondary/f.txt'], 'multiroot');
      fs.writeFileSync(path.join(second, 'f.txt'), 'CHANGED\n');

      await checkpointStore.restore(id);
      expect(fs.readFileSync(path.join(second, 'f.txt'), 'utf8')).toBe('SECOND ROOT\n');
    } finally {
      fs.rmSync(second, { recursive: true, force: true });
    }
  });

  it('reports an entry with no backup as unrestorable', async () => {
    setFolders([{ root: workspaceRoot, name: 'primary' }]);
    checkpointStore.init({ globalStorageUri: vscode.Uri.file(storageRoot) });
    writeFile('f.txt', 'A\n');
    const id = await checkpointStore.capture(['f.txt'], 'no-backup');

    // Simulate a file that existed but was over the 5 MB cap at capture time
    const metaPath = path.join(storageRoot, 'checkpoints', id, 'meta.json');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    meta.files[0].existed = true;
    delete meta.files[0].backupFile;
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));

    writeFile('f.txt', 'B\n');
    const result = await checkpointStore.restore(id);
    expect(result.unrestorable).toEqual(['f.txt']);
    expect(result.restored).toBe(0);
    // The file is left untouched rather than silently "restored"
    expect(readFile('f.txt')).toBe('B\n');
  });

  it('rejects an unknown id', async () => {
    setFolders([{ root: workspaceRoot, name: 'primary' }]);
    checkpointStore.init({ globalStorageUri: vscode.Uri.file(storageRoot) });
    await expect(checkpointStore.restore('no-such-id')).rejects.toThrow(/not found/i);
  });

  it('reports unavailability clearly when storage is missing', async () => {
    checkpointStore.setStorageRootForTesting(null);
    await expect(checkpointStore.restore('x')).rejects.toThrow(/unavailable/i);
  });
});

describe('checkpointStore — retention protects the checkpoint being restored', () => {
  it('restores the oldest checkpoint at the cap without pruning it', async () => {
    setFolders([{ root: workspaceRoot, name: 'primary' }]);
    checkpointStore.init({ globalStorageUri: vscode.Uri.file(storageRoot) });
    writeFile('f.txt', 'ORIGINAL\n');

    const target = await checkpointStore.capture(['f.txt'], 'the one we restore');
    // Fill to exactly the cap, so the restore's own pre-restore capture pushes
    // the store one over — the moment prune() would evict the oldest.
    for (let i = 0; i < MAX_CHECKPOINTS - 1; i++) {
      writeFile('f.txt', `filler ${i}\n`);
      await checkpointStore.capture(['f.txt'], `filler ${i}`);
    }
    const atCap = await checkpointStore.list(50);
    expect(atCap).toHaveLength(MAX_CHECKPOINTS);
    expect(atCap[atCap.length - 1].id).toBe(target);

    writeFile('f.txt', 'MUTATED\n');
    const result = await checkpointStore.restore(target);
    expect(result.unrestorable).toEqual([]);
    expect(readFile('f.txt')).toBe('ORIGINAL\n');

    const after = await checkpointStore.list(50);
    // The protected checkpoint survived, and the cap is still enforced exactly
    expect(after.some((s: any) => s.id === target)).toBe(true);
    expect(after).toHaveLength(MAX_CHECKPOINTS);
  });
});

/**
 * The resolver is shared by every tool, so a dangling-symlink hole here is an
 * extension-wide hole. These pin the central behavior.
 */
describe('resolveWorkspacePath — dangling symlinks', () => {
  let outside: string;

  beforeAll(() => {
    outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-out-'));
  });

  afterAll(() => {
    fs.rmSync(outside, { recursive: true, force: true });
  });

  /** Try to make a symlink; resolve false where the platform forbids it */
  function trySymlink(target: string, link: string): boolean {
    try {
      fs.symlinkSync(target, link);
      return true;
    } catch {
      return false;
    }
  }

  const expectRefused = async (p: string) => {
    await expect(resolveWorkspacePath(p)).rejects.toThrow(/symlink with a missing target/);
  };

  it('refuses a dangling symlink at the target itself', async () => {
    setFolders([{ root: workspaceRoot, name: 'primary' }]);
    const target = path.join(outside, 'not-created-yet.txt');
    if (!trySymlink(target, path.join(workspaceRoot, 'dangling.txt'))) return;
    await expectRefused('dangling.txt');
    expect(fs.existsSync(target)).toBe(false);
  });

  it('refuses a dangling symlink one directory below the target', async () => {
    setFolders([{ root: workspaceRoot, name: 'primary' }]);
    if (!trySymlink(path.join(outside, 'missing-dir'), path.join(workspaceRoot, 'dangling-dir'))) return;
    await expectRefused('dangling-dir/new.txt');
  });

  it('refuses a dangling symlink when mustExist is set', async () => {
    setFolders([{ root: workspaceRoot, name: 'primary' }]);
    if (!trySymlink(path.join(outside, 'nope.txt'), path.join(workspaceRoot, 'dangling2.txt'))) return;
    await expect(resolveWorkspacePath('dangling2.txt', { mustExist: true })).rejects.toThrow(
      /symlink with a missing target/
    );
  });

  it('still resolves a valid symlink to an existing in-workspace file', async () => {
    setFolders([{ root: workspaceRoot, name: 'primary' }]);
    writeFile('real.txt', 'real\n');
    if (!trySymlink(path.join(workspaceRoot, 'real.txt'), path.join(workspaceRoot, 'good.txt'))) return;
    const resolved = await resolveWorkspacePath('good.txt', { mustExist: true });
    expect(resolved.absolute).toBe(path.join(workspaceRoot, 'real.txt'));
    expect(resolved.relative).toBe('real.txt');
  });

  it('still refuses a symlink to an existing file outside the workspace', async () => {
    setFolders([{ root: workspaceRoot, name: 'primary' }]);
    const target = path.join(outside, 'existing.txt');
    fs.writeFileSync(target, 'outside\n');
    if (!trySymlink(target, path.join(workspaceRoot, 'escape.txt'))) return;
    await expect(resolveWorkspacePath('escape.txt')).rejects.toThrow(/escapes the workspace/);
  });

  it('leaves ordinary paths, traversal and absolute paths untouched', async () => {
    setFolders([{ root: workspaceRoot, name: 'primary' }]);
    writeFile('plain.txt', 'plain\n');
    expect((await resolveWorkspacePath('plain.txt')).relative).toBe('plain.txt');
    await expect(resolveWorkspacePath('brand-new.txt')).resolves.toBeTruthy();
    await expect(resolveWorkspacePath('brand-new.txt', { mustExist: true })).rejects.toThrow(/does not exist/);
    await expect(resolveWorkspacePath('../x')).rejects.toThrow(/traversal/);
    await expect(resolveWorkspacePath('/etc/passwd')).rejects.toThrow(/Absolute paths/);
  });
});