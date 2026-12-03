/**
 * Safe editing tools + checkpoint management.
 *
 * Every mutation here follows the same shape:
 *   1. resolve and confine both sides (workspace-relative only)
 *   2. validate the WHOLE operation in memory — nothing is written on any error
 *   3. sensitive-path approval, then destructive approval
 *   4. `checkpointStore.capture(...)` BEFORE the first write
 *   5. apply, and report what changed
 *
 * The checkpoint is what makes the trust model work: the agent can edit, and the
 * user can always put the file back with `restore_checkpoint`.
 */
import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { ToolDefinition } from './types';
import { isSensitivePath } from '../security/sensitivePathDetector';
import { resolveWorkspacePath, PathSecurityError } from '../security/pathResolver';
import { equalsIgnoreCase } from '../security/pathCompare';
import { boundAndRedact } from '../security/outputRedactor';
import { requireApproval } from '../security/approvalPolicy';
import { checkpointStore, CheckpointUnavailableError } from '../security/checkpointStore';
import { clampInt, replacementDiff } from './format';
import {
  parsePatch,
  applyParsedPatch,
  summarizeFileResult,
  FilePatchResult,
} from './patch';
import { confirmSensitiveRead } from './files';

/** Output ceiling for a patch's diff section (100 KB) */
const MAX_DIFF_OUTPUT = 100 * 1024;

/** One file a patch touches, resolved against the current workspace */
interface ResolvedPatchFile {
  /** Workspace-relative label used in output and metadata */
  relative: string;
  absolute: string;
  operation: 'modify' | 'create' | 'delete';
}

/** Reject a path that is not inside the workspace (or is a traversal attempt) */
async function resolveConfined(inputPath: unknown, what: string): Promise<{ relative: string; absolute: string }> {
  if (typeof inputPath !== 'string' || inputPath.trim() === '') {
    throw new Error(`${what} is required`);
  }
  const resolved = await resolveWorkspacePath(inputPath, { mustExist: false });
  return { relative: resolved.relative, absolute: resolved.absolute };
}

/** One destructive approval for a multi-file operation */
async function confirmOperation(action: string, detail: string): Promise<void> {
  const allowed = await requireApproval({ action, detail, kind: 'destructive' });
  if (!allowed) {
    throw new PathSecurityError('Operation blocked by user');
  }
}

/**
 * A real unified diff for a literal replacement.
 *
 * The changed region is a single contiguous block — everything before the first
 * differing line and after the last differing line is unchanged — so this emits
 * proper `@@ -a,b +c,d @@` hunks with ` `/`-`/`+` body lines and 3 lines of
 * context. The result parses with `parsePatch` and reproduces `after` from
 * `before`, which the unit tests assert directly.
 *
 * Exported for those tests.
 */
/** Cap a block of output, with an explicit note when it was cut */
function capText(text: string, maxBytes: number, label: string): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const sliced = Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8');
  return `${sliced}\n... [TRUNCATED at ${maxBytes} bytes — ${label} was cut short]`;
}

/** Is `target` a directory? */
async function isDirectory(target: string): Promise<boolean> {
  const stat = await fs.promises.stat(target).catch(() => null);
  return stat ? stat.isDirectory() : false;
}

/**
 * Are two absolute paths the same file?
 * Case-insensitive on Windows, where `SRC/x.ts` and `src/x.ts` are one path —
 * a case-sensitive `===` would happily "move" a file onto itself.
 */
function isSameFile(a: string, b: string): boolean {
  return equalsIgnoreCase(a, b);
}

