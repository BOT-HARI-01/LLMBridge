import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  buildInstallerCommand,
  cachedCandidateCount,
  classifyTunnelArtifact,
  exactBinaryStem,
  extensionOf,
  findTunnelCandidates,
  invalidateTunnelCandidates,
  isExecutableFile,
  isExecutableFileSync,
  isInstallerFileName,
  isTunnelArtifactName,
  looksLikeSetupName,
  tunnelBinaryPaths,
  tunnelScanDirectories,
  wingetPackageExePaths,
} from '../src/tunnel/tunnelLocator';

/** A probe describing a Windows machine, so win32 paths are testable on Linux */
function windowsProbe(extra: Record<string, unknown> = {}) {
  return {
    platform: 'win32' as NodeJS.Platform,
    env: {
      LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local',
      ProgramFiles: 'C:\\Program Files',
      'ProgramFiles(x86)': 'C:\\Program Files (x86)',
      USERPROFILE: 'C:\\Users\\dev',
      PATH: 'C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Links;C:\\Windows\\System32',
    } as NodeJS.ProcessEnv,
    home: 'C:\\Users\\dev',
    temp: 'C:\\Users\\dev\\AppData\\Local\\Temp',
    ...extra,
  };
}

function posixProbe(extra: Record<string, unknown> = {}) {
  return {
    platform: 'linux' as NodeJS.Platform,
    env: {
      HOME: '/home/dev',
      PATH: '/usr/local/bin:/usr/bin:/bin',
    } as NodeJS.ProcessEnv,
    home: '/home/dev',
    temp: '/tmp',
    ...extra,
  };
}

describe('tunnelBinaryPaths', () => {
  it('uses an absolute configured path and nothing else', () => {
    const paths = tunnelBinaryPaths('cloudflare', windowsProbe({
      configured: 'D:\\tools\\cloudflared.exe',
    }));
    expect(paths).toEqual(['D:\\tools\\cloudflared.exe']);
  });

  it('probes the Windows install folders and PATH for cloudflared', () => {
    const paths = tunnelBinaryPaths('cloudflare', windowsProbe());
    expect(paths).toContain('C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Links\\cloudflared.exe');
    expect(paths).toContain('C:\\Users\\dev\\AppData\\Local\\Programs\\cloudflared.exe');
    expect(paths).toContain('C:\\Program Files\\cloudflared\\cloudflared.exe');
    expect(paths).toContain('C:\\Program Files (x86)\\cloudflared\\cloudflared.exe');
    expect(paths).toContain('C:\\Users\\dev\\cloudflared\\cloudflared.exe');
    expect(paths).toContain('C:\\Users\\dev\\bin\\cloudflared.exe');
    expect(paths).toContain('C:\\cloudflared\\cloudflared.exe');
    // PATH is still probed, after the install folders
    expect(paths).toContain('C:\\Windows\\System32\\cloudflared.exe');
    // Windows separators come back as backslashes even on a POSIX test runner
    expect(paths.every((p) => !p.includes('/'))).toBe(true);
  });

  it('expands winget package folders for ngrok on Windows', () => {
    const paths = tunnelBinaryPaths('ngrok', windowsProbe({
      listDir: () => ['ngrok.ngrok_1.2.3_x64__9abc', 'readme.txt'],
    }));
    expect(paths).toContain(
      'C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Packages\\ngrok.ngrok_1.2.3_x64__9abc\\ngrok.exe'
    );
    expect(paths.indexOf('C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Links\\ngrok.exe'))
      .toBeLessThan(paths.findIndex((p) => p.includes('WinGet\\Packages')));
  });

  it('probes the macOS and Linux install folders plus ~/bin', () => {
    const paths = tunnelBinaryPaths('ngrok', posixProbe());
    expect(paths).toContain('/opt/homebrew/bin/ngrok');
    expect(paths).toContain('/usr/local/bin/ngrok');
    expect(paths).toContain('/usr/bin/ngrok');
    expect(paths).toContain('/snap/bin/ngrok');
    expect(paths).toContain('/home/dev/bin/ngrok');
    expect(paths).toContain('/home/dev/.local/bin/ngrok');
    expect(paths.indexOf('/opt/homebrew/bin/ngrok')).toBeLessThan(paths.indexOf('/usr/bin/ngrok'));
    expect(paths[paths.length - 1]).toBe('/bin/ngrok');
  });

  it('probes a bare configured command on PATH too', () => {
    const paths = tunnelBinaryPaths('ngrok', posixProbe({ configured: 'ngrok-v3' }));
    expect(paths).toContain('/usr/local/bin/ngrok-v3');
    expect(paths).toContain('/usr/local/bin/ngrok');
  });

  it('keeps working when PATH is missing entirely', () => {
    const paths = tunnelBinaryPaths('ngrok', posixProbe({ env: { HOME: '/home/dev' } }));
    expect(paths).toContain('/usr/local/bin/ngrok');
  });
});

