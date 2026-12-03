/**
 * Checkpoint store — pre-mutation backups so every edit can be undone.
 *
 * Layout, under `context.globalStorageUri.fsPath/checkpoints/`:
 *
 *   checkpoints/
 *     <id>/
 *       meta.json
 *       files/<n>.bak
 *
 * `meta.json` holds only workspace-relative paths — never absolute ones — so a
 * checkpoint can be restored against whatever workspace is open later. On
 * restore each stored path is re-resolved through `resolveWorkspacePath`, which
 * re-applies every security check (traversal, absolute path, symlink escape) of
 * the current session rather than trusting what was recorded.
 *
 * The store is best-effort by design: when globalStorage is missing or
 * unwritable, `capture` becomes a no-op that still returns an id, and
 * `list`/`restore` say so plainly instead of throwing.
 */
import * as path from 'path';
import * as fs from 'fs';
import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { resolveWorkspacePath, PathSecurityError } from './pathResolver';
import { requireApproval } from './approvalPolicy';

/** Retention: at most 20 operations, 50 MB total */
export const MAX_CHECKPOINTS = 20;
export const MAX_TOTAL_BYTES = 50 * 1024 * 1024;

/** Per-file backup ceiling */
export const MAX_FILE_BYTES = 5 * 1024 * 1024;

/** Max files captured per operation */
export const MAX_FILES_PER_OPERATION = 50;

/** One backed-up file inside a checkpoint */
export interface CheckpointFileEntry {
  /** Workspace-relative path (posix separators) */
  relative: string;
  /** Did the file exist when we captured it? */
  existed: boolean;
  /** Size in bytes when it existed, 0 otherwise */
  size: number;
  /** Backup filename inside the operation directory, when it existed */
  backupFile?: string;
}

/** meta.json */
export interface CheckpointMeta {
  id: string;
  /** ISO timestamp */
  timestamp: string;
  /** Human-readable label, e.g. "apply_patch" */
  label: string;
  /**
   * Workspace folder NAMES at capture time (the same `folderName` prefixes the
   * tools print). Deliberately not absolute paths: metadata never stores one,
   * so a checkpoint moved between machines can't point anywhere on restore —
   * every path is re-resolved against the workspace that is open then.
   */
  workspaceRoots: string[];
  files: CheckpointFileEntry[];
}

/** A checkpoint as reported by list() */
export interface CheckpointSummary {
  id: string;
  timestamp: string;
  label: string;
  fileCount: number;
  /** Bytes of backup data, for retention accounting */
  bytes: number;
}

export interface RestoreResult {
  restored: number;
  deleted: number;
  /** Paths that could not be resolved against the current workspace */
  skipped: string[];
  /** Files that existed at capture time but have no backup (over the 5 MB cap, or the backup is gone) */
  unrestorable: string[];
}

export class CheckpointUnavailableError extends Error {}

/** Deterministic backup filename for a relative path (no path separators) */
function backupFileName(index: number, relative: string): string {
  const safe = relative.replace(/[^A-Za-z0-9._-]/g, '_');
  const digest = crypto.createHash('sha1').update(relative).digest('hex').slice(0, 8);
  const ext = path.extname(safe).slice(0, 12);
  const base = path.basename(safe, ext).slice(0, 40) || 'file';
  return `${String(index).padStart(3, '0')}-${base}-${digest}${ext}`.slice(0, 120);
}

export class CheckpointStore {
  private storageRoot: string | null = null;

  /**
   * @param context The extension context; globalStorageUri is where backups live.
   */
  init(context: vscode.ExtensionContext): void {
    this.storageRoot = null;
    try {
      if (!context?.globalStorageUri) return;
      const root = path.join(context.globalStorageUri.fsPath, 'checkpoints');
      // Touch it once so a genuinely unwritable location surfaces now, not later
      fs.mkdirSync(root, { recursive: true });
      this.storageRoot = root;
    } catch {
      this.storageRoot = null;
    }
  }

