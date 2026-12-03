import { describe, expect, it } from 'vitest';
import { clampInt, compareNames, flattenHoverContents } from '../src/tools/format';
import { equalsIgnoreCase, relativeToRoots } from '../src/security/pathCompare';

describe('equalsIgnoreCase', () => {
  it('matches regardless of casing, on every platform', () => {
    expect(equalsIgnoreCase('MyProject', 'myproject')).toBe(true);
    expect(equalsIgnoreCase('secondary', 'SECONDARY')).toBe(true);
    expect(equalsIgnoreCase('same', 'same')).toBe(true);
  });

  it('does not match different names', () => {
    expect(equalsIgnoreCase('alpha', 'beta')).toBe(false);
    expect(equalsIgnoreCase('proj', 'proj2')).toBe(false);
  });

  it('treats separators as equivalent', () => {
    expect(equalsIgnoreCase('a\\b', 'a/b')).toBe(true);
  });
});

describe('clampInt', () => {
  it('uses the fallback when the value is missing or not a number', () => {
    expect(clampInt(undefined, 1, 1000, 300)).toBe(300);
    expect(clampInt(null, 1, 1000, 300)).toBe(300);
    expect(clampInt('abc', 1, 1000, 300)).toBe(300);
    expect(clampInt(true, 1, 1000, 300)).toBe(300);
  });

  it('clamps below the minimum', () => {
    expect(clampInt(0, 1, 1000, 300)).toBe(1);
    expect(clampInt(-50, 1, 1000, 300)).toBe(1);
  });

  it('enforces the hard cap', () => {
    expect(clampInt(100000, 1, 1000, 300)).toBe(1000);
    expect(clampInt(5000, 1, 500, 200)).toBe(500);
  });

  it('truncates fractional values and accepts numeric strings', () => {
    expect(clampInt(12.7, 1, 1000, 300)).toBe(12);
    expect(clampInt('7', 1, 1000, 300)).toBe(7);
  });
});

describe('compareNames', () => {
  it('sorts directories first and is case-insensitive', () => {
    const names = ['src', 'README.md', '.env', 'package.json', 'App.ts'];
    expect([...names].sort(compareNames)).toEqual(['.env', 'App.ts', 'package.json', 'README.md', 'src']);
  });

  it('breaks ties deterministically (stable for casing differences)', () => {
    expect(compareNames('a', 'A')).not.toBe(0);
    expect(compareNames('a', 'a')).toBe(0);
  });
});

describe('flattenHoverContents', () => {
  it('flattens MarkdownString objects', () => {
    expect(flattenHoverContents([{ value: '```ts\nfunction f(): void\n```' }])).toBe('```ts\nfunction f(): void\n```');
  });

  it('flattens plain strings and nested arrays of mixed content', () => {
    const hover = {
      contents: [
        { value: 'type A' },
        'plain docs',
        [{ value: 'nested' }, 'deeper'],
      ],
    };
    expect(flattenHoverContents(hover)).toBe('type A\n\nplain docs\n\nnested\n\ndeeper');
  });

  it('accepts a single Hover, a string, or a MarkedString', () => {
    expect(flattenHoverContents({ contents: 'just a string' })).toBe('just a string');
    expect(flattenHoverContents('bare string')).toBe('bare string');
    expect(flattenHoverContents({ language: 'ts', value: 'marked' })).toBe('marked');
  });

  it('returns an empty string for empty or unusable input', () => {
    expect(flattenHoverContents([])).toBe('');
    expect(flattenHoverContents(undefined)).toBe('');
    expect(flattenHoverContents({ contents: [] })).toBe('');
  });

  it('collapses runs of blank lines', () => {
    expect(flattenHoverContents(['a\n\n\n\nb'])).toBe('a\n\nb');
  });
});

describe('relativeToRoots', () => {
  const roots = ['/home/me/projA', '/home/me/projB/nested'];

  it('labels a path with the folder that contains it (multi-root)', () => {
    expect(relativeToRoots('/home/me/projA/src/index.ts', roots)).toBe('src/index.ts');
    // A sibling folder used to be reported as '../projB/nested/x.ts'
    expect(relativeToRoots('/home/me/projB/nested/x.ts', roots)).toBe('x.ts');
    expect(relativeToRoots('/etc/passwd', roots)).toBeNull();
  });

  it('uses posix separators and returns "." for a root itself', () => {
    expect(relativeToRoots('/home/me/projA/nested/deep/file.ts', roots)).toBe('nested/deep/file.ts');
    expect(relativeToRoots('/home/me/projA', roots)).toBe('.');
  });

  it('matches a Windows root case-insensitively (VS Code vs realpath casing)', () => {
    // The containment decision is platform-parameterized; path.relative itself
    // runs natively on Windows where the compiled code executes.
    const winRoots = ['c:\\Users\\Me\\proj'];
    expect(relativeToRoots('C:\\users\\me\\PROJ\\src\\a.ts', winRoots, 'win32')).not.toBeNull();
    expect(relativeToRoots('c:\\users\\me\\proj2\\src\\a.ts', winRoots, 'win32')).toBeNull();
  });

  it('does not match a sibling with a shared prefix', () => {
    expect(relativeToRoots('/home/me/projA2/x.ts', roots)).toBeNull();
  });

  it('namespaces the label with the folder name when names are supplied', () => {
    const named = [
      { root: '/home/me/projA', name: 'primary' },
      { root: '/home/me/projB', name: 'secondary' },
    ];
    expect(relativeToRoots('/home/me/projA/src/index.ts', named)).toBe('primary/src/index.ts');
    expect(relativeToRoots('/home/me/projB/src/index.ts', named)).toBe('secondary/src/index.ts');
    // The folder itself is labelled with just its name
    expect(relativeToRoots('/home/me/projB', named)).toBe('secondary');
  });

  it('leaves plain (unnamed) roots unprefixed', () => {
    expect(relativeToRoots('/home/me/projA/src/index.ts', ['/home/me/projA'])).toBe('src/index.ts');
  });

  it('keeps posix separators under a named root', () => {
    const named = [{ root: '/home/me/projA', name: 'primary' }];
    expect(relativeToRoots('/home/me/projA/nested/deep/file.ts', named)).toBe('primary/nested/deep/file.ts');
  });
});