describe('wingetPackageExePaths', () => {
  it('expands only winget-shaped package folders, bounded', () => {
    const paths = wingetPackageExePaths('C:\\Packages', 'ngrok.exe', () => [
      'ngrok.ngrok_abc123',
      'loose-file.txt',
    ]);
    expect(paths).toEqual(['C:\\Packages\\ngrok.ngrok_abc123\\ngrok.exe']);
  });

  it('returns nothing when the folder cannot be listed', () => {
    expect(wingetPackageExePaths('C:\\nope', 'ngrok.exe', () => { throw new Error('ENOENT'); })).toEqual([]);
  });
});

describe('file classification', () => {
  it('recognises the ngrok / cloudflared names case-insensitively', () => {
    expect(isTunnelArtifactName('ngrok', 'NGROK-v3.zip')).toBe(true);
    expect(isTunnelArtifactName('cloudflare', 'cloudflared-windows-amd64.msi')).toBe(true);
    expect(isTunnelArtifactName('ngrok', 'cloudflared.exe')).toBe(false);
    expect(exactBinaryStem('NGROK.EXE')).toBe('ngrok');
    expect(exactBinaryStem('ngrok-v3.tgz')).toBeNull();
  });

  it('accepts version, architecture, packaging and marketing words', () => {
    expect(isTunnelArtifactName('ngrok', 'ngrok-v4.2.0-windows-amd64.zip')).toBe(true);
    expect(isTunnelArtifactName('ngrok', 'ngrok-v3.3.1-windows.zip')).toBe(true);
    expect(isTunnelArtifactName('ngrok', 'NGROK-v3.3.1-windows.zip')).toBe(true);
    expect(isTunnelArtifactName('cloudflare', 'cloudflared-windows-amd64-2027.3.1.msi')).toBe(true);
    expect(isTunnelArtifactName('cloudflare', 'cloudflared-stable-windows-amd64.msi')).toBe(true);
    expect(isTunnelArtifactName('cloudflare', 'cloudflared-linux-arm64-2099.1.0.deb')).toBe(true);
    // Denylist model: unknown future words are accepted, not rejected
    expect(isTunnelArtifactName('ngrok', 'ngrok-portable-2027.zip')).toBe(true);
    expect(isTunnelArtifactName('cloudflare', 'cloudflared-newpackaging-windows.msi')).toBe(true);
    expect(isTunnelArtifactName('ngrok', 'ngrok-v9.9.9-custom-build.msi')).toBe(true);
    expect(isTunnelArtifactName('cloudflare', 'cloudflared-experimental-musl-build.tar.gz')).toBe(true);
    // The token pair is still a match, the bare word is not
    expect(isTunnelArtifactName('cloudflare', 'cloudflare-tunnel-linux-amd64.deb')).toBe(true);
    expect(isTunnelArtifactName('cloudflare', 'cloudflare-tunnel-2025.1.0.msi')).toBe(true);
    expect(isTunnelArtifactName('cloudflare', 'cloudflare-tunnel.zip')).toBe(true);
    expect(isTunnelArtifactName('cloudflare', 'cloudflare-latest.msi')).toBe(false);
  });

  it('strips browser duplicate suffixes before matching', () => {
    expect(isTunnelArtifactName('ngrok', 'ngrok (1).zip')).toBe(true);
    expect(isTunnelArtifactName('ngrok', 'ngrok (2).tgz')).toBe(true);
    expect(isTunnelArtifactName('cloudflare', 'Cloudflared - Copy.msi')).toBe(true);
    expect(isTunnelArtifactName('cloudflare', 'Cloudflared_Copy.msi')).toBe(true);
    expect(isTunnelArtifactName('ngrok', 'ngrok (1) - Copy.tgz')).toBe(true);
    // A duplicate copy of the binary itself
    expect(classifyTunnelArtifact('ngrok', 'ngrok (1).exe')).toBe('binary');
    expect(exactBinaryStem('ngrok (1).exe')).toBe('ngrok');
  });

  it('rejects partial downloads and unknown extensions', () => {
    for (const name of [
      'ngrok.crdownload',
      'ngrok.part',
      'ngrok.download',
      'ngrok.tmp',
      'ngrok.opdownload',
      'cloudflared.crdownload',
      'cloudflared.part',
    ]) {
      expect(isTunnelArtifactName('ngrok', name)).toBe(false);
      expect(classifyTunnelArtifact('ngrok', name)).toBeNull();
    }
    expect(classifyTunnelArtifact('ngrok', 'ngrok-v3-stable-linux-amd64.zip.part')).toBeNull();
  });

  it('requires the token to be a whole word, not part of one', () => {
    expect(isTunnelArtifactName('ngrok', 'notngrok.zip')).toBe(false);
    expect(classifyTunnelArtifact('ngrok', 'notngrok.zip')).toBeNull();
    expect(isTunnelArtifactName('ngrok', 'myngrok-v3.zip')).toBe(false);
  });

  it('rejects documentation and unrelated look-alikes', () => {
    expect(isTunnelArtifactName('ngrok', 'ngrok-docs.zip')).toBe(false);
    expect(isTunnelArtifactName('cloudflare', 'cloudflared-documentation.msi')).toBe(false);
    expect(isTunnelArtifactName('ngrok', 'ngrok-notes.zip')).toBe(false);
    expect(isTunnelArtifactName('cloudflare', 'cloudflared-checksums.zip')).toBe(false);
    expect(classifyTunnelArtifact('cloudflare', 'cloudflared-docs.msi')).toBeNull();
    expect(isTunnelArtifactName('ngrok', 'ngrok-notes.txt')).toBe(false);
    expect(isTunnelArtifactName('ngrok', 'ngrok-v3-stable-linux-amd64.pdf')).toBe(false);
    expect(isTunnelArtifactName('cloudflare', 'cloudflare-docs.pdf')).toBe(false);
    expect(isTunnelArtifactName('cloudflare', 'cloudflared-release-notes.msi')).toBe(false);
    expect(isTunnelArtifactName('cloudflare', 'cloudflared-sdk.zip')).toBe(false);
    expect(classifyTunnelArtifact('ngrok', 'some-other-tool.zip')).toBeNull();
    expect(classifyTunnelArtifact('cloudflare', 'cloudflared')).toBe('binary');
  });

  it('classifies installers, archives and binaries', () => {
    expect(classifyTunnelArtifact('cloudflare', 'cloudflared-windows-amd64.msi')).toBe('installer');
    expect(classifyTunnelArtifact('cloudflare', 'cloudflared-setup.exe')).toBe('installer');
    expect(classifyTunnelArtifact('ngrok', 'ngrok.zip')).toBe('archive');
    expect(classifyTunnelArtifact('ngrok', 'ngrok-v3-stable-linux-amd64.tgz')).toBe('archive');
    expect(classifyTunnelArtifact('ngrok', 'ngrok-stable-linux-amd64.tar.gz')).toBe('archive');
    expect(classifyTunnelArtifact('cloudflare', 'cloudflared')).toBe('binary');
    expect(classifyTunnelArtifact('cloudflare', 'CLOUDFLARED.EXE')).toBe('binary');
    // An archive is never a binary, and never executed
    expect(classifyTunnelArtifact('ngrok', 'ngrok.zip')).toBe('archive');
    expect(classifyTunnelArtifact('ngrok', 'ngrok.tgz')).toBe('archive');
  });

  it('reports installer / archive extensions', () => {
    expect(isInstallerFileName('cloudflared-linux-amd64.deb')).toBe(true);
    expect(extensionOf('ngrok-v3-stable-linux-amd64.tar.gz')).toBe('.tar.gz');
  });

  /**
   * The Windows binary is an .exe, and so is a setup program: the name has to
   * tell them apart. This is what made "Use this file" unusable on Windows.
   */
  it('separates the Windows binary from a setup program with the same extension', () => {
    // Bare .exe names are the binary, on Windows and anywhere else
    expect(classifyTunnelArtifact('ngrok', 'ngrok.exe')).toBe('binary');
    expect(classifyTunnelArtifact('ngrok', 'NGROK.EXE')).toBe('binary');
    expect(classifyTunnelArtifact('ngrok', 'ngrok (1).exe')).toBe('binary');
    expect(classifyTunnelArtifact('cloudflare', 'cloudflared.exe')).toBe('binary');
    expect(classifyTunnelArtifact('cloudflare', 'CLOUDFLARED.EXE')).toBe('binary');
    // An .exe that reads as a setup is an installer
    expect(classifyTunnelArtifact('ngrok', 'ngrok-setup.exe')).toBe('installer');
    expect(classifyTunnelArtifact('ngrok', 'ngrok installer.exe')).toBe('installer');
    expect(classifyTunnelArtifact('cloudflare', 'cloudflared-install.exe')).toBe('installer');
    // A renamed or custom-named .exe is an installer by extension, but the name
    // alone does not read as a setup — the caller decides if that is enough
    expect(classifyTunnelArtifact('ngrok', 'my-ngrok-build.exe')).toBe('installer');
    expect(looksLikeSetupName('my-ngrok-build.exe')).toBe(false);
  });

  it('reads setup-like .exe names as installers', () => {
    expect(looksLikeSetupName('ngrok-setup.exe')).toBe(true);
    expect(looksLikeSetupName('NGROK-SETUP.EXE')).toBe(true);
    expect(looksLikeSetupName('cloudflared-installer.exe')).toBe(true);
    expect(looksLikeSetupName('setup.exe')).toBe(true);
    expect(looksLikeSetupName('ngrok.exe')).toBe(false);
    expect(looksLikeSetupName('cloudflared.exe')).toBe(false);
    expect(looksLikeSetupName('my-ngrok-build.exe')).toBe(false);
    expect(looksLikeSetupName('ngrok-portable-2027.zip')).toBe(false);
  });
});

