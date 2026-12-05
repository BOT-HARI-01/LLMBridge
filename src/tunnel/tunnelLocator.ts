/**
 * Bounded discovery of tunnel installers and portable binaries on this machine.
 *
 * The extension only ever looks in a short list of well-known directories —
 * Downloads, Desktop, the OS temp dir, ~/bin, ~/.local/bin and the standard
 * install folders — never walks a whole disk, and never follows symlinks.
 * Every scan is capped (entries per directory, directories per scan, results
 * per provider) and cached for 30 seconds, so pushing state into the sidebar
 * never blocks on I/O.
 *
 * Everything here is pure (or takes explicit platform/env inputs) so the
 * Windows paths can be unit-tested from Linux.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export type TunnelProvider = 'ngrok' | 'cloudflare';
export type TunnelCandidateKind = 'installer' | 'binary' | 'archive';

export interface TunnelCandidate {
  path: string;
  kind: TunnelCandidateKind;
  /** File mtime in ms; the list is sorted newest first */
  mtime: number;
}

export interface TunnelPlatformProbe {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  /** The user home directory (USERPROFILE on Windows, HOME everywhere else) */
  home: string;
  /** The OS temp directory */
  temp: string;
  /**
   * Explicit scan list. Defaults to the well-known locations for the platform
   * (Downloads, Desktop, the temp dir, ~/bin, ~/.local/bin, standard install
   * folders); set it to scan something else — tests, or a sandboxed install.
   */
  scanDirs?: string[];
  /** Explicit binary path from settings, when the user configured one */
  configured?: string;
  /** Directory listing, injectable for tests (defaults to fs.readdirSync) */
  listDir?: (dir: string) => string[];
}

/** Entries read per directory (Downloads folders can be huge) */
const MAX_ENTRIES_PER_DIR = 200;
/** Directories visited per scan, including one level of subdirectories */
const MAX_DIRECTORIES = 48;
/** Results reported per provider */
const MAX_RESULTS = 5;
/** Scan cache lifetime — the panel polls, this keeps it cheap */
const CACHE_TTL_MS = 30_000;

/** join() with the separator of the simulated platform, so tests stay exact */
export function joinPath(platform: NodeJS.Platform, ...segments: string[]): string {
  return platform === 'win32' ? path.win32.join(...segments) : path.posix.join(...segments);
}

function isAbsolutePath(platform: NodeJS.Platform, p: string): boolean {
  return platform === 'win32' ? path.win32.isAbsolute(p) : path.posix.isAbsolute(p);
}

/** Folder name each provider installs into on Windows (%ProgramFiles%\ngrok…) */
function folderName(provider: TunnelProvider): string {
  return provider === 'ngrok' ? 'ngrok' : 'cloudflared';
}

/** Lowercased file extension, keeping the two-part .tar.gz intact */
export function extensionOf(baseName: string): string {
  const lower = baseName.toLowerCase();
  if (lower.endsWith('.tar.gz')) return '.tar.gz';
  const dot = lower.lastIndexOf('.');
  return dot > 0 ? lower.slice(dot) : '';
}

/**
 * Expand winget's per-user package folders into concrete exe paths
 * (`WinGet\Packages\<id>_<hash>\ngrok.exe`). Bounded, and injectable so the
 * Windows behaviour is testable on Linux.
 */
export function wingetPackageExePaths(
  packagesDir: string,
  exeName: string,
  listDir: (dir: string) => string[] = defaultListDir,
  maxEntries = 50
): string[] {
  let entries: string[] = [];
  try {
    entries = listDir(packagesDir).slice(0, maxEntries);
  } catch {
    return []; // winget has never installed anything here
  }
  const out: string[] = [];
  for (const entry of entries) {
    // winget package folders are always `<publisher>.<package>_<hash>`
    if (!/_.+/.test(entry)) continue;
    out.push(joinPath('win32', packagesDir, entry, exeName));
  }
  return out;
}

function defaultListDir(dir: string): string[] {
  return fs.readdirSync(dir);
}

/**
 * Product tokens that identify a tunnel artefact. Matching is by token only:
 * versions, architectures, dates and platform suffixes all change constantly,
 * so nothing else is ever parsed. `cloudflare-tunnel` is a token PAIR — the
 * bare word "cloudflare" (docs, dashboards, invoices) never matches.
 */
const PRODUCT_TOKENS: Record<TunnelProvider, string[][]> = {
  ngrok: [['ngrok']],
  cloudflare: [
    ['cloudflared'],
    ['cloudflare', 'tunnel'],
  ],
};