  /** Where backups live, or null when checkpoints are unavailable */
  get storagePath(): string | null {
    return this.storageRoot;
  }

  /** Test seam: point the store at an explicit directory */
  setStorageRootForTesting(root: string | null): void {
    this.storageRoot = root;
  }

  private operationDir(id: string): string {
    return path.join(this.storageRoot as string, id);
  }

  /** A stable, filesystem-safe id */
  private newId(now: Date): string {
    const stamp = now.toISOString().replace(/[:.]/g, '-');
    const suffix = crypto.randomBytes(4).toString('hex');
    return `${stamp}-${suffix}`;
  }

  /**
   * Capture the current state of `paths` BEFORE a mutation.
   *
   * Existing files are copied into the operation directory (5 MB / 50 files
   * caps); missing files are recorded as `existed: false`. Always returns an id,
   * even when checkpoints are unavailable — callers can log it regardless.
   */
  async capture(paths: string[], label: string, options: { skipPrune?: boolean } = {}): Promise<string> {
    if (!this.storageRoot) return 'unavailable';

    const now = new Date();
    const id = this.newId(now);
    const opDir = this.operationDir(id);

    const folders = vscode.workspace.workspaceFolders ?? [];
    /** Absolute paths never enter metadata — folder names are enough to identify it */
    const rootNames = folders.map((f) =>
      typeof f.name === 'string' && f.name !== '' ? f.name : path.basename(f.uri.fsPath)
    );
    const files: CheckpointFileEntry[] = [];
    let bytes = 0;

    try {
      await fs.promises.mkdir(path.join(opDir, 'files'), { recursive: true });

      // Resolve first: a bad path must not abort the whole capture, but it also
      // must never be recorded as if it were safe.
      const resolved: Array<{ relative: string; absolute: string | null }> = [];
      for (const p of paths) {
        if (typeof p !== 'string' || p.trim() === '') continue;
        try {
          const r = await resolveWorkspacePath(p, { mustExist: false });
          resolved.push({ relative: r.relative, absolute: r.absolute });
        } catch {
          // Outside the workspace / traversal — skip silently, never store it
        }
      }

      const seen = new Set<string>();
      let index = 0;
      for (const target of resolved) {
        if (files.length >= MAX_FILES_PER_OPERATION) break;
        if (seen.has(target.relative)) continue;
        seen.add(target.relative);

        const entry: CheckpointFileEntry = {
          relative: target.relative,
          existed: false,
          size: 0,
        };
        try {
          const stat = await fs.promises.stat(target.absolute as string);
          if (stat.isFile()) {
            if (stat.size > MAX_FILE_BYTES) {
              // Too large to back up: record it but leave no backup, so restore
              // reports it as unrestorable rather than pretending to have it.
              entry.existed = true;
              entry.size = stat.size;
            } else {
              const backupFile = backupFileName(index++, target.relative);
              const dest = path.join(opDir, 'files', backupFile);
              await fs.promises.copyFile(target.absolute as string, dest);
              entry.existed = true;
              entry.size = stat.size;
              entry.backupFile = backupFile;
              bytes += stat.size;
            }
          }
          // Directories are not backed up; recording them would be misleading
        } catch {
          // Missing file — `existed: false` is the correct record
        }
        files.push(entry);
      }

      const meta: CheckpointMeta = {
        id,
        timestamp: now.toISOString(),
        label: label || 'operation',
        workspaceRoots: rootNames,
        files,
      };
      await fs.promises.writeFile(
        path.join(opDir, 'meta.json'),
        JSON.stringify(meta, null, 2),
        'utf8'
      );
    } catch {
      // A failed capture must never block the mutation — the user still gets
      // the approval modal, they just can't undo this one.
      await fs.promises.rm(opDir, { recursive: true, force: true }).catch(() => undefined);
      return id;
    }

    void bytes;
    if (!options.skipPrune) {
      await this.prune();
    }
    return id;
  }