export const editingTools: ToolDefinition[] = [
  {
    name: 'apply_patch',
    definition: {
      name: 'apply_patch',
      description: 'Apply a unified diff (text file patches only) across one or more files. Validates every hunk in memory first — a mismatch writes nothing. Supports modify, create (--- /dev/null) and delete (+++ /dev/null). Checkpoints before writing.',
      inputSchema: {
        type: 'object',
        properties: {
          patch: { type: 'string', description: 'Unified diff text with ---/+++ headers and @@ hunks' },
          dryRun: { type: 'boolean', description: 'Validate and preview without writing (default false)', default: false },
        },
        required: ['patch'],
      },
    },
    handler: async (args: any) => {
      const patch = args?.patch;
      if (typeof patch !== 'string' || patch.trim() === '') throw new Error('patch is required');
      const dryRun = args?.dryRun === true;

      // ---- 1. Parse (pure, no I/O) ----
      const parsed = parsePatch(patch);
      if (!parsed.ok) throw new Error(parsed.error);

      // ---- 2. Resolve + confine every path against the CURRENT workspace ----
      const files: ResolvedPatchFile[] = [];
      for (const file of parsed.files) {
        const { relative, absolute } = await resolveConfined(file.rawPath, 'patch path');
        if (files.some((f) => f.absolute === absolute)) {
          throw new Error(`patch touches \`${relative}\` more than once`);
        }
        files.push({ relative, absolute, operation: file.operation });
      }
      /** parsed patch path → resolved target (paths agree 1:1 with parsed.files) */
      const byPatchPath = new Map<string, ResolvedPatchFile>();
      parsed.files.forEach((file, i) => byPatchPath.set(file.rawPath, files[i]));

      // ---- 3. Sensitive-read approval, once for the whole patch ----
      const sensitive = files.filter((f) => isSensitivePath(f.relative)).map((f) => f.relative);
      if (sensitive.length > 0) {
        const shown = sensitive.slice(0, 5).join(', ');
        const more = sensitive.length > 5 ? `, … (+${sensitive.length - 5} more)` : '';
        const allowed = await requireApproval({
          action: `read ${sensitive.length} sensitive file${sensitive.length === 1 ? '' : 's'} to apply a patch`,
          detail: shown + more,
          kind: 'read',
        });
        if (!allowed) throw new PathSecurityError('Access blocked by user');
      }

      // ---- 4. Read current contents and validate in memory ----
      const contents = new Map<string, string | null>();
      for (const file of parsed.files) {
        const target = byPatchPath.get(file.rawPath)!;
        if (file.operation === 'create') {
          // A create patch must target a path that does not exist. Checking the
          // filesystem here (not just trusting `null`) is what keeps the create
          // semantics honest — otherwise the applier would see "no existing
          // file" and silently overwrite whatever is already there.
          const existing = await fs.promises.stat(target.absolute).catch(() => null);
          if (existing) {
            throw new Error(
              `cannot create \`${target.relative}\`: file already exists (use a modify patch to change it)`
            );
          }
          contents.set(file.rawPath, null);
          continue;
        }
        const stat = await fs.promises.stat(target.absolute).catch(() => null);
        if (!stat || !stat.isFile()) {
          throw new Error(`cannot ${file.operation} \`${target.relative}\`: file does not exist`);
        }
        let text: string;
        try {
          text = await fs.promises.readFile(target.absolute, 'utf8');
        } catch {
          throw new Error(`cannot ${file.operation} \`${target.relative}\`: not a readable text file`);
        }
        contents.set(file.rawPath, text);
      }

      const applied = applyParsedPatch(parsed, contents);
      if (!applied.ok) throw new Error(applied.error);

      // Computed once: both the dry-run preview and the real result use them
      const summaries = applied.results.map((r) =>
        summarizeFileResult({
          ...r,
          path: byPatchPath.get(r.path)?.relative ?? r.path,
        })
      );
      const diff = applied.results.map((r) => r.diff).join('\n');

      if (dryRun) {
        const text = [
          '(dry run — nothing was written)',
          ...summaries,
          '',
          capText(diff, MAX_DIFF_OUTPUT, 'diff'),
        ].join('\n');
        return { content: [{ type: 'text', text }] };
      }

      // ---- 5. One destructive approval for the whole patch ----
      await confirmOperation('apply a patch', `\`${summaries.join(', ')}\``);

      // ---- 6. Checkpoint BEFORE writing ----
      await checkpointStore.capture(files.map((f) => f.relative), 'apply_patch');

      // ---- 7. Apply ----
      for (const result of applied.results) {
        const target = byPatchPath.get(result.path);
        if (!target) continue;
        if (result.operation === 'delete') {
          await fs.promises.rm(target.absolute, { force: true });
        } else if (result.content !== null) {
          await fs.promises.mkdir(path.dirname(target.absolute), { recursive: true });
          await fs.promises.writeFile(target.absolute, result.content, 'utf8');
        }
      }

      const text = [
        ...summaries,
        '',
        capText(diff, MAX_DIFF_OUTPUT, 'diff'),
      ].join('\n');
      return { content: [{ type: 'text', text }] };
    },
  },
  {
    name: 'replace_in_file',
    definition: {
      name: 'replace_in_file',
      description: 'Literal (non-regex) text replacement in a workspace file. Fails unless the number of occurrences matches expectedReplacements, so a stale edit can never partially apply. Checkpoints before writing.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative file path' },
          oldText: { type: 'string', description: 'Exact text to find (literal, not a regex)' },
          newText: { type: 'string', description: 'Replacement text' },
          expectedReplacements: { type: 'integer', description: 'Expected occurrence count (default 1)', default: 1 },
          dryRun: { type: 'boolean', description: 'Preview the diff without writing (default false)', default: false },
        },
        required: ['path', 'oldText', 'newText'],
      },
    },
    handler: async (args: any) => {
      const oldText = args?.oldText;
      const newText = args?.newText;
      if (typeof oldText !== 'string' || oldText === '') throw new Error('oldText is required and must not be empty');
      if (typeof newText !== 'string') throw new Error('newText is required');
      const expected = clampInt(args?.expectedReplacements, 1, Number.MAX_SAFE_INTEGER, 1);
      const dryRun = args?.dryRun === true;

      const { relative, absolute } = await resolveConfined(args?.path, 'path');

      // Sensitive-read approval before reading the file
      await confirmSensitiveRead(absolute);

      let content: string;
      try {
        content = await fs.promises.readFile(absolute, 'utf8');
      } catch {
        throw new Error(`Cannot read \`${relative}\`: file does not exist or is not a text file`);
      }

      // Count occurrences first — a mismatch writes nothing
      let occurrences = 0;
      let cursor = content.indexOf(oldText);
      while (cursor !== -1) {
        occurrences++;
        cursor = content.indexOf(oldText, cursor + oldText.length);
      }
      if (occurrences === 0) {
        throw new Error(`No occurrence of the search text in \`${relative}\` (expected ${expected})`);
      }
      if (occurrences !== expected) {
        throw new Error(
          `Expected ${expected} occurrence(s) of the search text in \`${relative}\` but found ${occurrences} — nothing was written`
        );
      }

      const updated = content.split(oldText).join(newText);

      if (dryRun) {
        return {
          content: [{
            type: 'text',
            text: `(dry run — nothing was written)\nM ${relative} (+${newText === '' ? 0 : 1} -${oldText === '' ? 0 : 1})\n\n${replacementDiff(relative, content, updated)}`,
          }],
        };
      }

      await confirmOperation(`replace text in \`${relative}\``, `\`${occurrences} replacement(s)\``);
      await checkpointStore.capture([relative], 'replace_in_file');
      await fs.promises.writeFile(absolute, updated, 'utf8');

      return {
        content: [{
          type: 'text',
          text: `Replaced ${occurrences} occurrence(s) in ${relative}\n\n${replacementDiff(relative, content, updated)}`,
        }],
      };
    },
  },
  {
    name: 'move_file',
    definition: {
      name: 'move_file',
      description: 'Move/rename a file within the workspace (files only, not directories). Captures both source and destination so the move can be undone.',
      inputSchema: {
        type: 'object',
        properties: {
          from: { type: 'string', description: 'Workspace-relative source path' },
          to: { type: 'string', description: 'Workspace-relative destination path' },
          overwrite: { type: 'boolean', description: 'Overwrite an existing destination (default false)', default: false },
        },
        required: ['from', 'to'],
      },
    },
    handler: async (args: any) => {
      const overwrite = args?.overwrite === true;
      const source = await resolveConfined(args?.from, 'from');
      const destination = await resolveConfined(args?.to, 'to');

      const fromStat = await fs.promises.stat(source.absolute).catch(() => null);
      if (!fromStat) throw new Error(`Source does not exist: ${source.relative}`);
      if (fromStat.isDirectory()) {
        throw new Error(`\`${source.relative}\` is a directory — move_file handles files only`);
      }
      if (await isDirectory(destination.absolute)) {
        throw new Error(`\`${destination.relative}\` is an existing directory — refusing to overwrite it`);
      }

      const destExists = (await fs.promises.stat(destination.absolute).catch(() => null)) !== null;
      if (destExists && !overwrite) {
        throw new Error(`Destination already exists: ${destination.relative} (pass overwrite: true to replace it)`);
      }
      if (isSameFile(source.absolute, destination.absolute)) {
        throw new Error('Source and destination are the same file');
      }

      // Sensitive source needs a read approval; a sensitive destination needs a write one
      await confirmSensitiveRead(source.absolute);
      if (isSensitivePath(destination.relative)) {
        const allowed = await requireApproval({
          action: 'overwrite a sensitive file',
          detail: `\`${destination.relative}\``,
          kind: 'destructive',
        });
        if (!allowed) throw new PathSecurityError('Access blocked by user');
      }

      await confirmOperation(
        `move \`${source.relative}\` to \`${destination.relative}\``,
        destExists ? 'replacing the existing destination' : 'new destination'
      );

      // Both sides are captured, so an overwrite or a partial move can be undone
      await checkpointStore.capture([source.relative, destination.relative], 'move_file');

      try {
        // rename() needs the destination's parent to exist
        await fs.promises.mkdir(path.dirname(destination.absolute), { recursive: true });
        await fs.promises.rename(source.absolute, destination.absolute);
      } catch (err: any) {
        // Cross-device move (EXDEV): copy then unlink
        if (err && (err.code === 'EXDEV' || err.code === 'EPERM')) {
          await fs.promises.mkdir(path.dirname(destination.absolute), { recursive: true });
          await fs.promises.copyFile(source.absolute, destination.absolute);
          await fs.promises.rm(source.absolute, { force: true });
        } else {
          throw err;
        }
      }

      return {
        content: [{
          type: 'text',
          text: `Moved ${source.relative} → ${destination.relative}${destExists ? ' (overwrote the existing destination)' : ''}`,
        }],
      };
    },
  },
  {
    name: 'copy_file',
    definition: {
      name: 'copy_file',
      description: 'Copy a file within the workspace (files only, not directories). Captures the destination first so the copy can be undone.',
      inputSchema: {
        type: 'object',
        properties: {
          from: { type: 'string', description: 'Workspace-relative source path' },
          to: { type: 'string', description: 'Workspace-relative destination path' },
          overwrite: { type: 'boolean', description: 'Overwrite an existing destination (default false)', default: false },
        },
        required: ['from', 'to'],
      },
    },
    handler: async (args: any) => {
      const overwrite = args?.overwrite === true;
      const source = await resolveConfined(args?.from, 'from');
      const destination = await resolveConfined(args?.to, 'to');

      const fromStat = await fs.promises.stat(source.absolute).catch(() => null);
      if (!fromStat) throw new Error(`Source does not exist: ${source.relative}`);
      if (fromStat.isDirectory()) {
        throw new Error(`\`${source.relative}\` is a directory — copy_file handles files only`);
      }
      if (await isDirectory(destination.absolute)) {
        throw new Error(`\`${destination.relative}\` is an existing directory — refusing to overwrite it`);
      }

      const destExists = (await fs.promises.stat(destination.absolute).catch(() => null)) !== null;
      if (destExists && !overwrite) {
        throw new Error(`Destination already exists: ${destination.relative} (pass overwrite: true to replace it)`);
      }
      if (isSameFile(source.absolute, destination.absolute)) {
        throw new Error('Source and destination are the same file');
      }

      await confirmSensitiveRead(source.absolute);
      if (isSensitivePath(destination.relative)) {
        const allowed = await requireApproval({
          action: 'write to a sensitive file',
          detail: `\`${destination.relative}\``,
          kind: 'destructive',
        });
        if (!allowed) throw new PathSecurityError('Access blocked by user');
      }

      await confirmOperation(
        `copy \`${source.relative}\` to \`${destination.relative}\``,
        destExists ? 'replacing the existing destination' : 'new destination'
      );

      await checkpointStore.capture([destination.relative], 'copy_file');

      await fs.promises.mkdir(path.dirname(destination.absolute), { recursive: true });
      await fs.promises.copyFile(source.absolute, destination.absolute);

      return {
        content: [{
          type: 'text',
          text: `Copied ${source.relative} → ${destination.relative} (${fromStat.size} bytes)${destExists ? ' (overwrote the existing destination)' : ''}`,
        }],
      };
    },
  },
  {
    name: 'list_checkpoints',
    definition: {
      name: 'list_checkpoints',
      description: 'List saved checkpoints (newest first) with id, timestamp, label and file count. Every edit tool makes one before it mutates.',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'integer', description: 'How many to show (default 20, cap 50)', default: 20 },
        },
      },
    },
    handler: async (args: any) => {
      const limit = clampInt(args?.limit, 1, 50, 20);
      let summaries;
      try {
        summaries = await checkpointStore.list(limit);
      } catch (err) {
        if (err instanceof CheckpointUnavailableError) {
          return { content: [{ type: 'text', text: `${err.message} No edits have been backed up.` }] };
        }
        throw err;
      }
      if (summaries.length === 0) {
        return { content: [{ type: 'text', text: 'No checkpoints saved yet.' }] };
      }
      const lines = summaries.map((s) => `${s.id}  ${s.timestamp}  ${s.label}  (${s.fileCount} file(s))`);
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    },
  },
  {
    name: 'restore_checkpoint',
    definition: {
      name: 'restore_checkpoint',
      description: 'Restore a checkpoint: put backed-up files back and delete files that did not exist when it was taken. The current state is captured as its own checkpoint first, so a restore can itself be undone.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Checkpoint id from list_checkpoints' },
        },
        required: ['id'],
      },
    },
    handler: async (args: any) => {
      const id = args?.id;
      if (typeof id !== 'string' || id.trim() === '') throw new Error('id is required');

      let result;
      try {
        result = await checkpointStore.restore(id.trim());
      } catch (err) {
        if (err instanceof CheckpointUnavailableError) {
          return { content: [{ type: 'text', text: err.message }] };
        }
        throw err;
      }

      const lines = [`Restored checkpoint ${id}`, `  restored: ${result.restored} file(s)`, `  deleted:  ${result.deleted} file(s)`];
      if (result.skipped.length > 0) {
        lines.push(`  skipped (outside the current workspace): ${result.skipped.join(', ')}`);
      }
      if (result.unrestorable.length > 0) {
        lines.push(`  unrestorable (no backup — too large at capture time, or already pruned): ${result.unrestorable.join(', ')}`);
      }
      const bounded = boundAndRedact(lines.join('\n'), 64 * 1024);
      return { content: [{ type: 'text', text: bounded.text }] };
    },
  },
];

/** Exported for the summary helper's type narrowing in tests */
export type { FilePatchResult };