/** Extensions that mark a runnable installer */
export const INSTALLER_EXTENSIONS = ['.msi', '.exe', '.pkg', '.dmg', '.deb', '.rpm'];
/** Extensions that mark an archive the user still has to extract */
export const ARCHIVE_EXTENSIONS = ['.zip', '.tgz', '.tar.gz'];
/** Everything the auto-scan is allowed to offer */
const ARTIFACT_EXTENSIONS = [...INSTALLER_EXTENSIONS, ...ARCHIVE_EXTENSIONS];
/** Browsers add these to in-flight or duplicated downloads — never artefacts */
const PARTIAL_EXTENSIONS = ['.crdownload', '.part', '.download', '.tmp', '.opdownload', '.partial'];
/** The exact base names that mean "this is the binary itself" */
const BINARY_STEMS: Record<TunnelProvider, string[]> = {
  ngrok: ['ngrok'],
  cloudflare: ['cloudflared'],
};

/** Duplicate-download suffixes: `ngrok (1).zip`, `Cloudflared - Copy.msi`, `ngrok_copy.zip` */
const DUPLICATE_SUFFIXES = [/\s*\(\d+\)$/, /\s*-\s*copy$/, /\s*_copy$/];

/** The base name without its extension (`.exe`, `.tar.gz`, …), lowercased */
function baseStem(baseName: string): string {
  const lower = baseName.toLowerCase();
  const ext = extensionOf(lower);
  return ext ? lower.slice(0, lower.length - ext.length) : lower;
}

/**
 * Strip only the browser's duplicate suffixes, and only from the end.
 * Version and architecture tokens are never touched.
 */
export function stripDuplicateSuffix(stem: string): string {
  let out = stem.trim();
  for (let pass = 0; pass < 3; pass++) {
    const before = out;
    for (const pattern of DUPLICATE_SUFFIXES) {
      out = out.replace(pattern, '');
    }
    out = out.trim();
    if (out === before) break;
  }
  return out;
}

/**
 * Segments that mean documentation or metadata rather than the artefact.
 *
 * This is deliberately a DENYLIST, not a whitelist: download names carry
 * versions, architectures, packaging and marketing words that change all the
 * time (`ngrok-portable-2027.zip`, `cloudflared-newpackaging-windows.msi`), so
 * we cannot enumerate what belongs after the product token. Instead we reject
 * only the words that mean "this file is not the installer/binary".
 */
const METADATA_WORDS = new Set([
  'docs', 'doc', 'documentation', 'readme', 'changelog', 'changes',
  'releasenotes', 'notes', 'license', 'licence', 'checksum', 'checksums',
  'sha256', 'sha512', 'sha', 'md5', 'sig', 'signature', 'signatures', 'sbom',
  'source', 'src', 'repo', 'repository', 'api', 'sdk', 'dashboard', 'invoice',
  'invoices', 'terms', 'privacy', 'example', 'examples', 'sample', 'samples',
  'template', 'templates', 'paper', 'report', 'whitepaper', 'blog', 'news',
  'announcement', 'press', 'media', 'brand', 'logo', 'icons',
]);

/** Split a stem into alphanumeric segments (`cloudflared-windows` → [cloudflared, windows]) */
function nameSegments(stem: string): string[] {
  return stem.split(/[^a-z0-9]+/).filter(Boolean);
}

/** Words that make an `.exe` read as a setup/installer rather than the binary */
const SETUP_WORDS = new Set(['setup', 'installer', 'install', 'installation']);

/**
 * Does the name read as a setup/installer rather than the binary itself?
 * `ngrok-setup.exe` and `cloudflared-installer.exe` → true;
 * `ngrok.exe`, `NGROK.EXE` and `my-ngrok-build.exe` → false.
 *
 * This is what separates the normal Windows binary (an `.exe` named after the
 * product) from a downloaded setup program with the same extension.
 */
export function looksLikeSetupName(filename: string): boolean {
  const segments = nameSegments(baseStem(path.basename(filename)));
  return segments.some((segment) => SETUP_WORDS.has(segment));
}

/**
 * Does the name carry a product token as a whole segment — never inside a word
 * (`notngrok.zip` is not ngrok) — with nothing after it that means
 * documentation or metadata (`cloudflare-tunnel` counts as one token pair)?
 */
