import { describe, expect, it } from 'vitest';
import {
  parsePatch,
  applyParsedPatch,
  applyPatch,
  summarizeFileResult,
  validatePatchPath,
  validateHunkCounts,
  dominantEol,
  ParsedPatch,
  FilePatchResult,
} from '../src/tools/patch';
import { replacementDiff } from '../src/tools/format';

/** Parse + apply against a plain object of { path: content|null } */
function apply(
  patch: string,
  files: Record<string, string | null> = {}
): ReturnType<typeof applyParsedPatch> {
  const parsed = parsePatch(patch);
  if (!parsed.ok) return parsed;
  return applyParsedPatch(parsed, new Map(Object.entries(files)));
}

/** Content of the first result, asserting the apply succeeded */
function contentOf(patch: string, files: Record<string, string | null> = {}): string | null {
  const result = apply(patch, files);
  if (!result.ok) throw new Error(`expected success, got: ${result.error}`);
  return result.results[0].content;
}

/** Error message of a failed apply */
function errorOf(patch: string, files: Record<string, string | null> = {}): string {
  const result = apply(patch, files);
  if (result.ok) throw new Error(`expected failure, but the patch applied`);
  return result.error;
}

describe('applyPatch — modify', () => {
  it('replaces a line in the middle of a file', () => {
    const out = contentOf(
      ['--- a/f.txt', '+++ b/f.txt', '@@ -1,3 +1,3 @@', ' one', '-two', '+TWO', ' three'].join('\n'),
      { 'f.txt': 'one\ntwo\nthree\n' }
    );
    expect(out).toBe('one\nTWO\nthree\n');
  });

  it('reports +/− counts and the M summary', () => {
    const result = apply(
      ['--- a/f.txt', '+++ b/f.txt', '@@ -1,3 +1,3 @@', ' one', '-two', '+TWO', ' three'].join('\n'),
      { 'f.txt': 'one\ntwo\nthree\n' }
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const first = result.results[0];
    expect(first.added).toBe(1);
    expect(first.removed).toBe(1);
    expect(summarizeFileResult(first)).toBe('M f.txt (+1 -1)');
  });

  it('applies a hunk that only adds lines', () => {
    expect(
      contentOf(
        ['--- a/f.txt', '+++ b/f.txt', '@@ -1,2 +1,3 @@', ' one', ' two', '+three'].join('\n'),
        { 'f.txt': 'one\ntwo\n' }
      )
    ).toBe('one\ntwo\nthree\n');
  });

  it('applies a hunk that only removes lines', () => {
    expect(
      contentOf(
        ['--- a/f.txt', '+++ b/f.txt', '@@ -1,3 +1,2 @@', ' one', '-two', ' three'].join('\n'),
        { 'f.txt': 'one\ntwo\nthree\n' }
      )
    ).toBe('one\nthree\n');
  });

  it('applies a hunk at an offset', () => {
    expect(
      contentOf(
        ['--- a/f.txt', '+++ b/f.txt', '@@ -3,2 +3,2 @@', '-three', '+THREE', ' four'].join('\n'),
        { 'f.txt': 'one\ntwo\nthree\nfour\n' }
      )
    ).toBe('one\ntwo\nTHREE\nfour\n');
  });

  it('applies a second hunk after the first shifts the line numbers', () => {
    const out = contentOf(
      [
        '--- a/f.txt', '+++ b/f.txt',
        '@@ -1,2 +1,3 @@', ' one', '+inserted', ' two',
        '@@ -4,2 +5,2 @@', '-four', '+FOUR', ' five',
      ].join('\n'),
      { 'f.txt': 'one\ntwo\nthree\nfour\nfive\n' }
    );
    expect(out).toBe('one\ninserted\ntwo\nthree\nFOUR\nfive\n');
  });

  it('keeps the diff output aligned with what was applied', () => {
    const result = apply(
      ['--- a/f.txt', '+++ b/f.txt', '@@ -1,3 +1,3 @@', ' one', '-two', '+TWO', ' three'].join('\n'),
      { 'f.txt': 'one\ntwo\nthree\n' }
    );
    if (!result.ok) throw new Error('expected success');
    expect(result.results[0].diff).toContain('@@ -1,3 +1,3 @@');
    expect(result.results[0].diff).toContain('-two');
    expect(result.results[0].diff).toContain('+TWO');
  });
});

describe('applyPatch — create', () => {
  it('creates a new file from /dev/null', () => {
    const result = apply(
      ['--- /dev/null', '+++ b/new.txt', '@@ -0,0 +1,2 @@', '+hello', '+world'].join('\n')
    );
    if (!result.ok) throw new Error('expected success');
    expect(result.results[0].content).toBe('hello\nworld\n');
    expect(summarizeFileResult(result.results[0])).toBe('A new.txt');
  });

  it('creates a file with no final newline', () => {
    expect(
      contentOf(
        ['--- /dev/null', '+++ b/new.txt', '@@ -0,0 +1,1 @@', '+no newline', '\\ No newline at end of file'].join('\n')
      )
    ).toBe('no newline');
  });

  it('rejects creating a file that already exists', () => {
    expect(
      errorOf(
        ['--- /dev/null', '+++ b/existing.txt', '@@ -0,0 +1,1 @@', '+hello'].join('\n'),
        { 'existing.txt': 'old\n' }
      )
    ).toContain('already exists');
  });

  it('accepts a create only when the loader reports the path as absent', () => {
    // This is the contract apply_patch relies on: the handler must consult the
    // filesystem and pass the REAL current content (null only when absent),
    // otherwise this guard is unreachable and the create silently overwrites.
    const parsed = parsePatch(
      ['--- /dev/null', '+++ b/new.txt', '@@ -0,0 +1,1 @@', '+hello'].join('\n')
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    // A path that is present on disk must be reported as existing
    const present = applyParsedPatch(parsed, new Map([['new.txt', 'already here\n']]));
    expect(present.ok).toBe(false);
    if (present.ok) return;
    expect(present.error).toContain('already exists');

    // Only a genuinely absent path (explicit null) may be created
    const absent = applyParsedPatch(parsed, new Map([['new.txt', null]]));
    expect(absent.ok).toBe(true);
    if (!absent.ok) return;
    expect(absent.results[0].content).toBe('hello\n');
  });

  it('rejects a create patch containing context or removal lines', () => {
    const bad = ['--- /dev/null', '+++ b/new.txt', '@@ -0,0 +1,2 @@', '+hello', '-nope'].join('\n');
    expect(parsePatch(bad).ok).toBe(false);
  });
});

describe('applyPatch — delete', () => {
  it('deletes a file via +++ /dev/null', () => {
    const result = apply(
      ['--- a/gone.txt', '+++ /dev/null', '@@ -1,2 +0,0 @@', '-a', '-b'].join('\n'),
      { 'gone.txt': 'a\nb\n' }
    );
    if (!result.ok) throw new Error('expected success');
    expect(result.results[0].content).toBeNull();
    expect(summarizeFileResult(result.results[0])).toBe('D gone.txt');
  });

  it('rejects deleting a file that does not exist', () => {
    expect(
      errorOf(['--- a/nope.txt', '+++ /dev/null', '@@ -1,1 +0,0 @@', '-x'].join('\n'))
    ).toContain('does not exist');
  });
});

describe('applyPatch — multiple files', () => {
  it('applies every file in one patch', () => {
    const result = apply(
      [
        '--- a/a.txt', '+++ b/a.txt', '@@ -1 +1 @@', '-x', '+X',
        '--- a/b.txt', '+++ b/b.txt', '@@ -1 +1 @@', '-y', '+Y',
      ].join('\n'),
      { 'a.txt': 'x\n', 'b.txt': 'y\n' }
    );
    if (!result.ok) throw new Error('expected success');
    expect(result.results).toHaveLength(2);
    expect(result.results[0].content).toBe('X\n');
    expect(result.results[1].content).toBe('Y\n');
  });

  it('mixes create, modify and delete across files', () => {
    const result = apply(
      [
        '--- /dev/null', '+++ b/created.txt', '@@ -0,0 +1,1 @@', '+new',
        '--- a/mod.txt', '+++ b/mod.txt', '@@ -1 +1 @@', '-old', '+newer',
        '--- a/del.txt', '+++ /dev/null', '@@ -1,1 +0,0 @@', '-bye',
      ].join('\n'),
      { 'mod.txt': 'old\n', 'del.txt': 'bye\n' }
    );
    if (!result.ok) throw new Error(`expected success, got ${result.error}`);
    const byPath = new Map(result.results.map((r) => [r.path, r]));
    expect(byPath.get('created.txt')?.content).toBe('new\n');
    expect(byPath.get('mod.txt')?.content).toBe('newer\n');
    expect(byPath.get('del.txt')?.content).toBeNull();
  });

  it('is all-or-nothing: a failing second file fails the whole patch', () => {
    const err = errorOf(
      [
        '--- a/a.txt', '+++ b/a.txt', '@@ -1 +1 @@', '-x', '+X',
        '--- a/b.txt', '+++ b/b.txt', '@@ -1 +1 @@', '-WRONG', '+Y',
      ].join('\n'),
      { 'a.txt': 'x\n', 'b.txt': 'y\n' }
    );
    expect(err).toContain('b.txt');
  });

  it('rejects the same file twice in one patch', () => {
    const parsed = parsePatch(
      [
        '--- a/a.txt', '+++ b/a.txt', '@@ -1 +1 @@', '-x', '+X',
        '--- a/a.txt', '+++ b/a.txt', '@@ -1 +1 @@', '-y', '+Y',
      ].join('\n')
    );
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error).toContain('duplicate');
  });
});

describe('applyPatch — context mismatch', () => {
  it('fails when a context line does not match', () => {
    const err = errorOf(
      ['--- a/f.txt', '+++ b/f.txt', '@@ -1,3 +1,3 @@', ' one', '-CHANGED', '+TWO', ' three'].join('\n'),
      { 'f.txt': 'one\ntwo\nthree\n' }
    );
    expect(err).toContain('does not apply');
    expect(err).toContain('f.txt');
  });

  it('names the expected line so the caller can see what to fix', () => {
    const err = errorOf(
      ['--- a/f.txt', '+++ b/f.txt', '@@ -1,1 +1,1 @@', '-missing line', '+replaced'].join('\n'),
      { 'f.txt': 'one\ntwo\n' }
    );
    expect(err).toContain('missing line');
    expect(err).toContain('does not apply');
  });

  it('fails when the file is missing for a modify', () => {
    expect(
      errorOf(['--- a/nope.txt', '+++ b/nope.txt', '@@ -1 +1 @@', '-a', '+b'].join('\n'))
    ).toContain('does not exist');
  });
});

describe('applyPatch — CRLF handling', () => {
  it('keeps CRLF when the file is CRLF', () => {
    expect(
      contentOf(
        ['--- a/w.txt', '+++ b/w.txt', '@@ -1,2 +1,2 @@', ' one', '-two', '+TWO'].join('\n'),
        { 'w.txt': 'one\r\ntwo\r\n' }
      )
    ).toBe('one\r\nTWO\r\n');
  });

  it('keeps LF when the file is LF', () => {
    expect(
      contentOf(
        ['--- a/w.txt', '+++ b/w.txt', '@@ -1,2 +1,2 @@', ' one', '-two', '+TWO'].join('\n'),
        { 'w.txt': 'one\ntwo\n' }
      )
    ).toBe('one\nTWO\n');
  });

  it('gives an appended line the same terminator as the file', () => {
    expect(
      contentOf(
        ['--- a/w.txt', '+++ b/w.txt', '@@ -1,2 +1,3 @@', ' one', ' two', '+three'].join('\n'),
        { 'w.txt': 'one\r\ntwo\r\n' }
      )
    ).toBe('one\r\ntwo\r\nthree\r\n');
  });

  it('a CRLF patch creates a CRLF file', () => {
    expect(
      contentOf(
        '--- /dev/null\r\n+++ b/n.txt\r\n@@ -0,0 +1,2 @@\r\n+a\r\n+b\r\n'
      )
    ).toBe('a\r\nb\r\n');
  });

  it('matches context written without the CR', () => {
    expect(
      contentOf(
        ['--- a/w.txt', '+++ b/w.txt', '@@ -1,2 +1,2 @@', ' one', '-two', '+TWO'].join('\n'),
        { 'w.txt': 'one\r\ntwo\r\n' }
      )
    ).toBe('one\r\nTWO\r\n');
  });
});

describe('applyPatch — final newline', () => {
  it('preserves a missing final newline on the last line', () => {
    expect(
      contentOf(
        ['--- a/n.txt', '+++ b/n.txt', '@@ -1 +1 @@', '-a', '+A', '\\ No newline at end of file'].join('\n'),
        { 'n.txt': 'a' }
      )
    ).toBe('A');
  });

  it('keeps the trailing newline when the file has one', () => {
    expect(
      contentOf(['--- a/n.txt', '+++ b/n.txt', '@@ -1 +1 @@', '-a', '+A'].join('\n'), { 'n.txt': 'a\n' })
    ).toBe('A\n');
  });

  it('does not add a final newline when the patch says there is none', () => {
    expect(
      contentOf(
        [
          '--- a/n.txt', '+++ b/n.txt', '@@ -1,2 +1,2 @@',
          '-a', '+A', '\\ No newline at end of file', ' b',
        ].join('\n'),
        { 'n.txt': 'a\nb' }
      )
    ).toBe('A\nb');
  });
});

describe('parsePatch — malformed input', () => {
  it('rejects a malformed hunk header', () => {
    const parsed = parsePatch(['--- a/f.txt', '+++ b/f.txt', '@@ garbage @@', '-a', '+b'].join('\n'));
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error).toContain('malformed hunk header');
  });

  it('rejects a hunk whose counts disagree with its body', () => {
    const parsed = parsePatch(
      ['--- a/f.txt', '+++ b/f.txt', '@@ -1,2 +1,2 @@', ' one', ' two', '+TWO'].join('\n')
    );
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error).toContain('declares');
  });

  it('rejects a truncated hunk body', () => {
    const parsed = parsePatch(
      ['--- a/f.txt', '+++ b/f.txt', '@@ -1,3 +1,3 @@', ' one', '-two', '+TWO'].join('\n')
    );
    expect(parsed.ok).toBe(false);
  });

  it('rejects a hunk before any file header', () => {
    const parsed = parsePatch(['@@ -1 +1 @@', '-a', '+b'].join('\n'));
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error).toContain('before any file header');
  });

  it('rejects a +++ without a ---', () => {
    const parsed = parsePatch(['+++ b/f.txt', '@@ -1 +1 @@', '-a', '+b'].join('\n'));
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error).toContain('without a preceding');
  });

  it('rejects a payload line outside a hunk', () => {
    const parsed = parsePatch(['--- a/f.txt', '+++ b/f.txt', '+orphan', '@@ -1 +1 @@', '-a', '+b'].join('\n'));
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error).toContain('outside of a hunk');
  });

  it('ignores prose between the headers and the hunks', () => {
    const parsed = parsePatch(['--- a/f.txt', '+++ b/f.txt', 'a commit message', '@@ -1 +1 @@', '-a', '+b'].join('\n'));
    expect(parsed.ok).toBe(true);
  });

  it('rejects an empty patch', () => {
    expect(parsePatch('').ok).toBe(false);
    expect(parsePatch('   ').ok).toBe(false);
  });

  it('rejects a patch with no file headers at all', () => {
    expect(parsePatch('just some prose\nmore prose').ok).toBe(false);
  });
});