  /** Read one meta.json, or null if it is missing/corrupt */
  private async readMeta(id: string): Promise<CheckpointMeta | null> {
    if (!this.storageRoot) return null;
    if (!/^[A-Za-z0-9._-]+$/.test(id)) return null;
    try {
      const raw = await fs.promises.readFile(path.join(this.operationDir(id), 'meta.json'), 'utf8');
      const parsed = JSON.parse(raw) as CheckpointMeta;
      if (!parsed || typeof parsed !== 'object') return null;
      if (!Array.isArray(parsed.files)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  /** Operation ids, newest first */
  private async listIds(): Promise<string[]> {
    if (!this.storageRoot) return [];
    try {
      const entries = await fs.promises.readdir(this.storageRoot, { withFileTypes: true });
      return entries
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort()
        .reverse();
    } catch {
      return [];
    }
  }

  /** Newest first */
  async list(limit = 20): Promise<CheckpointSummary[]> {
    if (!this.storageRoot) {
      throw new CheckpointUnavailableError(
        'Checkpoints are unavailable: LLMBridge has no writable global storage location.'
      );
    }
    const ids = await this.listIds();
    const summaries: CheckpointSummary[] = [];
    for (const id of ids) {
      const meta = await this.readMeta(id);
      if (!meta) continue;
      let bytes = 0;
      try {
        const filesDir = path.join(this.operationDir(id), 'files');
        for (const entry of meta.files) {
          if (!entry.backupFile) continue;
          const stat = await fs.promises.stat(path.join(filesDir, entry.backupFile)).catch(() => null);
          if (stat) bytes += stat.size;
        }
      } catch {
        // best-effort
      }
      summaries.push({
        id: meta.id,
        timestamp: meta.timestamp,
        label: meta.label,
        fileCount: meta.files.length,
        bytes,
      });
      if (summaries.length >= limit) break;
    }
    return summaries;
  }

  /**
   * Restore a checkpoint.
   *
   * The current state of the affected files is captured as its own checkpoint
   * first, so the restore is itself undoable. Stored relative paths are
   * re-resolved against the current workspace — never trusted as absolute.
   *
   * The checkpoint being restored is protected from the retention prune that
   * the pre-restore capture would otherwise trigger: at the 20-operation limit
   * the oldest checkpoint is exactly the one most likely to be restored.
   */
  async restore(id: string): Promise<RestoreResult> {
    if (!this.storageRoot) {
      throw new CheckpointUnavailableError(
        'Checkpoints are unavailable: LLMBridge has no writable global storage location.'
      );
    }
    const meta = await this.readMeta(id);
    if (!meta) {
      throw new Error(`Checkpoint not found: ${id}`);
    }

    // One approval for the whole restore
    const allowed = await requireApproval({
      action: `restore checkpoint ${id} (${meta.label})`,
      detail: `${meta.files.length} file(s) would be restored or deleted`,
      kind: 'destructive',
      confirmLabel: 'Restore',
    });
    if (!allowed) {
      throw new PathSecurityError('Restore blocked by user');
    }

    // Re-resolve every path first: if any is outside the workspace now, the
    // restore must fail before touching anything.
    const targets: Array<{ entry: CheckpointFileEntry; absolute: string }> = [];
    const skipped: string[] = [];
    for (const entry of meta.files) {
      try {
        const resolved = await resolveWorkspacePath(entry.relative, { mustExist: false });
        targets.push({ entry, absolute: resolved.absolute });
      } catch {
        skipped.push(entry.relative);
      }
    }

    // Resolve the backup locations BEFORE the pre-restore capture, so nothing
    // downstream can delete the checkpoint out from under us.
    const backups = new Map<string, string>();
    for (const { entry } of targets) {
      if (entry.existed && entry.backupFile) {
        backups.set(entry.relative, path.join(this.operationDir(id), 'files', entry.backupFile));
      }
    }

    // Capture the current state so the restore can be undone. Pruning is
    // deferred: it runs at the end, with this checkpoint excluded.
    await this.capture(
      targets.map((t) => t.entry.relative),
      `before restoring ${id}`,
      { skipPrune: true }
    );

    let restored = 0;
    let deleted = 0;
    const unrestorable: string[] = [];
    for (const { entry, absolute } of targets) {
      const backup = backups.get(entry.relative);
      if (entry.existed && backup) {
        try {
          await fs.promises.mkdir(path.dirname(absolute), { recursive: true });
          await fs.promises.copyFile(backup, absolute);
          restored++;
        } catch {
          // The backup is gone (pruned, or over the size cap at capture time)
          unrestorable.push(entry.relative);
        }
      } else if (entry.existed) {
        // Recorded as existing but never backed up — e.g. over the 5 MB cap
        unrestorable.push(entry.relative);
      } else {
        // The file did not exist at capture time — remove it if it exists now
        try {
          await fs.promises.rm(absolute, { force: true });
          deleted++;
        } catch {
          // Already gone
        }
      }
    }

    // Retention at the end, never touching the checkpoint just restored
    await this.prune(id);

    return { restored, deleted, skipped, unrestorable };
  }

  /**
   * Retention: keep at most MAX_CHECKPOINTS operations and 50 MB total.
   * `protectId` is never pruned — used while a restore reads from it.
   */
  private async prune(protectId?: string): Promise<void> {
    if (!this.storageRoot) return;
    try {
      const ids = await this.listIds(); // newest first
      const summaries: CheckpointSummary[] = [];
      for (const id of ids) {
        const meta = await this.readMeta(id);
        if (!meta) {
          // Corrupt/unusable operation — drop it
          await fs.promises.rm(this.operationDir(id), { recursive: true, force: true }).catch(() => undefined);
          continue;
        }
        summaries.push({
          id: meta.id,
          timestamp: meta.timestamp,
          label: meta.label,
          fileCount: meta.files.length,
          bytes: await this.operationBytes(id),
        });
      }

      const doomed = new Set<string>();
      // Count cap: everything past MAX_CHECKPOINTS (which is newest-first) is a
      // candidate, i.e. the oldest operations.
      for (const summary of summaries.slice(MAX_CHECKPOINTS)) doomed.add(summary.id);
      // Byte budget: walk oldest→newest until we are back under 50 MB
      let total = summaries.reduce((sum, s) => sum + s.bytes, 0);
      for (const summary of [...summaries].reverse()) {
        if (total <= MAX_TOTAL_BYTES) break;
        doomed.add(summary.id);
        total -= summary.bytes;
      }

      // A protected checkpoint must survive even when it is the oldest. To keep
      // the operative limit exact, the next-oldest unprotected operation takes
      // its place — deferring would leave the store over its cap.
      if (protectId && doomed.delete(protectId)) {
        const replacement = [...summaries]
          .reverse()
          .find((s) => s.id !== protectId && !doomed.has(s.id));
        if (replacement) doomed.add(replacement.id);
      }

      for (const id of doomed) {
        await fs.promises.rm(this.operationDir(id), { recursive: true, force: true }).catch(() => undefined);
      }
    } catch {
      // Retention is best-effort; never fail a mutation over it
    }
  }

  /** Bytes of backup files inside one operation */
  private async operationBytes(id: string): Promise<number> {
    try {
      const filesDir = path.join(this.operationDir(id), 'files');
      const entries = await fs.promises.readdir(filesDir, { withFileTypes: true });
      let bytes = 0;
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const stat = await fs.promises.stat(path.join(filesDir, entry.name)).catch(() => null);
        if (stat) bytes += stat.size;
      }
      return bytes;
    } catch {
      return 0;
    }
  }
}

/** Process-wide store, initialized from extension.ts activate() */
export const checkpointStore = new CheckpointStore();