describe('buildInstallerCommand', () => {
  it('quotes the path on every platform', () => {
    expect(buildInstallerCommand('C:\\dl\\cloudflared.msi', 'win32')).toBe('msiexec /i "C:\\dl\\cloudflared.msi"');
    expect(buildInstallerCommand('C:\\dl\\ngrok.exe', 'win32')).toBe('"C:\\dl\\ngrok.exe"');
    expect(buildInstallerCommand('/dl/cloudflared.pkg', 'darwin')).toBe('sudo installer -pkg "/dl/cloudflared.pkg" -target /');
    expect(buildInstallerCommand('/dl/ngrok.dmg', 'darwin')).toBe('open "/dl/ngrok.dmg"');
    expect(buildInstallerCommand('/dl/cloudflared.deb', 'linux')).toBe('sudo dpkg -i "/dl/cloudflared.deb"');
    expect(buildInstallerCommand('/dl/cloudflared.rpm', 'linux')).toBe('sudo rpm -U "/dl/cloudflared.rpm"');
  });

  it('has no command for archives', () => {
    expect(buildInstallerCommand('/home/dev/Downloads/ngrok.zip', 'linux')).toBeNull();
    expect(buildInstallerCommand('/home/dev/Downloads/ngrok.tgz', 'linux')).toBeNull();
  });
});