describe('parsePatch — unsupported diffs', () => {
  it('rejects binary markers', () => {
    const parsed = parsePatch(
      ['diff --git a/x b/x', 'index 1..2 100644', 'Binary files a/x and b/x differ'].join('\n')
    );
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error).toContain('unsupported diff header');
  });

  it('rejects rename/mode-only patches', () => {
    // A git rename diff is rejected at its `diff --git` metadata line
    const parsed = parsePatch(
      ['diff --git a/old b/new', 'similarity index 100%', 'rename from old', 'rename to new'].join('\n')
    );
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error).toContain('unsupported diff header');
  });

  it('rejects a bare header pair with no hunks', () => {
    const parsed = parsePatch(['--- a/old.txt', '+++ b/new.txt'].join('\n'));
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error).toContain('no hunks');
  });

  it('rejects git index metadata', () => {
    const parsed = parsePatch(
      ['diff --git a/x b/x', 'index 123..456 100644', '--- a/x', '+++ b/x', '@@ -1 +1 @@', '-a', '+b'].join('\n')
    );
    expect(parsed.ok).toBe(false);
  });
});

describe('validatePatchPath', () => {
  it('accepts plain relative paths', () => {
    expect(validatePatchPath('src/index.ts').ok).toBe(true);
    expect(validatePatchPath('a/src/index.ts').ok).toBe(true);
    expect(validatePatchPath('b\\win\\path.ts').ok).toBe(true);
  });

  it('treats /dev/null as valid', () => {
    const result = validatePatchPath('/dev/null');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.path).toBe('/dev/null');
  });

  it('rejects traversal', () => {
    const result = validatePatchPath('a/../escape.txt');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('traversal');
  });

  it('rejects absolute paths', () => {
    expect(validatePatchPath('/etc/passwd').ok).toBe(false);
    expect(validatePatchPath('C:/Windows/system32').ok).toBe(false);
    expect(validatePatchPath('C:\\Windows').ok).toBe(false);
  });

  it('rejects home-relative and UNC paths', () => {
    expect(validatePatchPath('~/secrets').ok).toBe(false);
    expect(validatePatchPath('\\\\server\\share').ok).toBe(false);
  });

  it('rejects an empty path', () => {
    expect(validatePatchPath('').ok).toBe(false);
    expect(validatePatchPath('   ').ok).toBe(false);
  });

  it('rejects a bare a/ or b/ prefix', () => {
    expect(validatePatchPath('a/').ok).toBe(false);
    expect(validatePatchPath('b/').ok).toBe(false);
  });
});

