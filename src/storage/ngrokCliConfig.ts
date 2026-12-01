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
 *   $XDG_CONFIG_HOME/ngrok/ngrok.yml   (CLI v3 default)
 *   ~/.config/ngrok/ngrok.yml          (CLI v3 default)
 *   ~/.ngrok2/ngrok.yml                (legacy CLI v2)
 */
export function discoverCliAuthtoken(homeDir?: string): CliAuthtokenResult {
  const home = homeDir ?? os.homedir();
  const candidates: string[] = [];
  if (process.env.XDG_CONFIG_HOME) {
    candidates.push(path.join(process.env.XDG_CONFIG_HOME, 'ngrok', 'ngrok.yml'));
  }
  candidates.push(path.join(home, '.config', 'ngrok', 'ngrok.yml'));
  candidates.push(path.join(home, '.ngrok2', 'ngrok.yml'));

  for (const candidate of candidates) {
    const token = findAuthtokenInConfigFile(candidate);
    if (token) {
      return { token, source: candidate };
    }
  }
  return { token: null, source: null };
}