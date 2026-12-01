import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  findAuthtokenInConfigFile,
  discoverCliAuthtoken,
} from '../src/storage/ngrokCliConfig';

const CONFIG_V3 = `version: "3"
authtoken: 2abc123def456_yourtokenhere
region: us
`;

describe('findAuthtokenInConfigFile', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ngrok-cfg-'));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('extracts the authtoken from ngrok CLI v3 config', () => {
    const file = path.join(tmp, 'ngrok.yml');
    fs.writeFileSync(file, CONFIG_V3);
    expect(findAuthtokenInConfigFile(file)).toBe('2abc123def456_yourtokenhere');
  });

  it('handles quoted values and extra whitespace', () => {
    const file = path.join(tmp, 'ngrok.yml');
    fs.writeFileSync(file, 'authtoken:   "sk_quoted_token"  \n');
    expect(findAuthtokenInConfigFile(file)).toBe('sk_quoted_token');
  });

  it('returns null when the file has no authtoken', () => {
    const file = path.join(tmp, 'ngrok.yml');
    fs.writeFileSync(file, 'version: "3"\nregion: us\n');
    expect(findAuthtokenInConfigFile(file)).toBeNull();
  });

  it('returns null for a missing file (never throws)', () => {
    expect(findAuthtokenInConfigFile(path.join(tmp, 'nope.yml'))).toBeNull();
  });

  it('only reads top-level authtoken keys, not commented ones', () => {
    const file = path.join(tmp, 'ngrok.yml');
    fs.writeFileSync(file, '# authtoken: commented_out_token\nversion: "3"\n');
    expect(findAuthtokenInConfigFile(file)).toBeNull();
  });
});

describe('discoverCliAuthtoken', () => {
  let home: string;
  let originalXdg: string | undefined;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'ngrok-home-'));
    // Prevent a developer's real XDG config from leaking into the tests
    originalXdg = process.env.XDG_CONFIG_HOME;
    delete process.env.XDG_CONFIG_HOME;
  });
  afterEach(() => {
    if (originalXdg !== undefined) process.env.XDG_CONFIG_HOME = originalXdg;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('finds the v3 default location (~/.config/ngrok/ngrok.yml)', () => {
    fs.mkdirSync(path.join(home, '.config', 'ngrok'), { recursive: true });
    fs.writeFileSync(path.join(home, '.config', 'ngrok', 'ngrok.yml'), CONFIG_V3);
    const result = discoverCliAuthtoken(home);
    expect(result.token).toBe('2abc123def456_yourtokenhere');
    expect(result.source).toContain('.config');
  });

  it('falls back to the legacy v2 location (~/.ngrok2/ngrok.yml)', () => {
    fs.mkdirSync(path.join(home, '.ngrok2'), { recursive: true });
    fs.writeFileSync(path.join(home, '.ngrok2', 'ngrok.yml'), CONFIG_V3);
    const result = discoverCliAuthtoken(home);
    expect(result.token).toBe('2abc123def456_yourtokenhere');
  });

  it('returns null when the user never configured the CLI', () => {
    const result = discoverCliAuthtoken(home);
    expect(result.token).toBeNull();
    expect(result.source).toBeNull();
  });

  it('finds the Windows CLI v3 location via LOCALAPPDATA', () => {
    const localAppData = path.join(home, 'AppData', 'Local');
    fs.mkdirSync(path.join(localAppData, 'ngrok'), { recursive: true });
    fs.writeFileSync(path.join(localAppData, 'ngrok', 'ngrok.yml'), CONFIG_V3);
    const original = process.env.LOCALAPPDATA;
    try {
      process.env.LOCALAPPDATA = localAppData;
      const result = discoverCliAuthtoken(home);
      expect(result.token).toBe('2abc123def456_yourtokenhere');
      expect(result.source).toContain('ngrok');
    } finally {
      if (original === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = original;
    }
  });
});