describe('parsePatch — path traversal rejection', () => {
  it('rejects .. in a --- header', () => {
    const parsed = parsePatch(['--- a/../escape.txt', '+++ b/../escape.txt', '@@ -1 +1 @@', '-a', '+b'].join('\n'));
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error).toContain('traversal');
  });

  it('rejects .. in only one of the two headers', () => {
    const parsed = parsePatch(['--- a/../escape.txt', '+++ b/fine.txt', '@@ -1 +1 @@', '-a', '+b'].join('\n'));
    expect(parsed.ok).toBe(false);
  });

  it('rejects an absolute path in a header', () => {
    const parsed = parsePatch(['--- /etc/passwd', '+++ /etc/passwd', '@@ -1 +1 @@', '-a', '+b'].join('\n'));
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error).toContain('absolute');
  });

  it('rejects traversal inside a create header', () => {
    const parsed = parsePatch(['--- /dev/null', '+++ b/../evil.txt', '@@ -0,0 +1,1 @@', '+x'].join('\n'));
    expect(parsed.ok).toBe(false);
  });
});

describe('validateHunkCounts', () => {
  it('accepts a hunk whose body matches its header', () => {
    const parsed = parsePatch(['--- a/f.txt', '+++ b/f.txt', '@@ -1,2 +1,2 @@', '-a', '+A', ' b'].join('\n'));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(validateHunkCounts(parsed.files[0].hunks[0])).toEqual({ ok: true });
  });

  it('rejects a body that is longer than the header claims', () => {
    const parsed = parsePatch(['--- a/f.txt', '+++ b/f.txt', '@@ -1,2 +1,2 @@', ' one', ' two', '+TWO'].join('\n'));
    expect(parsed.ok).toBe(false);
  });
});