function artifactTokenMatch(stem: string, provider: TunnelProvider): boolean {
  const segments = nameSegments(stem);
  for (const tokens of PRODUCT_TOKENS[provider]) {
    for (let start = 0; start + tokens.length <= segments.length; start++) {
      const matches = tokens.every((token, offset) => segments[start + offset] === token);
      if (!matches) continue;
      // Everything after the token must NOT read as docs / checksums / source
      const rest = segments.slice(start + tokens.length);
      if (!rest.some((segment) => METADATA_WORDS.has(segment))) return true;
    }
  }
  return false;
}

/** Does this file NAME look like an artefact of this provider? */
export function isTunnelArtifactName(provider: TunnelProvider, filename: string): boolean {
  const base = path.basename(filename);
  const ext = extensionOf(base);
  if (!ARTIFACT_EXTENSIONS.includes(ext)) return false;
  if (PARTIAL_EXTENSIONS.includes(ext)) return false;
  const stem = stripDuplicateSuffix(baseStem(base));
  if (!stem) return false;
  return artifactTokenMatch(stem, provider);
}

/**
 * Exact base name of the binary itself: `ngrok`, `ngrok.exe`, `cloudflared`,
 * `cloudflared.exe` (case-insensitive, duplicate copies like `ngrok (1).exe`
 * included). Anything with a real extension is not the bare binary.
 */
export function exactBinaryStem(baseName: string): string | null {
  const lower = baseName.toLowerCase();
  const withoutExe = lower.endsWith('.exe') ? lower.slice(0, -4) : lower;
  const stem = stripDuplicateSuffix(withoutExe);
  if (extensionOf(lower) && !lower.endsWith('.exe')) return null;
  return BINARY_STEMS.ngrok.includes(stem) || BINARY_STEMS.cloudflare.includes(stem) ? stem : null;
}

function isBinaryNameFor(baseName: string, provider: TunnelProvider): boolean {
  const stem = exactBinaryStem(baseName);
  return stem !== null && BINARY_STEMS[provider].includes(stem);
}

/**
 * What kind of tunnel artefact is this file, from its name alone?
 *
 * `installer` / `archive` need the product token AND a known extension, so
 * version bumps, new architectures and browser duplicates all still match.
 * `binary` is only an exact, case-insensitive base name — an archive is never
 * a binary and is never executed. Zero-byte and partial downloads are rejected
 * by the scan, which can see the file size.
 */
export function classifyTunnelArtifact(
  provider: TunnelProvider,
  filename: string
): TunnelCandidateKind | null {
  const base = path.basename(filename);
  const ext = extensionOf(base);
  // A bare binary name (with or without .exe, duplicate copies included)
  if (ext === '' || ext === '.exe') {
    const stem = exactBinaryStem(base);
    if (stem && BINARY_STEMS[provider].includes(stem)) return 'binary';
  }
  if (!isTunnelArtifactName(provider, base)) return null;
  return ARCHIVE_EXTENSIONS.includes(ext) ? 'archive' : 'installer';
}

/** Executable names to probe for a provider, honouring a bare configured command */
function executableNames(provider: TunnelProvider, probe: TunnelPlatformProbe): string[] {
  const base = folderName(provider);
  const names = [probe.platform === 'win32' ? `${base}.exe` : base];
  const configured = (probe.configured ?? '').trim();
  const isBare = !!configured && !isAbsolutePath(probe.platform, configured);
  const alreadyListed = names.some((n) => n.toLowerCase() === configured.toLowerCase());
  if (isBare && !alreadyListed) {
    const exe = probe.platform === 'win32' && !configured.toLowerCase().endsWith('.exe')
      ? `${configured}.exe`
      : configured;
    names.push(exe);
  }
  return names;
}

/**
 * Ordered candidate paths for a tunnel binary, given explicit platform/env
 * inputs. An absolute configured path wins and becomes the only candidate;
 * everything else probes the standard install folders, then PATH.
 */
