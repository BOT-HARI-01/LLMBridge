import { describe, expect, it } from 'vitest';
import { isPathInside, normalizeForCompare } from '../src/security/pathCompare';

describe('isPathInside (POSIX)', () => {
  it('accepts paths under the root', () => {
    expect(isPathInside('/home/me/proj/src/index.ts', '/home/me/proj', 'linux')).toBe(true);
  });

  it('accepts the root itself', () => {
    expect(isPathInside('/home/me/proj', '/home/me/proj', 'linux')).toBe(true);
  });

  it('rejects paths outside the root', () => {
    expect(isPathInside('/home/me/proj2/src/a.ts', '/home/me/proj', 'linux')).toBe(false);
    expect(isPathInside('/etc/passwd', '/home/me/proj', 'linux')).toBe(false);
  });

  it('is case-SENSITIVE on POSIX (matches the filesystem)', () => {
    expect(isPathInside('/home/me/Proj/a.ts', '/home/me/proj', 'linux')).toBe(false);
  });
});

describe('isPathInside (Windows)', () => {
  it('accepts paths under the root regardless of separator style', () => {
    expect(isPathInside('c:\\Users\\me\\proj\\src\\index.ts', 'c:\\Users\\me\\proj', 'win32')).toBe(true);
    expect(isPathInside('c:/Users/me/proj/src/index.ts', 'c:\\Users\\me\\proj', 'win32')).toBe(true);
  });

  it('accepts the root itself', () => {
    expect(isPathInside('c:\\Users\\me\\proj', 'c:\\Users\\me\\proj', 'win32')).toBe(true);
  });

  it('is case-INSENSITIVE — drive letter and component casing must not reject', () => {
    // VS Code may report a lowercase drive while fs.realpath returns the
    // on-disk casing; both must be accepted.
    expect(isPathInside('C:\\Users\\Me\\proj\\src\\a.ts', 'c:\\users\\me\\proj', 'win32')).toBe(true);
    expect(isPathInside('c:\\users\\me\\proj\\src\\a.ts', 'C:\\Users\\Me\\proj', 'win32')).toBe(true);
  });

  it('rejects sibling folders with a shared prefix (proj vs proj2)', () => {
    expect(isPathInside('c:\\users\\me\\proj2\\src\\a.ts', 'c:\\users\\me\\proj', 'win32')).toBe(false);
  });

  it('rejects paths outside the root', () => {
    expect(isPathInside('c:\\Windows\\System32\\drivers\\etc\\hosts', 'c:\\users\\me\\proj', 'win32')).toBe(false);
  });
});

describe('normalizeForCompare', () => {
  it('unifies separators and lowercases on win32', () => {
    expect(normalizeForCompare('c:\\Users\\Me\\proj', 'win32')).toBe('c:/users/me/proj');
  });

  it('leaves POSIX paths case-sensitive', () => {
    expect(normalizeForCompare('/home/Me/Proj', 'linux')).toBe('/home/Me/Proj');
  });
});