describe('dominantEol', () => {
  it('detects CRLF', () => {
    expect(dominantEol('a\r\nb\r\n')).toBe('\r\n');
  });

  it('detects LF', () => {
    expect(dominantEol('a\nb\n')).toBe('\n');
  });

  it('defaults to LF for empty or terminator-free text', () => {
    expect(dominantEol('')).toBe('\n');
    expect(dominantEol('abc')).toBe('\n');
  });

  it('prefers LF on a tie', () => {
    expect(dominantEol('a\r\nb\n')).toBe('\n');
  });
});

describe('applyPatch (async loader form)', () => {
  it('loads contents through the callback', async () => {
    const files: Record<string, string | null> = { 'f.txt': 'one\ntwo\n' };
    const result = await applyPatch(
      ['--- a/f.txt', '+++ b/f.txt', '@@ -1,2 +1,2 @@', ' one', '-two', '+TWO'].join('\n'),
      (p) => files[p] ?? null
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.results[0].content).toBe('one\nTWO\n');
  });

  it('reports the parse error before calling the loader', async () => {
    let called = false;
    const result = await applyPatch('', () => {
      called = true;
      return null;
    });
    expect(result.ok).toBe(false);
    expect(called).toBe(false);
  });
});

/** Keep the type-only import honest so the test fails if the export moves */
const _typeCheck: FilePatchResult | ParsedPatch | null = null;
void _typeCheck;