describe('findTunnelCandidates', () => {
  let home: string;
  let probe: Record<string, unknown>;

  /** A file with a chosen mtime, so "newest first" is deterministic */
  function plant(dir: string, name: string, ageMs = 0, executable = false): string {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    fs.writeFileSync(file, 'x');
    if (executable) fs.chmodSync(file, 0o755);
    const when = new Date(Date.now() - ageMs);
    fs.utimesSync(file, when, when);
    return file;
  }

  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'locator-home-')));
    probe = {
      platform: process.platform,
      env: { HOME: home, PATH: '/nonexistent-bin' } as NodeJS.ProcessEnv,
      home,
      temp: path.join(home, 'tmp'),
      // The discovery locations a manual download lands in; the standard
      // system folders are asserted separately as a pure list.
      scanDirs: [
        path.join(home, 'Downloads'),
        path.join(home, 'Desktop'),
        path.join(home, 'bin'),
        path.join(home, '.local', 'bin'),
        path.join(home, 'tmp'),
      ],
    };
    invalidateTunnelCandidates();
  });

  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
    invalidateTunnelCandidates();
  });

  it('returns exactly the explicit scan list, and nothing else', () => {
    const dirs = tunnelScanDirectories('cloudflare', probe as never);
    // An explicit scanDirs list IS the scan: no extra locations are added.
    expect(dirs).toEqual([...new Set(probe.scanDirs)]);
    expect(dirs).not.toContain('/');
    expect(dirs).not.toContain(home);
  });

  it('defaults to the discovery and install folders on this platform', () => {
    const dirs = tunnelScanDirectories('cloudflare', {
      platform: process.platform as NodeJS.Platform,
      env: { HOME: home } as NodeJS.ProcessEnv,
      home,
      temp: path.join(home, 'tmp'),
    });
    expect(dirs).toContain(path.join(home, 'Downloads'));
    expect(dirs).toContain(path.join(home, 'Desktop'));
    expect(dirs).toContain(path.join(home, 'bin'));
    expect(dirs).toContain(path.join(home, '.local', 'bin'));
    // No whole-disk walk: never the filesystem root, never the home root
    expect(dirs).not.toContain('/');
    expect(dirs).not.toContain(home);
  });

  it('finds a downloaded MSI', async () => {
    const msi = plant(path.join(home, 'Downloads'), 'cloudflared-windows-amd64.msi');
    const found = await findTunnelCandidates('cloudflare', probe as never);
    expect(found).toEqual([{ path: msi, kind: 'installer', mtime: expect.any(Number) }]);
  });

  it('finds a downloaded EXE', async () => {
    plant(path.join(home, 'Downloads'), 'cloudflared-setup.exe');
    const found = await findTunnelCandidates('cloudflare', probe as never);
    expect(found.map((c) => c.kind)).toEqual(['installer']);
  });

  it('finds a portable binary that is executable', async () => {
    const bin = plant(path.join(home, 'bin'), 'cloudflared', 0, true);
    const found = await findTunnelCandidates('cloudflare', probe as never);
    expect(found).toEqual([{ path: bin, kind: 'binary', mtime: expect.any(Number) }]);
  });

  it('ignores a downloaded binary that is not executable', async () => {
    plant(path.join(home, 'Downloads'), 'cloudflared');
    expect(await findTunnelCandidates('cloudflare', probe as never)).toEqual([]);
  });

  it('finds a binary one directory down, for unzipped folders', async () => {
    const bin = plant(path.join(home, 'Downloads', 'cloudflared'), 'cloudflared', 0, true);
    const found = await findTunnelCandidates('cloudflare', probe as never);
    expect(found.map((c) => c.path)).toEqual([bin]);
  });

  it('ignores unrelated files', async () => {
    plant(path.join(home, 'Downloads'), 'invoice.pdf');
    plant(path.join(home, 'Downloads'), 'cloudflared-notes.txt');
    plant(path.join(home, 'Downloads'), 'ngrok-v3-stable-linux-amd64.tgz');
    expect(await findTunnelCandidates('cloudflare', probe as never)).toEqual([]);
    expect((await findTunnelCandidates('ngrok', probe as never)).map((c) => c.kind)).toEqual(['archive']);
  });

  it('never follows symlinks', async () => {
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'locator-outside-')));
    const real = plant(outside, 'cloudflared.msi');
    fs.mkdirSync(path.join(home, 'Downloads'), { recursive: true });
    fs.symlinkSync(real, path.join(home, 'Downloads', 'cloudflared-link.msi'));
    expect(await findTunnelCandidates('cloudflare', probe as never)).toEqual([]);
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('sorts newest first', async () => {
    const newest = plant(path.join(home, 'Downloads'), 'cloudflared-2026.3.0.msi', 1000);
    const oldest = plant(path.join(home, 'Downloads'), 'cloudflared-2025.1.0.msi', 60_000);
    const middle = plant(path.join(home, 'Downloads'), 'cloudflared-2025.9.0.msi', 20_000);
    const found = await findTunnelCandidates('cloudflare', probe as never);
    expect(found.map((c) => c.path)).toEqual([newest, middle, oldest]);
  });

  it('caps the results at five', async () => {
    for (let i = 0; i < 8; i++) {
      plant(path.join(home, 'Downloads'), `cloudflared-${i}.msi`, i * 1000);
    }
    const found = await findTunnelCandidates('cloudflare', probe as never);
    expect(found).toHaveLength(5);
    // the newest five survive, newest first
    expect(found[0].path).toContain('cloudflared-0.msi');
    expect(found[4].path).toContain('cloudflared-4.msi');
  });

  it('finds Windows-style download names on the host platform', async () => {
    // Windows naming (no version parsing, any arch) is exercised through the
    // pure functions above; here it only has to survive the real scan. A bare
    // .exe still has to carry the executable bit on POSIX.
    const exe = plant(path.join(home, 'Downloads'), 'NGROK.EXE', 0, true);
    const msi = plant(path.join(home, 'Downloads'), 'Cloudflared-Windows-2024.10.0.msi');
    const ngrok = await findTunnelCandidates('ngrok', probe as never);
    expect(ngrok.map((c) => c.path)).toEqual([exe]);
    expect(ngrok.map((c) => c.kind)).toEqual(['binary']);
    const cloudflare = await findTunnelCandidates('cloudflare', probe as never);
    expect(cloudflare.map((c) => c.path)).toEqual([msi]);
  });

  it('finds duplicate copies on the host platform', async () => {
    const original = plant(path.join(home, 'Downloads'), 'cloudflared.msi', 60_000);
    const copy = plant(path.join(home, 'Downloads'), 'Cloudflared - Copy.msi', 1000);
    const found = await findTunnelCandidates('cloudflare', probe as never);
    // Newest first, and both copies survive the duplicate-suffix strip
    expect(found.map((c) => c.path)).toEqual([copy, original]);
    // The count is exposed so the panel can say "2 copies found"
    expect(cachedCandidateCount('cloudflare', probe as never)).toBe(2);
  });

  it('ignores zero-byte and partial downloads', async () => {
    const dir = path.join(home, 'Downloads');
    fs.mkdirSync(dir, { recursive: true });
    // A real download that was interrupted mid-write
    fs.writeFileSync(path.join(dir, 'cloudflared.msi'), '');
    fs.writeFileSync(path.join(dir, 'ngrok.zip'), '');
    fs.writeFileSync(path.join(dir, 'ngrok.tgz'), '');
    // Browser partial-download markers
    fs.writeFileSync(path.join(dir, 'cloudflared.part'), 'x');
    fs.writeFileSync(path.join(dir, 'cloudflared.crdownload'), 'x');
    fs.writeFileSync(path.join(dir, 'ngrok.opdownload'), 'x');
    // Noise that merely mentions the product
    fs.writeFileSync(path.join(dir, 'ngrok-notes.txt'), 'x');
    expect(await findTunnelCandidates('cloudflare', probe as never)).toEqual([]);
    expect(await findTunnelCandidates('ngrok', probe as never)).toEqual([]);
  });

  it('caches a scan for 30 seconds until it is invalidated', async () => {
    plant(path.join(home, 'Downloads'), 'cloudflared.msi');
    expect(await findTunnelCandidates('cloudflare', probe as never)).toHaveLength(1);
    fs.rmSync(path.join(home, 'Downloads'), { recursive: true, force: true });
    // Cached: the deleted file is still reported…
    expect(await findTunnelCandidates('cloudflare', probe as never)).toHaveLength(1);
    // …until detection refresh drops the cache.
    invalidateTunnelCandidates();
    expect(await findTunnelCandidates('cloudflare', probe as never)).toHaveLength(0);
  });
});

describe('isExecutableFile', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'locator-exec-'));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('requires the executable bit on POSIX and ignores it on Windows', async () => {
    const file = path.join(tmp, 'ngrok');
    fs.writeFileSync(file, '#!/bin/sh\n');
    fs.chmodSync(file, 0o644);
    expect(await isExecutableFile(file, 'linux')).toBe(false);
    expect(isExecutableFileSync(file, 'linux')).toBe(false);
    fs.chmodSync(file, 0o755);
    expect(await isExecutableFile(file, 'linux')).toBe(true);
    expect(isExecutableFileSync(file, 'linux')).toBe(true);
    // Windows has no executable bit: any file counts
    fs.chmodSync(file, 0o644);
    expect(await isExecutableFile(file, 'win32')).toBe(true);
  });

  it('rejects folders and missing paths', async () => {
    fs.mkdirSync(path.join(tmp, 'ngrok'));
    expect(await isExecutableFile(path.join(tmp, 'ngrok'), 'linux')).toBe(false);
    expect(await isExecutableFile(path.join(tmp, 'gone'), 'linux')).toBe(false);
  });
});