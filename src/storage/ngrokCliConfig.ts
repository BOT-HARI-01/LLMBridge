/**
 * Discovery of an authtoken the user already configured for the ngrok CLI.
 *
 * The extension embeds the official @ngrok/ngrok SDK, which needs the token
 * passed programmatically and does NOT read the CLI's config file. Users who
 * ran `ngrok config add-authtoken` years ago would otherwise be asked again —
 * so we discover their existing config as a last-resort source.
 *
 * Read-only: nothing here ever writes to the user's config.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** Extract the `authtoken:` value from an ngrok CLI YAML config, or null. */
export function findAuthtokenInConfigFile(filePath: string): string | null {
  try {
    const text = fs.readFileSync(filePath, 'utf8');
    const match = text.match(/^\s*authtoken:\s*['"]?([^\s'"]+)/m);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

export interface CliAuthtokenResult {
  token: string | null;
  /** Which file it came from (for the user-facing message) */
  source: string | null;
}

/**
 * Look for an ngrok CLI authtoken in the standard locations:
 *
 * Linux/macOS:
 *   $XDG_CONFIG_HOME/ngrok/ngrok.yml   (CLI v3 default)
 *   ~/.config/ngrok/ngrok.yml          (CLI v3 default)
 *   ~/.ngrok2/ngrok.yml                (legacy CLI v2)
 *
 * Windows:
 *   %LOCALAPPDATA%\ngrok\ngrok.yml     (CLI v3 default)
 *   %APPDATA%\ngrok\ngrok.yml          (roaming-profile setups)
 *   %LOCALAPPDATA%\ngrok2\ngrok.yml    (legacy CLI v2)
 *   ~/.config/ngrok/ngrok.yml          (WSL/git-bash setups)
 */
export function discoverCliAuthtoken(homeDir?: string): CliAuthtokenResult {
  const home = homeDir ?? os.homedir();
  const candidates: string[] = [];

  if (process.env.XDG_CONFIG_HOME) {
    candidates.push(path.join(process.env.XDG_CONFIG_HOME, 'ngrok', 'ngrok.yml'));
  }
  // POSIX locations
  candidates.push(path.join(home, '.config', 'ngrok', 'ngrok.yml'));
  candidates.push(path.join(home, '.ngrok2', 'ngrok.yml'));
  // Windows locations (env vars only exist on Windows — harmless elsewhere)
  if (process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, 'ngrok', 'ngrok.yml'));
    candidates.push(path.join(process.env.LOCALAPPDATA, 'ngrok2', 'ngrok.yml'));
  }
  if (process.env.APPDATA) {
    candidates.push(path.join(process.env.APPDATA, 'ngrok', 'ngrok.yml'));
  }

  // Deduplicate (LOCALAPPDATA and ~/.config can overlap on WSL)
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    const token = findAuthtokenInConfigFile(candidate);
    if (token) {
      return { token, source: candidate };
    }
  }
  return { token: null, source: null };
}