describe('replacementDiff — output is a valid unified diff', () => {
  /** Apply the produced diff to `before` and assert it yields `after` */
  function roundTrip(label: string, before: string, after: string): void {
    const diff = replacementDiff(label, before, after);
    const parsed = parsePatch(diff);
    expect(parsed.ok, `produced diff must parse:\n${diff}`).toBe(true);
    if (!parsed.ok) return;
    const applied = applyParsedPatch(parsed, new Map([[label, before]]));
    expect(applied.ok, `produced diff must apply:\n${diff}`).toBe(true);
    if (!applied.ok) return;
    expect(applied.results[0].content, `round-trip ${label}`).toBe(after);
  }

  it('emits real removed and added lines, not just headers', () => {
    const diff = replacementDiff('n.txt', 'a\nb\nc\n', 'a\nB\nc\n');
    expect(diff).toContain('-b');
    expect(diff).toContain('+B');
    expect(diff).toContain('\n a\n');
    expect(diff).toMatch(/@@ -\d+,[1-9]\d* \+\d+,[1-9]\d* @@/);
  });

  it('round-trips a single-line change', () => {
    roundTrip('a.txt', 'alpha\nbeta\ngamma\n', 'alpha\nBETA\ngamma\n');
  });

  it('round-trips an insertion', () => {
    roundTrip('b.txt', 'one\n', 'ONE\ntwo\nthree\n');
  });

  it('round-trips a deletion', () => {
    roundTrip('c.txt', 'one\ntwo\nthree\n', 'one\n');
  });

  it('round-trips a change with limited context', () => {
    roundTrip('d.txt', 'a\nb\nc\nd\ne\nf\ng\nh\n', 'a\nb\nCHANGED\nd\ne\nf\ng\nh\n');
  });

  it('round-trips when both versions lack a final newline', () => {
    roundTrip('e.txt', 'no newline', 'still no newline');
  });

  it('round-trips adding a final newline', () => {
    roundTrip('g.txt', 'no newline', 'has newline\n');
  });

  it('round-trips removing a final newline', () => {
    roundTrip('f.txt', 'has newline\n', 'no newline');
  });

  it('round-trips an unchanged file as a valid empty diff', () => {
    const diff = replacementDiff('i.txt', 'keep\n', 'keep\n');
    const parsed = parsePatch(diff);
    expect(parsed.ok, `no-change diff must still parse:\n${diff}`).toBe(true);
    if (!parsed.ok) return;
    const applied = applyParsedPatch(parsed, new Map([['i.txt', 'keep\n']]));
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(applied.results[0].content).toBe('keep\n');
  });

  it('round-trips a multi-line replacement', () => {
    roundTrip('j.txt', 'l1\nl2\nl3\nl4\nl5\n', 'l1\nNEW1\nNEW2\nl4\nl5\n');
  });

  it('round-trips a multi-line deletion', () => {
    roundTrip('k.txt', 'a\nb\nc\nd\ne\n', 'a\ne\n');
  });

  it('round-trips a change far from the start of the file', () => {
    const long = Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n') + '\n';
    roundTrip('m.txt', long, long.replace('line 37', 'LINE THIRTY-SEVEN'));
  });

  it('round-trips a CRLF file', () => {
    roundTrip('n.txt', 'a\r\nb\r\nc\r\n', 'a\r\nB\r\nc\r\n');
  });

  it('round-trips a blank line inside the file', () => {
    roundTrip('h.txt', 'x\n\ny\n', 'x\nZ\ny\n');
  });
});