export function tunnelBinaryPaths(provider: TunnelProvider, probe: TunnelPlatformProbe): string[] {
  const platform = probe.platform;
  const exeNames = executableNames(provider, probe);
  const listDir = probe.listDir ?? defaultListDir;
  const out: string[] = [];
  const seen = new Set<string>();

  const add = (candidate: string) => {
    if (!seen.has(candidate)) {
      seen.add(candidate);
      out.push(candidate);
    }
  };
  const addDir = (dir?: string) => {
    if (!dir) return;
    for (const exe of exeNames) add(joinPath(platform, dir, exe));
  };

  // An explicit path from settings is authoritative: if it is not there, the
  // user gets the "set the path again" error rather than a silent fallback.
  const configured = (probe.configured ?? '').trim();
  if (configured && isAbsolutePath(platform, configured)) return [configured];

  const folder = folderName(provider);

  if (platform === 'win32') {
    const local = probe.env.LOCALAPPDATA;
    if (local) {
      const winget = joinPath(platform, local, 'Microsoft', 'WinGet');
      addDir(joinPath(platform, winget, 'Links'));
      for (const exe of exeNames) {
        for (const p of wingetPackageExePaths(joinPath(platform, winget, 'Packages'), exe, listDir)) add(p);
      }
      addDir(joinPath(platform, local, 'Programs'));
    }
    for (const key of ['ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432']) {
      const root = probe.env[key];
      if (root) {
        addDir(root);
        addDir(joinPath(platform, root, folder));
      }
    }
    const user = probe.env.USERPROFILE || probe.home;
    if (user) {
      addDir(user);
      addDir(joinPath(platform, user, folder));
      addDir(joinPath(platform, user, 'bin'));
    }
    addDir(joinPath(platform, 'C:\\'));
    addDir(joinPath(platform, 'C:\\', folder));
  } else {
    for (const dir of [
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/local/sbin',
      '/home/linuxbrew/.linuxbrew/bin',
      '/usr/bin',
      '/snap/bin',
    ]) {
      addDir(dir);
    }
    if (probe.home) {
      addDir(joinPath(platform, probe.home, 'bin'));
      addDir(joinPath(platform, probe.home, '.local', 'bin'));
    }
  }

  // The extension host inherits PATH at launch, so keep probing it last.
  for (const dir of (probe.env.PATH ?? '').split(platform === 'win32' ? ';' : ':')) {
    addDir(dir);
  }

  return out;
}

/**
 * Directories scanned for downloaded installers and portable binaries.
 * Everything the OS package manager would have written to, plus the places a
 * manual download lands. Never the whole disk.
 */
export function tunnelScanDirectories(provider: TunnelProvider, probe: TunnelPlatformProbe): string[] {
  if (probe.scanDirs) {
    const explicit: string[] = [];
    for (const dir of probe.scanDirs) {
      const normalized = dir.replace(/[\\/]+$/, '');
      if (normalized && !explicit.includes(normalized)) explicit.push(normalized);
    }
    return explicit;
  }

  const dirs: string[] = [];
  const add = (dir?: string) => {
    if (!dir) return;
    const normalized = dir.replace(/[\\/]+$/, '');
    if (!dirs.includes(normalized)) dirs.push(normalized);
  };

  if (probe.home) {
    add(joinPath(probe.platform, probe.home, 'Downloads'));
    add(joinPath(probe.platform, probe.home, 'Desktop'));
    add(joinPath(probe.platform, probe.home, 'bin'));
    add(joinPath(probe.platform, probe.home, '.local', 'bin'));
  }
  add(probe.temp);

  const folder = folderName(provider);
  if (probe.platform === 'win32') {
    const local = probe.env.LOCALAPPDATA;
    if (local) {
      const winget = joinPath(probe.platform, local, 'Microsoft', 'WinGet');
      // Links holds the shims winget puts on PATH…
      add(joinPath(probe.platform, winget, 'Links'));
      // …Packages/<id>_*/ holds the real downloads (one subdirectory deep)
      add(joinPath(probe.platform, winget, 'Packages'));
      add(joinPath(probe.platform, local, 'Programs'));
    }
    for (const key of ['ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432']) {
      if (probe.env[key]) add(joinPath(probe.platform, probe.env[key]!, folder));
    }
    const user = probe.env.USERPROFILE || probe.home;
    if (user) add(joinPath(probe.platform, user, folder));
  } else {
    for (const dir of [
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/local/sbin',
      '/home/linuxbrew/.linuxbrew/bin',
      '/usr/bin',
      '/snap/bin',
    ]) {
      add(dir);
    }
  }

  return dirs;
}