describe('"\\ No newline at end of file" attribution', () => {
  it('a marker after a "-" line describes the OLD file only', () => {
    // New file ends WITH a newline, so the old-side marker must not suppress it
    const diff = ['--- a/g.txt', '+++ b/g.txt', '@@ -1,1 +1,1 @@', '-no newline', '\\ No newline at end of file', '+has newline'].join('\n');
    const parsed = parsePatch(diff);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const applied = applyParsedPatch(parsed, new Map([['g.txt', 'no newline']]));
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(applied.results[0].content).toBe('has newline\n');
  });

  it('a marker after a "+" line describes the NEW file', () => {
    const diff = ['--- a/f.txt', '+++ b/f.txt', '@@ -1,1 +1,1 @@', '-has newline', '+no newline', '\\ No newline at end of file'].join('\n');
    const parsed = parsePatch(diff);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const applied = applyParsedPatch(parsed, new Map([['f.txt', 'has newline\n']]));
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(applied.results[0].content).toBe('no newline');
  });

  it('a mid-file hunk without markers preserves a missing final newline', () => {
    const diff = ['--- a/p.txt', '+++ b/p.txt', '@@ -1,1 +1,1 @@', '-one', '+ONE'].join('\n');
    const parsed = parsePatch(diff);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const applied = applyParsedPatch(parsed, new Map([['p.txt', 'one\ntwo']]));
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(applied.results[0].content).toBe('ONE\ntwo');
  });

  it('an end-reaching hunk without markers yields a final newline', () => {
    const diff = ['--- a/p.txt', '+++ b/p.txt', '@@ -1,2 +1,2 @@', '-one', '+ONE', ' two'].join('\n');
    const parsed = parsePatch(diff);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const applied = applyParsedPatch(parsed, new Map([['p.txt', 'one\ntwo']]));
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(applied.results[0].content).toBe('ONE\ntwo\n');
  });

  it('a marker after a context line applies to the new file', () => {
    // 1 old line, 2 new lines: one context line plus one added line
    const diff = ['--- a/q.txt', '+++ b/q.txt', '@@ -1,1 +1,2 @@', ' keep', '+added', '\\ No newline at end of file'].join('\n');
    const parsed = parsePatch(diff);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    // The context line is the old file's last line, so the hunk reaches EOF
    const applied = applyParsedPatch(parsed, new Map([['q.txt', 'keep']]));
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    // "added" is the new last line and carries the no-newline marker
    expect(applied.results[0].content).toBe('keep\nadded');
  });
});