/** Is this path a regular file we are allowed to execute? */
export async function isExecutableFile(filePath: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) return false;
    // Windows has no executable bit: every existing file is launchable.
    if (platform === 'win32') return true;
    await fs.promises.access(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Sync twin of isExecutableFile, for the binary-resolution probes */
export function isExecutableFileSync(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (platform === 'win32') return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The platform command that runs a downloaded installer (always quoted) */
export function buildInstallerCommand(filePath: string, platform: NodeJS.Platform): string | null {
  const ext = extensionOf(path.basename(filePath));
  if (platform === 'win32') {
    if (ext === '.msi') return `msiexec /i "${filePath}"`;
    if (ext === '.exe') return `"${filePath}"`;
    return null;
  }
  if (platform === 'darwin') {
    if (ext === '.pkg') return `sudo installer -pkg "${filePath}" -target /`;
    if (ext === '.dmg') return `open "${filePath}"`;
    return null;
  }
  if (ext === '.deb') return `sudo dpkg -i "${filePath}"`;
  if (ext === '.rpm') return `sudo rpm -U "${filePath}"`;
  return null;
}

/** Does this file name end in an installer extension? */
export function isInstallerFileName(baseName: string): boolean {
  return INSTALLER_EXTENSIONS.includes(extensionOf(baseName));
}

/** Does this file name end in an archive extension? */
export function isArchiveFileName(baseName: string): boolean {
  return ARCHIVE_EXTENSIONS.includes(extensionOf(baseName));
}

/** A probe describing the machine we are running on */
export function processProbe(configured?: string): TunnelPlatformProbe {
  const env = process.env;
  const home = env.USERPROFILE || env.HOME || os.homedir();
  return { platform: process.platform, env, home, temp: os.tmpdir(), configured };
}

interface CacheEntry {
  at: number;
  results: TunnelCandidate[];
}

const cache = new Map<string, CacheEntry>();

/**
 * Cache identity: everything about the probe that can change the result,
 * including the explicit scan list and configured binary, so two probes never
 * read each other's cached scan.
 */
function cacheKey(provider: TunnelProvider, probe: TunnelPlatformProbe): string {
  return [
    provider,
    probe.platform,
    probe.home,
    probe.temp,
    (probe.configured ?? '').trim(),
    (probe.scanDirs ?? []).join('\u0000'),
  ].join('\u0001');
}

/** Drop every cached scan (called when detection is refreshed) */
export function invalidateTunnelCandidates(): void {
  cache.clear();
  lastCount.clear();
}

/** How many files the last cached scan matched (before the per-provider cap) */
const lastCount = new Map<string, number>();

/**
 * How many matches the last cached scan found for this provider, before the
 * 5-result cap. Used by the panel to say "3 copies found".
 */
export function cachedCandidateCount(
  provider: TunnelProvider,
  probe: TunnelPlatformProbe = processProbe()
): number {
  return lastCount.get(cacheKey(provider, probe)) ?? 0;
}

/**
 * Find tunnel installers / portable binaries in the well-known locations.
 * Bounded, symlink-free, cached for 30 seconds, newest first.
 */
export async function findTunnelCandidates(
  provider: TunnelProvider,
  probe: TunnelPlatformProbe = processProbe()
): Promise<TunnelCandidate[]> {
  const key = cacheKey(provider, probe);
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.results;

  const scan = await scanCandidates(provider, probe);
  cache.set(key, { at: Date.now(), results: scan.matches.slice(0, MAX_RESULTS) });
  lastCount.set(key, scan.total);
  return cache.get(key)!.results;
}

async function scanCandidates(
  provider: TunnelProvider,
  probe: TunnelPlatformProbe
): Promise<{ matches: TunnelCandidate[]; total: number }> {
  const dirs = tunnelScanDirectories(provider, probe);
  const found = new Map<string, TunnelCandidate>();
  let directoryBudget = MAX_DIRECTORIES;

  const visit = async (dir: string, depth: number): Promise<void> => {
    if (directoryBudget <= 0) return;
    directoryBudget--;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return; // not present, or not readable: nothing to find here
    }
    for (const entry of entries.slice(0, MAX_ENTRIES_PER_DIR)) {
      // Never follow symlinks: a link could point anywhere on the disk.
      if (entry.isSymbolicLink()) continue;
      const full = joinPath(probe.platform, dir, entry.name);

      if (entry.isDirectory()) {
        // One level only — unzipped archives land in a single folder.
        if (depth < 1) await visit(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;

      let stat: fs.Stats;
      try {
        stat = await fs.promises.stat(full);
      } catch {
        continue;
      }
      // Zero-byte files are aborted or placeholder downloads, never artefacts.
      if (stat.size === 0) continue;

      // A bare binary name only counts when it is really runnable; installers
      // and archives only need the product token plus a known extension.
      const isBareBinary = isBinaryNameFor(entry.name, provider);
      if (isBareBinary && !(await isExecutableFile(full, probe.platform))) continue;
      const kind = classifyTunnelArtifact(provider, entry.name);
      if (!kind || (kind === 'binary' && !isBareBinary)) continue;

      if (!found.has(full)) found.set(full, { path: full, kind, mtime: stat.mtimeMs });
    }
  };

  for (const dir of dirs) await visit(dir, 0);

  const matches = [...found.values()].sort((a, b) => b.mtime - a.mtime);
  return { matches, total: matches.length };
}